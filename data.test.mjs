import assert from 'node:assert/strict';
import test from 'node:test';
import {summarize,snapshot as readSnapshot,TaskmarketRateLimit,concentration,bountySignal,deadlineOutcomes} from './data.mjs';
const snapshot=(fetcher,now)=>readSnapshot(fetcher,now,{spacing:0});
test('deduplicates requester addresses per UTC week, converts rewards',()=>{
  const got=summarize([
    {createdAt:'2026-11-22T23:59:59Z',requester:'0xA',reward:'1000001'},
    {createdAt:'2026-11-23T00:00:00Z',requester:'0xA',reward:'500000'},
    {createdAt:'2026-11-23T00:10:00Z',requester:'0xa',reward:'900000'},
    {createdAt:'2026-11-23T00:11:00Z',requester:'0xB',reward:'100000'}
  ]);
  assert.deepEqual(got.weeks,{'2026-11-16':1,'2026-11-23':2});
  assert.equal(got.days['2026-11-23'].rewardVolume,1.5);
  assert.equal(got.days['2026-11-23'].tasksCreated,3);
});
test('deduplicates pages, rejects wrong chains, and strips actors from events',async()=>{
  const task={id:'a',createdAt:'2026-11-24T00:00:00Z',requester:'0xabc',reward:'1500000'};
  const fetcher=async raw=>{
    const u=new URL(raw);const id=Number(u.searchParams.get('chainId'));
    if(u.pathname.endsWith('/tasks'))return Response.json({tasks:[{...task,chainId:id},{...task,id:'wrong',chainId:123}],hasMore:!u.searchParams.has('cursor'),nextCursor:'pg2'});
    if(u.pathname.endsWith('/platform-time-series'))return Response.json([{rewardVolume:'3500000',paidVolume:'1500000'}]);
    if(u.pathname.endsWith('/activity-feed'))return Response.json({items:[{chainId:8453,amount:'1000000',actor:'0xabc'}]});
    if(u.pathname.endsWith('/activity-heatmap'))return Response.json({rowKeys:[],colKeys:[],cells:[],maxCount:0});
    return Response.json({});
  };
  const out=await snapshot(fetcher,new Date('2026-11-25T01:00:00Z'));
  assert.equal(out.chains[8453].days['2026-11-24'].tasksCreated,1);
  assert.equal(out.chains[8453].complete,true);
  assert.equal(out.series[0].rewardVolume,3.5);
  assert.equal(out.feed[0].amount,1);
  assert.ok(!('actor' in out.feed[0]));
});

test('market depth counts only in-range tasks and does not expose addresses',()=>{
  const a=[['2026-11-17','old'],['2026-11-23','A'],['2026-11-24','a'],['2026-11-24','b'],['2026-11-24','c'],['2026-11-24','d']].map(([createdAt,requester])=>({createdAt,requester}));
  assert.deepEqual(concentration(a,'2026-11-19'),{wallets:4,tasks:5,top:2,nextTwo:2});
});

test('bounty signal filters by chain, submission window and reward; computes median',()=>{
  const bounty=(n, entries, changes={})=>({id:'0x'+String(n).padStart(64,'0'), description:'Public title\nPrivate-independent body not included',chainId:4217,mode:'bounty',submissionWindowOpen:true,reward:'1500000',submissionCount:entries,...changes});
  const out=bountySignal([bounty(1,0),bounty(1,0),bounty(2,9),bounty(3,15),bounty(4,2,{chainId:8453}),bounty(5,4,{submissionWindowOpen:false}),bounty(6,4,{reward:'0'})],4217);
  assert.deepEqual([out.count,out.light,out.median],[3,2,9]);
  assert.equal(out.rows[0].pool,1.5);
  assert.equal(out.rows[0].title,'Public title');
  assert.ok(!('requester' in out.rows[0]));
});

test('deadline cohorts keep pending distinct from no award and omit partial day',()=>{
  const make=(n,day,props={})=>({id:'0x'+String(n).padStart(64,'0'),expiryTime:day+'T01:00:00Z',mode:'bounty',submissionCount:3,...props});
  const a=deadlineOutcomes([make(1,'2026-11-18',{awardCount:2,status:'completed'}),make(2,'2026-11-24',{status:'open',phase:'awaiting_settlement'}),make(3,'2026-11-24',{status:'expired'}),make(4,'2026-11-25',{awardCount:1}),make(5,'2026-11-17'),make(6,'2026-11-19',{taskVisibility:'unlisted'})],new Date('2026-11-25T04:00:00Z'));
  assert.deepEqual(a.totals,{awarded:1,review:1,closed:1});
  assert.equal(Object.keys(a.days).length,7);
  assert.deepEqual(a.days['2026-11-24'],{awarded:0,review:1,closed:1});
  assert.equal(a.cases.length,3);
});

