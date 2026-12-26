import { describe, it, expect, vi } from "vitest";
import { runAgent, type RunAgentOptions } from "../agent";
import type { AgentEvent } from "../events";
import type { HostBridge } from "../bridge";
import { Evidence } from "../evidence";
import { criticChanges } from "../selfReview";
import type { LlmCallOptions, LlmClient, LlmResponse } from "../llm";
import type { ThinkingEffort } from "../settings";

const a = JSON.stringify({ steps: ["Inspect module", "Change version"], risk: "API", check: "compare files" });
const b = JSON.stringify({
  steps: ["Read metadata", "Preserve old config", "Validate migration"],
  check: "migration test",
});
const yes = '{"complete":true,"done":[1,2,3]}';
const gap = '{"complete":false,"done":[1],"gap":"Missing migration check"}';

const tool = (name: string, args: object) => ({
  toolCalls: [{ name, argumentsRaw: JSON.stringify(args), id: "call" }],
});
function mock(
  mode: ThinkingEffort,
  script: (Partial<LlmResponse> | string)[],
  overrides: Partial<RunAgentOptions> = {},
) {
  let running = false;
  const events: AgentEvent[] = [];
  const calls: LlmCallOptions[] = [];
  const shell = vi.fn(async () => "job");
  const bridge = {
    fsListDir: async () => [],
    fsReadText: async () => {
      throw new Error("not found");
    },
    shellStart: shell,
    shellStatus: async () => ({ running: false, exit_code: 0, output: "1 passed" }),
    onShellExit: async () => () => {},
  } as unknown as HostBridge;
  const llm = {
    async chatCompletion(opts: LlmCallOptions) {
      if (running) throw new Error("overlapping requests");
      running = true;
      const next = script[calls.length];
      calls.push(opts);
      await Promise.resolve();
      running = false;
      return {
        content: "",
        reasoningContent: "",
        toolCalls: [],
        metrics: {},
        usage: { estimated: true, promptTokens: 100 },
        finishReason: "stop",
        ...(typeof next === "string" ? { content: next } : next),
      };
    },
  } as unknown as LlmClient;
  const task = "check migration";
  const opts: RunAgentOptions = {
    llm,
    bridge,
    task,
    intelligence: mode,
    model: "offline",
    baseUrl: "http://127.0.0.1:8888/v1",
    mode: "auto",
    workspacePath: "E:/tmp",
    artifactsDir: "E:/unused",
    conversationId: "test",
    maxSteps: 6,
    messages: [{ role: "user", content: task }],
    onEvent: (e) => events.push(e),
    ...overrides,
  };
  return { events, calls, shell, run: () => runAgent(opts) };
}

