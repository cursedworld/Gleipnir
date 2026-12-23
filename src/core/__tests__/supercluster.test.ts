import {expect,it,vi} from "vitest";
import {consumeJobs,ShellInbox,reconcileJobs,type ShellJob} from "../shellInbox";
import type {HostBridge} from "../bridge";
import {validateHost,parallel,type FleetHost} from "../fleet";

vi.mock("@tauri-apps/api/core",()=>({invoke:vi.fn()}));

function fixture(){
  let emit!:(e:{task_id:string;code:number})=>void;
  const done=new Set<string>(),abort=new AbortController();
  const bridge={
    onShellExit:async(cb:typeof emit)=>{emit=cb;return ()=>{}},
    shellStatus:async(id:string)=>({task_id:id,running:!done.has(id),exit_code:0,output:"OK "+id}),
  } as HostBridge;
  let saved:ShellJob[]=[];
  const inbox=new ShellInbox(bridge,"chat","turn",[],rows=>saved=rows,abort.signal);
  return {inbox,abort,saved:()=>saved,finish:(id:string)=>{done.add(id);emit({task_id:id,code:0})}};
}
it("coalesces concurrent and duplicate exits, ignores server and interactive waits",async()=>{
  const {inbox,finish}=fixture();
  await inbox.register("serve","npm run dev",1,undefined,false);
  await inbox.register("input","ask",2,"input",false);
  for(const id of ["a","b"])await inbox.register(id,"build",3,undefined,false);
  const results=inbox.settle();
  finish("other");finish("a");finish("a");finish("b");
  expect((await results).match(/OK [ab]/g)).toEqual(["OK a","OK b"]);
  expect(await inbox.settle(true)).toBe("");
  expect(inbox.owns("other")).toBe(false);
  inbox.close();
});
it("suspends only dependent work and does not resume cancelled turns",async()=>{
  const {inbox,abort,finish,saved}=fixture();
  await inbox.register("a","test",1,"finite",true);
  expect(await inbox.settle()).toBe("");
  expect(inbox.outstanding).toBe(true);
  const wait=inbox.settle(true);
  abort.abort();finish("a");
  expect(await wait).toBe("");
  await vi.waitFor(()=>expect(saved()[0].state).toBe("finished"));
  expect(consumeJobs(saved(),"other").content).toBe("");
  const result=consumeJobs(saved(),"chat");
  expect(result.content).toContain("OK a");
  expect(consumeJobs(result.jobs,"chat").content).toBe("");
  inbox.close();
});
it("releases a wait manually and reconciles missing IDs without replay",async()=>{
  const {inbox,saved}=fixture();
  await inbox.register("a","build",1,undefined,false);
  const wait=inbox.settle();
  inbox.release("a");
  expect(await wait).toBe("");
  expect(reconcileJobs(saved(),[])[0].state).toBe("unknown");
  inbox.close();
});
it("rejects duplicate ports, invalid hosts and shell fragments, bounds group concurrency",async()=>{
  const h={name:"Mini",user:"owner",host:"mini.local",local:19842,worker:9842,port:22} as FleetHost;
  validateHost(h,[]);
  expect(()=>validateHost(h,[h])).toThrow();
  for(const host of ["-p","a b","a;exit","abc..def"])expect(()=>validateHost({...h,host},[])).toThrow();
  let active=0,peak=0;
  const work=vi.fn(async()=>{peak=Math.max(peak,++active);await Promise.resolve();active--});
  await parallel([1,2,3,4,5,6,7,8],3,work);
  expect(peak).toBe(3);
  expect(work).toHaveBeenCalledTimes(8);
});

it("reconnects a requested tunnel after a drop but respects a manual disconnect",async()=>{
  const api=await import("@tauri-apps/api/core");
  const {control,refreshFleet,fleetState}=await import("../fleet");
  const invoke=vi.mocked(api.invoke).mockImplementation(async(_cmd,args)=>{
    const {op}=args as {op:string};
    return {active:op==="connect"};
  });
  try{
    const h={id:"abc",host:"mini.local"} as FleetHost;
    await control(h,"connect","SSH");
    await refreshFleet([h],[]);
    expect(fleetState().abc.active).toBe(true);
    await control(h,"disconnect","SSH");
    await refreshFleet([h],[]);
    expect(invoke.mock.calls.map(c=>(c[1] as {op:string}).op)).toEqual(["connect","status","connect","disconnect"]);
  }finally{invoke.mockRestore()}
});

it("unsubscribes shell-exit when closed mid-listen, detects common dev servers, and clears killed tasks",async()=>{
  let resolveOff!:(off:()=>void)=>void;
  const unsub=vi.fn();
  const bridge={
    onShellExit:()=>new Promise<()=>void>(r=>{resolveOff=r;}),
    shellStatus:async(id:string)=>({task_id:id,running:true,exit_code:null,output:""}),
  } as unknown as HostBridge;
  const inbox=new ShellInbox(bridge,"chat","turn",[]);
  const listening=inbox.listen();
  inbox.close();
  resolveOff(unsub);
  await listening;
  expect(unsub).toHaveBeenCalledOnce();

  const f=fixture();
  await f.inbox.register("http","python -m http.server 8000",1,undefined,false);
  await f.inbox.register("dev","pnpm run dev",2,undefined,false);
  expect(f.saved().every(j=>j.kind==="server"&&j.detached)).toBe(true);
  await f.inbox.register("build","npm run build",3,"finite",true);
  expect(f.inbox.outstanding).toBe(true);
  f.inbox.markKilled("build");
  expect(f.inbox.outstanding).toBe(false);
  f.inbox.close();
});
