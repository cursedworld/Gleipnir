import {createIndexTool} from "../projectIndex";
import {compactMessagesIfNeeded} from "../context";
import type {LlmClient} from "../llm";
import {it, expect, vi} from "vitest";
import type {HostBridge} from "../bridge";
import {inspectEndpoint} from "../diagnostics";
import {ensureBundledSkills} from "../skills";
import {projectHooks} from "../hooks";
import {createFsTools} from "../tools/fsTools";
import type {ToolContext} from "../tools/types";

it("diagnostics only reads metadata, never guesses tool support",async()=>{
  const bridge = {fetch:async(url:string,init:RequestInit)=>{
    expect([url,init.method]).toEqual(["http://fake/v1/models","GET"]);
    return Response.json({data:[{id:"m",context_length:2048}]});
  }} as HostBridge;
  const check=(id:string)=>inspectEndpoint(bridge,"http://fake/v1/",id,4096,new AbortController().signal);
  expect(await check("m")).toMatchObject({found:true,oversized:true,tools:"unknown"});
  expect((await check("missing")).found).toBe(false);
});

it("seeds six local guides once without overwriting custom edits",async()=>{
  const files = new Map<string,string>();
  const bridge = {getAppDataDir:async()=>"/app",fsStat:async(p:string)=>({exists:files.has(p)}),
    fsWriteText:async(p:string,text:string)=>{files.set(p,text);}} as unknown as HostBridge;
  await ensureBundledSkills(bridge,[]);
  expect(files.size).toBe(0);
  await ensureBundledSkills(bridge,["/app/skills"]);
  expect(files.size).toBe(6);
  const git="/app/skills/gleipnir-git/SKILL.md";
  files.set(git,"custom");
  await ensureBundledSkills(bridge,["/app/skills"]);
  expect(files.get(git)).toBe("custom");
});

it("requires a fresh read if the file changed",async()=>{
  let size=2;
  const hooks=projectHooks({fsStat:async()=>({size,is_file:true,modified_ms:0})} as unknown as HostBridge,"/project");
  await hooks("read_file","main.ts","after");
  size++;
  await expect(hooks("edit_file","main.ts","before")).rejects.toThrow("changed");
  await hooks("read_file","main.ts","after");
  await hooks("edit_file","main.ts","before");
});

it("suggests missing file candidates without opening them",async()=>{
  let reads=0;
  const ctx={workspacePath:"/project",bridge:{
    fsReadText:async()=>{reads++;throw Error("ENOENT");},
    findFiles:async()=>["src/a.ts"],
  }} as unknown as ToolContext;
  await expect(createFsTools()[0].execute({Path:"a.ts"},ctx)).rejects.toThrow("src/a.ts");
  expect(reads).toBe(1);
});

it("falls back to a bounded literal search if the native index is unavailable",async()=>{
  let count = 0;
  const ctx={workspacePath:"/project",bridge:{
    searchText:async(root:string,q:string,regex:boolean,glob:string|undefined,limit:number)=>{
      expect([root,q,regex,glob,limit]).toEqual(["/project","loadUser",false,undefined,8]);
      count++;
      return [{path:"user.ts",line:9,text:"not included"}];
    },
  }} as unknown as ToolContext;
  const result=await createIndexTool().execute({Query:"loadUser"},ctx);
  expect(count).toBe(1);
  expect(result).toContain('["user.ts",9]');
  expect(result).not.toContain("not included");
});

it("checks the byte-exact previous text including BOM when replacing a file",async()=>{
  let revision:string|undefined;
  const ctx={workspacePath:"/project",bridge:{
    fsReadText:async()=>({content:"const x = 1;\r\n",has_bom:true}),
    fsWriteText:async(...args:unknown[])=>{revision=args[6] as string;},
  }} as unknown as ToolContext;
  await createFsTools().find(t=>t.name==="edit_file")!.execute({Path:"a.ts",Target:"1",Replacement:"2"},ctx);
  expect(revision).toBe("\uFEFFconst x = 1;\r\n");
});

