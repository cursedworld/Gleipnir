import {invoke} from "@tauri-apps/api/core";
import {rpc,type ClusterNode,type Info} from "./cluster";

export type FleetHost = {
  id:string; name:string; host:string; user:string; port:number;
  local:number; worker:number; mac:string; key:string; fingerprint:string;
  reverse:boolean; compute:boolean;
};
export type Operation="rpcInstall"|"installPlan"|"enginePlan"|"scan"|"connect"|"disconnect"|"status"|"diagnose"|"install"|"dependencies"|"engine"|
  "start"|"stop"|"invite"|"upload"|"hash"|"modelStart"|"modelStop"|"rollback"|"rollbackEngine"|"rollbackModel"|"autostart"|"disableAuto"|
  "build"|"test"|"index"|"wake";
type Response={text?:string;key?:string;fingerprint?:string;size?:number;digest?:string;active?:boolean};
type State={active?:boolean;desired?:boolean;busy?:string;report?:string;error?:string;since?:number;retry?:number};
export const address=(h:FleetHost)=>"127.0.0.1:"+h.local;
export const callFleet=(host:FleetHost,op:Operation,extra:Record<string,string>={})=>
  invoke<Response>("fleet_action",{host,op,...extra});
export function validateHost(h:FleetHost,others:FleetHost[]){
  const label=/^[A-Za-z0-9_][A-Za-z0-9_-]{0,62}$/;
  if(!h.name.trim()||!label.test(h.user)||h.host.length>253||!h.host.split(".").every(x=>label.test(x)))
    throw Error("SSH · user@host");
  if(![h.port,h.local,h.worker].every(i=>Number.isInteger(i)&&i>0&&i<=65535)||h.local<1024||h.worker<1024||h.worker===8092)
    throw Error("SSH · ports 1024–65535 / API 8092");
  if(others.some(o=>o.local===h.local))throw Error("Port already assigned");
  if(h.mac&&!/^(?:(?:[0-9a-f]{2}:){5}[0-9a-f]{2}|(?:[0-9a-f]{2}-){5}[0-9a-f]{2}|[0-9a-f]{12})$/i.test(h.mac))throw Error("MAC");
  if(h.mac && ((parseInt(h.mac.slice(0,2),16)&1) || !/[1-9a-f]/i.test(h.mac)))throw Error("MAC");
}

const health=new Map<string,{updated:number;info?:Info;unavailable?:boolean}>();
const probeSeq=new Map<string,number>();
export function resourceStatus(id:string){
  const sample=health.get(id);
  return sample&&Date.now()-sample.updated<45000 ? sample : {};
}
export async function probeNode(id:string){
  const seq=(probeSeq.get(id)??0)+1;
  probeSeq.set(id,seq);
  try{
    const started=performance.now();
    const info=await rpc<Info>({node:id,op:"info",probe:true});
    info.latencyMs=Math.round(performance.now()-started);
    if(probeSeq.get(id)===seq)health.set(id,{updated:Date.now(),info});
    return info;
  }catch(e){
    if(probeSeq.get(id)===seq)health.set(id,{updated:Date.now(),unavailable:true});
    throw e;
  }
}

let snapshot:Record<string,State>={};
const listeners=new Set<()=>void>();
export const fleetState=()=>snapshot;
export function subscribeFleet(f:()=>void){listeners.add(f);return ()=>{listeners.delete(f)}}
function publish(id:string,patch:State){
  snapshot={...snapshot,[id]:{...snapshot[id],...patch}};
  listeners.forEach(f=>f());
}
const computeOps=new Set<Operation>(["scan","diagnose","dependencies","build","test","index","wake"]);
export async function control(host:FleetHost,op:Operation,label:string,extra:Record<string,string>={}){
  const id=host.id;
  if(snapshot[id]?.busy)throw Error("Busy");
  if(host.reverse && op!=="wake")throw Error("Reverse · Worker only");
  if(host.compute && !computeOps.has(op))throw Error("Compute host · Worker disabled");
  publish(id,{busy:label,since:Date.now(),report:"",error:""});
  try{
    if(op==="disconnect")publish(id,{desired:false});
    const result=await callFleet(host,op,extra);
    if(op==="connect"||op==="disconnect")publish(id,{desired:op==="connect",active:result.active,retry:0});
    // A pairing code belongs only to the masked one-time field.
    else if(op!=="invite")publish(id,{report:result.text||"OK"});
    return result;
  }catch(e){publish(id,{error:String(e).slice(-2000)});throw e}
  finally{publish(id,{busy:undefined})}
}
export async function parallel<T>(list:T[],cap:number,work:(x:T)=>Promise<void>){
  const workers=Number.isFinite(cap)&&cap>0?Math.min(Math.floor(cap),list.length):1;
  if(!list.length)return;
  const pending=[...list];
  await Promise.all(Array.from({length:workers},async()=>{
    while(pending.length)await work(pending.shift()!);
  }));
}
let refreshing=false,checkingWorkers=false;
export async function refreshFleet(hosts:FleetHost[],nodes:ClusterNode[]){
  const hostIds=new Set(hosts.map(h=>h.id));
  for(const id of Object.keys(snapshot))if(!hostIds.has(id)&&!snapshot[id]?.busy)delete snapshot[id];
  const nodeIds=new Set(nodes.map(n=>n.id));
  for(const id of health.keys())if(!nodeIds.has(id)){health.delete(id);probeSeq.delete(id);}
  const sshPass=(async()=>{
    if(refreshing)return;
    refreshing=true;
    try{
      await parallel(hosts,4,async h=>{
        const s=snapshot[h.id];
        if(!s?.desired||s.busy||h.reverse||h.compute)return;
        try{
          const {active}=await callFleet(h,"status");
          const cur=snapshot[h.id];
          if(!cur?.desired||cur?.busy)return;
          if(active){publish(h.id,{active:true,retry:0});return}
          publish(h.id,{active:false});
          if((cur.retry??0)>Date.now())return;
          publish(h.id,{retry:Date.now()+30000});
          await control(h,"connect","SSH ↻");
          publish(h.id,{retry:Date.now()+30000});
        }catch(e){publish(h.id,{active:false,retry:Date.now()+30000,error:String(e)})}
      });
    }finally{refreshing=false}
  })();
  const workerPass=(async()=>{
    if(checkingWorkers)return;
    checkingWorkers=true;
    try{
      await parallel(nodes.filter(n=>!n.paused&&n.model&&Object.keys(n.projects).length),4,async n=>{
        const last=health.get(n.id);
        if(!last||Date.now()-last.updated>20000)await probeNode(n.id).catch(()=>{});
      });
    }finally{checkingWorkers=false}
  })();
  await Promise.all([sshPass,workerPass]);
}