const historyFetch=(respond)=>async raw=>{
  const u=new URL(raw);
  if(u.pathname.endsWith('/tasks')){
    const id=Number(u.searchParams.get('chainId'));
    if(id===4217&&!u.searchParams.has('status'))return Response.json(respond(u.searchParams.get('cursor')));
    return Response.json({tasks:[],hasMore:false});
  }
  if(u.pathname.endsWith('/platform-time-series'))return Response.json([]);
  if(u.pathname.endsWith('/activity-feed'))return Response.json({items:[]});
  if(u.pathname.endsWith('/activity-heatmap'))return Response.json({rowKeys:[],colKeys:[],cells:[],maxCount:0});
  return Response.json({});
};
const historyNow=new Date('2026-12-01T22:00:00Z');
const historyRow=(id,createdAt='2026-11-05T19:43:09Z')=>({id,createdAt,chainId:4217,requester:'0xabc',reward:'100000'});
test('Tempo history can reach page 18 without dropping the existing cutoff',async()=>{
  let requests=0;
  const got=await snapshot(historyFetch(cursor=>{
    const page=Number(cursor??0)+1;
    requests++;
    return {tasks:page===18?[historyRow('in','2026-11-02T00:00:00Z'),historyRow('out','2026-11-01T23:59:59Z')]:[historyRow(String(page))],hasMore:true,nextCursor:String(page)};
  }),historyNow);
  const tempo=got.chains[4217];
  assert.equal(requests,18);
  assert.equal(tempo.complete,true);
  assert.equal(tempo.from,'2026-11-02');
  assert.equal(tempo.days['2026-11-02'].tasksCreated,1);
  assert.ok(!tempo.days['2026-11-01']);
});
test('incomplete history reports missing and cyclic cursors, or a bounded scan',async()=>{
  for(const [expected,count,respond] of [
    ['missing cursor',1,()=>undefined],
    ['repeated cursor',3,cursor=>cursor==='a'?'b':'a'],
    ['page limit reached',40,cursor=>String(Number(cursor??0)+1)]
  ]){
    const got=await snapshot(historyFetch(cursor=>({tasks:[historyRow(cursor??'first')],hasMore:true,nextCursor:respond(cursor)})),historyNow);
    const tempo=got.chains[4217];
    assert.equal(tempo.complete,false);
    assert.deepEqual(tempo.historyIssue,{pages:count,oldest:'2026-11-05T19:43:09.000Z',stopReason:expected});
  }
});

const openPage=(cursor)=>Number(cursor??0)+1;
const openFetch=(respond)=>async raw=>{
  const u=new URL(raw);
  if(u.pathname.endsWith('/tasks')&&u.searchParams.get('chainId')==='4217'&&u.searchParams.get('status')==='open')
    return Response.json(respond(openPage(u.searchParams.get('cursor'))));
  return historyFetch(()=>({tasks:[],hasMore:false}))(raw);
};

test('open Tempo bounties include a ninth page before an explicit terminal flag',async()=>{
  let last=0;
  const got=await snapshot(openFetch(page=>{
    last=page;
    return {tasks:[{id:'0x'+page.toString(16).padStart(64,'0'),chainId:4217,mode:'bounty',
      submissionWindowOpen:true,reward:'1000000',submissionCount:0}],hasMore:page<9,nextCursor:String(page)};
  }),historyNow);
  assert.equal(last,9);
  assert.equal(got.signals[4217].count,9);
});

test('open feed fails closed on unknown completeness, cursor cycles and exhaustion',async()=>{
  for(const [pattern,respond] of [
    [/missing pagination flag after 1 pages/,()=>({tasks:[]})],
    [/missing cursor after 1 pages/,()=>({tasks:[],hasMore:true})],
    [/repeated cursor after 3 pages/,page=>({tasks:[],hasMore:true,nextCursor:page===2?'2':'1'})],
    [/page limit reached after 24 pages/,page=>({tasks:[],hasMore:true,nextCursor:String(page)})]
  ])await assert.rejects(snapshot(openFetch(respond),historyNow),pattern);
});

