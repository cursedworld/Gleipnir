import { duration } from "../duration";
import { it, expect, vi } from "vitest";
import type { HostBridge } from "../bridge";
import { createEmptyConversation } from "../conversations";
import { LlmClient, type LlmResponse } from "../llm";
import { UsageArchive } from "../usageArchive";
import { parseCounters, UsageCompare } from "../usageCompare";
import { appendUsage, buckets, summarizeUsage, type Bucket } from "../tokenStats";

const opts={baseUrl:"http://127.0.0.1:8090/v1",model:"mock",messages:[{role:"user" as const,content:"fixture"}]};
const now = new Date(2026,11,21,12);
const sample = {usage:{promptTokens:100,completionTokens:20,estimated:false},
  metrics:{cachedTokens:80,reasoningTokens:10,toolInput:12,toolOutput:3},
  content:"must not persist",reasoningContent:"private"} as LlmResponse;
const sse=(data:unknown[])=>new Response(data.map(d=>"data: "+JSON.stringify(d)+"\n\n").join("")+"data: [DONE]\n\n");
const summarize=(rows:Bucket[])=>summarizeUsage([{id:"A",createdAt:1,updatedAt:2,rows}]);
function memory() {
  const files=new Map<string,string>();
  const bridge={
    getAppDataDir: async()=>"fixture",
    fsStat:async(path:string)=>({exists:files.has(path)||path==="fixture/usage-v1"}),
    fsListDir:async()=>[...files.keys()].map(path=>({name:path.split("/").pop(),is_dir:false})),
    fsReadText:async(path:string)=>({content:files.get(path)}),
    fsWriteText:async(path:string,text:string,overwrite:boolean,append:boolean,atomic:boolean)=>{
      expect([overwrite,append,atomic]).toEqual([true,false,true]);
      files.set(path,text);
    },
  } as unknown as HostBridge;
  return {files,bridge};
}

it("preserves a screenshot-like historical minimum without counting cache twice on new requests",()=>{
  const chat=createEmptyConversation("fixture");
  chat.uiItems.push({id:"a",kind:"assistant",content:"private",createdAt:+now,
    metrics:{completionTokens:170600,cachedTokens:102700,decodeTps:1,ttftMs:1}});
  const old=buckets(chat);
  expect(summarize(old)).toMatchObject({input:0,output:170600,total:170600,knownMinimum:273300,partial:true});
  expect(summarize(old).cacheRate).toBeUndefined();
  expect(summarize(appendUsage(old,"mock",sample,now))).toMatchObject({total:170720,knownMinimum:273420,cacheRate:0.8});
});

it("archives once, serializes parallel updates, survives deletion and does not retain chat text",async()=>{
  const {files,bridge}=memory();
  const archive=new UsageArchive(bridge);
  const chat=createEmptyConversation("X:/game");
  chat.usageDays=[{day:"2026-12-20",model:"mock",input:20,output:10,partial:false,estimated:false}];
  await archive.preserve(chat);
  await Promise.all([archive.record(chat,"mock",sample,{kind:"review"},now),
    archive.record(chat,"mock",sample,{worker:{key:"w1",name:"Лира"}},now),
    archive.record(chat,"mock",sample,{worker:{key:"w2",name:"Лира"}},now)]);
  await archive.preserve(chat);
  const load=vi.fn(async()=>null);
  const restored=await new UsageArchive(bridge).read([],load,new AbortController().signal);
  expect(load).not.toHaveBeenCalled();
  expect(restored).toHaveLength(1);
  expect([...files.values()].join("")).not.toMatch(/private|must not persist/);
  const s=summarizeUsage(restored);
  expect(s.total).toBe(390);
  expect(s.workers.size).toBe(2);
  expect(s.byKind.get("review")).toBe(120);
  expect(s.byKind.get("worker")).toBe(240);
  expect(s.projects.get("X:/game")).toBe(390);
  expect(summarizeUsage(restored,"2026-12-21","mock","X:/game").total).toBe(360);
  expect(summarizeUsage(restored,"","","other").total).toBe(0);
});

