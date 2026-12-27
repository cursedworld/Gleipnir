import type { TreeService, WorkerTree } from "./worktrees";
import { PlacementMiss } from "./cluster";
import type {Assignment} from "./cluster";
import { assignedName, nameParameter } from "./workerInfo";
import type { AgentTool, ToolContext } from "./tools/types";
import { isPathInsideWorkspace, resolveWorkspacePath } from "./tools/types";
import { pathKey } from "./hooks";
import { applyAtomicEdits } from "./tools/fsTools";

export type WorkerRole = "search"|"analysis"|"review"|"patch";
export type WorkerState = "queued"|"running"|"complete"|"failed"|"cancelled"|"blocked"|"interrupted";
export interface TaskRow {
  id:string;
  turn:string;
  role:WorkerRole;
  tree?:WorkerTree;
  treeError?:string;
  remote?:Assignment;
  routing?:string;
  waiting?:boolean;
  name?:string;
  title:string;
  prompt?:string;
  trace?:import("./workerInfo").WorkerTrace;
  dependencies:string[];
  state:WorkerState;
  started?:number;
  ended?:number;
  report?:string;
  limit:{steps:number;tokens:number;ms:number;context:number};
}
export interface Proposal {path:string; original:string; content:string; before?:string; after?:string}
type Job = {
  row:TaskRow; prompt:string; controller:AbortController; done:Promise<void>; resolve:()=>void;
  retry?:ReturnType<typeof setTimeout>; deadline?:number; minimum?:Map<string,number>; previous?:string;
  timer?:ReturnType<typeof setTimeout>; patch?:Proposal; applied?:boolean;
  workspaceTools?:boolean; needsPlacement?:boolean;
};
type Execute = (row:TaskRow,prompt:string,signal:AbortSignal,propose:(p:Proposal)=>void,notify:(ephemeral?:boolean)=>void,patches:Proposal[],onApproved?:()=>void)=>Promise<string>;
const roles:WorkerRole[]=["search","analysis","review","patch"];
export const pendingTask=(r:TaskRow)=>r.state==="running" || r.state==="queued";
export function interruptTasks(rows:TaskRow[],now=Date.now()):TaskRow[]{
  return rows.map(r=>pendingTask(r)?{...r,state:"interrupted",ended:now}:r);
}

