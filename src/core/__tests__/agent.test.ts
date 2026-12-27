import { describe, expect, it, vi } from "vitest";
import { isSafeAutoCommand, normalizeToolArgs, runAgent, truncateToolResult } from "../agent";
import type { HostBridge } from "../bridge";
import {
  compactMessagesIfNeeded,
  computeMaxOutputTokens,
  estimateMessageTokens,
  createContextSelector,
  selectContext,
  findSafeCompactionSplit,
} from "../context";
import type { ChatMessage, LlmCallOptions, LlmClient, LlmResponse } from "../llm";
import { buildSystemPrompt } from "../systemPrompt";
import { applyAtomicEdits } from "../tools/fsTools";
import { buildToolList } from "../tools/registry";

function createMemoryBridge(initialFiles: Record<string, string> = {}): {
  bridge: HostBridge;
  files: Map<string, string>;
  shellCalls: string[];
} {
  const files = new Map<string, string>(Object.entries(initialFiles));
  const shellCalls: string[] = [];

  const bridge = {
    getAppDataDir: async () => "E:\\AppData\\gleipnir",
    fsReadText: async (p: string) => {
      const content = files.get(p);
      if (content === undefined) throw new Error(`File not found: ${p}`);
      return { content, total_lines: content ? content.split("\n").length : 0 };
    },
    fsWriteText: async (p: string, content: string, overwrite = false, append = false) => {
      if (files.has(p) && !overwrite && !append) throw new Error("Exists");
      if (append && files.has(p)) {
        files.set(p, files.get(p)! + content);
      } else {
        files.set(p, content);
      }
    },
    fsListDir: async () => [],
    fsStat: async (p: string) => ({
      exists: files.has(p),
      is_dir: false,
      is_file: files.has(p),
      size: files.get(p)?.length ?? 0,
      modified_ms: 0,
    }),
    fsRemoveFile: async (p: string) => {
      files.delete(p);
    },
    searchText: async () => [],
    findFiles: async () => [],
    shellStart: async (cmd: string) => {
      shellCalls.push(cmd);
      return "task_1";
    },
    shellWriteStdin: async () => {},
    shellKill: async () => {},
    shellStatus: async () => ({
      task_id: "task_1",
      command: "",
      cwd: "",
      running: false,
      exit_code: 0,
      output: "ok",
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
    fetch: async () => new Response(""),
  } as unknown as HostBridge;

  return { bridge, files, shellCalls };
}

function createScriptedLlm(responses: Array<Partial<LlmResponse>>): {
  llm: LlmClient;
  seenCalls: LlmCallOptions[];
} {
  let idx = 0;
  const seenCalls: LlmCallOptions[] = [];
  const llm = {
    chatCompletion: async (opts: LlmCallOptions): Promise<LlmResponse> => {
      seenCalls.push(opts);
      const next = responses[idx++] ?? { content: "done" };
      return {
        content: next.content ?? "",
        reasoningContent: next.reasoningContent ?? "",
        toolCalls: next.toolCalls ?? [],
        usage: next.usage ?? {
          promptTokens: 50,
          completionTokens: 20,
          totalTokens: 70,
          estimated: true,
        },
        metrics: next.metrics ?? {
          ttftMs: 10,
          totalMs: 50,
          decodeTps: 100,
          toolCallSource: (next.toolCalls?.length ?? 0) > 0 ? "structured" : "none",
        },
        finishReason: next.finishReason ?? "stop",
      };
    },
  } as unknown as LlmClient;
  return { llm, seenCalls };
}

describe("edit_file atomic edits", () => {
  it("handles success, not-found, multi-match, and atomic Edits[] rollback", () => {
    const src = "alpha\nbeta\ngamma\nbeta\n";

    // Single unique edit succeeds
    const ok = applyAtomicEdits(src, [{ Target: "gamma", Replacement: "GAMMA" }]);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.content).toBe("alpha\nbeta\nGAMMA\nbeta\n");

    // Target not found
    const missing = applyAtomicEdits(src, [{ Target: "delta", Replacement: "x" }]);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toContain("not found");

    // Multi-match rejected
    const multi = applyAtomicEdits(src, [{ Target: "beta", Replacement: "B" }]);
    expect(multi.ok).toBe(false);
    if (!multi.ok) expect(multi.error).toContain("matched 2 times");

    // Atomic multi-edit: all valid succeeds
    const atomicOk = applyAtomicEdits(src, [
      { Target: "alpha", Replacement: "ALPHA" },
      { Target: "gamma", Replacement: "GAMMA" },
    ]);
    expect(atomicOk.ok).toBe(true);
    if (atomicOk.ok) expect(atomicOk.content).toBe("ALPHA\nbeta\nGAMMA\nbeta\n");

    // Atomic multi-edit: one failure rejects all
    const atomicFail = applyAtomicEdits(src, [
      { Target: "alpha", Replacement: "ALPHA" },
      { Target: "missing", Replacement: "X" },
    ]);
    expect(atomicFail.ok).toBe(false);
  });
});

describe("tool result truncation", () => {
  it("truncates strings over 12000 chars with marker", () => {
    const big = "a".repeat(12500);
    const out = truncateToolResult(big);
    expect(out.length).toBeLessThan(12100);
    expect(out).toContain("[truncated 500 chars]");
  });
});

describe("context compaction", () => {
  it("keeps the last human task verbatim when the tail contains only internal feedback", async () => {
    const original: ChatMessage = { role: "user", content: "Fix the timer. Do not touch the model." };
    const { llm } = createScriptedLlm([{ content: "progress only" }]);
    const compacted = await compactMessagesIfNeeded([
      { role: "system", content: "rules" },
      { role: "user", content: "earlier task" },
      { role: "assistant", content: "ok" },
      original,
      { role: "assistant", content: "first draft" },
      { role: "user", name: "gleipnir_feedback", content: "Check the missing timer." },
      { role: "assistant", content: "checking" },
    ], { maxContext: 32768, llm, baseUrl: "http://test", model: "fake", force: true, keepTail: 2 });
    expect(compacted.compacted).toBe(true);
    expect(compacted.messages).toContain(original);
    expect(compacted.messages.filter(m => m.name === "gleipnir_feedback")).toHaveLength(1);
  });

  it("never separates an assistant tool_calls message from its tool results", async () => {
    const bigText = "x".repeat(2000);
    const messages: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: `turn 1 ${bigText}` },
      { role: "assistant", content: `reply 1 ${bigText}` },
      { role: "user", content: `turn 2 ${bigText}` },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "tc_1", type: "function", function: { name: "read_file", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "tc_1", content: "file content" },
      { role: "assistant", content: "got it" },
    ];

    // keepTail=2 would naively land on the tool message (index 5); safe split must keep index 4 (assistant tool_calls) together with index 5 (tool)
    const split = findSafeCompactionSplit(messages, 2);
    expect(split).toBe(4);
    expect(messages[split].role).toBe("assistant");
    expect(messages[split].tool_calls?.length).toBe(1);

    const { llm } = createScriptedLlm([{ content: "- Summary bullet" }]);
    const compacted = await compactMessagesIfNeeded(messages, {
      maxContext: 1000,
      baseUrl: "http://127.0.0.1:8088/v1",
      model: "m",
      llm,
      keepTail: 2,
    });
    expect(compacted.compacted).toBe(true);
    expect(compacted.messages[0].role).toBe("system");
    expect(compacted.messages[1].content).toContain("[Conversation summary]");
    // Verify assistant tool_calls is still immediately followed by its tool response
    const assistantIdx = compacted.messages.findIndex((m) => (m.tool_calls?.length ?? 0) > 0);
    expect(assistantIdx).toBeGreaterThan(1);
    expect(compacted.messages[assistantIdx + 1].role).toBe("tool");
    expect(compacted.messages[assistantIdx + 1].tool_call_id).toBe("tc_1");
  });
});

