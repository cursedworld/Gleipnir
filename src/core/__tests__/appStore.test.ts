import { groupTimeline } from "../activity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../../store/appStore";
import { createEmptyConversation, saveConversation, recordShellExit, loadConversation } from "../conversations";
import { loadSettings, SWIFT_PACK } from "../settings";
import { vramThreshold } from "../resourceGuard";
import { McpHub } from "../mcp";
import { ModelManager } from "../model";
import type { ChatMessage } from "../llm";

const get = useAppStore.getState;
const bridge = get().bridge;
const files = new Map<string, string>();
const ready = { ...get().modelStatus, state: "ready" as const, modelId: "fake" };

function sse(content: string, finish_reason = "stop") {
  const data = JSON.stringify({ choices: [{ delta: { content }, finish_reason }] });
  return new Response(`data: ${data}\n\ndata: [DONE]\n\n`);
}

function call(name: string, args: object) {
  return `<tool_call>${JSON.stringify({ name, arguments: args })}</tool_call>`;
}

beforeEach(() => {
  files.clear();
  useAppStore.setState(useAppStore.getInitialState(), true);
  const settings = get().settings;
  useAppStore.setState({
    settings: { ...settings, model: { ...settings.model, provider: "openai-compatible" } },
    modelStatus: ready,
    activeConversation: createEmptyConversation("C:/ws"),
  });
  vi.spyOn(ModelManager.prototype, "checkNow").mockResolvedValue(ready);
  vi.spyOn(bridge, "insideWorkspace").mockImplementation(async (root, path) => path.startsWith(root + "/"));
  vi.spyOn(bridge, "projectRules").mockResolvedValue([]);
  vi.spyOn(bridge, "syntaxIssue").mockResolvedValue(null);
  vi.spyOn(bridge, "getAppDataDir").mockResolvedValue("C:/mock");
  vi.spyOn(bridge, "fsStat").mockImplementation(async (path) => ({
    exists: files.has(path) || path === "C:/mock/conversations",
    is_dir: path === "C:/mock/conversations", is_file: files.has(path),
    size: 0, modified_ms: 0,
  }));
  vi.spyOn(bridge, "fsListDir").mockImplementation(async (dir) =>
    [...files.keys()].filter((path) => path.startsWith(dir + "/")).map((path) => ({
      name: path.slice(dir.length + 1), path, is_dir: false, size: 0, modified_ms: 0,
    })),
  );
  vi.spyOn(bridge, "fsReadText").mockImplementation(async (path) => {
    if (!files.has(path)) throw new Error("missing");
    return { content: files.get(path)!, total_lines: 1 };
  });
  vi.spyOn(bridge, "fsWriteText").mockImplementation(async (path, content) => {
    files.set(path, content);
  });
  vi.spyOn(bridge, "fsRemoveFile").mockImplementation(async (path) => { files.delete(path); });
  vi.spyOn(bridge, "fetch").mockImplementation(async () => sse("done"));
});

afterEach(() => vi.restoreAllMocks());