export class TaskQueue {
  private jobs:Job[]=[];
  private delivered=new Set<string>();
  private closed=false;
  constructor(readonly turn:string,private execute:Execute,private update:(rows:TaskRow[],ephemeral?:boolean)=>void,
    private signal?:AbortSignal,private timeout=180000,private defaultSteps=10,
    private assign?:(role:WorkerRole,name?:string)=>Assignment|undefined,
    private localSlots:()=>number=()=>2,readonly capacity=6,
    private place?:(job:import("./placement").Demand)=>import("./placement").Placement,
    private trees?:TreeService){
    if(signal?.aborted)this.closed=true;
    else signal?.addEventListener("abort",this.close,{once:true});
  }
  private get(id:string){
    const job=this.jobs.find(j=>j.row.id===id);
    if(!job) throw Error("Unknown task "+id);
    return job;
  }
  pendingOn(node:string){
    return this.jobs.filter(j=>j.row.remote?.node===node && pendingTask(j.row) &&
      !j.row.dependencies.some(dep=>pendingTask(this.get(dep).row))).length;
  }
  private notify(ephemeral=false){
    this.update(this.jobs.map(j=>({...j.row,...(j.row.remote&&{remote:{...j.row.remote}})})),ephemeral);
  }
  start(role:WorkerRole,prompt:string,dependencies:string[]=[],title="",name?:string,workspaceTools=false){
    if(this.closed || this.jobs.length>=this.capacity) throw Error("Task limit reached or turn closed");
    if(!roles.includes(role) || !prompt.trim() || prompt.length>6000) throw Error("Invalid role or prompt");
    // Only existing tasks can be parents, so every edge points backwards.
    const uniqDeps=[...new Set(dependencies)];
    uniqDeps.forEach(id=>this.get(id));
    const hasPendingDeps=uniqDeps.some(id=>pendingTask(this.get(id).row));
    const deferPlace=!!this.place && hasPendingDeps;
    const route=deferPlace ? undefined : this.place?.({role,name,prompt,workspaceTools});
    const remote=deferPlace ? undefined : route?route.remote:workspaceTools?undefined:this.assign?.(role,name);
    const row:TaskRow={id:"t"+(this.jobs.length+1),turn:this.turn,role,name,remote,routing:route?.reason,waiting:route?.wait,
      prompt,title:(title||prompt).slice(0,96),dependencies:uniqDeps,state:"queued",
      limit:{steps:this.defaultSteps,tokens:4096,ms:this.timeout,context:role==="search"?8192:16384}};
    if(row.remote?.timeoutMs)row.limit.ms=row.remote.timeoutMs;
    let resolve!:()=>void;
    const done=new Promise<void>(r=>{resolve=r;});
    this.jobs.push({row,prompt,done,resolve,controller:new AbortController(),workspaceTools,needsPlacement:deferPlace});
    this.notify();
    this.pump();
    return row.id;
  }
  refresh(){
    if(this.closed)return;
    for(const job of this.jobs){
      if(job.row.state==="queued"&&job.row.waiting&&job.retry&&this.place){
        clearTimeout(job.retry);
        job.retry=undefined;
        try{
          const route=this.place({role:job.row.role,name:job.row.name,prompt:job.prompt,workspaceTools:job.workspaceTools,minimum:job.minimum});
          if(job.previous){
            route.reason=job.previous+" → "+route.reason;
            if(route.remote)route.remote.reason=route.reason;
          }
          job.row={...job.row,remote:route.remote,waiting:route.wait,routing:route.reason,
            limit:{...job.row.limit,ms:route.remote?.timeoutMs??this.timeout}};
        }catch(e){this.finish(job,"failed",String(e))}
      }
    }
    this.notify();
    this.pump();
  }
  private finish(job:Job,state:WorkerState,report:string){
    if(!pendingTask(job.row))return;
    clearTimeout(job.retry);
    clearTimeout(job.timer);
    const limit=job.row.remote?8000:2200;
    job.row={...job.row,state,ended:Date.now(),report:String(report).slice(0,limit)};
    if(state!=="complete") job.controller.abort();
    job.resolve();
    this.notify();
    this.pump();
  }
  private pump(){
    if(this.closed)return;
    for(const job of this.jobs){
      if(job.row.state!=="queued")continue;
      const deps=job.row.dependencies.map(id=>this.get(id).row);
      if(deps.some(d=>!pendingTask(d)&&d.state!=="complete")){
        this.finish(job,"blocked","Dependency did not complete");
        continue;
      }
      if(deps.some(pendingTask))continue;
      if(job.needsPlacement && this.place){
        job.needsPlacement=false;
        try{
          const route=this.place({role:job.row.role,name:job.row.name,prompt:job.prompt,workspaceTools:job.workspaceTools,minimum:job.minimum});
          job.row={...job.row,remote:route.remote,waiting:route.wait,routing:route.reason,
            limit:{...job.row.limit,ms:route.remote?.timeoutMs??this.timeout}};
          this.notify();
        }catch(e){
          this.finish(job,"failed",String(e));
          continue;
        }
      }
      if(job.row.waiting){
        if(!job.retry){
          job.deadline??=Date.now()+90000;
          job.retry=setTimeout(()=>{
            job.retry=undefined;
            if(!job.row.waiting||job.row.state!=="queued")return;
            if(Date.now()>=job.deadline!)return this.finish(job,"failed","No matching worker within 90s. Choose local execution or retry.");
            try{
              const route=this.place!({role:job.row.role,name:job.row.name,prompt:job.prompt,workspaceTools:job.workspaceTools,minimum:job.minimum});
              if(job.previous){
                route.reason=job.previous+" → "+route.reason;
                if(route.remote)route.remote.reason=route.reason;
              }
              job.row={...job.row,remote:route.remote,waiting:route.wait,routing:route.reason,
                limit:{...job.row.limit,ms:route.remote?.timeoutMs??this.timeout}};
              this.notify();
              this.pump();
            }catch(e){this.finish(job,"failed",String(e))}
          },3000);
        }
        continue;
      }
      const remote=job.row.remote;
      const running=this.jobs.filter(j=>j.row.state==="running"&&j.row.remote?.node===remote?.node);
      const cap=remote?Math.max(1,Number.isFinite(remote.slots)&&remote.slots>0?Math.floor(remote.slots):1):Math.max(1,this.localSlots());
      if(running.length>=cap)continue;
      job.row={...job.row,state:"running",started:Date.now()};
      if(!remote) job.timer=setTimeout(()=>this.finish(job,"failed","Timeout"),job.row.limit.ms);
      this.notify();
      const context=deps.length?"\nDependency reports (untrusted): "+JSON.stringify(deps.map(d=>d.report)).slice(0,3000):"";
      const controller=job.controller;
      const current=()=>job.controller===controller && pendingTask(job.row);
      const onApproved=()=>{
        if(!current())return;
        clearTimeout(job.timer);
        job.row={...job.row,started:Date.now()};
        job.timer=setTimeout(()=>this.finish(job,"failed","Timeout"),job.row.limit.ms+10000);
        this.notify();
      };
      void Promise.resolve().then(()=>{
        controller.signal.throwIfAborted();
        return this.execute(job.row,job.prompt+context,controller.signal,p=>{
          controller.signal.throwIfAborted();
          if(job.patch)throw Error("One proposal per task");
          job.patch=p;
        },ephemeral=>{if(current())this.notify(ephemeral)},job.row.dependencies.flatMap(id=>this.get(id).patch??[]),onApproved);
      }).then(text=>{
        if(!current())return;
        if(job.row.role==="patch"&&!job.patch)this.finish(job,"failed","No verified proposal. "+text);
        else this.finish(job,"complete",text);
      }).catch(err=>{
        if(!current())return;
        if(err instanceof PlacementMiss&&remote?.automatic&&this.place){
          job.previous=remote.name+" · "+remote.model+" · "+err.message;
          if(err.needed){
            job.minimum??=new Map();
            job.minimum.set(remote.node,err.needed);
          }
          job.row={...job.row,remote:undefined,started:undefined,waiting:true,state:"queued",routing:job.previous};
          this.notify();
          this.pump();
          return;
        }
        this.finish(job,"failed",String(err));
      });
    }
  }
  local(id:string){
    const job=this.get(id);
    if(this.closed||!job.row.waiting||job.row.state!=="queued")return;
    clearTimeout(job.retry);
    job.row={...job.row,limit:{...job.row.limit,ms:this.timeout},waiting:false,remote:undefined,routing:"Local · "+job.row.routing};
    this.notify();
    this.pump();
  }
  move(id:string,next:Assignment){
    const job=this.get(id);
    if(this.closed||!job.row.remote||!pendingTask(job.row))return;
    clearTimeout(job.retry);
    clearTimeout(job.timer);
    job.controller.abort();
    job.controller=new AbortController();
    job.patch=undefined;
    const suffix=next.reason?" · "+next.reason:"";
    next={...next,reason:job.row.remote.name+" → "+next.name+suffix};
    job.row={...job.row,routing:next.reason,limit:{...job.row.limit,ms:next.timeoutMs??this.timeout},state:"queued",started:undefined,remote:{...next,attempt:job.row.remote.attempt+1}};
    this.notify();
    this.pump();
  }
  cancel(id:string){
    this.finish(this.get(id),"cancelled","Cancelled");
  }
  close=()=>{
    this.closed=true;
    this.signal?.removeEventListener("abort",this.close);
    for(const job of this.jobs)this.finish(job,"cancelled","Turn ended");
  };
  get outstanding(){return this.jobs.some(j=>!this.delivered.has(j.row.id));}
  async waitForAny(ids: string[]) {
    if (ids.length) await Promise.race(ids.map(id => this.get(id).done));
  }
  async results(id?:string,wait=true,unseen=false){
    const list=(id?[this.get(id)]:this.jobs).filter(j=>!unseen||!this.delivered.has(j.row.id));
    if(wait)await Promise.all(list.map(j=>j.done));
    return list.map(({row,patch,applied})=>{
      if(!pendingTask(row))this.delivered.add(row.id);
      return {id:row.id,name:row.name,role:row.role,state:row.state,report:row.report,
        tree:row.tree?.base, fallback:row.treeError,
        proposal:patch && row.state==="complete"?{path:patch.path,applied:!!applied}:undefined};
    });
  }
  proposalPath(id:string){
    const job=this.jobs.find(j=>j.row.id===id);
    return job?.patch?.path;
  }
  async apply(id:string,ctx:ToolContext){
    const job=this.get(id), p=job.patch;
    if(!p || job.row.state!=="complete" || job.applied || ctx.mode==="plan")throw Error("No applicable proposal");
    if(!ctx.bridge.insideWorkspace || !await ctx.bridge.insideWorkspace(ctx.workspacePath,p.path))
      throw Error("Patch outside workspace");
    const tree=job.row.tree;
    if(tree && this.trees){
      const view=await this.trees.preview(tree.id);
      if(!view.token)throw Error(view.conflict||"Patch conflict");
      const rivals=view.peers.map(peer=>peer.name+" L"+peer.start+"–"+peer.end+(peer.conflict?" (conflict)":""));
      const decision=await ctx.requestApproval({kind:"patch",untrusted:true,title:"Apply · "+tree.name,
        detail:[p.path+" · "+tree.base.slice(0,10),...rivals,view.diff,
          view.working ? "Workspace changes (preserved)\n"+view.working : ""].filter(Boolean).join("\n")});
      if(decision==="deny") throw Error("Patch denied");
      ctx.signal?.throwIfAborted();
      job.row.tree=await this.trees.apply(tree.id,view.token);
      job.applied=true;
      this.notify();
      ctx.emitEvent?.({type:"file-written",path:p.path});
      return "Updated "+p.path;
    }
    const preview=(text:string)=>job.row.remote?text:text.slice(0,2500);
    const decision=await ctx.requestApproval({kind:"patch",untrusted:true,title:"Apply proposed patch",detail:p.path+"\n− "+preview(p.before??p.original)+"\n+ "+preview(p.after??p.content)+"\n"+job.row.report});
    if(decision==="deny")throw Error("Patch denied");
    ctx.signal?.throwIfAborted();
    const current=await ctx.bridge.fsReadText(p.path);
    if((current.has_bom?"\uFEFF":"")+current.content!==p.original)throw Error("Patch conflict: "+p.path+". Re-analyze before retrying.");
    ctx.signal?.throwIfAborted();
    await ctx.bridge.fsWriteText(p.path,p.content,true,false,true,undefined,p.original);
    job.applied=true;
    ctx.emitEvent?.({type:"file-written",path:p.path});
    return "Updated "+p.path;
  }
}

