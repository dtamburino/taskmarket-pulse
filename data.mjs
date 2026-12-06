const origin = 'https://api.taskmarket.dev/api/';
export const chains = [8453,4217];
export const ttl = 300_000;
const toDollars = v => Number(v ?? 0)/1e6;
const publicTask=t=>(t.taskVisibility??'public')==='public';
const titleOf=t=>String(t.description??'').split('\n')[0].slice(0,150).trim()||'Untitled bounty';
const week = ts => {
  const d = new Date(ts.slice(0,10)+'T00:00:00Z');
  d.setUTCDate(d.getUTCDate()-(d.getUTCDay()+6)%7);
  return d.toISOString().slice(0,10);
};
export function summarize(tasks) {
  const weeks = new Map();
  const days = new Map();
  for (const t of tasks) {
    const w = week(t.createdAt);
    if (!weeks.has(w)) weeks.set(w,new Set());
    if (t.requester) weeks.get(w).add(t.requester.toLowerCase());
    const d=t.createdAt.slice(0,10);
    const row=days.get(d) ?? {bucket:d,tasksCreated:0,rewardVolume:0};
    row.tasksCreated++; row.rewardVolume+=toDollars(t.reward);
    days.set(d,row);
  }
  return {weeks:Object.fromEntries([...weeks].sort().map(([w,s])=>[w,s.size])),days:Object.fromEntries([...days].sort())};
}
export function concentration(tasks, since) {
  const counts=new Map();
  for(const t of tasks) {
    if(t.createdAt.slice(0,10)<since||!t.requester) continue;
    const wallet=t.requester.toLowerCase();
    counts.set(wallet,1+(counts.get(wallet)??0));
  }
  const ranks=[...counts.values()].sort((a,b)=>b-a);
  return {wallets:ranks.length,tasks:ranks.reduce((a,b)=>a+b,0),top:ranks[0]??0,
    nextTwo:(ranks[1]??0)+(ranks[2]??0)};
}
export function bountySignal(tasks, chainId) {
  const clean=[...new Map(tasks.filter(t=>t.chainId===chainId && publicTask(t) && t.mode==='bounty' &&
    t.submissionWindowOpen===true && /^[a-f0-9]{64}$/i.test(t.id?.slice(2)??'') &&
    /^0x/i.test(t.id??'') && Number.isSafeInteger(t.submissionCount) && t.submissionCount>=0 &&
    Number.isFinite(Number(t.reward)) && toDollars(t.reward)>0).map(t=>[t.id,t])).values()]
    .map(t=>({id:t.id, title:titleOf(t),
      entries:t.submissionCount, pool:toDollars(t.reward),
      expires:Number.isFinite(Date.parse(t.expiryTime))?t.expiryTime:null}));
  clean.sort((a,b)=>a.entries-b.entries||b.pool-a.pool||a.id.localeCompare(b.id));
  const mid=Math.floor(clean.length/2);
  const median=clean.length?(clean[mid].entries+(clean.length%2?clean[mid].entries:clean[mid-1].entries))/2:null;
  return {count:clean.length,light:clean.filter(t=>t.entries<10).length,median,rows:clean};
}
export function deadlineOutcomes(tasks, now) {
  const midnight=new Date(now);midnight.setUTCHours(0,0,0,0);
  const start=new Date(+midnight-7*86400000), totals={awarded:0,review:0,closed:0};
  const days={};
  for(let d=new Date(start);d<midnight;d.setUTCDate(d.getUTCDate()+1))
    days[d.toISOString().slice(0,10)]={awarded:0,review:0,closed:0};
  const cases=[];
  for(const t of tasks){
    const deadline=Date.parse(t.expiryTime);
    if(!publicTask(t)||t.mode!=='bounty'||!/^0x[0-9a-f]{64}$/i.test(t.id??'')||!Number.isFinite(deadline)||deadline<+start||deadline>=+midnight)continue;
    const awards=Number(t.awardCount??0);
    const status=awards>0?'awarded':(t.phase==='resolved'||['cancelled','completed','expired'].includes(t.status))?'closed':'review';
    const day=new Date(deadline).toISOString().slice(0,10);
    totals[status]++;days[day][status]++;
    cases.push({id:t.id,title:titleOf(t),day,state:status,awards,entries:Number(t.submissionCount??0)});
  }
  cases.sort((a,b)=>a.day.localeCompare(b.day)||a.id.localeCompare(b.id));
  return {from:start.toISOString().slice(0,10),to:midnight.toISOString().slice(0,10),totals,days,cases};
}
export class TaskmarketRateLimit extends Error {
  constructor(path, reason) {
    super(path+' returned 429: '+reason);
    this.name='TaskmarketRateLimit';
  }
}
function retryDelay(value,now) {
  if (value==null) return null;
  if (/^\d+$/.test(value)) return Number(value)*1000;
  if (!/^[A-Za-z]{3},/.test(value)) return null;
  const date=Date.parse(value);
  return Number.isFinite(date)?Math.max(0,date-now):null;
}
export async function snapshot(fetcher=fetch, now=new Date(), {
  clock=Date.now, sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms)),
  spacing=400, log=console.warn,
}={}) {
  const requested=new Map();
  const retryBudget=30_000;
  let tail=Promise.resolve(), nextStart=0, firstThrottle=null, stopped=null;
  // One public read at a time, paced across both chains and all endpoints.
  const get=(path,params={})=>{
    const pending=tail.then(async ()=>{
      if(stopped)throw stopped;
      const endpoint='/api/'+path, key=endpoint+(params.chainId?' · '+params.chainId:'');
      for(let attempt=0;attempt<2;attempt++){
        const gap=nextStart-clock();
        if(gap>0)await sleep(gap);
        nextStart=clock()+spacing;
        const res=await fetcher(origin+path+'?'+new URLSearchParams(params),{signal:AbortSignal.timeout(9_000),headers:{accept:'application/json'}});
        if(res.status===429){
          const observed=clock();
          firstThrottle??=observed;
          const delay=Math.max(spacing,retryDelay(res.headers.get('retry-after'),observed)??(1500+Math.floor(Math.random()*500)));
          await res.body?.cancel();
          if(attempt===1)throw new TaskmarketRateLimit(path,'retry still rate-limited');
          if(delay>retryBudget-(observed-firstThrottle))throw new TaskmarketRateLimit(path,'retry delay exceeded the refresh budget');
          log(`Taskmarket ${endpoint} returned 429; retrying in ${delay}ms`);
          nextStart=Math.max(nextStart,observed+delay);
          continue;
        }
        if(!res.ok)throw new Error(path+' returned '+res.status);
        const data=await res.json();
        const receipt=requested.get(key)??{endpoint,chainId:params.chainId??null,requests:0};
        receipt.requests++;receipt.fetchedAt=new Date().toISOString();requested.set(key,receipt);
        return data;
      }
    });
    tail=pending.catch(error=>{stopped??=error});
    return pending;
  };
  const from=new Date(now);
  from.setUTCHours(0,0,0,0);
  from.setUTCDate(from.getUTCDate()-(from.getUTCDay()+6)%7-7*4);
  const pastWeek=new Date(now);pastWeek.setUTCDate(pastWeek.getUTCDate()-6);
  const since=pastWeek.toISOString().slice(0,10);
  const scan=async chainId=>{
    const tasks=new Map();
    const seenCursors=new Set();
    const historyPageLimit=40;
    let cursor, complete=false, stopReason='page limit reached', pages=0, oldest=Infinity;
    for(let page=0;page<historyPageLimit;page++){
      const res=await get('tasks',{chainId,sort:'newest',limit:100,...(cursor?{cursor}:{})});
      pages++;
      for(const t of res.tasks){
        const created=Date.parse(t.createdAt);
        if(Number.isFinite(created)) oldest=Math.min(oldest,created);
        if(created<+from)continue;
        if(t.chainId===chainId&&publicTask(t)) tasks.set(t.id,t);
      }
      if(oldest<+from || res.hasMore===false){complete=true;break}
      if(!res.nextCursor){stopReason='missing cursor';break}
      if(seenCursors.has(res.nextCursor)){stopReason='repeated cursor';break}
      cursor=res.nextCursor;
      seenCursors.add(cursor);
    }
    const fromISO=from.toISOString().slice(0,10);
    const historyIssue=complete?{}:{historyIssue:{pages,oldest:Number.isFinite(oldest)?new Date(oldest).toISOString():null,stopReason}};
    return {...summarize(tasks.values()),concentration:concentration(tasks.values(),since),outcomes:deadlineOutcomes(tasks.values(),now),complete,from:fromISO,...historyIssue};
  };
  const open=async chainId=>{
    const all=[], seenCursors=new Set();
    const openPageLimit=24;
    let cursor;
    const incomplete=(reason,pages)=>Error(
      `Open-task pagination incomplete for ${chainId}: ${reason} after ${pages} pages; preserve the last deployed snapshot`);
    for(let pageNumber=1;pageNumber<=openPageLimit;pageNumber++){
      const page=await get('tasks',{chainId,sort:'newest',status:'open',limit:100,...(cursor?{cursor}:{})});
      if(!Array.isArray(page.tasks))throw incomplete('invalid task list',pageNumber);
      all.push(...page.tasks);
      if(page.hasMore===false)return bountySignal(all,chainId);
      if(page.hasMore!==true)throw incomplete('missing pagination flag',pageNumber);
      if(typeof page.nextCursor!=='string'||!page.nextCursor.trim())throw incomplete('missing cursor',pageNumber);
      if(seenCursors.has(page.nextCursor))throw incomplete('repeated cursor',pageNumber);
      cursor=page.nextCursor;
      seenCursors.add(cursor);
    }
    throw incomplete('page limit reached',openPageLimit);
  };
  const [stats,series,breakdowns,heat,feed,coverage,signals]=await Promise.all([
    Promise.all(chains.map(chainId=>get('market/stats',{chainId}))),
    get('stats/platform-time-series',{chainId:4217,range:'90d',bucket:'day'}),
    get('stats/breakdowns',{chainId:4217}),
    get('stats/activity-heatmap',{chainId:4217}),
    get('stats/activity-feed',{chainId:4217,limit:25}),
    Promise.all(chains.map(scan)),
    Promise.all(chains.map(open))
  ]);
  return {asOf:new Date().toISOString(),sources:[...requested.values()].sort((a,b)=>a.endpoint.localeCompare(b.endpoint)||(a.chainId??0)-(b.chainId??0)),signals:Object.fromEntries(chains.map((id,i)=>[id,signals[i]])),series:series.map(x=>({...x,rewardVolume:toDollars(x.rewardVolume),paidVolume:toDollars(x.paidVolume)})),
    breakdowns,heat:{rows:heat.rowKeys,days:heat.colKeys,cells:heat.cells.map(({row,col,count})=>({row,col,count})),max:heat.maxCount},
    feed:feed.items.filter(x=>chains.includes(x.chainId)).map(({type,timestamp,taskId,taskTitle,chainId,amount})=>({type,timestamp,taskId,taskTitle,chainId,amount:amount==null?null:toDollars(amount)})),
    chains:Object.fromEntries(chains.map((id,i)=>[id,{stats:stats[i],...coverage[i]}]))};
}