describe("plan mode tool filter", () => {
  it("excludes mutating tools in plan mode and excludes exit_plan_mode in execute mode", () => {
    const planTools = buildToolList({ mode: "plan" }).map((t) => t.name);
    expect(planTools).toContain("read_file");
    expect(planTools).toContain("search_text");
    expect(planTools).toContain("write_artifact");
    expect(planTools).toContain("ask_question");
    expect(planTools).toContain("update_steps");
    expect(planTools).toContain("exit_plan_mode");
    expect(planTools).not.toContain("write_file");
    expect(planTools).not.toContain("edit_file");
    expect(planTools).not.toContain("run_command");

    const execTools = buildToolList({ mode: "execute" }).map((t) => t.name);
    expect(execTools).toContain("write_file");
    expect(execTools).toContain("edit_file");
    expect(execTools).toContain("run_command");
    expect(execTools).not.toContain("exit_plan_mode");

    const autoTools = buildToolList({ mode: "auto" }).map((t) => t.name);
    expect(autoTools).toContain("write_file");
    expect(autoTools).toContain("update_steps");
    expect(autoTools).toContain("invoke_subagent");
    expect(autoTools).not.toContain("exit_plan_mode");

    const autoPrompt = buildSystemPrompt({
      workspacePath: "E:\\ws",
      artifactsDir: "E:\\art",
      mode: "auto",
    });
    expect(autoPrompt).toContain("AUTONOMOUS");
  });

  it("respects configurable autoCompactPercent, autoCompactEnabled, force, and multimodal token sizing", async () => {
    // 100KB base64 image should NOT count as ~30,000 text tokens — only ~512 default vision tokens + text
    const imgMsg: ChatMessage = {
      role: "user",
      content: [
        { type: "text", text: "Check screenshot" },
        { type: "image_url", image_url: { url: "data:image/png;base64," + "A".repeat(100_000) } },
      ],
    };
    const imgTokens = estimateMessageTokens(imgMsg);
    expect(imgTokens).toBeLessThan(650);
    expect(imgTokens).toBeGreaterThan(500);
    expect(estimateMessageTokens(imgMsg, 256)).toBeLessThan(400);

    // Custom threshold % test
    const chunk = "z".repeat(700); // ~200 tokens each
    const msgs: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: chunk },
      { role: "assistant", content: chunk },
      { role: "user", content: chunk },
      { role: "assistant", content: chunk },
      { role: "user", content: "tail" },
    ];
    // Total ~850 tokens; against maxContext 1000:
    // - at 90% threshold (900 tok) => should NOT compact
    // - at 80% threshold (800 tok) => SHOULD compact
    // - with autoCompactEnabled: false => should NOT compact
    // - with force: true => SHOULD compact
    const { llm } = createScriptedLlm([{ content: "- Summary" }, { content: "- Forced" }]);

    const skip90 = await compactMessagesIfNeeded(msgs, {
      maxContext: 1000,
      baseUrl: "http://127.0.0.1:8088/v1",
      model: "m",
      llm,
      keepTail: 1,
      autoCompactPercent: 90,
    });
    expect(skip90.compacted).toBe(false);

    const disabled = await compactMessagesIfNeeded(msgs, {
      maxContext: 1000,
      baseUrl: "http://127.0.0.1:8088/v1",
      model: "m",
      llm,
      keepTail: 1,
      autoCompactEnabled: false,
      autoCompactPercent: 50,
    });
    expect(disabled.compacted).toBe(false);

    const trigger80 = await compactMessagesIfNeeded(msgs, {
      maxContext: 1000,
      baseUrl: "http://127.0.0.1:8088/v1",
      model: "m",
      llm,
      keepTail: 1,
      autoCompactPercent: 80,
    });
    expect(trigger80.compacted).toBe(true);

    const forced = await compactMessagesIfNeeded(msgs, {
      maxContext: 100000,
      baseUrl: "http://127.0.0.1:8088/v1",
      model: "m",
      llm,
      keepTail: 1,
      autoCompactEnabled: false,
      force: true,
    });
    expect(forced.compacted).toBe(true);
  });
});