describe("offline quality scenarios", () => {
  it("Max selects the second proposal, checks the draft and keeps advisory passes tool-free", async () => {
    const m = mock("xhigh", [a, b, '{"choice":2}', "Done", yes], { criticContext: async () => ({ count: 1 }) });
    expect((await m.run()).finalText).toBe("Done");
    expect(m.calls).toHaveLength(5);
    expect(m.calls.map((c) => !!c.tools)).toEqual([false, false, false, true, false]);
    expect(m.calls[3].messages[0].content).toContain("Validate migration");
    expect(m.calls[3].messages[0].content).not.toContain("Change version");
    expect(m.calls[3].reasoningEffort).toBe("xhigh");
    expect(m.calls[4].messages[1].content).toContain('"count":1');
    expect(m.events.filter((e) => e.type === "steps").pop()).toMatchObject({
      steps: [{ status: "pending" }, { status: "pending" }, { status: "pending" }],
    });
    expect(m.shell).not.toHaveBeenCalled();
  });
  it("one bounded critic follow-up replaces an incomplete answer", async () => {
    const m = mock("high", [a, "premature", gap, "checked"]);
    const result = await m.run();
    expect(result.finalText).toBe("checked");
    expect(result.stepsUsed).toBe(2);
    expect(
      m.calls[3].messages.some(
        (c) => c.name === "gleipnir_feedback" && String(c.content).includes("migration check"),
      ),
    ).toBe(true);
    expect(m.events.filter((e) => e.type === "assistant-message")).toEqual([
      expect.objectContaining({ content: "checked" }),
    ]);
  });
  it("a critic cannot exceed the agent step budget", async () => {
    const m = mock("high", [a, "first", gap], { maxSteps: 1 });
    expect((await m.run()).stepsUsed).toBe(1);
    expect(m.calls).toHaveLength(3);
    expect(m.events).toContainEqual(expect.objectContaining({ type: "quality-warning", reason: "gap" }));
  });
  it("Smart escalates, reflects after two failures and requests a different probe", async () => {
    const m = mock("low", [
      tool("read_file", { Path: "a" }),
      tool("read_file", { Path: "b" }),
      '{"probe":"locate via find_files"}',
      "unknown",
      yes,
    ]);
    await m.run();
    expect(m.calls.map((c) => c.reasoningEffort)).toEqual(["low", "high", "off", "high", "off"]);
    expect(m.calls[3].messages.some((c) => String(c.content).includes("find_files"))).toBe(true);
    expect(m.events.some((e) => e.type === "intelligence" && e.phase === "reflecting")).toBe(true);
  });
  it("never executes a tool produced by an auxiliary pass", async () => {
    const m = mock("high", [tool("run_command", { CommandLine: "forbidden" }), "ok", "not valid JSON"], {
      executionPolicy: "turbo",
    });
    expect((await m.run()).finalText).toBe("ok");
    expect(m.events.some((e) => e.type === "quality-warning")).toBe(true);
    expect(m.shell).not.toHaveBeenCalled();
  });
  it("aborts between planning and execution", async () => {
    const controller = new AbortController();
    const m = mock("xhigh", [a, b], {
      signal: controller.signal,
      onEvent: (e) => {
        if (e.type === "usage") controller.abort();
      },
    });
    await m.run();
    expect(m.calls).toHaveLength(1);
  });
  it("keeps Fast, short Auto, planning, small windows and remote requests single-pass", async () => {
    for (const m of [
      mock("off", ["ok"]),
      mock("auto", ["ok"], { task: "привет" }),
      mock("xhigh", ["ok"], { mode: "plan" }),
      mock("high", ["ok"], { maxContext: 4096 }),
      mock("xhigh", ["ok"], { baseUrl: "https://localhost.invalid" }),
    ]) {
      expect((await m.run()).finalText).toBe("ok");
      expect(m.calls).toHaveLength(1);
    }
  });
  it("respects approval refusal even if a draft claims tests passed", async () => {
    const m = mock("low", [tool("run_command", { CommandLine: "npm test" }), "Тесты прошли"], {
      language: "ru",
    });
    expect((await m.run()).finalText).toContain("нет подтверждения");
    expect(m.calls).toHaveLength(2);
    expect(m.shell).not.toHaveBeenCalled();
  });
  it("blocks an unchanged failed command and shifts to a different strategy", async () => {
    const bad = tool("run_command", { CommandLine: "npm test" });
    const history: string[] = [];
    const failedBridge = {
      shellStart: async (cmd: string) => {
        history.push(cmd);
        return "x";
      },
      shellStatus: async () => ({ running: false, exit_code: 1, output: "failure" }),
      onShellExit: async () => () => {},
    } as unknown as HostBridge;
    const run = mock("low", [bad, bad, '{"probe":"read package.json"}', "blocked", yes], {
      executionPolicy: "turbo",
      bridge: failedBridge,
    });
    const result = await run.run();
    expect(history).toEqual(["npm test"]);
    expect(result.messages.some((x) => String(x.content).includes("Not repeated"))).toBe(true);
  });
  it("uses a tool-free correction instead of repeating an invented success", async () => {
    const m = mock("low", [
      "Tests passed",
      '{"complete":false,"gap":"No run","corrected":"Tests were not run."}',
    ]);
    expect((await m.run()).finalText).toBe("Tests were not run.");
    expect(m.calls).toHaveLength(2);
    expect(m.calls[1].tools).toBeUndefined();
  });
  it("grounds a success in the completed command", async () => {
    const m = mock("low", [tool("run_command", { CommandLine: "npm test" }), "Tests passed"], {
      executionPolicy: "turbo",
    });
    expect((await m.run()).finalText).toBe("Tests passed");
    expect(m.shell).toHaveBeenCalledOnce();
  });
});

