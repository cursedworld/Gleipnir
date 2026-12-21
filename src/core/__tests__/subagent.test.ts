import { describe, expect, it } from "vitest";
import { runAgent, type AgentEvent } from "../agent";
import { TaskQueue } from "../background";
import type { HostBridge } from "../bridge";
import type { LlmCallOptions, LlmClient, LlmResponse } from "../llm";
import { loadSettings } from "../settings";

function createMemoryBridge(): HostBridge {
  return {
    getAppDataDir: async () => "E:\\AppData\\gleipnir",
    fsReadText: async () => ({ content: "print('hi')", total_lines: 1 }),
    fsWriteText: async () => {},
    fsListDir: async () => [
      { name: "hello.py", path: "E:\\ws\\hello.py", is_dir: false, size: 15, modified_ms: 0 },
    ],
    fsStat: async () => ({ exists: true, is_dir: true, is_file: false, size: 0, modified_ms: 0 }),
    fsRemoveFile: async () => {},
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
    fetch: async () => new Response(""),
  } as unknown as HostBridge;
}

function createScriptedLlm(responses: Array<Partial<LlmResponse>>): {
  llm: LlmClient;
  calls: LlmCallOptions[];
} {
  let idx = 0;
  const calls: LlmCallOptions[] = [];
  const llm = {
    chatCompletion: async (opts: LlmCallOptions): Promise<LlmResponse> => {
      calls.push(opts);
      const next = responses[idx++] ?? { content: "done" };
      return {
        content: next.content ?? "",
        reasoningContent: "",
        toolCalls: next.toolCalls ?? [],
        usage: { promptTokens: 40, completionTokens: 20, totalTokens: 60, estimated: true },
        metrics: {
          ttftMs: 5,
          totalMs: 20,
          decodeTps: 100,
          toolCallSource: (next.toolCalls?.length ?? 0) > 0 ? "structured" : "none",
        },
        finishReason: "stop",
      };
    },
  } as unknown as LlmClient;
  return { llm, calls };
}

