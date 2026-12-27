import {it,expect,vi} from "vitest";
import {LlmClient,type LlmCallOptions,type LlmResponse} from "../llm";
import {TaskQueue,queueTools,interruptTasks,type TaskRow} from "../background";
import {SlotGuard} from "../resourceGuard";
import {RequestPool} from "../scheduler";
import {basaltConfig,ADA_BINARY} from "../basalt";
import {type HostBridge} from "../bridge";
import type {ToolContext} from "../tools/types";
import {runAgent} from "../agent";
import {recordUsage,summarizeUsage,buckets} from "../tokenStats";
import {createEmptyConversation} from "../conversations";

const tick=()=>new Promise(resolve=>setTimeout(resolve,0));
const never=()=>new Promise<string>(()=>{});
const opts:LlmCallOptions={baseUrl:"http://invalid",model:"fake",messages:[],maxTokens:100};
function stream(content:string,calls?:unknown[]){
  const delta={content,tool_calls:calls};
  return new Response("data: "+JSON.stringify({choices:[{delta,finish_reason:"stop"}],usage:{prompt_tokens:50,completion_tokens:15}})+"\n\ndata: [DONE]\n\n");
}
it("waits for a queued worker and delivers its report on the repeated status",async()=>{
  let unlock!: (s:string)=>void;
  const parent = new Promise<string>(resolve=>{unlock=resolve;});
  const q = new TaskQueue("test",async row => row.id === "t1" ? parent : "verified",()=>{});
  try {
    const first = q.start("search","first");
    const second = q.start("analysis","second",[first]);
    const tool=queueTools(q)[0];
    const status=()=>tool.execute({Action:"status",Id:second},{} as ToolContext);
    expect(await status()).toMatchObject({pendingPoll:true,text:expect.stringContaining("queued")});
    const next=status();
    await tick();
    unlock("ready");
    expect(await next).toMatchObject({pendingPoll:false,text:expect.stringContaining("verified")});
    expect((await q.results(undefined,true,true)).map(r=>r.id)).toEqual([first]);
  } finally { q.close(); }
});

it("coalesces repeated worker checks until one finishes, without consuming the other report",async()=>{
  const q = new TaskQueue("test",never,()=>{});
  const tool = queueTools(q)[0];
  const status = (Id?:string) => tool.execute({Action:"status",Id},{} as ToolContext);
  try {
    const first = q.start("search","first");
    const second = q.start("analysis","second");
    expect(await status()).toMatchObject({pendingPoll:true});
    const resumed = vi.fn();
    const next = status().then(result=>{resumed();return result;});
    await tick();
    expect(resumed).not.toHaveBeenCalled();
    q.cancel(first);
    expect(await next).toMatchObject({pendingPoll:true,text:expect.stringContaining("cancelled")});
    expect(await status(second)).toMatchObject({pendingPoll:true});
    const last=status(second);
    await tick();
    q.close();
    expect(await last).toMatchObject({pendingPoll:false,text:expect.stringContaining("Turn ended")});
    expect(q.outstanding).toBe(false);
  } finally { q.close(); }
});

