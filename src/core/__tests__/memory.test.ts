import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NodeBridge } from "../../../scripts/nodeBridge";
import { openExperience } from "../experience";
import { projectHooks } from "../hooks";
import { describe, expect, it, vi } from "vitest";
import type { HostBridge } from "../bridge";
import { compactMessagesIfNeeded } from "../context";
import { LlmClient, type ChatMessage } from "../llm";
import {
  formatMemoryForPrompt,
  loadMemoryBundle,
  MAX_LESSONS_PER_FILE,
  MAX_PROJECT_MEMORY_CHARS,
  parseLessonsMarkdown,
  saveMemoryText,
  tokenJaccardSimilarity,
  upsertLessonEntries,
} from "../memory";
import { buildSystemPrompt } from "../systemPrompt";
import { createMemoryTools } from "../tools/memoryTools";
import type { ToolContext } from "../tools/types";

function createInMemoryBridge(initialFiles: Record<string, string> = {}): {
  bridge: HostBridge;
  files: Map<string, string>;
} {
  const files = new Map<string, string>();
  const norm = (p: string) => p.replace(/\\/g, "/").toLowerCase();
  for (const [k, v] of Object.entries(initialFiles)) {
    files.set(norm(k), v);
  }

  const bridge: HostBridge = {
    getAppDataDir: async () => "C:\\AppData\\Gleipnir",
    fsReadText: async (p) => {
      const val = files.get(norm(p));
      if (val === undefined) throw new Error(`ENOENT: ${p}`);
      return { content: val, total_lines: val.split("\n").length };
    },
    fsWriteText: async (p, content) => {
      files.set(norm(p), content);
    },
    fsListDir: async () => [],
    fsStat: async (p) => {
      const exists = files.has(norm(p));
      return {
        exists,
        is_dir: false,
        is_file: exists,
        size: exists ? files.get(norm(p))!.length : 0,
        modified_ms: 0,
      };
    },
    fsRemoveFile: async (p) => {
      files.delete(norm(p));
    },
    fsWriteBinary: async () => {},
    fsReadBinaryBase64: async () => "",
    searchText: async () => [],
    findFiles: async () => [],
    shellStart: async () => "t1",
    shellWriteStdin: async () => {},
    shellKill: async () => {},
    shellStatus: async () => ({
      task_id: "t1",
      command: "",
      cwd: "",
      running: false,
      exit_code: 0,
      output: "",
    }),
    shellList: async () => [],
    onShellOutput: async () => () => {},
    onShellExit: async () => () => {},
    mcpSpawn: async () => {},
    mcpSend: async () => {},
    mcpKill: async () => {},
    onMcpMessage: async () => () => {},
    onMcpExit: async () => () => {},
    modelStart: async () => 1,
    modelStop: async () => true,
    modelLogTail: async () => "",
    fetch: async () => new Response("", { status: 200 }),
  };

  return { bridge, files };
}