it("migrates a chat on first read and deduplicates the active chat on subsequent reads",async()=>{
  const {bridge}=memory();
  const chat=createEmptyConversation("Y:/");
  chat.usageDays=appendUsage([],"mock",sample,now);
  const load=vi.fn(async()=>chat);
  for(let i=0;i<2;i++) {
    const rows=await new UsageArchive(bridge).read([chat.id,chat.id],load,new AbortController().signal);
    expect(summarizeUsage(rows).total).toBe(120);
  }
  expect(load).toHaveBeenCalledTimes(1);
});

it("recovers pending counts after an atomic write failure",async()=>{
  const {bridge}=memory();
  const archive=new UsageArchive(bridge);
  const chat=createEmptyConversation("Z:/");
  vi.spyOn(bridge,"fsWriteText").mockRejectedValueOnce(Error("disk"));
  await expect(archive.record(chat,"mock",sample)).rejects.toThrow("disk");
  await archive.record(chat,"mock",sample);
  const sessions=await archive.read([],async()=>null,new AbortController().signal);
  expect(summarizeUsage(sessions).total).toBe(240);
});

it("reads Basalt usage-only chunks, respecting cached and reasoning subsets",async()=>{
  const llm=new LlmClient({fetch:async(_:string,init:RequestInit)=>{
    expect(JSON.parse(String(init.body)).stream_options.include_usage).toBe(true);
    return sse([{choices:[{delta:{reasoning_content:"thought",content:"answer"},finish_reason:"stop"}]},
      {choices:[],usage:{prompt_tokens:800,completion_tokens:90,total_tokens:890,
        completion_tokens_details:{reasoning_tokens:50},prompt_tokens_details:{cached_tokens:600}}}]);
  }} as unknown as HostBridge);
  llm.includeUsage=true;
  const report=vi.fn();
  llm.onUsage=()=>report;
  const response=await llm.chatCompletion(opts);
  expect(report).toHaveBeenCalledTimes(1);
  expect(response.usage).toMatchObject({totalTokens:890,estimated:false});
  expect(summarize(appendUsage([],"mock",response,now))).toMatchObject({total:890,reasoning:50,cacheRate:0.75});
});

it("keeps partial server counters and retries only a rejected stream_options field",async()=>{
  const fetch=vi.fn().mockResolvedValueOnce(new Response("unknown stream_options",{status:422}))
    .mockResolvedValueOnce(sse([{choices:[],usage:{total_tokens:99,completion_tokens:17}}]));
  const llm=new LlmClient({fetch} as unknown as HostBridge);
  llm.includeUsage=true;
  const report=vi.fn();
  llm.onUsage=()=>report;
  const result=await llm.chatCompletion(opts);
  expect(result.usage).toMatchObject({promptTokens:82,completionTokens:17,estimated:false});
  expect(JSON.parse(fetch.mock.calls[1][1].body)).not.toHaveProperty("stream_options");
  expect(report).toHaveBeenCalledTimes(1);
});

it("accounts an interrupted stream exactly once without delivering a partial answer",async()=>{
  const controller=new AbortController();
  const llm=new LlmClient({fetch:async()=>new Response(new ReadableStream({start(c){
    c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
  }}))} as unknown as HostBridge);
  const report=vi.fn();
  llm.onUsage=()=>report;
  await expect(llm.chatCompletion({...opts,signal:controller.signal,onTextDelta:()=>controller.abort()})).rejects.toThrow();
  expect(report).toHaveBeenCalledTimes(1);
  const s=summarize(appendUsage([],"mock",report.mock.calls[0][0],now));
  expect(s).toMatchObject({interrupted:1,estimated:true,output:2});
  expect(s.interruptedTokens).toBe(s.total);
});

