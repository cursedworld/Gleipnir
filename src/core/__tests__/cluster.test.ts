import {expect,it,vi} from "vitest";
import {assignment,chooseNode,remoteTask,trusted,type ClusterNode,type ClusterRuntime} from "../cluster";
import {TaskQueue,type TaskRow} from "../background";
import type {HostBridge} from "../bridge";
import {appendUsage,summarizeUsage} from "../tokenStats";
import {runAgent} from "../agent";
import {LlmClient} from "../llm";
import {projectKey} from "../routing";

const root="/work",key=projectKey(root);
const node=(id:string):ClusterNode=>({id,name:"Mini-"+id,model:"model-"+id,address:"127.0.0.1:9842",
  slots:1,context:8192,seconds:60,tokens:512,paused:false,
  projects:{[key]:{roles:["analysis","patch","review"],names:["Agent-"+id],files:[]}}});
const a=node("a"),b=node("b");
const row=(n=a):TaskRow=>({turn:"turn",id:"t1",title:"Test",role:"analysis",remote:assignment(n),
  state:"running",dependencies:[],limit:{tokens:1024,steps:5,context:8192,ms:120000}});
const bridge={insideWorkspace:async()=>true,fsStat:async()=>({size:8,is_file:true}),
  fsReadText:async()=>({content:"const a=1;"})} as unknown as HostBridge;
const completed=(text="ok")=>({state:"complete",result:{text,usage:{prompt_tokens:10,completion_tokens:4}}});
function fixture(n=a){
  const call=vi.fn(async(_q:Record<string,unknown>):Promise<unknown>=>completed());
  const runtime:ClusterRuntime={nodes:[n],authorize:()=>true,approve:async()=>true,record:vi.fn(),call:call as ClusterRuntime["call"]};
  const control=new AbortController(),propose=vi.fn();
  const execute=(job=row(n),prompt="read")=>remoteTask(runtime,bridge,root,job,prompt,control.signal,propose,()=>{});
  return {call,runtime,control,execute,propose};
}

it("defaults to local and enforces per-project trust and unique manual routing",()=>{
  const settings={enabled:true,nodes:[a,b]};
  expect(trusted(undefined,root)).toEqual([]);
  expect(trusted({...settings,enabled:false},root)).toEqual([]);
  expect(trusted(settings,"/Work")).toEqual([]);
  expect(trusted({enabled:true,nodes:[{...a,paused:true}]},root)).toEqual([]);
  expect(chooseNode([a,b],root,"analysis","Agent-b")).toBe(b);
  expect(()=>chooseNode([a,b],root,"analysis")).toThrow(/ambiguous/);
  expect(chooseNode([a],root,"search")).toBeUndefined();
});

it("admits eight distinct workers and a local job concurrently",async()=>{
  const live=new Set<string>();
  const q=new TaskQueue("turn",async r=>{live.add(r.id);return "ok"},()=>{},undefined,1000,2,
    (_,name)=>name?assignment(node(name)):undefined,()=>1,18);
  for(let i=0;i<8;i++)q.start("search","find",[],"",String(i));
  q.start("search","local");
  await Promise.resolve();
  expect(live.size).toBe(9);
  expect((await q.results()).every(x=>x.state==="complete")).toBe(true);
});

it("respects per-node slots and ignores a late attempt after reassignment",async()=>{
  let unblock!:(s:string)=>void;
  const stale=new Promise<string>(resolve=>{unblock=resolve});
  const started:string[]=[];
  const q=new TaskQueue("turn",async r=>{
    started.push(r.remote!.name);
    return r.remote!.attempt===1&&r.id==="t1"?stale:"new";
  },()=>{},undefined,5000,2,()=>assignment(a));
  q.start("analysis","first");q.start("analysis","second");await Promise.resolve();
  expect(started).toEqual(["Mini-a"]);
  q.move("t1",assignment(b));unblock("stale");
  expect((await q.results()).map(r=>r.report)).toEqual(["new","new"]);
  expect(started).toEqual(["Mini-a","Mini-b","Mini-a"]);
});

it("blocks secrets, revoked access, overflow and declined transfers before sending",async()=>{
  const {runtime,call,execute}=fixture();
  await expect(execute(row(),"api_key=private")).rejects.toThrow(/secret/);
  await expect(execute(row(),"A".repeat(18000))).rejects.toThrow(/context/);
  runtime.approve=async()=>false;
  await expect(execute()).rejects.toThrow(/declined/);
  runtime.approve=async()=>{runtime.authorize=()=>false;return true};
  await expect(execute()).rejects.toThrow(/withdrawn/);
  expect(call).not.toHaveBeenCalled();
});

