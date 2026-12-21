import type { ConversationData } from "./conversations";
import type { LlmResponse } from "./llm";

export type Bucket = {day:string;model:string;input:number;output:number;read?:number;write?:number;estimated:boolean;partial:boolean};
export type SessionStats = {id:string;createdAt:number;updatedAt:number;rows:Bucket[]};
export function localDay(date:Date){
  return [date.getFullYear(),String(date.getMonth()+1).padStart(2,"0"),String(date.getDate()).padStart(2,"0")].join("-");
}
const count=(value?:number)=>Number.isSafeInteger(value)&&value!>=0?value!:0;
const optional=(a?:number,b?:number)=>a===undefined && b===undefined?undefined:count(a)+count(b);
export function buckets(chat:ConversationData):Bucket[]{
  if(Array.isArray(chat.usageDays))return chat.usageDays;
  // Old messages carry only output counts and occasionally a cache measurement.
  return chat.uiItems.flatMap(item=>item.kind==="assistant" && item.metrics && Number.isFinite(item.createdAt)
    ? [{day:localDay(new Date(item.createdAt)),model:"",input:0,output:count(item.metrics.completionTokens),
      read:item.metrics.cachedTokens,estimated:false,partial:true}] : []);
}

export function recordUsage(chat:ConversationData,model:string,response:LlmResponse,now=new Date()){
  const rows=buckets(chat);
  const day=localDay(now);
  const old=rows.find(row=>row.day===day && row.model===model && !row.partial);
  const {usage,metrics}=response;
  const row:Bucket={day,model,input:count(old?.input)+count(usage.promptTokens),
    output:count(old?.output)+count(usage.completionTokens),estimated:!!old?.estimated||usage.estimated,partial:false,
    read:optional(old?.read,metrics.cachedTokens),write:optional(old?.write,metrics.cacheWriteTokens)};
  return [...rows.filter(r=>r!==old),row];
}
export function summarizeUsage(sessions:SessionStats[],since="",model=""){
  const days=new Map<string,number>(), models=new Map<string,number>();
  let input=0,output=0,read:number|undefined,write:number|undefined,partial=false,estimated=false,longest=0,chats=0;
  for(const session of sessions){
    let included=false;
    for(const row of session.rows){
      if(!row || typeof row.day!=="string" || row.day<since || (model && row.model!==model)) continue;
      const total=count(row.input)+count(row.output);
      if(!total)continue;
      included=true;
      input+=count(row.input);output+=count(row.output);
      read=optional(read,row.read);write=optional(write,row.write);
      partial ||= row.partial; estimated ||= row.estimated;
      days.set(row.day,(days.get(row.day)??0)+total);
      if(row.model)models.set(row.model,(models.get(row.model)??0)+total);
    }
    if(included){
      chats++;
      longest=Math.max(longest,session.updatedAt-session.createdAt);
    }
  }
  const best=(map:Map<string,number>)=>[...map].sort((a,b)=>b[1]-a[1])[0]?.[0];
  return {days,input,output,total:input+output,read,write,partial,estimated,chats,longest,
    favorite:best(models),peak:best(days),models:[...models.keys()]};
}
