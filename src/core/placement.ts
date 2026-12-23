import type {WorkerRole} from "./background";
import {assignment,capacity,permits,type Assignment,type ClusterNode,type Load,type RoleModel} from "./cluster";
import {projectKey} from "./routing";

export interface Demand {
  minimum?:Map<string,number>;
  role:WorkerRole; name?:string; prompt:string; workspaceTools?:boolean;
}
export type Placement={remote?:Assignment;reason:string;wait?:boolean};
const valid=(n:number,min:number,max:number)=>Number.isInteger(n)&&n>=min&&n<=max;
export function usableProfile(p:RoleModel){
  return typeof p.model==="string"&&p.model.length>0&&p.model.length<=128&&
    valid(p.quality,1,5)&&valid(p.context,1024,16384)&&valid(p.extraMiB,0,1048576);
}

// Units are seconds. Quality is a user rating, not a claim about model capability.
export function place(nodes:ClusterNode[],workspace:string,job:Demand,load:(node:ClusterNode)=>Load,
  fallback:"local"|"wait"="wait",ru=true):Placement{
  const tr=(a:string,b:string)=>ru?a:b;
  const local=(reason:string)=>({reason:tr("Локально · ","Local · ")+reason});
  if(!workspace.trim())return local(tr("нет проекта","no workspace"));
  const key=projectKey(workspace);
  if(job.workspaceTools)return local(tr("нужны инструменты проекта","workspace tools required"));
  const named=nodes.filter(n=>job.name&&n.projects[key]?.names.includes(job.name));
  if(named.length>1)throw Error("Cluster: ambiguous assignment, choose a unique name");
  const candidates=named.length?named:nodes.filter(n=>n.projects[key]?.roles.includes(job.role));
  if(!candidates.length)return local(tr("нет назначений для роли","no role assignments"));
  const reasons=new Set<string>();
  const ranked:{score:number;pending:number;remote:Assignment;reason:string}[]=[];
  for(const n of candidates){
    if(!permits(n,workspace,job.role,job.name)){
      reasons.add(tr("пауза или нет доступа","paused or not authorized"));continue;
    }
    const access=n.projects[key];
    if(job.role==="patch"&&!access.files.length){reasons.add(tr("нет файлов для правки","no files for patch"));continue}
    const {info,pending,unavailable}=load(n);
    if(unavailable||!info||info.paused||info.apiError||!Array.isArray(info.models)){
      reasons.add(tr("нет связи или API","offline or unavailable API"));continue;
    }
    if(!valid(info.free,0,Number.MAX_SAFE_INTEGER)||!valid(info.reserve,0,Number.MAX_SAFE_INTEGER)||
      !valid(info.slots,1,8)||!valid(info.context,1024,1048576)||!valid(info.active,0,128)){
      reasons.add(tr("нет метрик","missing metrics"));continue;
    }
    const safeNodeSlots=Number.isFinite(n.slots)&&n.slots>0?Math.max(1,Math.min(8,Math.floor(n.slots))):1;
    const safeNodeContext=Number.isFinite(n.context)&&n.context>=1024?Math.min(16384,Math.floor(n.context)):8192;
    const safeNodeTokens=Number.isFinite(n.tokens)&&n.tokens>0?Math.min(4096,Math.floor(n.tokens)):512;
    const safePending=Number.isFinite(pending)&&pending>0?Math.floor(pending):0;
    const configured=access.profiles?.filter(p=>p.role===job.role)??[];
    const profiles=configured.filter(p=>!named.length||p.model===n.model);
    if(!profiles.some(p=>p.model===n.model&&usableProfile(p)))profiles.push({role:job.role,model:n.model,context:safeNodeContext,quality:3,extraMiB:0});
    for(const p of profiles){
      if(!usableProfile(p)||!info.models.includes(p.model)){reasons.add(tr("модель недоступна","model unavailable"));continue}
      if(info.free<info.reserve+p.extraMiB){reasons.add("RAM");continue}
      const needed=Math.max(job.minimum?.get(n.id)??0,Math.ceil(JSON.stringify(job.prompt).length/2)+160+safeNodeTokens);
      if(!Number.isFinite(needed)||needed>Math.min(capacity(info).context,safeNodeContext,p.context,job.role==="search"?8192:16384)){
        reasons.add(tr("контекст","context"));continue;
      }
      const slots=Math.max(1,Math.min(safeNodeSlots,info.slots)),waiting=Math.max(safePending,info.active);
      const observed=Array.isArray(info.rates)?info.rates.find(r=>r?.role===job.role&&r.model===p.model)?.rate:undefined;
      const speed=observed??(info.models.length===1?info.lastRate:undefined);
      const measured=typeof speed==="number"&&Number.isFinite(speed)&&speed>0;
      const rate=measured?Math.min(500,speed):10;
      const latency=Math.max(0,Math.min(30000,Number.isFinite(info.latencyMs)?info.latencyMs!:0));
      const projected=(latency/1000+(1+waiting/slots)*Math.min(512,safeNodeTokens)/rate);
      const score=projected*(1+(3-p.quality)*0.16);
      if(!Number.isFinite(score))continue;
      const reason=[named.length?tr("По имени","By name"):tr("Авто","Auto"),job.role,
        tr("очередь ","queue ")+waiting+"/"+slots,latency+" ms",p.quality+"/5",
        measured?rate+" t/s":tr("скорость неизвестна","speed unknown"),info.free+" MiB"].join(" · ");
      const remote={...assignment({...n,slots,model:p.model}),automatic:true,reason};
      ranked.push({score,pending:safePending,remote,reason});
    }
  }
  ranked.sort((a,b)=>a.score-b.score||a.pending-b.pending);
  if(ranked.length)return {remote:ranked[0].remote,reason:ranked[0].reason};
  const why=[...reasons].join(", ");
  if(fallback==="local"&&!named.length)return local(why);
  return {reason:tr("Ожидание · ","Waiting · ")+why,wait:true};
}