describe("subagents and run_workflow", () => {
  it("runs a research subagent with read-only tools and emits subagent events", async () => {
    const events: AgentEvent[] = [];
    const { llm, calls } = createScriptedLlm([
      // 1. Parent invokes research subagent
      {
        toolCalls: [
          {
            id: "c_parent_1",
            name: "invoke_subagent",
            argumentsRaw: JSON.stringify({
              TypeName: "research",
              Name: "Лира",
              Role: "Explorer",
              Prompt: "List workspace files",
            }),
          },
        ],
      },
      // 2. Child calls list_dir
      {
        toolCalls: [
          {
            id: "c_child_1",
            name: "list_dir",
            argumentsRaw: JSON.stringify({ Path: "." }),
          },
        ],
      },
      // 3. Child returns summary
      { content: "Found 1 file: hello.py (15 B)." },
      // 4. Parent replies using child report
      { content: "Subagent reported: hello.py." },
    ]);

    const res = await runAgent({
      bridge: createMemoryBridge(),
      llm,
      baseUrl: "http://127.0.0.1:8088/v1",
      model: "fake",
      workspacePath: "E:\\ws",
      artifactsDir: "E:\\AppData\\gleipnir\\brain\\c1",
      conversationId: "c1",
      mode: "execute",
      messages: [{ role: "user", content: "Explore workspace" }],
      environment: "package.json · scripts=test",
      reasoningEffort: "off",
      topP: 0.85,
      onEvent: (e) => events.push(e),
    });

    expect(res.finalText).toBe("Subagent reported: hello.py.");
    expect(events.some((e) => e.type === "subagent-start" && e.role === "Explorer" && e.name === "Лира")).toBe(true);
    expect(events.some((e) => e.type === "subagent-event")).toBe(true);
    expect(events.some((e) => e.type === "subagent-end" && e.name === "Лира" && e.output.includes("hello.py"))).toBe(
      true,
    );

    // Child call (#2, index 1) should only have read-only research tools and no invoke_subagent
    const childToolNames = (calls[1].tools ?? []).map((t) => t.function.name);
    expect(calls[1].messages[0].content).toContain("scripts=test");
    expect(calls[1]).toMatchObject({ reasoningEffort: "off", topP: 0.85 });
    expect(childToolNames).toContain("list_dir");
    expect(childToolNames).not.toContain("write_file");
    expect(childToolNames).not.toContain("invoke_subagent");
  });

  it("rejects TypeName='self' when parent is in plan mode", async () => {
    const { llm } = createScriptedLlm([
      {
        toolCalls: [
          {
            id: "c1",
            name: "invoke_subagent",
            argumentsRaw: JSON.stringify({
              TypeName: "self",
              Role: "Editor",
              Prompt: "Edit files",
            }),
          },
        ],
      },
      { content: "Cannot edit in plan mode." },
    ]);

    const res = await runAgent({
      bridge: createMemoryBridge(),
      llm,
      baseUrl: "http://127.0.0.1:8088/v1",
      model: "fake",
      workspacePath: "E:\\ws",
      artifactsDir: "E:\\AppData\\gleipnir\\brain\\c1",
      conversationId: "c1",
      mode: "plan",
      messages: [{ role: "user", content: "Plan edit" }],
    });

    const toolMsg = res.messages.find((m) => m.role === "tool");
    expect(toolMsg?.content).toContain("not allowed in plan mode");
  });

  it("executes run_workflow tasks sequentially and synthesizes with Aggregate", async () => {
    const { llm, calls } = createScriptedLlm([
      // 1. Parent calls run_workflow
      {
        toolCalls: [
          {
            id: "wf_1",
            name: "run_workflow",
            argumentsRaw: JSON.stringify({
              Tasks: [
                { Name: "Север", Role: "Audit A", Prompt: "Check A", TypeName: "research" },
                { Role: "Audit B", Prompt: "Check B", TypeName: "research" },
              ],
              Aggregate: "Combine A and B into one line.",
            }),
          },
        ],
      },
      // 2. Task 1 reply
      { content: "Result A ok" },
      // 3. Task 2 reply
      { content: "Result B ok" },
      // 4. Aggregate synthesis call
      { content: "Combined: A ok + B ok." },
      // 5. Parent final answer
      { content: "Workflow finished: A ok + B ok." },
    ]);

    const res = await runAgent({
      bridge: createMemoryBridge(),
      llm,
      baseUrl: "http://127.0.0.1:8088/v1",
      model: "fake",
      workspacePath: "E:\\ws",
      artifactsDir: "E:\\AppData\\gleipnir\\brain\\c1",
      conversationId: "c1",
      mode: "execute",
      messages: [{ role: "user", content: "Run workflow" }],
    });

    expect(calls).toHaveLength(5);
    // Call 4 (index 3) is the aggregate synthesis call with no tools
    expect(calls[3].tools).toBeUndefined();
    const wfToolMsg = res.messages.find((m) => m.role === "tool" && m.tool_call_id === "wf_1");
    expect(wfToolMsg?.content).toContain("Combined: A ok + B ok.");
    expect(wfToolMsg?.content).toContain("Север · Audit A");
    expect(wfToolMsg?.content).toContain("Task 2: Audit B");
    expect(res.finalText).toBe("Workflow finished: A ok + B ok.");
  });

  it("enforces subagentMaxSteps and wraps up on the final step with toolChoice='none'", async () => {
    const events: AgentEvent[] = [];
    const { llm, calls } = createScriptedLlm([
      // 1. Parent invokes subagent
      {
        toolCalls: [
          {
            id: "inv_1",
            name: "invoke_subagent",
            argumentsRaw: JSON.stringify({
              TypeName: "research",
              Name: "Аудитор",
              Role: "Code Auditor",
              Prompt: "Audit files",
            }),
          },
        ],
      },
      // 2. Child step 1 (tool call allowed)
      {
        toolCalls: [{ id: "ch_1", name: "list_dir", argumentsRaw: JSON.stringify({ Path: "." }) }],
      },
      // 3. Child step 2 (tool call allowed)
      {
        toolCalls: [{ id: "ch_2", name: "read_file", argumentsRaw: JSON.stringify({ Path: "hello.py" }) }],
      },
      // 4. Child step 3 (final step: toolChoice='none', returns report even with spurious tool call)
      {
        content: "Final audit report: hello.py looks clean.",
        toolCalls: [{ id: "ch_spurious", name: "list_dir", argumentsRaw: JSON.stringify({ Path: "." }) }],
      },
      // 5. Parent final answer
      { content: "Done reviewing." },
    ]);

    const res = await runAgent({
      bridge: createMemoryBridge(),
      llm,
      baseUrl: "http://127.0.0.1:8088/v1",
      model: "fake",
      workspacePath: "E:\\ws",
      artifactsDir: "E:\\AppData\\gleipnir\\brain\\c1",
      conversationId: "c1",
      mode: "execute",
      maxSteps: 20,
      subagentMaxSteps: 3,
      messages: [{ role: "user", content: "Run audit" }],
      onEvent: (e) => events.push(e),
    });

    expect(res.finalText).toBe("Done reviewing.");
    // Child calls are indices 1, 2, 3
    expect(calls[1].toolChoice).toBe("auto");
    expect(calls[2].toolChoice).toBe("auto");
    expect(calls[3].toolChoice).toBe("none");
    // Tools remain present on final step to preserve KV-cache prefix
    expect(calls[3].tools && calls[3].tools.length).toBeGreaterThan(0);
    const wrapMsg = calls[3].messages[calls[3].messages.length - 1];
    expect(wrapMsg.role).toBe("user");
    expect(String(wrapMsg.content)).toContain("Final step reached");

    // Spurious tool call ch_spurious must NOT have been executed
    const childToolStarts = events.filter(
      (e) => e.type === "subagent-event" && e.event.type === "tool-start",
    );
    expect(childToolStarts).toHaveLength(2);

    const endEv = events.find((e) => e.type === "subagent-end");
    expect(endEv?.type === "subagent-end" ? endEv.outcome : "missing").toBeUndefined();
    expect(endEv?.type === "subagent-end" ? endEv.output : "").toContain("Final audit report");
  });

  it("marks subagent failed without executing tools if final step emits empty text and a tool call", async () => {
    const events: AgentEvent[] = [];
    const { llm, calls } = createScriptedLlm([
      {
        toolCalls: [
          {
            id: "inv_2",
            name: "invoke_subagent",
            argumentsRaw: JSON.stringify({
              TypeName: "research",
              Role: "Auditor",
              Prompt: "Audit",
            }),
          },
        ],
      },
      {
        toolCalls: [{ id: "ch_1", name: "list_dir", argumentsRaw: JSON.stringify({ Path: "." }) }],
      },
      {
        content: "",
        toolCalls: [{ id: "ch_2", name: "list_dir", argumentsRaw: JSON.stringify({ Path: "." }) }],
      },
      { content: "Recovered." },
    ]);

    await runAgent({
      bridge: createMemoryBridge(),
      llm,
      baseUrl: "http://127.0.0.1:8088/v1",
      model: "fake",
      workspacePath: "E:\\ws",
      artifactsDir: "E:\\AppData\\gleipnir\\brain\\c1",
      conversationId: "c1",
      mode: "execute",
      maxSteps: 10,
      subagentMaxSteps: 2,
      messages: [{ role: "user", content: "Run audit" }],
      onEvent: (e) => events.push(e),
    });

    expect(calls[2].toolChoice).toBe("none");
    const childToolStarts = events.filter(
      (e) => e.type === "subagent-event" && e.event.type === "tool-start",
    );
    expect(childToolStarts).toHaveLength(1);
    const endEv = events.find((e) => e.type === "subagent-end");
    expect(endEv?.type === "subagent-end" ? endEv.outcome : undefined).toBe("failed");
  });

  it("defaults and clamps subagentMaxSteps in loadSettings and propagates to TaskQueue", async () => {
    const baseBridge = createMemoryBridge();
    const defaults = await loadSettings({
      ...baseBridge,
      fsStat: async () => ({ exists: false, is_dir: false, is_file: false, size: 0, modified_ms: 0 }),
    });
    expect(defaults.model.subagentMaxSteps).toBe(40);

    const low = await loadSettings({
      ...baseBridge,
      fsStat: async () => ({ exists: true, is_dir: false, is_file: true, size: 50, modified_ms: 0 }),
      fsReadText: async () => ({
        content: JSON.stringify({ settingsVersion: 6, model: { subagentMaxSteps: 1 } }),
        total_lines: 1,
      }),
    });
    expect(low.model.subagentMaxSteps).toBe(5);

    const high = await loadSettings({
      ...baseBridge,
      fsStat: async () => ({ exists: true, is_dir: false, is_file: true, size: 50, modified_ms: 0 }),
      fsReadText: async () => ({
        content: JSON.stringify({ settingsVersion: 6, model: { subagentMaxSteps: 999 } }),
        total_lines: 1,
      }),
    });
    expect(high.model.subagentMaxSteps).toBe(200);

    let capturedSteps = 0;
    const queue = new TaskQueue(
      "turn1",
      async (row) => {
        capturedSteps = row.limit.steps;
        return "ok";
      },
      () => {},
      undefined,
      undefined,
      35,
    );
    const id = queue.start("analysis", "Check module");
    await queue.results(id, true);
    expect(capturedSteps).toBe(35);
    queue.close();
  });
});
