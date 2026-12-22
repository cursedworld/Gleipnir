import type { ConversationData } from "./conversations";
import type { LlmResponse, UsageScope } from "./llm";

export type Bucket = {day:string;model:string;input:number;output:number;read?:number;write?:number;estimated:boolean;partial:boolean;
  longestTaskMs?:number; requests?:number; interrupted?:number; interruptedTokens?:number;
  cacheBase?:number; cacheHits?:number; reasoning?:number; reasoningEstimated?:boolean;
  toolInput?:number; toolOutput?:number; kind?:UsageScope["kind"]; worker?:UsageScope["worker"]};
export type SessionStats = {id:string;project?:string;createdAt:number;updatedAt:number;rows:Bucket[]};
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

export function recordUsage(chat: ConversationData, model: string, response: LlmResponse, now=new Date()){
  return appendUsage(buckets(chat), model, response, now);
}

export function appendUsage(rows: Bucket[], model: string, response: Pick<LlmResponse,"usage"|"metrics">, now: Date, scope: UsageScope = {}) {
  // A remote attempt has exactly one completion. A local worker can make many calls.
  if(scope.worker?.node && rows.some(row=>row.worker?.node && row.worker.key===scope.worker?.key))return rows;
  const day = localDay(now);
  const kind = scope.kind ?? "main";
  // Older rows lack attribution. Keep them separate from measured categories.
  const old = rows.find(r => r.day === day && r.model === model && r.kind === kind &&
    r.worker?.key === scope.worker?.key && !r.partial);
  const { usage, metrics } = response;
  const input = count(usage.promptTokens), output = count(usage.completionTokens);
  const measured = !usage.estimated && metrics.cachedTokens !== undefined && metrics.cachedTokens <= input;
  const row: Bucket = {
    day, model, kind, worker: scope.worker, partial: false,
    input: count(old?.input) + input, output: count(old?.output) + output,
    estimated: !!old?.estimated || usage.estimated,
    longestTaskMs: old?.longestTaskMs,
    requests: count(old?.requests) + 1,
    interrupted: count(old?.interrupted) + Number(!!metrics.interrupted),
    interruptedTokens: count(old?.interruptedTokens) + (metrics.interrupted ? input + output : 0),
    read: optional(old?.read, metrics.cachedTokens), write: optional(old?.write, metrics.cacheWriteTokens),
    cacheBase: count(old?.cacheBase) + (measured ? input : 0),
    cacheHits: count(old?.cacheHits) + (measured ? count(metrics.cachedTokens) : 0),
    reasoning: optional(old?.reasoning, metrics.reasoningTokens),
    reasoningEstimated: !!old?.reasoningEstimated || metrics.reasoningEstimated,
    toolInput: optional(old?.toolInput, metrics.toolInput), toolOutput: optional(old?.toolOutput, metrics.toolOutput),
  };
  return [...rows.filter(r => r !== old), row];
}

export function summarizeUsage(sessions:SessionStats[],since="",model="",project=""){
  const days=new Map<string,number>(), models=new Map<string,number>();
  let input=0,output=0,read:number|undefined,write:number|undefined,partial=false,estimated=false,longest=0,chats=0;
  const projects=new Map<string,number>();
  const workers=new Map<string,{name:string;input:number;output:number;requests:number;day:string}>();
  let clusterTokens=0;
  const byNode=new Map<string,number>();
  const byKind=new Map<string,number>();
  let longestTaskMs=0,cacheBase=0,cacheHits=0,knownMinimum=0,requests=0,interrupted=0,interruptedTokens=0;
  let reasoning:number|undefined,toolInput:number|undefined,toolOutput:number|undefined,reasoningEstimated=false;
  for(const session of sessions){
    const workspace=session.project||"—";
    if(project && workspace!==project)continue;
    let included=false;
    for(const row of session.rows){
      if(!row || typeof row.day!=="string" || row.day<since || (model && row.model!==model)) continue;
      const total=count(row.input)+count(row.output);
      if(!total && !row.requests)continue;
      const legacy = !row.kind && !row.partial && !row.estimated && row.read !== undefined && row.read <= row.input;
      cacheBase+=legacy?count(row.input):count(row.cacheBase);
      cacheHits+=legacy?count(row.read):count(row.cacheHits);
      // On old chats only the reused part of the missing input can be established.
      knownMinimum+=total+(row.partial ? Math.max(0,count(row.read)-count(row.input)):0);
      longestTaskMs=Math.max(longestTaskMs,count(row.longestTaskMs));
      requests+=count(row.requests);
      interrupted+=count(row.interrupted);
      interruptedTokens+=count(row.interruptedTokens);
      reasoning=optional(reasoning,row.reasoning);
      reasoningEstimated ||= !!row.reasoningEstimated;
      toolInput=optional(toolInput,row.toolInput);
      toolOutput=optional(toolOutput,row.toolOutput);
      projects.set(workspace,(projects.get(workspace)??0)+total);
      const kind=row.worker?"worker":row.kind??"legacy";
      byKind.set(kind,(byKind.get(kind)??0)+total);
      if(row.worker?.node){
        clusterTokens+=total;
        byNode.set(row.worker.node,(byNode.get(row.worker.node)??0)+total);
      }
      if(row.worker){
        const key=session.id+"/"+row.worker.key;
        const info=workers.get(key)??{name:row.worker.name,input:0,output:0,requests:0,day:row.day};
        info.input+=count(row.input);info.output+=count(row.output);info.requests+=count(row.requests);
        workers.set(key,info);
      }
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
  return {days,input,output,total:input+output,read,write,partial,estimated,chats,longest,longestTaskMs,
    cacheRate:cacheBase?cacheHits/cacheBase:undefined,cacheBase,knownMinimum,
    requests,interrupted,interruptedTokens,reasoning,reasoningEstimated,toolInput,toolOutput,projects,workers,byKind,clusterTokens,byNode,
    favorite:best(models),peak:best(days),models:[...models.keys()]};
}