test('the build leaves its existing output byte-for-byte intact when open pagination fails',async t=>{
  const {cp,mkdtemp,mkdir,readFile,rm,writeFile}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const {spawnSync}=await import('node:child_process');
  const dir=await mkdtemp(join(tmpdir(),'pulse-build-test-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await Promise.all(['build.mjs','data.mjs'].map(name=>cp(new URL(name,import.meta.url),join(dir,name))));
  await mkdir(join(dir,'dist','api'),{recursive:true});
  const file=join(dir,'dist','api','snapshot.json');
  const lastGood=Buffer.from('{"asOf":"last verified build"}\n');
  await writeFile(file,lastGood);
  const run=spawnSync(process.execPath,['--input-type=module','--eval',`
    globalThis.fetch=async raw=>{
      const u=new URL(raw);
      if(u.pathname.endsWith('/tasks')){
        const broken=u.searchParams.get('status')==='open'&&u.searchParams.get('chainId')==='4217';
        return Response.json({tasks:[],hasMore:broken});
      }
      return Response.json({});
    };
    await import('./build.mjs');
  `],{cwd:dir,encoding:'utf8',timeout:10000});
  assert.equal(run.status,1,run.stderr);
  assert.match(run.stderr,/Open-task pagination incomplete for 4217: missing cursor/);
  assert.deepEqual(await readFile(file),lastGood);
});

test('serializes the API reads and waits for a numeric Retry-After before retrying',async()=>{
  let tick=1000, inflight=0, max=0;
  const calls=[];
  const fixture=historyFetch(()=>({tasks:[],hasMore:false}));
  const fetcher=async raw=>{
    calls.push([raw,tick]);
    max=Math.max(max,++inflight);
    await Promise.resolve();
    inflight--;
    return calls.length===1?new Response('limited',{status:429,headers:{'Retry-After':'3'}}):fixture(raw);
  };
  const got=await readSnapshot(fetcher,historyNow,{clock:()=>tick,sleep:async ms=>{tick+=ms},log:()=>{}});
  assert.equal(max,1);
  assert.deepEqual(calls[0],[calls[1][0],1000]);
  assert.equal(calls[1][1],4000);
  assert.ok(calls.slice(2).every((c,i)=>c[1]-calls[i+1][1]>=400));
  assert.ok(Object.values(got.chains).every(c=>c.complete));
});

test('honors a dated Retry-After only within budget and stops queued requests',async()=>{
  const at=Date.parse('2026-12-06T14:00:00Z');
  let calls=0;
  await assert.rejects(readSnapshot(async()=>{
    calls++;
    return new Response('limited',{status:429,headers:{'Retry-After':new Date(at+60000).toUTCString()}});
  },historyNow,{clock:()=>at,sleep:async()=>assert.fail('must not sleep or retry'),log:()=>{}}),
  {name:'TaskmarketRateLimit',message:/retry delay exceeded/});
  assert.equal(calls,1);
});

test('stops on a second 429 and leaves non-429 failures visible',async()=>{
  for(const code of [429,500]){
    let tick=0,calls=0;
    const result=readSnapshot(async()=>{
      calls++;
      return new Response('failed',{status:code});
    },historyNow,{clock:()=>tick,sleep:async ms=>{tick+=ms},log:()=>{}});
    if(code===429){
      await assert.rejects(result,TaskmarketRateLimit);
      assert.equal(calls,2);
      assert.ok(tick>=1500&&tick<2000);
    }else{
      await assert.rejects(result,{name:'Error',message:/returned 500/});
      assert.equal(calls,1);
    }
  }
});

test('GitHub build skips deploy on 429, preserves last good, and still fails on 500',async t=>{
  const {cp,mkdtemp,mkdir,readFile,rm,writeFile}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const {spawnSync}=await import('node:child_process');
  const dir=await mkdtemp(join(tmpdir(),'pulse-rate-limit-test-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await Promise.all(['build.mjs','data.mjs'].map(name=>cp(new URL(name,import.meta.url),join(dir,name))));
  await mkdir(join(dir,'dist','api'),{recursive:true});
  const file=join(dir,'dist','api','snapshot.json');
  const output=join(dir,'output');
  const summary=join(dir,'summary');
  const lastGood=Buffer.from('{"asOf":"last complete build"}\n');
  await writeFile(file,lastGood);
  for(const status of [429,500]){
    await writeFile(output,'');
    const run=spawnSync(process.execPath,['--input-type=module','--eval',`
      globalThis.fetch=async()=>new Response('upstream failed',{status:${status},headers:{'Retry-After':'3600'}});
      await import('./build.mjs');
    `],{cwd:dir,encoding:'utf8',timeout:10000,env:{...process.env,GITHUB_OUTPUT:output,GITHUB_STEP_SUMMARY:summary}});
    assert.equal(run.status,status===429?0:1,run.stderr);
    assert.match(run.stderr,status===429?/Last complete snapshot remains live/:/returned 500/);
    assert.equal(await readFile(output,'utf8'),status===429?'publish=false\n':'');
    assert.deepEqual(await readFile(file),lastGood);
  }
  assert.match(await readFile(summary,'utf8'),/Nothing was deployed/);
});