it("recovers lost acknowledgement with status, no duplicate request or usage",async()=>{
  const {runtime,call,execute}=fixture();
  call.mockRejectedValueOnce(Error("lost"));
  const j=row();expect(await execute(j)).toBe("ok");
  expect(call.mock.calls.map(([c])=>c.op)).toEqual(["submit","status"]);
  expect(call.mock.calls[1][0].id).toBe(j.remote?.id);
  expect(runtime.record).toHaveBeenCalledOnce();
  const response=vi.mocked(runtime.record).mock.calls[0][1];
  const rows=appendUsage([],"remote",response,new Date(),{worker:{node:a.name,key:"w",name:"one"}});
  expect(appendUsage(rows,"remote",response,new Date(),{worker:{node:a.name,key:"w",name:"one"}})).toBe(rows);
  const stats=summarizeUsage([{id:"test",createdAt:0,updatedAt:1,rows}]);
  expect(stats.clusterTokens).toBe(14);
  expect(stats.byNode.get(a.name)).toBe(14);
  expect(stats.total).toBe(14);
});

it("cannot apply a patch returned after cancellation",async()=>{
  const {runtime,call,control,execute,propose}=fixture();
  call.mockImplementationOnce(async()=>{control.abort();return completed("stale")});
  await expect(execute()).rejects.toThrow();
  expect(propose).not.toHaveBeenCalled();
  expect(runtime.record).not.toHaveBeenCalled();
  expect(call).toHaveBeenCalledWith(expect.objectContaining({op:"cancel"}));
});

it("limits patches to the selected file and produces a proposal, never a write",async()=>{
  const n=node("c");n.projects[key].files=["src/main.ts"];
  const {call,execute,propose}=fixture(n);
  const answer=(path:string)=>completed(JSON.stringify({path,target:"a=1",replacement:"a=2"}));
  call.mockResolvedValueOnce(answer("../outside")).mockResolvedValueOnce(answer("src/main.ts"));
  await expect(execute({...row(n),role:"patch"})).rejects.toThrow(/Unapproved/);
  await execute({...row(n),role:"patch"});
  expect(propose).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({path:"/work/src/main.ts",content:"const a=2;"}));
  n.projects[key].files=[".env"];
  await expect(execute()).rejects.toThrow(/private/);
});

it.each([false,true])("routes the real agent queue without sharing chat or tool schemas, auto %s",async automatic=>{
  const n=node("a");
  const {runtime,call}=fixture(n);
  runtime.automatic=automatic;
  n.projects[key].profiles=[{role:"analysis",model:"specialist",quality:5,extraMiB:512,context:4096}];
  const info={models:[n.model,"specialist"],free:8192,reserve:2048,slots:1,context:4096,active:0} as import("../cluster").Info;
  runtime.health=()=>({info});
  runtime.inspect=async()=>info;
  const mock=vi.fn(async()=>{
    const delta=mock.mock.calls.length===1?{tool_calls:[{index:0,id:"x",type:"function",function:{
      name:"background_task",arguments:JSON.stringify({Action:"start",Role:"analysis",Prompt:"only task"})}}]}:{content:"done"};
    return new Response("data: "+JSON.stringify({choices:[{delta,finish_reason:"stop"}]})+"\n\ndata: [DONE]\n\n");
  });
  const llm=new LlmClient({fetch:mock} as unknown as HostBridge);
  let rows:TaskRow[]=[];
  await runAgent({cluster:runtime,bridge,llm,turnId:"t",messages:[{role:"user",content:"do not share this"}],
    mode:"auto",model:"main",baseUrl:"http://invalid",workspacePath:root,artifactsDir:"/temp",conversationId:"id",
    intelligence:"off",maxSteps:5,onTasks:tasks=>{rows=tasks}});
  expect(rows[0]).toMatchObject({state:"complete",remote:{name:"Mini-a",model:automatic?"specialist":"model-a"}});
  expect(call).toHaveBeenCalledOnce();
  expect(JSON.stringify(call.mock.calls)).not.toMatch(/do not share this|run_command|read_file/);
});