describe("smart context", () => {
  const long = "file content ".repeat(1000);
  const history: ChatMessage[] = [{ role: "system", content: "pinned rule" }, { role: "user", content: "fix renderer" }];
  for (const [i, output] of [long, "old ".repeat(2200), long, "latest"].entries()) {
    history.push({ role: "assistant", content: "", tool_calls: [
      { id: String(i), type: "function", function: { name: "read_file", arguments: "{}" } },
    ] }, { role: "tool", tool_call_id: String(i), content: output });
  }

  it("keeps the exact request prefix when a large result ages past the two recent calls", () => {
    const select = createContextSelector(32768, 500, 512, "ui.ts");
    const messages = history.slice();
    const first = select(messages);
    messages.push({ role: "assistant", content: "", tool_calls: [
      { id: "next", type: "function", function: { name: "list_dir", arguments: "{}" } },
    ] }, { role: "tool", tool_call_id: "next", content: "short result" });
    const next = select(messages);
    expect(next.messages.slice(0, -2)).toEqual(first.messages);
    expect(next.used).toBe(first.used + estimateMessageTokens(messages[messages.length - 2]) + estimateMessageTokens(messages[messages.length - 1]));
    expect(next.messages[7].content).toBe(long);
    expect(selectContext(messages, 32768, 500, 512, "ui.ts").messages[7].content).not.toBe(long);
    messages[0] = { role: "system", content: "changed policy" };
    expect(select(messages).messages[0].content).toContain("changed policy");
    expect(select(messages.slice(0, 2)).messages).toHaveLength(2);
  });

  it("retains earlier hints across live turns without adding them to saved messages", () => {
    const messages: ChatMessage[] = [{ role: "user", content: "first" }];
    const first = createContextSelector(32768, 500, 512, "first.ts", "Unity")(messages);
    messages.push({ role: "assistant", content: "ok" }, { role: "user", content: "second" });
    const next = createContextSelector(32768, 500, 512, "next.ts", "Blender")(messages);
    expect(next.messages[0]).toEqual(first.messages[0]);
    expect(next.messages[2].content).toContain("next.ts");
    expect(messages[0].content).toBe("first");
    const fresh = createContextSelector(32768, 500, 512, "")(messages.map(m => ({ ...m })));
    expect(fresh.messages[0].content).toBe("first");
  });

  it("reclaims space before the context fills up despite an append-only history", () => {
    const select = createContextSelector(16384, 500, 512, "");
    const messages = history.slice();
    select(messages);
    messages.push({ role: "user", content: "new".repeat(10500) });
    expect(select(messages)).toEqual(selectContext(messages, 16384, 500, 512, ""));
  });

  it("preserves tool pairs, the task and recent results without mutating the transcript", () => {
    const projected = selectContext(history, 32768, 500, 512, "ui.ts — Renderer:12");
    expect(projected.saved).toBeGreaterThan(4000);
    expect(projected.files).toBe(1);
    expect(projected.messages[0]).toEqual(history[0]);
    expect(projected.messages[1].content).toContain("fix renderer");
    expect(projected.messages[1].content).toContain("Renderer:12");
    expect(projected.messages[3].content).toContain("Identical");
    expect(projected.messages[5].content).toContain("shortened");
    expect(projected.messages.slice(-4)).toEqual(history.slice(-4));
    expect(projected.messages.map(m => m.tool_call_id)).toEqual(history.map(m => m.tool_call_id));
    expect(history[0].content).toBe("pinned rule");
    expect(history[3].content).toBe(long);
    expect(selectContext(history, 4096, 500, 512, "ui.ts").files).toBe(0);
  });

  it.each([true, false])("uses request-only hints with smart context set to %s", async (smartContext) => {
    const { llm, seenCalls } = createScriptedLlm([{ content: "done" }]);
    const result = await runAgent({
      bridge: createMemoryBridge().bridge, llm, baseUrl: "http://test", model: "fake", workspacePath: "C:/ws",
      artifactsDir: "C:/mock", conversationId: "test", mode: "auto", messages: history,
      smartContext, projectContext: "src/Renderer.ts",
    });
    expect(String(seenCalls[0].messages[1].content).includes("src/Renderer.ts")).toBe(smartContext);
    expect(result.messages[1]).toEqual(history[1]);
    expect(seenCalls[0].messages[3].content === long).toBe(!smartContext);
    expect(result.messages[0].content).not.toContain("src/Renderer.ts");
    expect(result.messages[3].content).toBe(long);
  });

  it("keeps history and the system prefix stable for different follow-up queries, including images", () => {
    const messages: ChatMessage[] = [...history, { role: "user", content: [
      { type: "text", text: "fix the screenshot" }, { type: "image_url", image_url: { url: "img" } },
    ] }];
    const a = selectContext(messages, 32768, 500, 512, "old.ts");
    const b = selectContext(messages, 32768, 500, 512, "new.ts");
    expect(a.messages.slice(0, -1)).toEqual(b.messages.slice(0, -1));
    expect(b.messages[b.messages.length - 1].content).toMatchObject([
      { text: "fix the screenshot" }, { image_url: { url: "img" } }, { text: expect.stringContaining("new.ts") },
    ]);
    expect(messages[messages.length - 1].content).toHaveLength(2);
  });

  it("preserves the original task over a long tool tail and rejects empty summaries", async () => {
    const { llm } = createScriptedLlm([{ content: "summary" }, { content: "" }]);
    const opts = { llm, maxContext: 8192, baseUrl: "http://test", model: "fake", keepTail: 4, force: true };
    const result = await compactMessagesIfNeeded(history, opts);
    expect(result.messages[2]).toEqual(history[1]);
    await expect(compactMessagesIfNeeded(history, opts)).rejects.toThrow("Incomplete");
  });
});

describe("automatic verification", () => {
  it("repairs a failing check inside the same checkpoint and verifies the new revision", async () => {
    const { bridge, files, shellCalls } = createMemoryBridge({
      "E:\\ws\\package.json": '{"scripts":{"test":"test-script"}}',
    });
    const events: string[] = [];
    let snapshots = 0;
    bridge.shellStatus = async () => ({
      task_id: "x", command: "", cwd: "", running: false, exit_code: shellCalls.length === 1 ? 1 : 0,
      output: shellCalls.length === 1 ? "expected 2\napi_key = 'REDACTME'" : "2 passed",
    });
    const { llm, seenCalls } = createScriptedLlm([
      { toolCalls: [{ id: "1", name: "write_file", argumentsRaw: '{"Path":"f.ts","Content":"1"}' }] },
      { content: "first" },
      { toolCalls: [{ id: "2", name: "edit_file", argumentsRaw: '{"Path":"f.ts","Target":"1","Replacement":"2"}' }] },
      { content: "repaired" },
    ]);
    const result = await runAgent({
      llm, bridge, baseUrl: "http://127.0.0.1:8090", model: "fake", conversationId: "verify",
      workspacePath: "E:\\ws", artifactsDir: "E:\\art", mode: "auto", messages: [],
      onApprovalRequest: async () => "allow", beforeFirstMutation: async () => { snapshots++; },
      onEvent: ev => { if (ev.type === "verification") events.push(ev.state); },
      verification: { mode: "repair", changed: async () => [{
        path: "f.ts", type: "added", status: "ready", expected: files.get("E:\\ws\\f.ts")!,
      }] },
    });
    expect(events).toEqual(["retry", "passed"]);
    expect(shellCalls).toHaveLength(2);
    expect(snapshots).toBe(1);
    expect(JSON.stringify(seenCalls[2].messages)).toContain("expected 2");
    expect(JSON.stringify(seenCalls[2].messages)).not.toContain("REDACTME");
    expect(result.finalText).toBe("repaired");
    expect(files.get("E:\\ws\\f.ts")).toBe("2");
  });
});

describe("ordered tool batches", () => {
  it("overlaps independent reads but drains them before a write and preserves order", async () => {
    const { bridge, files } = createMemoryBridge();
    let active = 0, peak = 0;
    const reads: string[] = [];
    bridge.fsReadText = async path => {
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setTimeout(resolve, path.endsWith("a") ? 20 : 1));
      active--;
      reads.push(path);
      if (path.endsWith("b")) throw new Error("unreadable");
      return { content: files.get(path) ?? path, total_lines: 1 };
    };
    const query = (p: string) => ({ id: p, name: "read_file", argumentsRaw: JSON.stringify({ file_path: p }) });
    const { llm } = createScriptedLlm([{ toolCalls: [query("a"),query("b"),query("c"),query("d"),
      { id: "w", name: "write_file", argumentsRaw: '{"path":"x","content":"written","overwrite":"false"}' },
      query("x")] }, { content: "done" }]);
    const result = await runAgent({ llm, bridge, model: "fake", baseUrl: "mock", conversationId: "test",
      workspacePath: "E:\\ws", artifactsDir: "E:\\art", messages: [], mode: "auto",
      beforeFirstMutation: async () => { expect(active).toBe(0); expect(reads).toHaveLength(4); } });
    const replies = result.messages.filter(m => m.role === "tool");
    expect(peak).toBe(3);
    expect(replies.map(r => r.tool_call_id)).toEqual(["a","b","c","d","w","x"]);
    expect(replies[1].content).toContain("unreadable");
    expect(replies[5].content).toContain("written");
  });

  it("rejects conflicting aliases, recovers nested edits and never guesses content", async () => {
    const { bridge, files } = createMemoryBridge({ "E:\\ws\\a": "before" });
    const { llm } = createScriptedLlm([{ toolCalls: [
      { id: "1", name: "write_file", argumentsRaw: '{"Path":"x","file_path":"y","Content":"oops"}' },
      { id: "2", name: "edit_file", argumentsRaw: '{"file_path":"a","edits":[{"old_string":"before","new_string":"after"}]}' },
    ] }, { content: "ok" }]);
    const result = await runAgent({ llm, bridge, model: "fake", baseUrl: "mock", conversationId: "test",
      workspacePath: "E:\\ws", artifactsDir: "E:\\art", messages: [], mode: "auto" });
    expect(result.messages.find(m => m.role === "tool")?.content).toContain("Conflicting");
    expect([...files.values()]).toEqual(["after"]);
  });
});

