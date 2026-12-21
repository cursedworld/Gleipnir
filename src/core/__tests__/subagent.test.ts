import { describe, expect, it } from "vitest";
import { runAgent, type AgentEvent } from "../agent";
import type { HostBridge } from "../bridge";
import type { LlmCallOptions, LlmClient, LlmResponse } from "../llm";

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
});