it("waits for reconnection without resubmitting or counting the report twice",async()=>{
  vi.useFakeTimers();
  try{
    const {runtime,call,execute}=fixture();
    call.mockResolvedValueOnce({state:"running"});
    for(let i=0;i<4;i++)call.mockRejectedValueOnce(Error("disconnect"));
    const result=execute();
    await vi.waitFor(()=>expect(call).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(30000);
    expect(await result).toBe("ok");
    expect(call.mock.calls.filter(([c])=>c.op==="submit")).toHaveLength(1);
    expect(runtime.record).toHaveBeenCalledOnce();
  }finally{vi.useRealTimers()}
});
it("only forwards dependency changes to reviewers with matching file permissions",async()=>{
  const n=node("review");
  const {runtime,control,call,propose}=fixture(n);
  const request=()=>remoteTask(runtime,bridge,root,{...row(n),role:"review"},"review",control.signal,propose,()=>{},
    [{path:"/work/a.ts",original:"const a=1;",content:"const a=2;"}]);
  await expect(request()).rejects.toThrow(/approved/);
  expect(call).not.toHaveBeenCalled();
  n.projects[key].files=["a.ts"];
  await request();
  expect(JSON.stringify(call.mock.calls)).toContain("const a=2;");
});

it("sends only selected lines and rejects a patch outside them",async()=>{
  const n=node("range");n.projects[key].files=["a.ts#L2-L2"];
  const {call,runtime,control,propose}=fixture(n);
  call.mockResolvedValueOnce(completed(JSON.stringify({path:"a.ts",target:"hidden",replacement:"x"})));
  const source={...bridge,fsReadText:async()=>({content:"hidden\nvisible\npassword=demo",has_bom:false,total_lines:3})};
  await expect(remoteTask(runtime,source,root,{...row(n),role:"patch"},"fix",control.signal,propose,()=>{})).rejects.toThrow(/Unapproved/);
  expect(JSON.stringify(call.mock.calls)).toContain("visible");
  expect(JSON.stringify(call.mock.calls)).not.toMatch(/hidden|password/);
  expect(propose).not.toHaveBeenCalled();
});

it("handles CRLF line ranges accurately and blocks mixed-CR escapes",async()=>{
  const n=node("crlf");n.projects[key].files=["win.ts#L2-L2"];
  const {call,runtime,control,propose}=fixture(n);
  const crlfSource={...bridge,fsReadText:async()=>({content:"line1\r\nline2\r\nline3\r\n",has_bom:false,total_lines:3})};
  call.mockResolvedValueOnce(completed(JSON.stringify({path:"win.ts",target:"line2",replacement:"LINE2"})));
  await remoteTask(runtime,crlfSource,root,{...row(n),role:"patch"},"fix",control.signal,propose,()=>{});
  expect(propose).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    path:"/work/win.ts",content:"line1\r\nLINE2\r\nline3\r\n",
  }));

  const mixedSource={...bridge,fsReadText:async()=>({content:"a\r\nfoo\r\nfoo\rbar",has_bom:false,total_lines:3})};
  const f2=fixture(n);
  f2.call.mockResolvedValueOnce(completed(JSON.stringify({path:"win.ts",target:"foo\r",replacement:"X"})));
  await expect(remoteTask(f2.runtime,mixedSource,root,{...row(n),role:"patch"},"fix",f2.control.signal,f2.propose,()=>{})).rejects.toThrow(/Unapproved/);
  expect(f2.propose).not.toHaveBeenCalled();
});