describe("Basalt setup and switching", () => {
  it("registers a completed Q5 pack just once, without auto-start or switching", async () => {
    const setup = vi.spyOn(bridge, "basaltSetup").mockResolvedValue({
      exe: "E:/Ada/bin/basalt.exe", pack: "E:/Ada/models/Qwen4.basalt",
    });
    const start = vi.spyOn(ModelManager.prototype, "start").mockResolvedValue(ready);
    const original = get().settings.activeModelId;
    const options = { action: "pack" as const, root: "D:/sample/Basalt-Ada" };
    await get().setupBasalt(options);
    expect(setup).not.toHaveBeenCalled();
    useAppStore.setState({ modelStatus: { ...ready, state: "stopped", modelId: null } });
    await get().setupBasalt(options);
    await get().setupBasalt(options);
    expect(get().settings.models.filter(m => m.provider === "basalt")).toHaveLength(1);
    expect(get().settings.activeModelId).toBe(original);
    expect(start).not.toHaveBeenCalled();
    expect(get().setup.running).toBe(false);
  });

  it("keeps Swift and stock Q5 separate across verify, draft and restore", async () => {
    const root = "D:/sample/Basalt-Ada";
    const exe = root + "/bin/basalt.exe";
    const swift = root + "/models/" + SWIFT_PACK;
    const setup = vi.spyOn(bridge, "basaltSetup").mockResolvedValueOnce({
      exe, pack: root + "/models/stock.basalt",
    }).mockResolvedValueOnce({ exe, pack: swift })
      .mockResolvedValue({ exe, pack: swift.replace(/\//g, "\\") });
    const start = vi.spyOn(ModelManager.prototype, "start").mockResolvedValue(ready);
    const active = get().settings.activeModelId;
    useAppStore.setState({ modelStatus: { ...ready, state: "stopped", modelId: null } });
    await get().setupBasalt({ root, action: "pack" });
    for (const action of ["pack", "draft", "restore"] as const) {
      await get().setupBasalt({ root, action, variant: "swift" });
      expect(setup).toHaveBeenLastCalledWith({ root, action, variant: "swift" }, expect.any(Function));
    }
    const models = get().settings.models.filter(m => m.provider === "basalt");
    expect(models.map(m => m.basaltModelPath)).toEqual([root + "/models/stock.basalt", swift]);
    expect(models[1].name).toContain("Swift Heretic");
    expect(get().settings.activeModelId).toBe(active);
    expect(start).not.toHaveBeenCalled();
  });

  it("never launches another server beside an unmanaged process", async () => {
    const change = vi.fn();
    const current = get().settings;
    const other = { ...current.models[0], id: "other" };
    useAppStore.setState({ switchActiveModel: change, settings: { ...current, models: [...current.models, other] } });
    await get().switchEngine("other");
    expect(change).not.toHaveBeenCalled();
  });

  it("only restarts a managed model after the old endpoint is down", async () => {
    const current = get().settings;
    const other = { ...current.models[0], id: "other" };
    const start = vi.fn(async () => {});
    const change = vi.fn(async () => {
      useAppStore.setState({
        settings: { ...current, activeModelId: "other" },
        modelStatus: { ...ready, state: "stopped", modelId: null },
      });
    });
    useAppStore.setState({
      switchActiveModel: change, startModel: start, modelStatus: { ...ready, launchedMaxContext: 65536 },
      settings: { ...current, models: [...current.models, other] },
    });
    await get().switchEngine("other");
    expect(change).toHaveBeenCalledWith("other");
    expect(start).toHaveBeenCalledOnce();
  });
});

describe("chat lifecycle with offline SSE fixtures", () => {
  it("keeps the linked guard in sync through model edits, profile persistence and reload", async () => {
    const change = (patch: Partial<ReturnType<typeof get>["settings"]["model"]>) =>
      get().updateSettings({ ...get().settings, model: { ...get().settings.model, ...patch } });
    await change({ minVramMiB: null, customVramReserveMib: 500 });
    expect((await loadSettings(bridge)).models[0].customVramReserveMib).toBe(500);
    await change({ customVramReserveMib: 768 });
    expect(vramThreshold((await loadSettings(bridge)).model)).toBe(768);
    await change({ minVramMiB: 0 });
    const saved = await loadSettings(bridge);
    expect(vramThreshold(saved.model)).toBe(0);
    expect(saved.model.customVramReserveMib).toBe(768);
  });

  it("initializes once and opens the last valid interrupted session without auto-start", async () => {
    const chat = { ...get().activeConversation, recovery: { pendingTool: "run_command" } };
    await saveConversation(bridge, chat);
    const invalid = { id: "broken", updatedAt: chat.updatedAt + 1, title: "broken", workspacePath: "C:/ws" };
    files.set("C:/mock/conversations/broken.json", JSON.stringify(invalid));
    files.set("C:/mock/conversations/index.json", JSON.stringify([invalid, { ...chat, interrupted: true }]));
    files.set("C:/mock/settings.json", JSON.stringify({ settingsVersion: 2, model: { autoStart: true } }));
    const poll = vi.spyOn(ModelManager.prototype, "startPolling").mockImplementation(() => {});
    vi.spyOn(ModelManager.prototype, "subscribe").mockReturnValue(() => {});
    vi.spyOn(McpHub.prototype, "startAll").mockResolvedValue();
    vi.spyOn(McpHub.prototype, "subscribe").mockReturnValue(() => {});
    vi.spyOn(bridge, "onShellOutput").mockResolvedValue(() => {});
    vi.spyOn(bridge, "onShellExit").mockResolvedValue(() => {});
    vi.spyOn(bridge, "shellList").mockResolvedValue([]);
    const startModel = vi.fn();
    useAppStore.setState({ startModel, activeConversation: createEmptyConversation("C:/other") });
    vi.useFakeTimers();
    try {
      await Promise.all([get().init(), get().init()]);
      expect(poll).toHaveBeenCalledOnce();
      expect(get().settings.model.autoStart).toBe(true);
      expect(get().activeConversation.id).toBe(chat.id);
      expect(get().activeConversation.recovery).toEqual(chat.recovery);
      expect(ModelManager.prototype.checkNow).not.toHaveBeenCalled();
      expect(startModel).not.toHaveBeenCalled();
      expect(bridge.fetch).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("times the first request and visible response independently", async () => {
    await get().sendMessage("hello");
    const timing = get().responseTiming!;
    expect(timing.prepMs).toBeGreaterThanOrEqual(0);
    expect(timing.firstTokenMs).toBeGreaterThanOrEqual(0);
    expect(timing.textMs).toBeGreaterThanOrEqual(timing.prepMs);
  });

  it("rejects a truncated XML write and missing Content, but allows an explicit empty string", async () => {
    files.set("C:/ws/test.txt", "keep");
    const partial = "<tool_call><function=write_file><parameter=Path>test.txt</parameter>" +
      "<parameter=Overwrite>true</parameter><parameter=Content>cut";
    vi.mocked(bridge.fetch).mockResolvedValueOnce(sse(partial, "length"));
    await get().sendMessage("partial");
    expect(files.get("C:/ws/test.txt")).toBe("keep");
    const args = { Path: "test.txt", Overwrite: true };
    vi.mocked(bridge.fetch).mockResolvedValueOnce(sse(call("write_file", args)));
    await get().sendMessage("missing");
    expect(files.get("C:/ws/test.txt")).toBe("keep");
    vi.mocked(bridge.fetch).mockResolvedValueOnce(sse(call("write_file", { ...args, Content: "" })));
    await get().sendMessage("try to clear without reading");
    expect(files.get("C:/ws/test.txt")).toBe("keep");
    vi.mocked(bridge.fetch).mockResolvedValueOnce(sse(call("read_file", { Path: "test.txt" })))
      .mockResolvedValueOnce(sse(call("write_file", { ...args, Content: "" })));
    await get().sendMessage("clear");
    expect(files.get("C:/ws/test.txt")).toBe("");
  });

  it("consumes approval only on acceptance and exposes execution tools exactly for that run", async () => {
    useAppStore.setState({ settings: { ...get().settings, requirePlanApproval: true } });
    vi.mocked(bridge.fetch).mockResolvedValueOnce(sse(call("exit_plan_mode", { plan: "p" })));
    await get().sendMessage("plan");
    const plan = get().activeConversation.uiItems.find((i) => i.kind === "plan")!;
    useAppStore.setState({ modelStatus: { ...ready, state: "stopped", modelId: null } });
    vi.mocked(ModelManager.prototype.checkNow).mockResolvedValueOnce(get().modelStatus);
    await get().proceedPlan(plan.id);
    expect(get().activeConversation.uiItems.find((i) => i.id === plan.id)).toEqual(plan);
    useAppStore.setState({ modelStatus: ready });
    await get().proceedPlan(plan.id);
    expect(get().activeConversation.mode).toBe("execute");
    const request = JSON.parse(String(vi.mocked(bridge.fetch).mock.lastCall?.[1]?.body));
    expect(request.tools.some((t: { function: { name: string } }) => t.function.name === "write_file")).toBe(true);
    await get().sendMessage("another task");
    expect(get().activeConversation.mode).toBe("plan");
  });

  it("captures one native checkpoint before the first mutation and closes it on model error", async () => {
    vi.stubGlobal("isTauri", true);
    const invoke = vi.fn(async (_cmd: string, payload: { action: { kind: string } }) => {
      if (_cmd === "project_notes") return {revision:"",data:null};
      if (_cmd === "project_index") return { files: 0, hits: [] };
      if (payload.action.kind === "create") {
        expect(files.has("C:/ws/one")).toBe(false);
        return { id: "test-id", skipped: 0 };
      }
      if (payload.action.kind === "fileStats") return { added: 1, removed: 0, partial: false };
      expect(files.get("C:/ws/two")).toBe("ok");
      return { count: 2, skipped: 0, lines: { added: 2, removed: 0, partial: false } };
    });
    vi.stubGlobal("window", { __TAURI_INTERNALS__: { invoke } });
    try {
      await get().sendMessage("just chat");
      expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual(["project_index","project_notes"]);
      vi.mocked(bridge.fetch)
        .mockResolvedValueOnce(sse(call("write_file", { Path: "one", Content: "ok" }) +
          call("write_file", { Path: "two", Content: "ok" })))
        .mockRejectedValueOnce(new Error("offline"));
      await get().sendMessage("write two files");
      expect(invoke.mock.calls.filter(([cmd]) => cmd === "checkpoint").map(([, p]) => p.action.kind)).toEqual(["create", "fileStats", "fileStats", "finish"]);
      expect(get().checkpointId).toBe("test-id");
      expect(get().activeConversation.uiItems.filter(item => item.kind === "user")[1]).toMatchObject({
        activity: { changes: { count: 2, checkpointId: "test-id", lines: { added: 2, removed: 0 } } },
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["review", "disabled", "cancel"])("finishes a native edit and persists safely on %s", async (mode) => {
    vi.stubGlobal("isTauri", true);
    const invoke = vi.fn(async (cmd: string, payload: { action: { kind: string } }) => {
      if (cmd === "project_index") return { environment: ["package.json", "scripts=test"], hits: [{ path: "src/widget.ts", symbols: [{ name: "Widget", line: 1 }] }] };
      switch (payload.action.kind) {
        case "create": return { id: "edit" };
        case "fileStats": return { added: 1, removed: 0, partial: false };
        case "finish": return { count: 1, skipped: 0, lines: { added: 1, removed: 1, partial: false } };
        case "changes": return [{ path: "widget.ts", status: "ready", type: "modified" }];
        case "preview": return { before: "old", after: "const widget = 1" };
        default: throw new Error(cmd);
      }
    });
    vi.stubGlobal("window", { __TAURI_INTERNALS__: { invoke } });
    const { id } = get().activeConversation;
    const path = `C:/mock/conversations/${id}.json`;
    useAppStore.setState({ settings: { ...get().settings, selfReview: mode !== "disabled" } });
    let durable = false;
    try {
      vi.mocked(bridge.fetch)
        .mockResolvedValueOnce(sse(call("write_file", { Path: "widget.ts", Content: "const widget = 1" })))
        .mockResolvedValueOnce(sse("edited"))
        .mockImplementationOnce(async () => {
          const saved = JSON.parse(files.get(path)!);
          durable = !saved.recovery && saved.messages.slice(-1)[0].content === "edited" && get().reviewing;
          if (mode === "cancel") get().stopAgent();
          return sse("Review feedback");
        });
      await get().sendMessage("fix Widget");
      const requests = vi.mocked(bridge.fetch).mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
      expect(requests[0].messages[0].content).toContain("scripts=test");
      expect(requests[0].messages[0].content).not.toContain("src/widget.ts");
      expect(requests[0].messages[1].content).toContain("src/widget.ts");
      expect(requests[0].tools.some((t: { function: {name: string} }) => t.function.name === "project_search")).toBe(true);
      expect(requests).toHaveLength(mode === "disabled" ? 2 : 3);
      if (mode !== "disabled") {
        expect(durable).toBe(true);
        expect(requests[2].tools).toBeUndefined();
        expect(requests[2].messages[1].content).toContain("const widget = 1");
      }
      await get().selectChat(id);
      expect(get().activeConversation.recovery).toBeUndefined();
      expect(get().activeConversation.uiItems[0]).toMatchObject({
        activity: { changes: { count: 1, checkpointId: "edit", lines: { added: 1, removed: 1 } } },
      });
      expect(get().activeConversation.uiItems.some(i => i.kind === "review" && i.report.feedback === "Review feedback"))
        .toBe(mode === "review");
      expect(get().reviewing).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("ranks files against the original task after recovery", async () => {
    vi.stubGlobal("isTauri", true);
    const invoke = vi.fn(async (cmd:string,..._args:unknown[]) => cmd==="project_notes"?{revision:"",data:null}:{hits:[]});
    vi.stubGlobal("window", { __TAURI_INTERNALS__: { invoke } });
    try {
      vi.mocked(bridge.fetch).mockRejectedValueOnce(new Error("offline"));
      await get().sendMessage("fix Renderer");
      await get().selectChat(get().activeConversation.id);
      await get().sendMessage("resume", [], { resume: true });
      await get().sendMessage("continue", [], { continuation: true });
      const indexes=invoke.mock.calls.filter(([cmd])=>cmd==="project_index");
      expect(indexes).toHaveLength(3);
      expect(indexes[2][1]).toMatchObject({query:"fix Renderer"});
      expect(invoke.mock.calls.filter(([cmd])=>cmd==="project_notes")).toHaveLength(3);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("persists completed actions after a later connection failure", async () => {
    vi.mocked(bridge.fetch)
      .mockResolvedValueOnce(sse(call("write_file", { Path: "out", Content: "ok" })))
      .mockRejectedValueOnce(new Error("offline"));
    await get().sendMessage("write");
    const conv = get().activeConversation;
    const saved = JSON.parse(files.get(`C:/mock/conversations/${conv.id}.json`)!);
    expect(files.get("C:/ws/out")).toBe("ok");
    expect(saved.messages.map((m: ChatMessage) => m.role)).toEqual(["system", "user", "assistant", "tool"]);
    expect(saved.messages[3].tool_call_id).toBe(saved.messages[2].tool_calls[0].id);
  });

  it("recovers mid-batch without replaying the unknown action or losing earlier results", async () => {
    const { id } = get().activeConversation;
    const path = `C:/mock/conversations/${id}.json`;
    let crashSnapshot = "";
    vi.mocked(bridge.fsWriteText).mockImplementation(async (file, content) => {
      if (file === "C:/ws/two") crashSnapshot = files.get(path)!;
      files.set(file, content);
    });
    vi.mocked(bridge.fetch).mockResolvedValueOnce(sse(["one", "two", "three"]
      .map((Path) => call("write_file", { Path, Content: "ok" })).join("")));
    await get().sendMessage("write three", [], {
      onAccepted: () => expect(JSON.parse(files.get(path)!)).toMatchObject({
        messages: [{ role: "user", content: "write three" }], recovery: {},
      }),
    });
    expect(JSON.parse(files.get(path)!).recovery).toBeUndefined();
    files.set(path, crashSnapshot);
    vi.mocked(bridge.fetch).mockClear();
    vi.mocked(bridge.fsWriteText).mockClear();
    await get().selectChat(id);
    const chat = get().activeConversation;
    expect(chat.recovery?.pendingTool).toBe("write_file");
    expect(chat.uiItems.slice(-1)[0]).toMatchObject({ kind: "tool", done: true, isError: true });
    const results = chat.messages.filter((m) => m.role === "tool");
    expect(results.map((m) => m.tool_call_id)).toEqual(chat.messages[2].tool_calls?.map((tc) => tc.id));
    expect(results[0].content).toContain("one");
    expect(results[1].content).toContain("Outcome unknown");
    expect(results[2].content).toContain("Not executed");
    expect(bridge.fetch).not.toHaveBeenCalled();
    expect(bridge.fsWriteText).not.toHaveBeenCalled();
    await get().sendMessage("verify and resume", [], { resume: true });
    expect(bridge.fetch).toHaveBeenCalledOnce();
    expect(vi.mocked(bridge.fsWriteText).mock.calls.every(([p]) => p.startsWith("C:/mock/"))).toBe(true);
    expect(JSON.parse(files.get(path)!).recovery).toBeUndefined();
    // The unobserved write must not become a confirmed completion on resume.
    expect(get().activeConversation.messages.slice(-1)[0]?.content).toMatch(/\((?:requirements|требования)\)/);
    expect(get().activeConversation.uiItems.some(item=>item.kind==="requirements" &&
      item.report.rows.some(row=>row.state==="unchecked"))).toBe(true);
  });

  it("prevents mutations when progress cannot be persisted", async () => {
    vi.mocked(bridge.fsWriteText).mockImplementation(async (path, content) => {
      if (content.includes('"pendingTool":')) throw new Error("disk full");
      files.set(path, content);
    });
    vi.mocked(bridge.fetch).mockResolvedValueOnce(sse(call("write_file", { Path: "fail", Content: "x" })));
    await get().sendMessage("write");
    expect(files.has("C:/ws/fail")).toBe(false);
    expect(get().isRunning).toBe(false);
    expect(get().activeConversation.uiItems.slice(-1)[0]).toMatchObject({ text: expect.stringContaining("disk full") });
  });

  it("keeps a resumable turn when the memory guard stops generation", async () => {
    vi.mocked(bridge.fetch).mockImplementationOnce(async () => {
      get().stopAgent("memory");
      throw new Error("aborted");
    });
    await get().sendMessage("render");
    expect(get().activeConversation.recovery).toBeDefined();
    expect(get().conversations[0].interrupted).toBe(true);
  });

  it("allows dismissal without model access or deleting chat history", async () => {
    vi.mocked(bridge.fetch).mockRejectedValueOnce(new Error("offline"));
    await get().sendMessage("original request");
    expect(get().conversations[0].interrupted).toBe(true);
    const { id, messages } = get().activeConversation;
    await get().dismissRecovery();
    await get().selectChat(id);
    expect(get().conversations[0].interrupted).toBe(false);
    expect(get().activeConversation.recovery).toBeUndefined();
    expect(get().activeConversation.messages).toEqual(messages);
    expect(bridge.fetch).toHaveBeenCalledOnce();
  });

  it("saves a manual continuation notice on loop stop without reporting a crash", async () => {
    vi.mocked(bridge.fetch).mockImplementation(async () => sse(call("list_dir", { Path: "." })));
    await get().sendMessage("repeat");
    expect(bridge.fetch).toHaveBeenCalledTimes(4);
    await get().selectChat(get().activeConversation.id);
    expect(get().activeConversation.uiItems.slice(-1)[0]).toMatchObject({ action: "continue" });
    expect(get().activeConversation.recovery).toBeUndefined();
    expect(get().isRunning).toBe(false);
  });

  it("pairs cancelled tools without executing them", async () => {
    vi.mocked(bridge.fetch).mockResolvedValueOnce(sse(
      call("list_dir", { Path: "." }) + call("write_file", { Path: "skip", Content: "bad" }),
    ));
    const unsubscribe = useAppStore.subscribe((s) => {
      if (s.activeConversation.uiItems.some((i) => i.kind === "tool" && i.done)) s.stopAgent();
    });
    try {
      await get().sendMessage("cancel");
    } finally {
      unsubscribe();
    }
    const messages = get().activeConversation.messages;
    const ids = messages.find((m) => m.tool_calls)?.tool_calls?.map((tc) => tc.id);
    expect(ids).toHaveLength(2);
    expect(messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id)).toEqual(ids);
    expect(files.has("C:/ws/skip")).toBe(false);
    expect(get().activeConversation.recovery).toBeUndefined();
  });

  it("accepts one concurrent send and leaves unaccepted drafts intact", async () => {
    const accepted = vi.fn();
    const ignored = vi.fn();
    await Promise.all([
      get().sendMessage("one", [], { onAccepted: accepted }),
      get().sendMessage("two", [], { onAccepted: ignored }),
    ]);
    expect(accepted).toHaveBeenCalledOnce();
    expect(ignored).not.toHaveBeenCalled();
    expect(bridge.fetch).toHaveBeenCalledOnce();
    const status = { ...ready, state: "stopped" as const, modelId: null };
    useAppStore.setState({ modelStatus: status });
    vi.mocked(ModelManager.prototype.checkNow).mockResolvedValueOnce(status);
    await get().sendMessage("offline", [], { onAccepted: ignored });
    expect(ignored).not.toHaveBeenCalled();
    expect(get().isRunning).toBe(false);
  });

  it("keeps the lock through saving and releases it after a failed save", async () => {
    let release!: () => void;
    const saving = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(bridge.fsWriteText).mockImplementationOnce(async () => {
      await saving;
      throw new Error("disk full");
    });
    const accepted = vi.fn();
    const pending = get().sendMessage("first", [], { onAccepted: accepted });
    await vi.waitFor(() => expect(bridge.fsWriteText).toHaveBeenCalled());
    expect(get().isRunning).toBe(true);
    await get().sendMessage("blocked");
    release();
    await pending;
    expect(accepted).not.toHaveBeenCalled();
    expect(bridge.fetch).not.toHaveBeenCalled();
    expect(get().isRunning).toBe(false);
    expect(get().activeConversation.uiItems).toContainEqual(
      expect.objectContaining({ kind: "notice", text: expect.stringContaining("disk full") }),
    );
  });

  it("retains each result when fallback tool IDs repeat", async () => {
    vi.mocked(bridge.fetch)
      .mockResolvedValueOnce(sse(call("list_dir", { Path: "dir1" })))
      .mockResolvedValueOnce(sse(call("list_dir", { Path: "dir2" })));
    await get().sendMessage("list");
    const cards = get().activeConversation.uiItems.filter((i) => i.kind === "tool");
    expect(cards[0].output).toContain("dir1");
    expect(cards[1].output).toContain("dir2");
    expect(cards[0].callId).not.toBe(cards[1].callId);
  });

  it("refreshes newly installed skills before sending without restarting the app", async () => {
    const root = "C:/mock/skills";
    const skill = root + "/SKILL.md";
    const cfg = get().settings;
    useAppStore.setState({ settings: { ...cfg, skills: { ...cfg.skills, roots: [root] } } });
    files.set(root, "");
    vi.mocked(bridge.fsStat).mockImplementation(async (path) => ({
      exists: files.has(path), is_dir: path === root, is_file: path !== root, size: 0, modified_ms: 0,
    }));
    await get().reloadSkills();
    expect(get().skills).toEqual([]);
    files.set(skill, "---\nname: threejs-custom\ndescription: local\n---\n");
    await get().sendMessage("Use Three.js");
    expect(get().skills[0].name).toBe("threejs-custom");
    const call = JSON.parse(String(vi.mocked(bridge.fetch).mock.lastCall?.[1]?.body));
    expect(call.messages[0].content).toContain("threejs-custom");
    files.delete(skill);
    await get().reloadSkills(true);
    expect(get().skills).toEqual([]);
  });

  it("loads matching project memory, skills and counter after deleting the current chat", async () => {
    const next = { ...createEmptyConversation("C:/other"), lastContextTokens: 42 };
    await saveConversation(bridge, next);
    await saveConversation(bridge, get().activeConversation);
    await get().reloadMemory();
    useAppStore.setState({ lastContextTokens: 9000, skills: [
      { name: "old", description: "", path: "old", root: "C:/ws", enabled: true, deprecated: false },
    ] });
    await get().deleteChat(get().activeConversation.id);
    expect(get().activeConversation.id).toBe(next.id);
    expect(get().memoryBundle?.projectPath).toBe("C:/other/GLEIPNIR.md");
    expect(get().lastContextTokens).toBe(42);
    expect(get().skills).toEqual([]);
  });

  it.each([8192, 65536])("checks manual compaction boundaries and reload at %i tokens", async (maxContext) => {
    const settings = get().settings;
    useAppStore.setState({ settings: { ...settings, model: { ...settings.model, maxContext, smallModel: false } } });
    const messages: ChatMessage[] = [{ role: "system", content: "prompt" }];
    for (let i = 0; i < 8; i++) messages.push({ role: i % 2 ? "assistant" : "user", content: "text ".repeat(100) });
    const conv = { ...get().activeConversation, messages, lastContextTokens: 15000 };
    // A single exchange cannot be split on either profile.
    useAppStore.setState({ activeConversation: { ...conv, messages: messages.slice(0, 3) } });
    await get().compactActiveChat();
    expect(bridge.fetch).not.toHaveBeenCalled();
    // Short CPU profiles retain two messages. Larger windows retain four.
    useAppStore.setState({ activeConversation: { ...conv, messages: messages.slice(0, 5) } });
    await get().compactActiveChat();
    expect(bridge.fetch).toHaveBeenCalledTimes(maxContext === 8192 ? 1 : 0);
    expect(get().activeConversation.messages).toHaveLength(maxContext === 8192 ? 4 : 5);
    useAppStore.setState({ activeConversation: conv });
    await get().compactActiveChat();
    const count = get().lastContextTokens;
    expect(count).toBeLessThan(15000);
    expect(get().activeConversation.messages).toHaveLength(6);
    await get().selectChat(conv.id);
    expect(get().lastContextTokens).toBe(count);
  });
});

it("validates a CPU endpoint before stopping the owned server and probing a new address",async()=>{
  const settings=get().settings;
  const model={...settings.model,provider:"cpu" as const,baseUrl:"http://127.0.0.1:8092/v1"};
  useAppStore.setState({settings:{...settings,model},modelStatus:{...ready,launchedMaxContext:8192}});
  const stop=vi.spyOn(ModelManager.prototype,"stop").mockResolvedValue();
  const change=(baseUrl:string)=>get().updateSettings({...get().settings,model:{...model,baseUrl}});
  await expect(change("")).rejects.toThrow(/CPU/);
  expect(stop).not.toHaveBeenCalled();
  await change("http://127.0.0.1:8100/v1");
  expect(stop).toHaveBeenCalledOnce();
  expect(get().modelStatus.state).toBe("stopped");
  expect(ModelManager.prototype.checkNow).toHaveBeenCalledWith({forceImmediate:true});
});

it("stores an inactive chat exit once, restores it only to its owner and never replays",async()=>{
  const chat=createEmptyConversation("C:/ws");
  chat.shellJobs=[{id:"job",chat:chat.id,turn:"one",kind:"server",state:"running",command:"serve",detached:true,started:1,changed:1}];
  const row={task_id:"job",command:"serve",cwd:"C:/ws",running:false,exit_code:0,output:"inactive123"};
  vi.spyOn(bridge,"shellList").mockResolvedValue([row]);
  const start=vi.spyOn(bridge,"shellStart");
  await saveConversation(bridge,chat);
  await Promise.all([recordShellExit(bridge,chat.id,row),recordShellExit(bridge,chat.id,row)]);
  await get().sendMessage("other");
  expect(JSON.stringify(get().activeConversation.messages)).not.toContain("inactive123");
  await get().activateChat((await loadConversation(bridge,chat.id))!);
  await get().sendMessage("continue");
  await get().sendMessage("again");
  expect(JSON.stringify(get().activeConversation.messages).match(/inactive123/g)).toHaveLength(1);
  expect((await loadConversation(bridge,chat.id))?.shellJobs?.[0].delivered).toBe(true);
  expect(start).not.toHaveBeenCalled();
});

it.each(["current","stale","disabled","external"])("selects project notes just for the local request (%s)",async scenario=>{
 vi.stubGlobal("isTauri",true);
 const marker="unique-note-content";
 const data=JSON.stringify({schema:1,enabled:scenario!=="disabled",notes:[{
   id:crypto.randomUUID(),topic:"renderer",text:marker,source:"src/a.ts",digest:"a".repeat(64),
   created:Date.now(),checked:Date.now(),author:"user",paused:false,pinned:false
 }]});
 const invoke=vi.fn(async (command:string,payload:{action:{kind:string}})=>{
  if(command==="project_notes"){
    if(payload.action.kind==="check")return [(scenario==="stale"?"b":"a").repeat(64)];
    return {revision:"r",data};
  }
  return {hits:[]};
 });
 vi.stubGlobal("window",{__TAURI_INTERNALS__:{invoke}});
 const settings=get().settings;
 useAppStore.setState({settings:{...settings,model:{...settings.model,
   baseUrl:scenario==="external"?"https://example.invalid/v1":"http://127.0.0.1:8000/v1"}}});
 try {
  await get().sendMessage("Inspect renderer");
  const bodies=vi.mocked(bridge.fetch).mock.calls.map(([,init])=>String(init?.body));
  expect(bodies.length).toBeGreaterThan(0);
  expect(bodies.some(body=>body.includes(marker))).toBe(scenario==="current");
  expect(JSON.stringify(get().activeConversation)).not.toContain(marker);
  expect([...files.values()].join("")).not.toContain(marker);
  if(scenario==="external")expect(invoke.mock.calls.some(([name])=>name==="project_notes")).toBe(false);
 }finally{vi.unstubAllGlobals();}
});

it("requires per-change memory consent even in Turbo",async()=>{
 useAppStore.setState({settings:{...get().settings,executionPolicy:"turbo"}});
 vi.mocked(bridge.fetch)
   .mockResolvedValueOnce(sse(call("save_memory",{Scope:"chat",Entry:"Avoid magic numbers"})))
   .mockResolvedValueOnce(sse("done"));
 const run=get().sendMessage("remember a chat preference");
 try {
  await vi.waitFor(()=>expect(get().pendingApproval?.request.kind).toBe("memory"));
  expect(get().pendingApproval?.request.detail).toContain("Avoid magic numbers");
  expect(get().activeConversation.pinnedMemory??"").toBe("");
 }finally{
  get().resolveApproval("deny");
  await run;
 }
 expect(get().activeConversation.pinnedMemory??"").toBe("");
 expect(get().activeConversation.uiItems.some(i=>i.kind==="tool" && i.memoryUpdated)).toBe(false);
});

it.each([false, true])("offers memory on ordinary tasks and keeps approved changes visible after reload (compact %s)",async smallModel=>{
 const settings=get().settings;
 useAppStore.setState({settings:{...settings,smartContext:true,model:{...settings.model,smallModel,maxContext:8192}}});
 const entry="Run renderer tests with the local fixture";
 const args={Scope:"lesson_project",Entry:entry,Topic:"renderer"};
 vi.mocked(bridge.fetch)
  .mockResolvedValueOnce(sse(call("save_memory",args)))
  .mockResolvedValueOnce(sse("done"));
 const run=get().sendMessage("Fix the renderer");
 try {
  await vi.waitFor(()=>expect(get().pendingApproval?.request.kind).toBe("memory"));
  const body=JSON.parse(String(vi.mocked(bridge.fetch).mock.calls[0][1]?.body));
  expect(body.tools.some((t:{function:{name:string}})=>t.function.name==="save_memory")).toBe(true);
  expect(body.messages[0].content).toContain("lesson_project");
  expect(files.has("C:/ws/.gleipnir/lessons.md")).toBe(false);
 } finally {
  get().resolveApproval("allow");
  await run;
 }
 const path="C:/ws/.gleipnir/lessons.md";
 expect(files.get(path)).toContain(entry);
 expect(get().memoryBundle?.projectLessons[0].text).toContain(entry);
 const restored=await loadConversation(bridge,get().activeConversation.id);
 const rows=groupTimeline(restored!.uiItems);
 expect(rows.filter(i=>i.kind==="tool" && i.memoryUpdated)).toHaveLength(1);
 expect(JSON.stringify(restored!.messages)).not.toContain("Updated memory");
});

it("leaves duplicates and zero removals unmarked",async()=>{
 const path="C:/ws/GLEIPNIR.md";
 files.set(path,"- Local test fixture\n");
 vi.mocked(bridge.fetch)
   .mockResolvedValueOnce(sse(call("save_memory",{Scope:"project",Entry:"Local test fixture"})))
   .mockResolvedValueOnce(sse(call("remove_memory",{Scope:"project",Match:"absent"})))
   .mockResolvedValueOnce(sse("done"));
 await get().sendMessage("Review memory");
 const items=get().activeConversation.uiItems.filter(i=>i.kind==="tool");
 expect(items).toHaveLength(2);
 expect(items.every(i=>i.done&&!i.isError&&!i.memoryUpdated)).toBe(true);
 expect(files.get(path)).toBe("- Local test fixture\n");
});

it("persists an approved project fact after reading its source and uses it next turn",async()=>{
 vi.stubGlobal("isTauri",true);
 const text="Use the renderer fixture";
 const content="fixture=renderer";
 files.set("C:/ws/config.txt",content);
 const hash=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(content))),
   n=>n.toString(16).padStart(2,"0")).join("");
 let data=JSON.stringify({schema:1,enabled:true,notes:[]});
 const invoke=vi.fn(async (command:string,{action}:{action:{kind:string;data:string}})=>{
  if(command==="project_notes"){
   if(action.kind==="check")return [hash];
   if(action.kind==="store") data=action.data;
   return {revision:"r",data};
  }
  if(command==="checkpoint")return {id:"fake",count:0,skipped:0};
  return {hits:[]};
 });
 vi.stubGlobal("window",{__TAURI_INTERNALS__:{invoke}});
 const settings=get().settings;
 useAppStore.setState({settings:{...settings,model:{...settings.model,baseUrl:"http://127.0.0.1:8000/v1"}}});
 vi.mocked(bridge.fetch)
  .mockResolvedValueOnce(sse(call("read_file",{Path:"config.txt"})))
  .mockResolvedValueOnce(sse(call("save_memory",{Scope:"fact",Entry:text,Topic:"renderer",Source:"config.txt"})))
  .mockResolvedValueOnce(sse("done"));
 try {
  const run=get().sendMessage("Inspect renderer");
  try {
   await vi.waitFor(()=>expect(get().pendingApproval?.request.kind).toBe("memory"));
   expect(JSON.parse(data).notes).toHaveLength(0);
  } finally {
   get().resolveApproval("allow");
   await run;
  }
  expect(JSON.parse(data).notes[0]).toMatchObject({text,author:"agent",digest:hash});
  const rows=groupTimeline(get().activeConversation.uiItems);
  expect(rows.some(i=>i.kind==="tool" && i.memoryUpdated)).toBe(true);
  await get().sendMessage("Inspect renderer again");
  const body=JSON.parse(String(vi.mocked(bridge.fetch).mock.lastCall?.[1]?.body));
  expect(body.messages[0].content).toContain(text);
 } finally {vi.unstubAllGlobals();}
});

it("never marks a failed write as Updated memory", async () => {
 const write = bridge.fsWriteText;
 const original = vi.mocked(write).getMockImplementation()!;
 vi.mocked(write).mockImplementation(async (file, ...args) => {
   if (file === "C:/ws/GLEIPNIR.md") throw Error("Disk full");
   return original(file, ...args);
 });
 vi.mocked(bridge.fetch)
  .mockResolvedValueOnce(sse(call("save_memory",{Scope:"project",Entry:"Check the renderer"})))
  .mockResolvedValueOnce(sse("done"));
 const run=get().sendMessage("Remember our rule");
 try {
  await vi.waitFor(()=>expect(get().pendingApproval?.request.kind).toBe("memory"));
 } finally {
  get().resolveApproval("allow");
  await run;
 }
 const item=get().activeConversation.uiItems.find(i=>i.kind==="tool");
 expect(item).toMatchObject({done:true,isError:true,output:expect.stringContaining("Disk full")});
 expect(item?.memoryUpdated).toBeFalsy();
});
