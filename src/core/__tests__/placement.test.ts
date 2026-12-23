import {expect,it,vi} from "vitest";
import {place,type Demand} from "../placement";
import {TaskQueue,type TaskRow} from "../background";
import {PlacementMiss,type ClusterNode,type Info,type Load} from "../cluster";
import {projectKey} from "../routing";
import {authorizedPeers,comparison,independent} from "../experiment";
import type {FleetHost} from "../fleet";

const root="/work",key=projectKey(root);
function node(id:string):ClusterNode{
  return {id,name:id,address:"127.0.0.1:19222",model:"standard",slots:2,context:8192,tokens:512,seconds:60,
    paused:false,projects:{[key]:{names:["pin-"+id],roles:["analysis","patch"],files:[]}}};
}
const demand:Demand={role:"analysis",prompt:"task"};
function live(options:Partial<Info>={},pending=0):Load{
  return {pending,info:{models:["standard","expert"],slots:2,context:4096,free:8192,reserve:2048,active:0,
    latencyMs:30,lastRate:10,rates:[{model:"standard",role:"analysis",rate:10}],...options} as Info};
}
it("chooses only authorized models and uses quality and per-role observations",()=>{
  const a=node("a");
  const info=live({rates:[{model:"expert",role:"review",rate:1},{model:"standard",role:"analysis",rate:10}]});
  const route=()=>place([a],root,demand,()=>info).remote;
  expect(route()?.model).toBe("standard");
  a.projects[key].profiles=[{model:"expert",role:"analysis",quality:5,context:4096,extraMiB:1024}];
  expect(route()?.model).toBe("expert");
  info.info!.rates!.push({model:"expert",role:"analysis",rate:1});
  expect(route()?.model).toBe("standard");
  info.info!.rates![2].rate=80;
  expect(route()?.model).toBe("expert");
  info.info!.free=2200;
  expect(route()?.model).toBe("standard");
  expect(place([a],"/unknown",demand,()=>info).remote).toBeUndefined();
  expect(place([a],root,{...demand,workspaceTools:true},()=>info).remote).toBeUndefined();
  expect(place([a],root,{...demand,role:"patch"},()=>info).wait).toBe(true);
});
it("preserves manual pins even on a slow or disconnected host, no silent reassignment",()=>{
  const a=node("a"),b=node("b");
  const pick=(name?:string,offline=false)=>place([a,b],root,{...demand,name},n=>n===a?
    {...live({latencyMs:3000},3),unavailable:offline}:live());
  expect(pick().remote?.node).toBe("b");
  expect(pick("pin-a").remote?.node).toBe("a");
  expect(pick("pin-a",true).wait).toBe(true);
  expect(pick(undefined,true).remote?.node).toBe("b");
  expect(place([a,b],root,demand,n=>live({latencyMs:n===a?8000:50})).remote?.node).toBe("b");
  expect(place([a],root,demand,()=>live({context:1024,free:1000}),"local").remote).toBeUndefined();
  expect(place([a],root,{...demand,prompt:"x".repeat(3000)},()=>live({context:1024})).wait).toBe(true);
});
it("does not let an unavailable assignment starve other tasks and restores its place",async()=>{
  vi.useFakeTimers();
  try{
    let online=false;
    const a=node("a"),b=node("b"),starts:string[]=[];
    const q=new TaskQueue("active",async row=>{starts.push(row.remote?.node??"local");return "done"},
      ()=>{},undefined,10000,2,undefined,()=>1,8,job=>place([a,b],root,job,n=>n===a&&!online?{pending:0,unavailable:true}:live()));
    q.start("analysis","one",[],"","pin-a");
    q.start("analysis","two");
    q.local(q.start("analysis","three",[],"","pin-a"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(starts).toEqual(["b","local"]);
    online=true;
    await vi.advanceTimersByTimeAsync(3000);
    expect(starts).toEqual(["b","local","a"]);
    expect((await q.results()).every(t=>t.state==="complete")).toBe(true);
    q.close();
    expect(vi.getTimerCount()).toBe(0);
  }finally{vi.useRealTimers()}
});
it("limits waiting, cancellation clears wakeups without invoking inference",async()=>{
  vi.useFakeTimers();
  try{
    const run=vi.fn(async()=>"unexpected");
    const a=node("a");
    const q=new TaskQueue("test",run,()=>{},undefined,10000,2,undefined,()=>1,6,
      job=>place([a],root,job,()=>({pending:0,unavailable:true})));
    q.start("analysis","wait");
    q.cancel(q.start("analysis","cancel"));
    await vi.advanceTimersByTimeAsync(90001);
    expect((await q.results()).map(j=>j.state)).toEqual(["failed","cancelled"]);
    expect(run).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  }finally{vi.useRealTimers()}
});
it("compares FIFO on a pinned node with adaptive scheduling under mixed load",async()=>{
  async function simulate(pinned:boolean){
    const a=node("slow"),b=node("fast");a.slots=b.slots=1;
    const busy=new Set<string>(),finished:string[]=[];
    let q:TaskQueue;
    q=new TaskQueue("turn",async (job:TaskRow)=>{
      const id=job.remote!.node;
      expect(busy.has(id)).toBe(false);busy.add(id);
      await new Promise(r=>setTimeout(r,id==="slow"?800:200));
      busy.delete(id);finished.push(job.id);return id;
    },()=>{},undefined,20000,3,undefined,()=>1,20,
      job=>place([a,b],root,job,n=>live({slots:1,rates:[{role:"analysis",model:"standard",rate:n===a?10:40}]},q.pendingOn(n.id))));
    const then=Date.now();
    for(let i=0;i<12;i++)q.start("analysis","work",[],"",pinned?"pin-slow":undefined);
    await vi.runAllTimersAsync();
    const results=await q.results();
    expect(finished).toHaveLength(12);
    expect(results.every(j=>j.state==="complete")).toBe(true);
    q.close();
    return Date.now()-then;
  }
  vi.useFakeTimers();
  try{
    expect(await simulate(true)).toBe(9600);
    expect(await simulate(false)).toBe(2000);
  }finally{vi.useRealTimers()}
});
it("binds RPC grants to a saved project, SSH record and paired Worker",()=>{
  const h={id:"h",key:"pinned",local:19222} as FleetHost;
  const n=node("a"),settings={enabled:true,nodes:[n]};
  expect(authorizedPeers([h],settings,settings,root)).toHaveLength(0);
  n.projects[key].rpcHost=h.id;
  expect(authorizedPeers([h],settings,settings,root)).toHaveLength(1);
  for(const peer of [{...h,id:"new"},{...h,reverse:true},{...h,compute:true}])
    expect(authorizedPeers([peer],settings,settings,root)).toHaveLength(0);
  expect(authorizedPeers([h],settings,settings,"/other")).toHaveLength(0);
  expect(comparison({installed:true,freeMiB:0,localMiB:0,peerMiB:0,layers:32,remote:16,weightsMiB:8192},1000,2))
    .toMatchObject({transferSeconds:69,independentTransferSeconds:275});
});

it("finds a larger context after file selection, never reroutes a lost acknowledgement",async()=>{
  vi.useFakeTimers();
  try{
    const a=node("a");
    a.projects[key].profiles=[{role:"analysis",model:"expert",quality:5,context:1024,extraMiB:0}];
    const seen:string[]=[];
    const q=new TaskQueue("turn",async row=>{
      seen.push(row.remote!.model);
      if(seen.length===1)throw new PlacementMiss("context",3000);
      throw Error("lost acknowledgement");
    },()=>{},undefined,10000,2,undefined,()=>1,6,job=>place([a],root,job,()=>live()));
    q.start("analysis","task");
    await vi.advanceTimersByTimeAsync(95000);
    expect(seen).toEqual(["expert","standard"]);
    expect((await q.results())[0].state).toBe("failed");
    q.close();
  }finally{vi.useRealTimers()}
});

it("compares independent answers only after individual approvals and excludes every project file",async()=>{
  const a=node("a"),b=node("b");
  a.projects[key].files=["secret.txt"];
  const approve=vi.fn(async(n:ClusterNode)=>n===a||n.id==="a");
  const queries:Record<string,unknown>[]=[];
  const result=await independent({} as import("../bridge").HostBridge,root,[a,b],"compare",new AbortController().signal,
    {approve,authorize:()=>true,call:async<T>(q:Record<string,unknown>)=>{
      queries.push(q);return {state:"complete",result:{text:"mock"}} as T;
    }});
  expect(approve).toHaveBeenCalledTimes(2);
  expect(queries).toHaveLength(1);
  expect(queries[0].node).toBe("a");
  expect(JSON.stringify(queries)).not.toContain("secret.txt");
  expect(result[0].answer).toBe("mock");
  expect(result[1].answer).toMatch(/declined/);
});

it("sanitizes invalid node numeric fields and defers 90s wait timeout until dependencies complete",async()=>{
  const broken={...node("bad"),slots:0,tokens:Number.NaN,context:Number.NaN};
  const healthy=node("ok");
  const picked=place([broken,healthy],root,demand,n=>live({},n===broken?Number.NaN:0));
  expect(picked.remote).toBeDefined();
  expect(Number.isFinite(picked.remote!.slots)).toBe(true);
  expect(picked.remote!.slots).toBeGreaterThanOrEqual(1);

  vi.useFakeTimers();
  try{
    let releaseParent!:()=>void;
    let peerReady=false;
    const ran:string[]=[];
    const a=node("a");
    const q=new TaskQueue("dep-wait",async row=>{
      ran.push(row.id);
      if(row.id==="t1")await new Promise<void>(r=>{releaseParent=r});
      return "ok";
    },()=>{},undefined,150000,2,undefined,()=>1,6,
      job=>job.name==="pin-a"?place([a],root,job,()=>peerReady?live():{pending:0,unavailable:true}):{reason:"Local"});
    const t1=q.start("search","parent",[],"parent",undefined,true);
    const t2=q.start("analysis","child",[t1],"child","pin-a");
    await vi.advanceTimersByTimeAsync(100000);
    // Parent ran 100s; dependent t2 must NOT have timed out at 90s before parent finished.
    peerReady=true;
    releaseParent();
    await vi.advanceTimersByTimeAsync(5000);
    const rows=await q.results();
    expect(rows.find(r=>r.id===t2)?.state).toBe("complete");
    expect(ran).toEqual([t1,t2]);
    q.close();
  }finally{vi.useRealTimers()}
});
