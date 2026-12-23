import {create} from "zustand";
import type {ClusterRuntime} from "../core/cluster";

type Transfer={id:string;name:string;text:string;decide:(allow:boolean)=>void};
export const useTransfers=create<{pending:Transfer[]}>(()=>({pending:[]}));
export const approveTransfer:ClusterRuntime["approve"]=(node,text,signal,reason)=>new Promise(resolve=>{
  const cancel=()=>item.decide(false);
  const item:Transfer={id:crypto.randomUUID(),name:node.name+" · "+node.address+" · "+node.model+(reason?" · "+reason:""),text,decide(allow){
    signal.removeEventListener("abort",cancel);
    useTransfers.setState(s=>({pending:s.pending.filter(p=>p!==item)}));
    resolve(allow&&!signal.aborted);
  }};
  if(signal.aborted)return resolve(false);
  signal.addEventListener("abort",cancel,{once:true});
  useTransfers.setState(s=>({pending:[...s.pending,item]}));
});