it("runs only two simultaneous SSE requests, aborts a stalled stream and admits a third",async()=>{
  let n=0;
  const drains:Array<()=>void>=[];
  const llm=new LlmClient({fetch:async()=>{
    n++;
    return new Response(new ReadableStream({start(c){
      drains.push(()=>{c.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));c.close();});
    }}));
  }} as unknown as HostBridge);
  llm.slots=()=>2;
  const cancel=new AbortController();
  const first=llm.chatCompletion({...opts,signal:cancel.signal});
  const second=llm.chatCompletion(opts),third=llm.chatCompletion(opts);
  await tick();expect(n).toBe(2);
  cancel.abort();
  await expect(first).rejects.toThrow();
  await tick();expect(n).toBe(3);
  drains[1]();drains[2]();
  await Promise.allSettled([second,third]);
});
it("respects a shared KV budget even with two available slots",async()=>{
  const pool=new RequestPool(()=>2,()=>100);
  let unlock!:()=>void;
  let active=0;
  const a=pool.run(70,undefined,async()=>{active++;await new Promise<void>(r=>unlock=r);active--;});
  const b=pool.run(40,undefined,async()=>{expect(active).toBe(0);});
  await tick();expect(active).toBe(1);
  unlock();await Promise.all([a,b]);
});
it.each([1,2])("joins mandatory reports on %i slot(s), with no nested jobs or child writes",async slots=>{
  let main=0,child=0;
  const phases: string[] = [];
  let snapshots: TaskRow[] = [];
  let tools:string[]=[];
  const bridge={fetch:async(_url:string,init:RequestInit)=>{
    const body=JSON.parse(String(init.body));
    if(body.messages[0].content.includes("Subagent Role:")){
      child++;
      tools=body.tools.map((t:any)=>t.function.name);
      return stream("Evidence: src/example.ts:4");
    }
    main++;
    if(main===1)return stream("",[{id:"call1",type:"function",index:0,function:{
      name:"background_task",arguments:JSON.stringify({Action:"start",Role:"search",Name:"Вега",Title:"References",Prompt:"check references"})
    }}]);
    return stream(JSON.stringify(body.messages).includes("src/example.ts:4")?"verified":"premature");
  }} as unknown as HostBridge;
  const llm=new LlmClient(bridge);
  llm.slots=()=>slots;
  const result=await runAgent({bridge,llm,baseUrl:opts.baseUrl,model:"fake",workspacePath:"C:/fixture",
    onTasks: rows => { snapshots = rows; },
    turnId: "test-turn", onWorkerProgress: (key, progress) => phases.push(key + ":" + progress.phase),
    artifactsDir:"C:/temp",conversationId:"test",mode:"auto",intelligence:"off",maxSteps:5,messages:[{role:"user",content:"Inspect"}]});
  expect(child).toBe(1);
  expect(snapshots[0]).toMatchObject({ id: "t1", role: "search", name: "Вега", title: "References", state: "complete" });
  expect(phases.slice(0, 3)).toEqual(["test-turn/t1:waiting", "test-turn/t1:request", "test-turn/t1:receiving"]);
  expect(tools).toContain("read_file");
  for(const tool of ["write_file","run_command","background_task","invoke_subagent","apply_proposal"])expect(tools).not.toContain(tool);
  expect(result.finalText).toBe("verified");
  expect(JSON.stringify(result.messages)).not.toContain("premature");
});
it("preserves submission order, blocks dependants, times out stalled tasks and caps the queue",async()=>{
  const q=new TaskQueue("turn",async(_,prompt)=>prompt==="hang"?never():prompt,()=>{},undefined,35);
  expect(()=>q.start("search","cycle",["t1"])).toThrow();
  const first=q.start("analysis","hang");
  q.start("review","dependent",[first]);
  for(let i=0;i<4;i++)q.start("search","ok");
  expect(()=>q.start("analysis","extra")).toThrow();
  expect((await q.results()).map(r=>r.state)).toEqual(["failed","blocked","complete","complete","complete","complete"]);
  q.close();
});
it("recovers completed reports, marks in-flight jobs interrupted and drops late replies",async()=>{
  const stop=new AbortController();
  let rows:TaskRow[]=[];
  let finish!:(text:string)=>void;
  const q=new TaskQueue("x",async(_,p)=>p==="a"?"finding":new Promise(r=>finish=r),r=>rows=r,stop.signal);
  const a=q.start("search","a");
  q.start("review","b");
  await q.results(a);
  expect(interruptTasks(rows).map(r=>r.state)).toEqual(["complete","interrupted"]);
  expect(interruptTasks(rows)[0].report).toBe("finding");
  stop.abort();finish("late");await tick();
  expect(rows[1].state).toBe("cancelled");
  expect(rows[1].report).not.toBe("late");
});
it("checks approval, mutation and competing versions before applying patch only once",async()=>{
  let disk="before",allow=false;
  const write=vi.fn(async (_:string,v:string)=>{disk=v;});
  const ctx={mode:"auto",requestApproval:async()=>allow?"allow":"deny",bridge:{
    insideWorkspace:async()=>true,fsReadText:async()=>({content:disk}),fsWriteText:write,
  }} as unknown as ToolContext;
  const q=new TaskQueue("turn",async(_,text,_signal,propose)=>{
    propose({path:"a",content:text,original:"before"});return "proposal";
  },()=>{});
  const a=q.start("patch","one"),b=q.start("patch","two");
  await q.results();
  await expect(q.apply(a,ctx)).rejects.toThrow("denied");
  allow=true;disk="external";
  await expect(q.apply(a,ctx)).rejects.toThrow("conflict");
  expect(disk).toBe("external");
  disk="before";
  await q.apply(a,ctx);
  await expect(q.apply(a,ctx)).rejects.toThrow();
  await expect(q.apply(b,ctx)).rejects.toThrow("conflict");
  expect(write).toHaveBeenCalledTimes(1);
  expect(disk).toBe("one");
  q.close();
});
it("keeps one slot by default and gates the second on fresh telemetry",()=>{
  const limits={baseUrl:"http://127.0.0.1:8090/v1",scriptPath:"E:/bin/"+ADA_BINARY,scriptArgs:[],
    basaltModelPath:"E:/example.basalt",customVramReserveMib:768,ecoMode:false};
  const memory={ramFree:24000,ramTotal:32000,vramFree:11500,vramTotal:12288};
  expect(basaltConfig(limits,memory,"test",false).models[0]["max-running"]).toBeUndefined();
  expect(basaltConfig({...limits,slotMode:"auto"},memory,"test",false).models[0]["max-running"]).toBe(2);
  expect(basaltConfig({...limits,slotMode:"two"},memory,"test",true).models[0]["max-running"]).toBeUndefined();
  const guard=new SlotGuard();
  for(let i=0;i<3;i++)guard.sample(memory,limits,true,100+i);
  expect(guard.slots(103)).toBe(2);
  expect(guard.slots(20000)).toBe(1);
  guard.sample({...memory,vramFree:null},limits,true,105);
  expect(guard.slots(105)).toBe(1);
  guard.sample(memory,limits,true,106);
  expect(guard.slots(106)).toBe(1);
});
it("counts legacy output once and does not double count cached input",()=>{
  const chat=createEmptyConversation("C:/example");
  const now=new Date(2026,11,17,23,50);
  chat.uiItems.push({id:"m",kind:"assistant",content:"test",createdAt:+now,
    metrics:{completionTokens:11,decodeTps:1,ttftMs:0}});
  const response={usage:{promptTokens:100,completionTokens:5,estimated:false},metrics:{cachedTokens:80}} as LlmResponse;
  chat.usageDays=recordUsage(chat,"local",response,now);
  chat.usageDays=recordUsage(chat,"local",response,new Date(+now+86400000));
  const sessions=[{...chat,rows:buckets(chat)}];
  expect(summarizeUsage(sessions)).toMatchObject({total:221,input:200,read:160,partial:true,chats:1});
  expect(summarizeUsage(sessions,"2026-12-18").total).toBe(105);
});