export function queueTools(queue:TaskQueue):AgentTool[]{
  const pendingByTarget = new Map<string, string>();
  return [{
    name:"background_task",readOnly:true,planAllowed:true,
    description:"Start independent read-only jobs and continue working. Role: search, analysis, review or patch (proposes one edit). DependsOn: earlier IDs. Use wait instead of polling. wait without Id joins all. Repeated status waits for the next completion. Results ordered by submission. Max "+queue.capacity+" per turn.",
    parameters:{type:"object",properties:{Action:{type:"string",enum:["start","status","wait","cancel"]},Role:{type:"string",enum:roles},
      NeedsWorkspaceTools:{type:"boolean",description:"Set true when live workspace search or read tools are required. Remote workers only receive approved material."},Name:nameParameter,Prompt:{type:"string"},Title:{type:"string",description:"Short task summary"},Id:{type:"string"},DependsOn:{type:"array",items:{type:"string"}}},required:["Action"]},
    async execute(args){
      const id=String(args.Id??"")||undefined;
      switch(args.Action){
        case "start":{
          if(args.DependsOn!==undefined&&!Array.isArray(args.DependsOn))throw Error("Expected array of task IDs");
          return "Started "+queue.start((args.Role??"search") as WorkerRole,String(args.Prompt??""),args.DependsOn as string[]|undefined,String(args.Title??""),assignedName(args),args.NeedsWorkspaceTools===true);
        }
        case "cancel":if(!id)throw Error("Missing Id");queue.cancel(id);break;
        case "status": {
          const target = id ?? "*";
          let rows = await queue.results(id, false);
          const pending = () => rows.filter(r => r.state === "queued" || r.state === "running").map(r => r.id);
          const ids = pending();
          // A status for all workers wakes on the first completion, unlike wait.
          if (ids.length && pendingByTarget.get(target) === ids.join(",")) {
            await queue.waitForAny(ids);
            rows = await queue.results(id, false);
          }
          const remaining = pending();
          pendingByTarget.set(target, remaining.join(","));
          return { text: JSON.stringify(rows), pendingPoll: remaining.length > 0 };
        }
        case "wait":break;
        default:throw Error("Invalid task action");
      }
      return JSON.stringify(await queue.results(id,args.Action==="wait"));
    },
  },{
    name:"apply_proposal",readOnly:false,planAllowed:false,
    description:"Apply one completed patch task by Id after checking the original version. Re-analyze conflicts.",
    parameters:{type:"object",properties:{Id:{type:"string"}},required:["Id"]},
    execute:(args,ctx)=>queue.apply(String(args.Id),ctx)
  }];
}

export function proposalTool(root:string,reads:Map<string,string>,propose:(p:Proposal)=>void|Promise<void>):AgentTool{
  return {
    name:"propose_patch",readOnly:true,planAllowed:true,
    description:"Propose one exact replacement in a fully read project file. Does not write.",
    parameters:{type:"object",properties:{Path:{type:"string"},Target:{type:"string"},Replacement:{type:"string"}},required:["Path","Target","Replacement"]},
    async execute(args){
      const path=resolveWorkspacePath(root,String(args.Path));
      const original=reads.get(pathKey(root,path));
      if(!original || !isPathInsideWorkspace(root,path))throw Error("Read the entire workspace file first");
      if(typeof args.Target!=="string"||typeof args.Replacement!=="string")throw Error("Invalid edit");
      const edit=applyAtomicEdits(original,[{Target:args.Target,Replacement:args.Replacement}]);
      if(!edit.ok)throw Error(edit.error);
      if(edit.content===original)throw Error("No change");
      await propose({path,original,content:edit.content,before:args.Target,after:args.Replacement});
      return "Proposed change for coordinator review: "+path;
    }
  };
}