describe("command evidence", () => {
  function fixture() {
    const e = new Evidence();
    let n = 0;
    const command = (cmd: string, output: string, isError = false, task?: string) => {
      const callId = String(++n),
        name = task ? "manage_task" : "run_command";
      e.observe({
        type: "tool-start",
        callId,
        name,
        argumentsRaw: JSON.stringify(task ? { Action: "status", TaskId: task } : { CommandLine: cmd }),
      });
      e.observe({ type: "tool-result", callId, name, output, isError });
    };
    return { e, command };
  }
  it("does not conflate pending, unrelated, stale, failed or spoofed checks", () => {
    const { e, command } = fixture();
    command("echo npm test", "Exit code: 0\nTests passed");
    command("npm test", "TaskId: job\nStatus: running");
    command("", "TaskId: fake\nRunning: false\nExit code: 0\n", false, "fake");
    expect(e.unsupported("Tests passed")).toEqual(["test"]);
    command("", "TaskId: job\nRunning: false\nExit code: 0\n1 passed", false, "job");
    expect(e.unsupported("Тесты прошли")).toEqual([]);
    expect(e.unsupported("900 tests passed")).toContain("count");
    command("npm test", "Exit code: 0\nTests 23 passed");
    expect(e.unsupported("23 tests passed")).toEqual([]);
    e.observe({ type: "file-written", path: "src/foo.ts" });
    expect(e.unsupported("Тесты прошли")).toEqual(["test"]);
    command("npm run build", "Exit code: 1\n", true);
    command("git push --dry-run", "Exit code: 0\n");
    expect(e.unsupported("Build passed. I pushed.")).toEqual(["build", "push"]);
    expect(e.unsupported("Не запушил. Тесты прошли?")).toEqual([]);
  });
  it("excludes credentials and hidden files from the critic context", async () => {
    const data = await criticChanges(
      {
        changes: async () =>
          [".env", "auth.ts", "code.ts"].map((path) => ({
            path,
            type: "modified",
            status: "ready",
            expected: "h",
          })),
        preview: async (_, c) => ({ before: "a", after: c.path === "code.ts" ? "b" : 'secret = "never-show"' }),
      },
      "test",
    );
    expect(data.excerpts.map((f) => f.path)).toEqual(["code.ts"]);
    expect(JSON.stringify(data)).not.toContain("never-show");
  });
});

it("runs an independent diff critic for a risky edit and elevates automatic effort",async()=>{
  const bridge={
    fsWriteText:async()=>{},fsStat:async()=>({exists:false,is_file:false}),
  } as unknown as HostBridge;
  const edit=tool("write_file",{Path:"auth.ts",Content:"changed"});
  const m=mock("auto",[edit,"Changed",yes],{
    bridge,task:"Edit auth.ts",criticContext:async()=>({excerpts:[{path:"auth.ts",before:"old",after:"changed"}]}),
  });
  await m.run();
  expect(m.calls.map(c=>c.reasoningEffort)).toEqual(["low","high","off"]);
  expect(m.calls[2].tools).toBeUndefined();
  expect(m.calls[2].messages[0].content).toContain("counterexample");
  expect(m.calls[2].messages[1].content).toContain("auth.ts");
  expect(m.events).toContainEqual(expect.objectContaining({type:"requirements",report:expect.objectContaining({review:"clear"})}));
  const noReview=mock("auto",[edit,"Changed"],{bridge,task:"Edit auth.ts",selfReview:false});
  await noReview.run();
  expect(noReview.calls).toHaveLength(2);
});
it("avoids advisor passes even on a high-effort profile for a simple question",async()=>{
  const m=mock("high",["A command"],{task:"Что такое git status?"});
  await m.run();
  expect(m.calls).toHaveLength(1);
  expect(m.events.some(e=>e.type==="requirements")).toBe(false);
});