it.each(["classic","isolated","denied","fallback"])("routes the %s patch through approval and one checkpoint", async scenario=>{
  const tree={id:"copy",name:"Editor",root:"C:/isolated",base:"abcdef",bytes:5,files:1,skipped:0,applied:false};
  const reads:string[]=[];
  const service:import("../worktrees").TreeService={
    create:async()=>{if(scenario==="fallback")throw Error("No Git");return tree;},
    list:async()=>[tree], paths:async()=>["a.ts"],remove:async()=>{},
    stage:async(id,path,p)=>{
      changes.push([id,path,p.original,p.content].join("|"));
      return {...tree,path};
    },
    preview:async()=>({start:1,end:1,diff:"+new",working:"",token:"revision",peers:[]}),
    apply:async(id,token)=>{changes.push(id+" "+token);return {...tree,applied:true};},
  };
  let main=0,child=0;
  const changes:string[]=[];
  const call=(name:string,args:object)=>stream("",[{index:0,id:"c"+main+child,type:"function",
    function:{name,arguments:JSON.stringify(args)}}]);
  const bridge={
    insideWorkspace:async()=>true,
    fsReadText:async(path:string)=>{reads.push(path);return {content:"old\r\n",has_bom:true,total_lines:1};},
    fsWriteText:async(_:string,text:string,_o:boolean,_a:boolean,_t:boolean,_s:unknown,expected:string)=>{
      changes.push("write "+JSON.stringify([text,expected]));
    },
    fetch:async(_url:string,init:RequestInit)=>{
      const body=JSON.parse(String(init.body));
      if(body.messages[0].content.includes("Subagent Role:")){
        child++;
        if(child===1)return call("read_file",{Path:"a.ts"});
        if(child===2)return call("propose_patch",{Path:"a.ts",Target:"old",Replacement:"new"});
        return stream("Replace old");
      }
      main++;
      if(main===1)return call("background_task",{Action:"start",Role:"patch",Prompt:"update a.ts"});
      if(main===2)return call("background_task",{Action:"wait"});
      if(main===3)return call("apply_proposal",{Id:"t1"});
      return stream("done");
    }
  } as unknown as HostBridge;
  await runAgent({bridge,llm:new LlmClient(bridge),baseUrl:opts.baseUrl,model:"fake",workspacePath:"C:/fixture",
    artifactsDir:"C:/temp",conversationId:"test",mode:"auto",intelligence:"off",maxSteps:6,
    beforeFirstMutation:async()=>{changes.push("checkpoint");},
    trees:scenario==="classic"?undefined:service,executionPolicy:"turbo",
    onApprovalRequest:async req=>{changes.push(req.kind);return scenario==="denied"?"deny":"allow";},
    messages:[{role:"user",content:"Patch"}]});
  if(scenario==="isolated" || scenario==="denied"){
    expect(reads.map(p=>p.replace(/\\/g,"/"))).toEqual(["C:/isolated/a.ts"]);
    expect(changes).toEqual(["copy|a.ts|\uFEFFold\r\n|\uFEFFnew\r\n","checkpoint","patch",
      ...(scenario==="isolated"?["copy revision"]:[])]);
    return;
  }
  expect(changes).toEqual(["checkpoint","patch","write "+JSON.stringify(["\uFEFFnew\r\n","\uFEFFold\r\n"])]);
});