it("fails cleanly on invalid worker text, fast-fails deterministic submit errors, and supports dynamic resolveNode",async()=>{
  const bad=fixture();
  bad.call.mockResolvedValueOnce({state:"complete",result:{text:{not:"string"},usage:{prompt_tokens:1,completion_tokens:1}}});
  await expect(bad.execute()).rejects.toThrow(/Invalid worker response/);

  const det=fixture();
  det.call.mockRejectedValueOnce(Error("Cluster helper missing"));
  await expect(det.execute()).rejects.toThrow(/Cluster helper missing/);
  expect(det.call).toHaveBeenCalledTimes(1);

  const dynamicNode=node("dyn");
  const dyn=fixture(a);
  dyn.runtime.resolveNode=id=>id==="dyn"?dynamicNode:undefined;
  await expect(dyn.execute(row(dynamicNode))).resolves.toBe("ok");

  vi.useFakeTimers();
  try{
    const off=fixture();
    off.call.mockRejectedValue(Error("ECONNREFUSED"));
    const p=off.execute();
    const assertion=expect(p).rejects.toThrow(/ECONNREFUSED/);
    await vi.waitFor(()=>expect(off.call).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(20000);
    await assertion;
    expect(off.call.mock.calls.length).toBeLessThanOrEqual(5);
  }finally{vi.useRealTimers()}
});

it("does not use stale assignments after a node was removed or its model changed",async()=>{
  const {runtime,call,execute}=fixture();
  runtime.resolveNode=()=>undefined;
  await expect(execute()).rejects.toThrow(/Unknown worker/);
  runtime.resolveNode=()=>({...a,model:"different"});
  await expect(execute()).rejects.toThrow(/assignment changed/);
  expect(call).not.toHaveBeenCalled();
});

it("blocks a review when an applied deletion or duplicate could be outside the approved range",async()=>{
  const n=node("review");
  const {runtime,control,call,propose}=fixture(n);
  n.projects[key].files=["a.ts#L1-L1"];
  const source={...bridge,fsReadText:async()=>({content:"public\r\npublic"})} as unknown as HostBridge;
  for(const after of ["","public"]){
    const change={path:"/work/a.ts",original:after?"public\r\nhidden":"public\r\npublichidden",content:"public\r\npublic",before:"hidden",after};
    await expect(remoteTask(runtime,source,root,{...row(n),role:"review"},"review",control.signal,propose,()=>{},[change]))
      .rejects.toThrow(/approved/);
  }
  expect(call).not.toHaveBeenCalled();
});

it("blocks a missing API and enforces advertised limits before approving a transfer",async()=>{
  const {runtime,call,execute}=fixture();
  const info={models:[a.model],slots:1,context:1024,apiError:"Backend HTTP 503"} as import("../cluster").Info;
  runtime.inspect=async()=>info;
  await expect(execute()).rejects.toThrow(/503/);
  info.apiError=undefined;
  info.models=["other"];
  await expect(execute()).rejects.toThrow(/unavailable/);
  info.models=[a.model];
  await expect(execute(row(),"x".repeat(1200))).rejects.toThrow(/context/);
  expect(call).not.toHaveBeenCalled();
  const job=row();
  job.remote!.slots=8;
  expect(await execute(job)).toBe("ok");
  expect(job.remote!.slots).toBe(1);
});
it("accepts an in-time worker result delivered after the last polling interval",async()=>{
  vi.useFakeTimers();
  try{
    const {call,execute}=fixture({...a,seconds:1});
    call.mockResolvedValueOnce({state:"running"}).mockResolvedValueOnce({state:"running"});
    const job=execute();
    await vi.waitFor(()=>expect(call).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(2100);
    expect(await job).toBe("ok");
    expect(call.mock.calls.map(([q])=>q.op)).toEqual(["submit","status","status"]);
  }finally{vi.useRealTimers()}
});
it("waits after explicit busy rejection with the same id and a reduced budget",async()=>{
  vi.useFakeTimers();
  try{
    const {call,execute}=fixture();
    call.mockRejectedValueOnce(Error("Busy"));
    const job=execute();
    await vi.waitFor(()=>expect(call).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(1500);
    expect(await job).toBe("ok");
    expect(call.mock.calls.map(([q])=>q.op)).toEqual(["submit","submit"]);
    expect(call.mock.calls[0][0].id).toBe(call.mock.calls[1][0].id);
    expect((call.mock.calls[1][0].input as {ms:number}).ms).toBeLessThan(60000);
  }finally{vi.useRealTimers()}
});

it("balances shared roles while preserving exclusive named destinations",()=>{
  expect(chooseNode([a,b],root,"analysis",undefined,n=>({pending:n===a?2:0}))).toBe(b);
  expect(chooseNode([a,b],root,"analysis","Agent-a",()=>({pending:2,unavailable:true}))).toBe(a);
  expect(chooseNode([a,b],root,"analysis",undefined,n=>({pending:0,unavailable:n===a}))).toBe(b);
  expect(()=>chooseNode([a,b],root,"analysis",undefined,()=>({pending:0,unavailable:true}))).toThrow(/available/);
});

it("blocks moving a task to a trusted machine without its role",async()=>{
  const n=node("x");
  const {execute,call}=fixture(n);
  await expect(execute({...row(n),role:"search"})).rejects.toThrow(/role/);
  expect(call).not.toHaveBeenCalled();
});

it("previews the selected model and rechecks it when consent is slow",async()=>{
  vi.useFakeTimers();
  try{
    const n=node("model");
    n.projects[key].profiles=[{role:"analysis",model:"fast",context:4096,quality:4,extraMiB:1024}];
    const {execute,runtime,call}=fixture(n);
    runtime.automatic=true;
    const j=row(n);
    j.remote={...j.remote!,model:"fast",automatic:true};
    let free=4096;
    runtime.inspect=async()=>({models:["fast"],context:4096,slots:1,free,reserve:1024} as import("../cluster").Info);
    runtime.approve=async selected=>{
      expect(selected.model).toBe("fast");
      free=1200;
      vi.setSystemTime(Date.now()+12000);
      return true;
    };
    await expect(execute(j)).rejects.toThrow(/changed/);
    expect(call).not.toHaveBeenCalled();
    free=4096;runtime.approve=async()=>true;
    await execute(j);
    expect(call.mock.calls[0][0].input).toMatchObject({model:"fast",extraMiB:1024,role:"analysis"});
  }finally{vi.useRealTimers()}
});

it("does not silently reroute paused named pins and rejects NaN RAM metrics",async()=>{
  const pausedA={...a,paused:true};
  expect(()=>chooseNode([pausedA,b],root,"analysis","Agent-a")).toThrow(/paused or unavailable/);

  const {execute,runtime,call}=fixture(a);
  runtime.inspect=async()=>({models:[a.model],context:8192,slots:1,free:Number.NaN,reserve:1024} as import("../cluster").Info);
  await expect(execute()).rejects.toThrow(/RAM unknown/);
  expect(call).not.toHaveBeenCalled();
});
