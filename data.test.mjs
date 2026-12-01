import assert from 'node:assert/strict';
import test from 'node:test';
import {summarize,snapshot,concentration,bountySignal,deadlineOutcomes} from './data.mjs';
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