describe("repetition guard", () => {
  it("allows one data correction only on a local endpoint without starting a shell", async () => {
    for (const local of [true,false]) {
      const {bridge,shellCalls} = createMemoryBridge({"E:\\ws\\source.json":"[]"});
      const {llm,seenCalls} = createScriptedLlm([
        {toolCalls:[{id:"a",name:"read_file",argumentsRaw:'{"Path":"source.json"}'}]},
        {content:"first answer"}, {content:"checked again"},
      ]);
      let read = "";
      const result = await runAgent({llm,bridge,model:"fake",conversationId:"review",intelligence:"off",
        baseUrl:local ? "http://127.0.0.1:8080/v1":"https://remote.test/v1",
        workspacePath:"E:\\ws",artifactsDir:"E:\\art",messages:[],mode:"auto",
        dataReview:{ observe:(_,text)=>{ read=text; }, check:async()=>[{path:"items.json",kind:"selection",detail:"check"}] },
      });
      expect(read).toBe("[]");
      expect(seenCalls).toHaveLength(local ? 3 : 2);
      expect(result.messages[result.messages.length-1]?.content).toBe(local ? "checked again":"first answer");
      expect(shellCalls).toEqual([]);
    }
  });
  function fixture(turns: Array<Array<{ name: string; argumentsRaw: string }>>) {
    const { bridge, files, shellCalls } = createMemoryBridge();
    const { llm, seenCalls } = createScriptedLlm(turns.map((calls) => ({
      toolCalls: calls.map((call) => ({ ...call, id: "reused" })),
    })));
    const events: string[] = [];
    const run = (signal?: AbortSignal) => runAgent({
      signal, bridge, llm, baseUrl: "http://test", model: "fake", conversationId: "loop",
      workspacePath: "E:\\ws", artifactsDir: "E:\\artifacts", mode: "auto",
      executionPolicy: "turbo", messages: [{ role: "user", content: "test" }],
      onEvent: (e) => { if (e.type === "loop-guard") events.push(e.action); },
    });
    return { run, files, events, seenCalls, bridge, shellCalls };
  }

  const list = { name: "list_dir", argumentsRaw: '{"Path":"."}' };
  const append = { name: "write_file", argumentsRaw: '{"Path":"out","Content":"x","Append":true}' };

  it("warns the model then blocks the fourth append before execution and pairs skipped calls", async () => {
    const reordered = { ...append, argumentsRaw: '{ "content": "x", "Append": true, "path": "out" }' };
    const f = fixture([[append], [reordered], [append], [append, list]]);
    const result = await f.run();
    expect(f.events).toEqual(["warn", "stop"]);
    expect(f.files.get("E:\\ws\\out")).toBe("xxx");
    expect(f.seenCalls).toHaveLength(4);
    expect(result.hitLoop).toBe(true);
    expect(result.hitMaxSteps).toBe(false);
    const replies = result.messages.filter((m) => m.role === "tool");
    expect(replies[2].content).toContain("different approach");
    expect(replies.slice(-2).every((m) => String(m.content).includes("Not executed"))).toBe(true);
    expect(replies.map((m) => m.tool_call_id)).toEqual(
      result.messages.flatMap((m) => m.tool_calls?.map((call) => call.id) ?? []),
    );
  });

  it("breaks alternating cycles within a single batch, including error results", async () => {
    const bad = { name: "read_file", argumentsRaw: '{"Path":' };
    const f = fixture([[list, bad, list, bad, list, bad, list, append]]);
    expect((await f.run()).hitLoop).toBe(true);
    expect(f.events).toEqual(["warn", "stop"]);
    expect(f.files.size).toBe(0);
  });

  it("stops a repeated command before invoking the shell bridge again", async () => {
    const command = { name: "run_command", argumentsRaw: '{"CommandLine":"echo hello"}' };
    const f = fixture(Array.from({ length: 6 }, () => [command]));
    expect((await f.run()).hitLoop).toBe(true);
    expect(f.shellCalls).toHaveLength(3);
  });

  const status = { name: "manage_task", argumentsRaw: '{"Action":"status","TaskId":"x"}' };
  const tasks = { name: "manage_task", argumentsRaw: '{"Action":"list"}' };
  const running = { task_id:"x", command:"build", cwd:"", running:true, exit_code:null, output:"busy" };

  it.each([status, tasks])("keeps waiting for live $argumentsRaw without a loop warning", async call => {
    vi.useFakeTimers();
    try {
      const f = fixture(Array.from({ length: 8 }, () => [call]));
      f.bridge.shellStatus = async () => running;
      f.bridge.shellList = async () => [running];
      const result = f.run();
      await vi.advanceTimersByTimeAsync(0);
      for (const [i, ms] of [2000,4000,8000,16000,30000,30000,30000].entries()) {
        expect(f.seenCalls).toHaveLength(i+2);
        await vi.advanceTimersByTimeAsync(ms);
      }
      expect(await result).toMatchObject({hitLoop:false, finalText:"done"});
      expect(f.events).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("caps unchanged polls of a stuck background task so loopGuard stops runaway turns", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture(Array.from({ length: 16 }, () => [status]));
      f.bridge.shellStatus = async () => running;
      const result = f.run();
      await vi.advanceTimersByTimeAsync(0);
      for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(30000);
      const out = await result;
      expect(out.hitLoop || f.events.some(e => e.includes("loop") || e.includes("repeat"))).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it("wakes only for the watched command and returns its actual final output", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture([[status],[status]]);
      const unlisten = vi.fn();
      let exit!: (ev:{task_id:string;code:number}) => void;
      f.bridge.onShellExit = async cb => { exit = cb; return unlisten; };
      f.bridge.shellStatus = async () => running;
      const result = f.run();
      await vi.advanceTimersByTimeAsync(0);
      exit({task_id:"other",code:0});
      await vi.advanceTimersByTimeAsync(100);
      expect(f.seenCalls).toHaveLength(2);
      f.bridge.shellStatus = async () => ({...running, running:false, exit_code:1, output:"build failed"});
      exit({task_id:"x",code:1});
      const replies = (await result).messages.filter(m => m.role === "tool");
      expect(replies[1].content).toContain("Running: false\nExit code: 1\nOutput:\nbuild failed");
      expect(unlisten).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("cancels the wait immediately without killing the watched shell task", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture([[status],[status],[append]]);
      const abort = new AbortController();
      const unlisten = vi.fn();
      f.bridge.shellStatus = async () => running;
      f.bridge.onShellExit = async () => unlisten;
      f.bridge.shellKill = vi.fn();
      const result = f.run(abort.signal);
      await vi.advanceTimersByTimeAsync(0);
      abort.abort();
      expect((await result).hitLoop).toBe(false);
      expect(f.seenCalls).toHaveLength(2);
      expect(f.bridge.shellKill).not.toHaveBeenCalled();
      expect(unlisten).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("keeps the guard on invalid IDs and repeated writes to stdin", async () => {
    const send = {name:"manage_task",argumentsRaw:'{"Action":"send_input","TaskId":"x","Input":"y"}'};
    for (const call of [status,send]) {
      const f = fixture(Array.from({length:4},()=>[call]));
      f.bridge.shellStatus = async () => {throw Error("Unknown task");};
      expect((await f.run()).hitLoop).toBe(true);
      expect(f.events).toEqual(["warn","stop"]);
    }
  });

  it.each([status, tasks])("still blocks repeated terminal or empty $argumentsRaw", async call => {
    const f = fixture(Array.from({length:4},()=>[call]));
    f.bridge.shellStatus = async () => ({...running, running:false, exit_code:0, output:"Running: true"});
    expect((await f.run()).hitLoop).toBe(true);
    expect(f.events).toEqual(["warn","stop"]);
  });

  it("cannot hide repeated writes by interleaving live status checks", async () => {
    const f = fixture([[append,status],[append,status],[append,status],[append]]);
    let seq=0;
    f.bridge.shellStatus = async () => ({...running,output:String(++seq)});
    expect((await f.run()).hitLoop).toBe(true);
    expect(f.files.get("E:\\ws\\out")).toBe("xxx");
    expect(f.events).toEqual(["warn","stop"]);
  });

  it("allows a changed strategy after a warning", async () => {
    const f = fixture([[list], [list], [list], [append]]);
    const result = await f.run();
    expect(result.hitLoop).toBe(false);
    expect(result.finalText).toBe("done");
    expect(f.events).toEqual(["warn"]);
    expect(f.files.get("E:\\ws\\out")).toBe("x");
  });

  it("does not stop repeated reads with changing results", async () => {
    const read = { name: "read_file", argumentsRaw: '{"Path":"log"}' };
    const f = fixture(Array.from({ length: 10 }, () => [read]));
    let counter = 0;
    f.bridge.fsReadText = async () => ({ content: String(++counter), total_lines: 1 });
    expect((await f.run()).hitLoop).toBe(false);
    expect(counter).toBe(10);
    expect(f.events).toEqual([]);
  });
});

describe("agent loop approval deny", () => {
  it("returns user denied tool result without executing the shell command", async () => {
    const { bridge, shellCalls } = createMemoryBridge();
    const { llm } = createScriptedLlm([
      {
        toolCalls: [
          {
            id: "call_1",
            name: "run_command",
            argumentsRaw: JSON.stringify({ CommandLine: "Remove-Item foo" }),
          },
        ],
      },
      { content: "Understood, I did not run the command." },
    ]);

    const res = await runAgent({
      bridge,
      llm,
      baseUrl: "http://127.0.0.1:8088/v1",
      model: "fake",
      workspacePath: "E:\\ws",
      artifactsDir: "E:\\AppData\\gleipnir\\brain\\c1",
      conversationId: "c1",
      mode: "execute",
      messages: [{ role: "user", content: "delete foo" }],
      commandPolicy: "ask",
      onApprovalRequest: async () => "deny",
    });

    expect(shellCalls).toHaveLength(0);
    const toolMsg = res.messages.find((m) => m.role === "tool");
    expect(toolMsg?.content).toContain("User denied");
    expect(res.finalText).toContain("did not run");
  });

  it("emits compacting-start before compacted with before/after counts and live context-update events", async () => {
    const { bridge } = createMemoryBridge();
    const events: string[] = [];
    let compactStartBefore = 0;
    let compactAfter = 0;

    const { llm } = createScriptedLlm([
      // 1. Summarization LLM call triggered by auto-compact
      { content: "- Compacted summary" },
      // 2. Actual assistant reply
      { content: "Done after compact." },
    ]);

    const big = "w".repeat(2000);
    await runAgent({
      bridge,
      llm,
      baseUrl: "http://127.0.0.1:8088/v1",
      model: "fake",
      workspacePath: "E:\\ws",
      artifactsDir: "E:\\AppData\\gleipnir\\brain\\c2",
      conversationId: "c2",
      mode: "auto",
      maxContext: 1200,
      autoCompactEnabled: true,
      autoCompactPercent: 50,
      messages: [
        { role: "user", content: big },
        { role: "assistant", content: big },
        { role: "user", content: big },
        { role: "assistant", content: big },
        { role: "user", content: big },
        { role: "assistant", content: big },
        { role: "user", content: big },
        { role: "assistant", content: big },
        { role: "user", content: big },
        { role: "assistant", content: big },
        { role: "user", content: "latest turn" },
      ],
      onEvent: (ev) => {
        events.push(ev.type);
        if (ev.type === "compacting-start") {
          compactStartBefore = ev.beforeTokens;
        }
        if (ev.type === "compacted") {
          compactAfter = ev.afterTokens;
        }
      },
    });

    const startIdx = events.indexOf("compacting-start");
    const doneIdx = events.indexOf("compacted");
    expect(events).toContain("context-update");
    expect(startIdx).toBeGreaterThanOrEqual(0);
    expect(doneIdx).toBeGreaterThan(startIdx);
    expect(compactStartBefore).toBeGreaterThan(compactAfter);
  });

  it("normalizes lowercase/snake_case tool args so write_file works with lowercase path", async () => {
    const schema = {
      type: "object",
      properties: {
        Path: { type: "string" },
        Content: { type: "string" },
        CommandLine: { type: "string" },
      },
    };
    const norm = normalizeToolArgs(
      { path: "E:\\ws\\a.py", content: "print(1)", command_line: "python a.py" },
      schema,
    );
    expect(norm).not.toHaveProperty("path");
    expect(norm.Path).toBe("E:\\ws\\a.py");
    expect(norm.Content).toBe("print(1)");
    expect(norm.CommandLine).toBe("python a.py");

    const { bridge, files } = createMemoryBridge();
    const { llm } = createScriptedLlm([
      {
        toolCalls: [
          {
            id: "call_w",
            name: "write_file",
            argumentsRaw: JSON.stringify({ path: "E:\\ws\\ok.txt", content: "hello", overwrite: true }),
          },
        ],
      },
      { content: "Wrote ok.txt." },
    ]);

    await runAgent({
      bridge,
      llm,
      baseUrl: "http://127.0.0.1:8088/v1",
      model: "fake",
      workspacePath: "E:\\ws",
      artifactsDir: "E:\\AppData\\gleipnir\\brain\\c3",
      conversationId: "c3",
      mode: "auto",
      messages: [{ role: "user", content: "create ok.txt" }],
    });

    expect(files.get("E:\\ws\\ok.txt")).toBe("hello");
  });

  it("enforces executionPolicy turbo and auto safety rules", async () => {
    expect(isSafeAutoCommand("Command: python -m unittest -v\nCwd: D:\\sample-work")).toBe(false);
    expect(isSafeAutoCommand("git status")).toBe(true);
    expect(isSafeAutoCommand("git status; echo next")).toBe(false);
    expect(isSafeAutoCommand("git status\nnpm run build\n(cwd: C:/ws)")).toBe(false);
    expect(isSafeAutoCommand("Remove-Item -Recurse D:\\sample-work")).toBe(false);
    expect(isSafeAutoCommand("git push --force")).toBe(false);

    // Turbo runs destructive commands without prompting
    const { bridge: turboBridge, shellCalls: turboCalls } = createMemoryBridge();
    let turboPrompts = 0;
    const { llm: turboLlm } = createScriptedLlm([
      {
        toolCalls: [
          {
            id: "t1",
            name: "run_command",
            argumentsRaw: JSON.stringify({ CommandLine: "Remove-Item foo" }),
          },
        ],
      },
      { content: "Done." },
    ]);
    await runAgent({
      bridge: turboBridge,
      llm: turboLlm,
      baseUrl: "http://127.0.0.1:8088/v1",
      model: "fake",
      workspacePath: "E:\\ws",
      artifactsDir: "E:\\AppData\\gleipnir\\brain\\c4",
      conversationId: "c4",
      mode: "auto",
      executionPolicy: "turbo",
      messages: [{ role: "user", content: "rm foo" }],
      onApprovalRequest: async () => {
        turboPrompts++;
        return "deny";
      },
    });
    expect(turboPrompts).toBe(0);
    expect(turboCalls).toHaveLength(1);

    // Auto allows a status check but requires consent to execute project tests and to delete.
    const { bridge: autoBridge, shellCalls: autoCalls } = createMemoryBridge();
    let autoPrompts = 0;
    const { llm: autoLlm } = createScriptedLlm([
      {
        toolCalls: [
          {
            id: "a0", name: "run_command", argumentsRaw: JSON.stringify({ CommandLine: "git status" }),
          },
          {
            id: "a1", name: "run_command", argumentsRaw: JSON.stringify({ CommandLine: "python -m unittest -v" }),
          },
          {
            id: "a2",
            name: "run_command",
            argumentsRaw: JSON.stringify({ CommandLine: "Remove-Item foo" }),
          },
        ],
      },
      { content: "Checked." },
    ]);
    await runAgent({
      bridge: autoBridge,
      llm: autoLlm,
      baseUrl: "http://127.0.0.1:8088/v1",
      model: "fake",
      workspacePath: "E:\\ws",
      artifactsDir: "E:\\AppData\\gleipnir\\brain\\c5",
      conversationId: "c5",
      mode: "auto",
      executionPolicy: "auto",
      messages: [{ role: "user", content: "test and delete" }],
      onApprovalRequest: async () => {
        autoPrompts++;
        return "deny";
      },
    });
    expect(autoPrompts).toBe(2);
    expect(autoCalls).toEqual(["git status"]);
  });

  it("scales max_tokens dynamically, reports maxSteps hit, detects truncated JSON, and handles multimodal tool images", async () => {
    // 1. Dynamic output token scaling
    expect(computeMaxOutputTokens(262_144, 1_000, "xhigh")).toBe(32_768);
    expect(computeMaxOutputTokens(262_144, 261_500, "xhigh")).toBe(132);

    // 2. hitMaxSteps reported in result and done event
    const { bridge: stepBridge } = createMemoryBridge();
    const { llm: loopLlm } = createScriptedLlm([
      {
        toolCalls: [{ id: "s1", name: "list_dir", argumentsRaw: JSON.stringify({ Path: "." }) }],
      },
      {
        toolCalls: [{ id: "s2", name: "list_dir", argumentsRaw: JSON.stringify({ Path: "." }) }],
      },
    ]);
    let doneHitMaxSteps = false;
    const stepRes = await runAgent({
      bridge: stepBridge,
      llm: loopLlm,
      baseUrl: "http://127.0.0.1:8088/v1",
      model: "fake",
      workspacePath: "E:\\ws",
      artifactsDir: "E:\\AppData\\gleipnir\\brain\\c6",
      conversationId: "c6",
      mode: "auto",
      maxSteps: 2,
      messages: [{ role: "user", content: "keep listing" }],
      onEvent: (ev) => {
        if (ev.type === "done" && ev.hitMaxSteps) doneHitMaxSteps = true;
      },
    });
    expect(stepRes.hitMaxSteps).toBe(true);
    expect(doneHitMaxSteps).toBe(true);

    // 3. Truncated tool call JSON on finishReason === "length"
    const { bridge: truncBridge } = createMemoryBridge();
    const { llm: truncLlm } = createScriptedLlm([
      {
        toolCalls: [{ id: "tr1", name: "write_file", argumentsRaw: '{"Path":"a.py","Content":"unclosed' }],
        finishReason: "length",
      },
      { content: "I will split it." },
    ]);
    const truncRes = await runAgent({
      bridge: truncBridge,
      llm: truncLlm,
      baseUrl: "http://127.0.0.1:8088/v1",
      model: "fake",
      workspacePath: "E:\\ws",
      artifactsDir: "E:\\AppData\\gleipnir\\brain\\c7",
      conversationId: "c7",
      mode: "auto",
      messages: [{ role: "user", content: "write huge file" }],
    });
    const historyCall = truncRes.messages.flatMap(m => m.tool_calls ?? []).find(c => c.id === "tr1");
    expect(historyCall?.function.arguments).toBe("{}");
    const truncToolMsg = truncRes.messages.find((m) => m.role === "tool" && m.tool_call_id === "tr1");
    expect(String(truncToolMsg?.content ?? "").toLowerCase()).toContain("truncated");

    // 4. Multimodal tool image handling: vision=false vs vision=true
    const imgTool = {
      name: "mock_screenshot",
      description: "Returns a screenshot",
      readOnly: true,
      planAllowed: true,
      parameters: { type: "object", properties: {} },
      execute: async () => ({
        text: "rendered",
        images: [{ mimeType: "image/png", dataUrl: "data:image/png;base64,AAAA" }],
      }),
    };

    // vision = false
    const { bridge: blindBridge } = createMemoryBridge();
    const { llm: blindLlm } = createScriptedLlm([
      { toolCalls: [{ id: "img1", name: "mock_screenshot", argumentsRaw: "{}" }] },
      { content: "Cannot see image." },
    ]);
    let emittedBlindImages: string[] | undefined;
    const blindRes = await runAgent({
      bridge: blindBridge,
      llm: blindLlm,
      baseUrl: "http://127.0.0.1:8088/v1",
      model: "fake",
      workspacePath: "E:\\ws",
      artifactsDir: "E:\\AppData\\gleipnir\\brain\\c8",
      conversationId: "c8",
      mode: "auto",
      extraTools: [imgTool],
      modelSupportsVision: false,
      messages: [{ role: "user", content: "take screenshot" }],
      onEvent: (ev) => {
        if (ev.type === "tool-result" && ev.callId === "img1") {
          emittedBlindImages = ev.images;
        }
      },
    });
    const blindToolMsg = blindRes.messages.find((m) => m.role === "tool" && m.tool_call_id === "img1");
    expect(typeof blindToolMsg?.content).toBe("string");
    expect(String(blindToolMsg?.content)).toContain("Vision unavailable");
    expect(String(blindToolMsg?.content)).not.toContain("base64");
    expect(emittedBlindImages).toEqual(["data:image/png;base64,AAAA"]);

    // vision = true
    const { bridge: visionBridge } = createMemoryBridge();
    const { llm: visionLlm } = createScriptedLlm([
      { toolCalls: [{ id: "img2", name: "mock_screenshot", argumentsRaw: "{}" }] },
      { content: "Looks good." },
    ]);
    const visionRes = await runAgent({
      bridge: visionBridge,
      llm: visionLlm,
      baseUrl: "http://127.0.0.1:8088/v1",
      model: "fake",
      workspacePath: "E:\\ws",
      artifactsDir: "E:\\AppData\\gleipnir\\brain\\c9",
      conversationId: "c9",
      mode: "auto",
      extraTools: [imgTool],
      modelSupportsVision: true,
      messages: [{ role: "user", content: "take screenshot" }],
    });
    const visionToolMsg = visionRes.messages.find((m) => m.role === "tool" && m.tool_call_id === "img2");
    expect(Array.isArray(visionToolMsg?.content)).toBe(true);
    const parts = Array.isArray(visionToolMsg?.content) ? visionToolMsg.content : [];
    expect(parts.some((p) => p.type === "image_url")).toBe(true);
  });
});

describe("adaptive tooling and stale context", () => {
  it("reclaims an obsolete read only after a successful write, including on a live cache hit", () => {
    const msgs: ChatMessage[] = [{role:"user",content:"fix it"}];
    const select = createContextSelector(32000, 50, 512, "", "", "E:/ws");
    function add(id:string, name:string, path:string, output:string) {
      msgs.push({role:"assistant",content:"",tool_calls:[{id,type:"function",function:{
        name, arguments: JSON.stringify({Path:path}),
      }}]}, {role:"tool",tool_call_id:id,content:output});
    }
    add("1","read_file","src/a.ts","File: a.ts\nold text");
    select(msgs);
    add("2","edit_file","src/a.ts","Error editing a.ts");
    expect(select(msgs).messages[2].content).toContain("old text");
    add("3","edit_file","E:/WS/src/a.ts","Applied 1 edit(s) to file");
    expect(select(msgs).messages[2].content).toContain("Outdated");
    expect(msgs[2].content).toContain("old text");
    msgs.push({role:"user",content:"next"});
    expect(createContextSelector(32000,50,512,"","","E:/ws")(msgs).messages[2].content).toContain("Outdated");
  });

  it("reduces the initial request for a small model while keeping file edits and deferred tools", async () => {
    async function request(smallModel: boolean) {
      const { llm, seenCalls } = createScriptedLlm([{ content: "ok" }]);
      await runAgent({ bridge: createMemoryBridge().bridge, llm, model: "fake", baseUrl: "http://test",
        workspacePath: "E:/ws", artifactsDir: "E:/tmp", conversationId: "1", mode: "auto",
        task: "fix a bug", smallModel, maxContext: 8192, messages: [{ role: "user", content: "fix a bug" }] });
      return seenCalls[0];
    }
    const full = await request(false);
    const small = await request(true);
    const names = small.tools?.map(t => t.function.name);
    expect(names).toEqual(expect.arrayContaining(["read_file", "write_file", "edit_file", "load_tools"]));
    expect(names).not.toContain("lsp");
    expect(JSON.stringify(small.tools).length).toBeLessThan(JSON.stringify(full.tools).length);
    expect(String(small.messages[0].content).length).toBeLessThan(String(full.messages[0].content).length);
  });

  it.each([true, false])("loads a missing schema without widening permissions (compact=%s)", async (smallModel) => {
    const {llm,seenCalls} = createScriptedLlm([
      {toolCalls:[{id:"1",name:"load_tools",argumentsRaw:'{"Names":"write_artifact"}'}]},
      {toolCalls:[{id:"2",name:"load_tools",argumentsRaw:'{"Names":"write_file"}'}]},
      {content:"ok"},
    ]);
    const {bridge,files} = createMemoryBridge();
    const result = await runAgent({bridge,llm,model:"fake",baseUrl:"http://test",workspacePath:"E:/ws",
      artifactsDir:"E:/tmp",conversationId:"1",mode:"plan",task:"hi",smallModel,messages:[{role:"user",content:"hi"}]});
    const names = seenCalls.map(c => c.tools?.map(t => t.function.name));
    expect(names[0]).not.toContain("write_artifact");
    expect(names[1]).toContain("write_artifact");
    expect(names[2]).not.toContain("write_file");
    expect(result.messages.some(m=>String(m.content).includes("Unknown or unavailable tool"))).toBe(true);
    expect(files.size).toBe(0);
  });

  it("keeps compact prompt free of hidden-tool guidance, hints load_tools, tolerates trailing comma, and preserves repaired args", async () => {
    const { llm, seenCalls } = createScriptedLlm([
      { toolCalls: [{ id: "d1", name: "find_files", argumentsRaw: "{}" }] },
      { toolCalls: [{ id: "d2", name: "load_tools", argumentsRaw: '{"Names":"find_files, ",}' }] },
      { content: "done" },
    ]);
    const { bridge } = createMemoryBridge();
    const res = await runAgent({
      bridge, llm, model: "fake", baseUrl: "http://127.0.0.1:8092/v1",
      workspacePath: "E:/ws", artifactsDir: "E:/tmp", conversationId: "1",
      mode: "auto", task: "fix bug", smallModel: true, intelligence: "off", maxContext: 4096,
      messages: [{ role: "user", content: "fix bug" }],
    });
    const sys = String(seenCalls[0].messages[0].content);
    expect(sys).not.toContain("background_task");
    expect(sys).not.toContain("## Task checks");
    expect(res.messages.find(m => m.tool_call_id === "d1")?.content).toContain('Call load_tools with Names="find_files"');
    const loadCall = res.messages.flatMap(m => m.tool_calls ?? []).find(c => c.id === "d2");
    expect(loadCall?.function.arguments).toBe('{"Names":"find_files, "}');
    expect(seenCalls[2].tools?.map(t => t.function.name)).toContain("find_files");
  });
});

it("a silent ten minute build releases the model until its single exit event",async()=>{
  vi.useFakeTimers();
  try{
    const {bridge}=createMemoryBridge();
    const {llm,seenCalls}=createScriptedLlm([{toolCalls:[{id:"build",name:"run_command",
      argumentsRaw:JSON.stringify({CommandLine:"npm run build",WaitMsBeforeAsync:500})}]},{content:"done"}]);
    const listeners=new Set<(e:{task_id:string;code:number})=>void>();
    let running=true;
    bridge.shellStart=async()=>"job";
    bridge.onShellExit=async cb=>{listeners.add(cb);return ()=>{listeners.delete(cb)}};
    bridge.shellStatus=async()=>({task_id:"job",running,exit_code:running?null:0,command:"build",cwd:"",output:running?"":"finished build"});
    const result=runAgent({bridge,llm,shellJobs:[],turnId:"one",conversationId:"chat",baseUrl:"http://test",
      workspacePath:"E:\\ws",artifactsDir:"E:\\art",model:"fake",mode:"auto",executionPolicy:"turbo",
      messages:[{role:"user",content:"build"}]});
    await vi.advanceTimersByTimeAsync(600000);
    expect(seenCalls).toHaveLength(1);
    expect(listeners.size).toBe(1);
    running=false;
    for(const cb of listeners)for(let i=0;i<2;i++)cb({task_id:"job",code:0});
    const out=await result;
    expect(out.messages.filter(m=>String(m.content).includes("finished build"))).toHaveLength(1);
    expect(seenCalls).toHaveLength(2);
    expect(listeners.size).toBe(0);
  }finally{vi.useRealTimers()}
});

it("preserves final-step answer when a detached job exits mid-stream and keeps research subagents local when cluster lacks search role",async()=>{
  const {bridge}=createMemoryBridge();
  const listeners=new Set<(e:{task_id:string;code:number})=>void>();
  let running=true;
  bridge.shellStart=async()=>"srv";
  bridge.onShellExit=async cb=>{listeners.add(cb);return ()=>{listeners.delete(cb)}};
  bridge.shellStatus=async()=>({task_id:"srv",running,exit_code:running?null:0,command:"vite",cwd:"",output:""});
  let step=0;
  const llm={
    chatCompletion:async()=>{
      step++;
      if(step===1)return {content:"",reasoningContent:"",finishReason:"stop",metrics:{},usage:{promptTokens:1,completionTokens:1,totalTokens:2},
        toolCalls:[{id:"c1",name:"run_command",argumentsRaw:JSON.stringify({CommandLine:"vite",WaitMsBeforeAsync:50})}]};
      running=false;
      for(const cb of listeners)cb({task_id:"srv",code:0});
      await Promise.resolve();
      return {content:"Final verified summary",reasoningContent:"",finishReason:"stop",metrics:{},usage:{promptTokens:1,completionTokens:1,totalTokens:2},toolCalls:[]};
    },
  };
  const out=await runAgent({bridge,llm:llm as never,shellJobs:[],turnId:"t-final",conversationId:"chat",baseUrl:"http://test",
    workspacePath:"E:\\ws",artifactsDir:"E:\\art",model:"fake",mode:"auto",executionPolicy:"turbo",maxSteps:2,
    messages:[{role:"user",content:"start server and summarize"}]});
  expect(out.finalText).toBe("Final verified summary");

  const seenEvents:string[]=[];
  let subStep=0;
  const subLlm={
    chatCompletion:async(req:{messages:{content:string}[]})=>{
      const txt=JSON.stringify(req.messages);
      if(txt.includes("Subagent Role: explorer")){
        return {content:"local research report",reasoningContent:"",finishReason:"stop",metrics:{},usage:{promptTokens:1,completionTokens:1,totalTokens:2},toolCalls:[]};
      }
      subStep++;
      if(subStep===1)return {content:"",reasoningContent:"",finishReason:"stop",metrics:{},usage:{promptTokens:1,completionTokens:1,totalTokens:2},
        toolCalls:[{id:"s1",name:"invoke_subagent",argumentsRaw:JSON.stringify({TypeName:"research",Role:"explorer",Prompt:"inspect code"})}]};
      return {content:"parent done",reasoningContent:"",finishReason:"stop",metrics:{},usage:{promptTokens:1,completionTokens:1,totalTokens:2},toolCalls:[]};
    },
  };
  const res=await runAgent({
    bridge,llm:subLlm as never,baseUrl:"http://test",workspacePath:"E:\\ws",artifactsDir:"E:\\art",
    conversationId:"chat",model:"fake",mode:"auto",executionPolicy:"turbo",maxSteps:4,
    messages:[{role:"user",content:"explore"}],
    onEvent:ev=>{seenEvents.push(ev.type)},
    cluster:{
      automatic:true,fallback:"wait",ru:false,
      nodes:[{id:"n1",name:"rev",address:"127.0.0.1:9842",model:"m",paused:false,slots:1,context:8192,tokens:512,seconds:60,
        projects:{"e:/ws":{roles:["review"],names:[],files:[]}}}],
      authorize:()=>true,approve:async()=>true,record:()=>{},
    },
  });
  expect(res.finalText).toBe("parent done");
  expect(seenEvents).toContain("subagent-start");
});

it("preserves requirements, pending steps and check references across two lossy summaries", async () => {
  const {llm} = createScriptedLlm([{content:"short"},{content:"short again"}]);
  const terms = ["Keep the public API", "No new dependencies", "Check Windows and Linux"];
  let history:ChatMessage[] = [
    {role:"system",content:"test"},
    {role:"user",content:terms.join(". ")},
    {role:"assistant",content:"",tool_calls:[
      {id:"p",type:"function",function:{name:"update_steps",arguments:'{"pending":"check docs"}'}},
      {id:"test17",type:"function",function:{name:"run_command",arguments:"{}"}},
    ]},
    {role:"tool",tool_call_id:"p",content:"ok"},
    {role:"tool",tool_call_id:"test17",content:"failed"},
  ];
  for (let i=0;i<2;i++) {
    history.push({role:"user",content:"extra"}, {role:"assistant",content:"working"},
      {role:"user",content:"continue"}, {role:"assistant",content:"ok"});
    const result = await compactMessagesIfNeeded(history,{llm,model:"fake",baseUrl:"http://fake",
      maxContext:8192,force:true,keepTail:2});
    expect(result.compacted).toBe(true);
    history=result.messages;
    for(const requirement of [...terms,"check docs","test17","failed"]) expect(history[1].content).toContain(requirement);
  }
});

it.each(["write_file", "edit_file"])("reports a blocked %s on memory as a tool failure", async name => {
  const { bridge, files } = createMemoryBridge();
  const { llm } = createScriptedLlm([
    { toolCalls: [{ id: "blocked", name, argumentsRaw: JSON.stringify({
      Path: "GLEIPNIR.md", ...(name === "write_file" ? { Content: "change" } : { Target: "a", Replacement: "b" }),
    }) }] },
    { content: "done" },
  ]);
  const onEvent = vi.fn();
  await runAgent({
    bridge, llm, isSubagent: true, onEvent, mode: "execute", model: "fake", intelligence: "off",
    workspacePath: "E:/ws", artifactsDir: "E:/tmp", baseUrl: "http://127.0.0.1:8092/v1",
    conversationId: "test", messages: [{ role: "user", content: "change settings" }],
  });
  expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({
    type: "tool-result", name, isError: true, output: expect.stringContaining("Subagents cannot modify"),
  }));
  expect(files.size).toBe(0);
});