it("keeps /stats out of the run lock, messages and history", async()=>{
  const {useAppStore}=await import("../../store/appStore");
  const before=useAppStore.getState();
  const listener=vi.fn();
  const unsubscribe=useAppStore.subscribe(listener);
  try{
    await before.sendMessage("  /stats ");
    expect(listener).not.toHaveBeenCalled();
    expect(useAppStore.getState()).toBe(before);
  }finally{unsubscribe();}
});

it("serializes local background workers on a 1-slot model and passes patch proposals to review", async () => {
  let active = 0, peak = 0;
  let receivedPatches: unknown[] = [];
  const q = new TaskQueue("turn", async (row, _prompt, _sig, propose, _notify, patches) => {
    active++; peak = Math.max(peak, active);
    await new Promise(r => setTimeout(r, 15));
    if (row.role === "patch") propose({ path: "/w/a.ts", original: "a", content: "b", before: "a", after: "b" });
    if (row.role === "review") receivedPatches = patches;
    active--;
    return "ok";
  }, () => {}, undefined, 5000, 5, undefined, () => 1);
  const p = q.start("patch", "edit a");
  q.start("search", "scan");
  q.start("review", "review edit", [p]);
  await q.results();
  expect(peak).toBe(1);
  expect(receivedPatches).toHaveLength(1);
  q.close();
});

it("blocks hidden and outside paths before worker tools run",async()=>{
  const {relativeFile}=await import("../worktrees");
  expect(relativeFile("/work/copy",".")).toBe("");
  expect(relativeFile("/work/copy","src/file")).toBe("src/file");
  for(const path of ["/work/other/a","../project/key","src/../.git/config","x/.env"])
    expect(()=>relativeFile("/work/copy",path)).toThrow();
});
