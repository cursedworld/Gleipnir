import {assignment,remoteTask,type ClusterSettings,type ClusterNode,type ClusterRuntime} from "./cluster";
import type {HostBridge} from "./bridge";
import {address,type FleetHost} from "./fleet";
import {projectKey} from "./routing";

export type Peer={host:FleetHost;node:ClusterNode};
export type Plan={installed:boolean;layers:number;remote:number;localMiB:number;peerMiB:number;freeMiB:number;weightsMiB:number};
export type Result={answer:string;finish:string;totalMs:number;readyMs:number;completionTokens?:number;decodeRate?:number};

export function authorizedPeers(hosts:FleetHost[],live:ClusterSettings|undefined,draft:ClusterSettings,workspace:string):Peer[]{
  if(!workspace.trim()||!live?.enabled||!draft.enabled)return [];
  const key=projectKey(workspace);
  return hosts.flatMap(host=>{
    if(host.reverse||host.compute||!host.key)return [];
    const accepts=(n:ClusterNode)=>!n.paused&&n.address===address(host)&&!!host.id&&n.projects[key]?.rpcHost===host.id;
    const node=live.nodes.find(accepts);
    if(!node||!draft.nodes.some(n=>n.id===node.id&&accepts(n)))return [];
    return [{node,host}];
  });
}
export function comparison(plan:Plan,mbps:number,peerCount:number){
  // An ideal shared link, one copy per independent worker versus one layer split.
  const rate=Number.isFinite(mbps)?Math.max(1,mbps):1;
  const seconds=(mib:number)=>Math.ceil(mib*8*1048576/(rate*1000000));
  return {transferSeconds:seconds(plan.weightsMiB),independentCopies:peerCount+1,
    independentTransferSeconds:seconds(plan.layers*plan.weightsMiB/Math.max(1,plan.remote)*peerCount)};
}

// Never include a project's granted files in this explicit, prompt-only comparison.
export async function independent(bridge:HostBridge,root:string,nodes:ClusterNode[],prompt:string,
  signal:AbortSignal,runtime:Omit<ClusterRuntime,"nodes"|"record"|"resolveNode">){
  if(!root.trim())throw Error("Cluster: analysis permission required");
  const key=projectKey(root);
  if(!prompt.trim()||!nodes.length||nodes.length>8||new Set(nodes.map(n=>n.id)).size!==nodes.length||
    nodes.some(n=>!n.projects[key]?.roles.includes("analysis")||n.paused||!n.model))
    throw Error("Cluster: analysis permission required");
  const plan=nodes.map(n=>({...n,projects:{[key]:{...n.projects[key],files:[]}}}));
  return Promise.all(plan.map(async n=>{
    const remote=assignment(n);
    let usage:Result["completionTokens"];
    let started=0;
    const task={role:"analysis" as const,turn:"comparison",id:remote.id,title:"Comparison",state:"running" as const,
      dependencies:[],remote,limit:{tokens:512,context:4096,ms:remote.timeoutMs!,steps:1}};
    try{
      const answer=await remoteTask({...runtime,nodes:plan,record:(_,response)=>{
        usage=response.usage?.estimated?undefined:response.usage?.completionTokens;
      }},bridge,root,task,prompt,signal,()=>{},()=>{},[],()=>{started=Date.now()});
      return {name:n.name+" · "+n.model,answer,completionTokens:usage,totalMs:Date.now()-started,finish:"Worker"};
    }catch(e){
      return {name:n.name+" · "+n.model,answer:String(e),totalMs:started?Date.now()-started:0,finish:"Worker · ×"};
    }
  }));
}