it("does not deadlock writing a previously read file after it was deleted, and requires memory approval on GLEIPNIR.md", async () => {
  let exists = true;
  const hooks = projectHooks(
    { fsStat: async () => ({ size: 10, is_file: exists, modified_ms: 1 }) } as unknown as HostBridge,
    "/project",
    { requireRead: true, checkSyntax: false },
  );
  await hooks("read_file", "temp.ts", "after");
  exists = false;
  await expect(hooks("write_file", "temp.ts", "before")).resolves.toBe("");

  const requested: Array<{ kind: string; untrusted?: boolean }> = [];
  const writeTool = createFsTools().find((t) => t.name === "write_file")!;
  const memCtx = {
    workspacePath: "/project",
    bridge: {
      getAppDataDir: async () => "/appdata",
      fsWriteText: async () => {},
    },
    requestApproval: async (req: { kind: string; untrusted?: boolean }) => {
      requested.push(req);
      return "deny" as const;
    },
  } as unknown as ToolContext;
  const denied = await writeTool.execute({ Path: "GLEIPNIR.md", Content: "injected", Overwrite: true }, memCtx);
  expect(denied).toContain("User denied");
  expect(requested).toEqual([expect.objectContaining({ kind: "memory", untrusted: true })]);
  const subDenied = await writeTool.execute(
    { Path: ".gleipnir/lessons.md", Content: "injected", Overwrite: true },
    { ...memCtx, isSubagent: true },
  );
  expect(subDenied).toContain("Subagents cannot modify");
});

it("preserves prior prose summary across multi-compaction even when Task memory is > 2000 chars", async () => {
  const seenPrompts: string[] = [];
  const llm = {
    chatCompletion: async (opts: { messages: Array<{ content: unknown }> }) => {
      seenPrompts.push(String(opts.messages[1]?.content ?? ""));
      return {
        content: "- Kept unique prose marker: PROSE_MARKER_42",
        reasoningContent: "",
        toolCalls: [],
        metrics: {},
        usage: { promptTokens: 50, completionTokens: 20, totalTokens: 70, estimated: true },
        finishReason: "stop",
      };
    },
  } as unknown as LlmClient;
  const bigPrompt = "Requirement ".repeat(220);
  const first = await compactMessagesIfNeeded(
    [
      { role: "system", content: "sys" },
      { role: "user", content: bigPrompt },
      { role: "assistant", content: "step 1" },
      { role: "user", content: "next 1" },
      { role: "assistant", content: "step 2" },
      { role: "user", content: "next 2" },
    ],
    {
      llm,
      baseUrl: "http://127.0.0.1:8090/v1",
      model: "fake",
      maxContext: 65536,
      autoCompactEnabled: true,
      autoCompactPercent: 80,
      force: true,
      keepTail: 2,
    },
  );
  expect(first.compacted).toBe(true);
  const second = await compactMessagesIfNeeded(
    [
      ...first.messages,
      { role: "assistant", content: "step 3" },
      { role: "user", content: "next 3" },
      { role: "assistant", content: "step 4" },
      { role: "user", content: "next 4" },
    ],
    {
      llm,
      baseUrl: "http://127.0.0.1:8090/v1",
      model: "fake",
      maxContext: 65536,
      autoCompactEnabled: true,
      autoCompactPercent: 80,
      force: true,
      keepTail: 2,
    },
  );
  expect(second.compacted).toBe(true);
  expect(seenPrompts[1]).toContain("PROSE_MARKER_42");
});

it("rechecks the memory root after approving a file change", async () => {
  const write = vi.fn();
  const ctx = {
    workspacePath: "/project",
    bridge: {
      getAppDataDir: async () => "/appdata",
      insideWorkspace: async () => false,
      fsWriteText: write,
    },
    requestApproval: async () => "allow",
  } as unknown as ToolContext;
  for (const tool of createFsTools().filter(t => ["write_file", "edit_file"].includes(t.name))) {
    await expect(tool.execute({Path:"GLEIPNIR.md", Content:"new", Target:"old", Replacement:"new"},ctx))
      .rejects.toThrow("Memory path outside its root");
  }
  expect(write).not.toHaveBeenCalled();
});