it("excludes waiting requests cancelled before admission",async()=>{
  const fetch=vi.fn();
  const llm=new LlmClient({fetch} as unknown as HostBridge);
  const report=vi.fn();
  llm.onUsage=()=>report;
  const controller=new AbortController();
  controller.abort();
  await expect(llm.chatCompletion({...opts,signal:controller.signal})).rejects.toThrow();
  expect(report).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it("computes weighted cache reuse on measured inputs, not averages of per-request rates",()=>{
  const a=appendUsage([],"mock",sample,now);
  const b=appendUsage(a,"mock",{usage:{...sample.usage,promptTokens:300},metrics:{...sample.metrics,cachedTokens:0}},now);
  const c=appendUsage(b,"mock",{usage:sample.usage,metrics:{...sample.metrics,cachedTokens:undefined}},now);
  expect(summarize(c)).toMatchObject({cacheRate:0.2,cacheBase:400,requests:3,total:560,toolInput:36,toolOutput:9});
});

it("compares deltas only, reads numeric localhost metrics, and flags resets",async()=>{
  const metrics=(n:number)=>[
    "# HELP basalt_prompt_tokens_total example",
    'basalt_prompt_tokens_total{model_name="fixture"} '+n,
    "basalt_generation_tokens_total "+n/5,
    "basalt_prefix_cache_hit_tokens_total "+n*0.8,
  ].join("\n");
  const fetch=vi.fn().mockResolvedValueOnce(new Response(metrics(1000)))
    .mockResolvedValueOnce(new Response(metrics(1100))).mockResolvedValueOnce(new Response(metrics(0)));
  const bridge={fetch} as unknown as HostBridge;
  const compare=new UsageCompare();
  expect(()=>parseCounters("invalid")).toThrow();
  await expect(compare.sample(bridge,"https://external.invalid",true)).rejects.toThrow();
  await compare.sample(bridge,opts.baseUrl,true);
  expect(fetch.mock.calls[0][0]).toBe("http://127.0.0.1:8090/metrics?format=prometheus");
  compare.record(opts.baseUrl,sample);
  const result=await compare.sample(bridge,opts.baseUrl);
  expect(result.client).toEqual({input:100,output:20,cached:80});
  expect(result.server).toEqual(result.client);
  await expect(compare.sample(bridge,opts.baseUrl)).rejects.toThrow("reset");
});

it("measures a turn separately from chat age without adding tokens or mixing models", async () => {
  const archive = new UsageArchive(memory().bridge);
  const chat = createEmptyConversation("Z:/");
  await archive.record(chat, "a", sample, undefined, now);
  await archive.finishTask(chat.id, "a", 3661999, "2026-12-21");
  await archive.record(chat, "a", sample, undefined, now);
  await archive.finishTask(chat.id, "a", 3000, "2026-12-21");
  await archive.record(chat, "b", sample, undefined, now);
  const sessions = await archive.read([],async()=>null,new AbortController().signal);
  expect(duration(summarizeUsage(sessions).longestTaskMs)).toBe("01:01:01");
  expect(summarizeUsage(sessions,"","b").longestTaskMs).toBe(0);
  expect(summarizeUsage(sessions).total).toBe(360);
  expect(duration(59999)).toBe("00:59");
});

it("skips a corrupted archive file without breaking /stats and excludes worker rows from finishTask", async () => {
  const { files, bridge } = memory();
  const archive = new UsageArchive(bridge);
  const chat = createEmptyConversation("Z:/");
  await archive.record(chat, "a", sample, { worker: { key: "w1", name: "Helper" } }, now);
  await archive.record(chat, "a", sample, undefined, now);
  await archive.finishTask(chat.id, "a", 12000, "2026-12-21");
  files.set("fixture/usage-v1/corrupt.json", "{not-json");
  const sessions = await new UsageArchive(bridge).read([], async () => null, new AbortController().signal);
  expect(sessions).toHaveLength(1);
  const workerRow = sessions[0].rows.find(r => r.worker);
  const mainRow = sessions[0].rows.find(r => !r.worker);
  expect(workerRow?.longestTaskMs).toBeUndefined();
  expect(mainRow?.longestTaskMs).toBe(12000);
});