describe("persistent 3-tier memory & safe self-learning", () => {
  it("loads both root convention files and bounds the import", async () => {
    const {bridge} = createInMemoryBridge({
      "E:/ws/AGENTS.md": "Use pnpm", "E:/ws/CLAUDE.md": "A".repeat(5000),
    });
    const bundle = await loadMemoryBundle(bridge, "E:/ws");
    expect(bundle.promptSection).toContain("Use pnpm");
    expect(bundle.promptSection).toContain("CLAUDE.md");
    expect(bundle.compatContent.length).toBeLessThan(2500);
  });

  it("never rewrites a memory file after a read failure", async () => {
    const path = "E:/ws/GLEIPNIR.md";
    const { bridge, files } = createInMemoryBridge({ [path]: "old rules" });
    vi.spyOn(bridge, "fsReadText").mockRejectedValue(new Error("read failed"));
    const write = vi.spyOn(bridge, "fsWriteText");
    const [save] = createMemoryTools({
      getChatPinned: () => "", setChatPinned: vi.fn(), autoLearnEnabled: true, onMemoryChanged: vi.fn(),
    });
    await expect(save.execute(
      { Scope: "project", Entry: "new rule" },
      { bridge, workspacePath: "E:/ws" } as ToolContext,
    )).rejects.toThrow("read failed");
    expect(write).not.toHaveBeenCalled();
    expect(files.get(path.toLowerCase())).toBe("old rules");
    expect((await loadMemoryBundle(bridge, "E:/ws")).readErrors.join()).toContain("read failed");
  });

  it("loads global, project GLEIPNIR.md, CLAUDE.md compat, chat pinned, and lessons with accurate budgets", async () => {
    const { bridge } = createInMemoryBridge({
      "C:\\AppData\\Gleipnir\\memory\\MEMORY.md": "- Always reply in Russian",
      "C:\\AppData\\Gleipnir\\memory\\LESSONS.md":
        "# Global Learned Lessons\n\n- [powershell] Use ; instead of && in PowerShell 5.1\n",
      "E:\\Proj\\GLEIPNIR.md": "- Build with npm run tauri build",
      "E:\\Proj\\CLAUDE.md": "- Legacy Claude project note",
      "E:\\Proj\\.gleipnir\\lessons.md":
        "# Project Learned Lessons\n\n- [blender] Use BLENDER_EEVEE instead of BLENDER_EEVEE_NEXT\n",
    });

    const bundle = await loadMemoryBundle(bridge, "E:\\Proj", "- Pin: target RTX 4070 Super");
    expect(bundle.globalContent).toContain("Always reply in Russian");
    expect(bundle.projectContent).toContain("npm run tauri build");
    expect(bundle.compatPath).toBe("E:\\Proj\\CLAUDE.md");
    expect(bundle.chatPinned).toContain("RTX 4070 Super");
    expect(bundle.globalLessons).toHaveLength(1);
    expect(bundle.projectLessons).toHaveLength(1);
    expect(bundle.files.map((f) => f.id)).toEqual([
      "project",
      "compat",
      "chat",
      "lesson_project",
      "lesson_global",
      "global",
    ]);
    expect(bundle.totalTokens).toBeGreaterThan(20);
    expect(bundle.promptSection).toContain("Persistent Memory (Always Active — Never Compacted)");
    expect(bundle.promptSection).toContain("BLENDER_EEVEE");
    expect(bundle.promptSection).toContain("Legacy Claude project note");
  });

  it("enforces strict character budgets so memory never bloats context", () => {
    const huge = "A".repeat(MAX_PROJECT_MEMORY_CHARS + 2000);
    const formatted = formatMemoryForPrompt({
      projectContent: huge,
      chatPinned: "",
      globalContent: "",
      projectLessons: [],
      globalLessons: [],
    });
    expect(formatted).toContain("truncated to preserve context budget");
    expect(formatted.length).toBeLessThan(MAX_PROJECT_MEMORY_CHARS + 250);
  });

  it("deduplicates overlapping lessons via Jaccard similarity, supports replaceMatch, and enforces LRU cap", () => {
    expect(
      tokenJaccardSimilarity(
        "Use BLENDER_EEVEE instead of BLENDER_EEVEE_NEXT in Blender 5",
        "In Blender 5 use BLENDER_EEVEE instead of BLENDER_EEVEE_NEXT",
      ),
    ).toBeGreaterThanOrEqual(0.72);

    let entries = parseLessonsMarkdown("", "project");
    const r1 = upsertLessonEntries(
      entries,
      "Use BLENDER_EEVEE instead of BLENDER_EEVEE_NEXT in Blender 5",
      "project",
      "blender",
    );
    expect(r1.action).toBe("added");
    entries = r1.entries;

    // Near-duplicate updates in place instead of bloating
    const r2 = upsertLessonEntries(
      entries,
      "In Blender 5 use BLENDER_EEVEE instead of BLENDER_EEVEE_NEXT",
      "project",
      "blender",
    );
    expect(r2.action).toBe("updated");
    expect(r2.entries).toHaveLength(1);

    // Explicit replaceMatch
    const r3 = upsertLessonEntries(
      r2.entries,
      "Always use CYCLES CPU for headless preview",
      "project",
      "blender",
      "BLENDER_EEVEE",
    );
    expect(r3.action).toBe("updated");
    expect(r3.entries[0].text).toContain("CYCLES CPU");

    // LRU cap enforcement
    let many = r3.entries;
    for (let i = 0; i < MAX_LESSONS_PER_FILE + 10; i++) {
      many = upsertLessonEntries(
        many,
        `Distinct verified rule number ${i} with unique keyword alpha_${i}_beta`,
        "project",
        `t${i}`,
      ).entries;
    }
    expect(many).toHaveLength(MAX_LESSONS_PER_FILE);
    expect(many[many.length - 1].text).toContain(`alpha_${MAX_LESSONS_PER_FILE + 9}_beta`);
  });

  it("executes save_memory and remove_memory tools, respects autoLearnEnabled guard, and triggers onMemoryChanged", async () => {
    const { bridge } = createInMemoryBridge();
    let chatPinned = "";
    const onMemoryChanged = vi.fn(async () => {});

    const ctx: ToolContext = {
      bridge,
      workspacePath: "E:\\Proj",
      artifactsDir: "C:\\AppData\\Gleipnir\\brain\\c1",
      conversationId: "c1",
      mode: "auto",
      requestApproval: async () => "allow",
      askQuestion: async () => "",
      onSteps: () => {},
      onArtifact: () => {},
      onPlan: () => {},
      signalStopAfterTool: () => {},
    };

    // With autoLearnEnabled: false, lesson scopes are blocked while explicit project/chat work
    const [saveDisabled] = createMemoryTools({
      getChatPinned: () => chatPinned,
      setChatPinned: (txt) => {
        chatPinned = txt;
      },
      autoLearnEnabled: false,
      onMemoryChanged,
    });

    const blocked = await saveDisabled.execute(
      { Scope: "lesson_global", Entry: "Always test", Topic: "qa" },
      ctx,
    );
    expect(String(blocked)).toContain("Auto-learning is disabled");
    expect(onMemoryChanged).not.toHaveBeenCalled();

    // With autoLearnEnabled: true, all scopes work
    const [saveTool, removeTool] = createMemoryTools({
      getChatPinned: () => chatPinned,
      setChatPinned: (txt) => {
        chatPinned = txt;
      },
      autoLearnEnabled: true,
      onMemoryChanged,
    });

    await saveTool.execute({ Scope: "project", Entry: "Run cargo test with CARGO_BUILD_JOBS=4" }, ctx);
    await saveTool.execute({ Scope: "chat", Entry: "Keep pterodactyl wings folded" }, ctx);
    await saveTool.execute(
      {
        Scope: "lesson_project",
        Topic: "blender",
        Entry: "Avoid non-manifold edges before subdivision",
      },
      ctx,
    );
    expect(onMemoryChanged).toHaveBeenCalledTimes(3);

    const afterSave = await loadMemoryBundle(bridge, "E:\\Proj", chatPinned);
    expect(afterSave.projectContent).toContain("CARGO_BUILD_JOBS=4");
    expect(afterSave.chatPinned).toContain("pterodactyl wings folded");
    expect(afterSave.projectLessons).toHaveLength(1);

    await removeTool.execute({ Scope: "lesson_project", Match: "non-manifold" }, ctx);
    await removeTool.execute({ Scope: "chat", Match: "pterodactyl" }, ctx);

    const afterRemove = await loadMemoryBundle(bridge, "E:\\Proj", chatPinned);
    expect(afterRemove.projectLessons).toHaveLength(0);
    expect(afterRemove.chatPinned.trim()).toBe("");
  });

  it("preserves persistent memory inside messages[0] across auto-compaction", async () => {
    const { bridge } = createInMemoryBridge();
    await saveMemoryText(bridge, "E:\\Proj\\GLEIPNIR.md", "- CRITICAL RULE: Never delete prod.db");
    const bundle = await loadMemoryBundle(bridge, "E:\\Proj", "- CHAT PIN: Use dark theme only");

    const systemPrompt = buildSystemPrompt({
      workspacePath: "E:\\Proj",
      artifactsDir: "C:\\AppData\\Gleipnir\\brain\\c1",
      mode: "auto",
      memorySection: bundle.promptSection,
    });

    const sseBody =
      'data: {"choices":[{"delta":{"content":"Compacted summary bullet."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
    const mockBridge: HostBridge = {
      ...bridge,
      fetch: async () =>
        new Response(sseBody, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
    };
    const llm = new LlmClient(mockBridge);

    const filler = "x".repeat(800);
    const msgs: ChatMessage[] = [
      { role: "system", content: systemPrompt },
      { role: "user", content: filler },
      { role: "assistant", content: filler },
      { role: "user", content: filler },
      { role: "assistant", content: filler },
      { role: "user", content: filler },
      { role: "assistant", content: filler },
      { role: "user", content: "latest user question" },
    ];

    const compacted = await compactMessagesIfNeeded(msgs, {
      maxContext: 1000,
      baseUrl: "http://127.0.0.1:8088/v1",
      model: "qwen4",
      llm,
      keepTail: 2,
      force: true,
    });

    expect(compacted.compacted).toBe(true);
    expect(compacted.messages[0].role).toBe("system");
    expect(String(compacted.messages[0].content)).toContain("CRITICAL RULE: Never delete prod.db");
    expect(String(compacted.messages[0].content)).toContain("CHAT PIN: Use dark theme only");
  });
});

it("isolates project experience and only stores categories after recovery", async () => {
  const {bridge,files} = createInMemoryBridge();
  const book = await openExperience(bridge, "E:/WS");
  const act = (isError: boolean) => {
    book.observe({type:"tool-start",callId:"1",name:"edit_file",argumentsRaw:'{"Path":"private.txt"}'});
    book.observe({type:"tool-result",callId:"1",name:"edit_file",output:"private data",isError});
  };
  act(true);
  await book.save();
  expect(files.size).toBe(0);
  act(false);
  await book.save();
  expect([...files.values()]).toEqual(['{"edit":1}']);
  const reopened = await openExperience(bridge, "e:\\ws\\");
  expect(reopened.prompt).toContain("read_file");
  expect((await openExperience(bridge, "E:/other")).entries).toEqual([]);
  await reopened.clear();
  expect(files.size).toBe(0);
});

it("checks existing files and applies subtree rules before mutation", async () => {
  const {bridge} = createInMemoryBridge({"E:/ws/src/a.ts":"const a = 1;"});
  bridge.projectRules = async () => [["src/AGENTS.md","use tabs"]];
  bridge.syntaxIssue = async () => 4;
  const hooks = projectHooks(bridge,"E:/ws",{requireRead:true,checkSyntax:true});
  await expect(hooks("write_file","src/a.ts","before")).rejects.toThrow("use tabs");
  await expect(hooks("edit_file","src/a.ts","before")).rejects.toThrow("Read this existing");
  await hooks("read_file","src/a.ts","after");
  expect(await hooks("edit_file","src/a.ts","before")).toBe("");
  expect(await hooks("edit_file","src/a.ts","after")).toContain("line 4");
  await expect(hooks("edit_file","src/a.ts","before")).rejects.toThrow("Read this existing");
});

it("previews app memory mutations and rechecks the approved revision",async()=>{
 const path="E:/ws/GLEIPNIR.md";
 const {bridge,files}=createInMemoryBridge({[path]:"- Build one\n- Build two\n- Other\n"});
 const tools=createMemoryTools({getChatPinned:()=>"",setChatPinned:vi.fn(),autoLearnEnabled:true,onMemoryChanged:vi.fn()});
 const ctx={bridge,workspacePath:"E:/ws",mode:"auto",requestApproval:vi.fn(async()=> "deny")} as unknown as ToolContext;
 await expect(tools[1].execute({Scope:"project",Match:"Build"},ctx)).rejects.toThrow(/denied/);
 expect(ctx.requestApproval).toHaveBeenCalledWith(expect.objectContaining({kind:"memory",untrusted:true,
   detail:expect.stringContaining("− - Build one\n− - Build two")}));
 expect(files.get(path.toLowerCase())).toContain("Build two");
 ctx.requestApproval=async()=>{files.set(path.toLowerCase(),"new user text");return "allow";};
 await expect(tools[0].execute({Scope:"project",Entry:"Remember this"},ctx)).rejects.toThrow("changed");
 expect(files.get(path.toLowerCase())).toBe("new user text");
});
it("keeps comments in old lesson files and rejects outside paths",async()=>{
 const path="e:/ws/.gleipnir/lessons.md";
 const {bridge,files}=createInMemoryBridge({[path]:"# Notes\n\nPersonal text\n<!--keep-->\n- First\n"});
 const [save]=createMemoryTools({getChatPinned:()=>"",setChatPinned:vi.fn(),autoLearnEnabled:true,onMemoryChanged:vi.fn()});
 const ctx={bridge,workspacePath:"E:/ws",mode:"auto",requestApproval:async()=> "allow"} as unknown as ToolContext;
 await save.execute({Scope:"lesson_project",Entry:"Check output",Topic:"test"},ctx);
 expect(files.get(path)).toContain("Personal text\n<!--keep-->");
 bridge.insideWorkspace=async()=>false;
 await expect(save.execute({Scope:"project",Entry:"Note"},ctx)).rejects.toThrow("outside");
});
it("reports unsuccessful clearing and allows forgetting individual recoveries",async()=>{
 const {bridge,files}=createInMemoryBridge();
 const book=await openExperience(bridge,"E:/ws");
 for(const name of ["edit_file","edit_symbol"]){
  for(const isError of [true,false]){
   book.observe({type:"tool-start",name,callId:"x",argumentsRaw:'{"Path":"a"}'});
   book.observe({type:"tool-result",name,callId:"x",isError,output:"result"});
  }
 }
 await book.save();
 const saved=await openExperience(bridge,"E:/ws");
 await saved.forget("edit");
 expect((await openExperience(bridge,"E:/ws")).entries).toEqual([{key:"symbol",count:1}]);
 bridge.fsRemoveFile=async()=>{throw Error("cannot remove");};
 await expect(saved.clear()).rejects.toThrow("cannot remove");
 expect(files.size).toBe(1);
});

it("creates, replaces and removes a project rule on disk, marking only committed changes", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gleipnir-memory-"));
  const data = path.join(dir, "data");
  const filename = path.join(dir, "GLEIPNIR.md");
  const approval = vi.fn(async () => "allow" as const);
  const [save, remove] = createMemoryTools({
    getChatPinned: () => "", setChatPinned: vi.fn(), autoLearnEnabled: true, onMemoryChanged: vi.fn(),
  });
  const ctx = { bridge: new NodeBridge(data), workspacePath: dir, mode: "auto", requestApproval: approval } as unknown as ToolContext;
  try {
    const first = { Scope: "project", Entry: "Use test command A" };
    const next = { Scope: "project", Entry: "Use test command B", ReplaceMatch: "command A" };
    await expect(save.execute(first, ctx)).resolves.toMatchObject({ memoryUpdated: true });
    expect(fs.readFileSync(filename, "utf8")).toContain(first.Entry);
    await expect(save.execute(next, ctx)).resolves.toMatchObject({ memoryUpdated: true });
    const reopened = await loadMemoryBundle(new NodeBridge(data), dir);
    expect(reopened.projectContent).toContain(next.Entry);
    expect(reopened.projectContent).not.toContain(first.Entry);
    await expect(save.execute({ ...next, ReplaceMatch: "command B" }, ctx)).resolves.toBe("Memory unchanged.");
    await expect(remove.execute({ Scope: "project", Match: "command B" }, ctx)).resolves.toMatchObject({ memoryUpdated: true });
    expect(fs.readFileSync(filename, "utf8")).not.toContain(next.Entry);
    expect(approval).toHaveBeenCalledTimes(3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
