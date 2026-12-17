import { describe, expect, it, vi } from "vitest";
import { runAgent } from "../agent";
import type { HostBridge } from "../bridge";
import { pruneOldImagesInMessages } from "../context";
import {
  createEmptyConversation,
  listConversations,
  loadConversation,
  saveConversation,
} from "../conversations";
import type { AgentEvent } from "../events";
import { LlmClient, type ChatMessage } from "../llm";
import { ModelManager } from "../model";
import { CURRENT_SETTINGS_VERSION, loadSettings } from "../settings";

function createFsMockBridge(fetchImpl?: HostBridge["fetch"]): {
  bridge: HostBridge;
  files: Map<string, string>;
  readCounts: Map<string, number>;
} {
  const files = new Map<string, string>();
  const readCounts = new Map<string, number>();
  const norm = (p: string) => p.replace(/\\/g, "/").toLowerCase();

  const bridge: HostBridge = {
    getAppDataDir: async () => "C:\\AppData\\Gleipnir",
    fsReadText: async (p) => {
      const k = norm(p);
      readCounts.set(k, (readCounts.get(k) ?? 0) + 1);
      const val = files.get(k);
      if (val === undefined) throw new Error(`ENOENT: ${p}`);
      return { content: val, total_lines: val.split("\n").length };
    },
    fsWriteText: async (p, content) => {
      files.set(norm(p), content);
    },
    fsListDir: async (dir) => {
      const prefix = norm(dir).replace(/\/+$/, "") + "/";
      const out: Array<{ name: string; path: string; is_dir: boolean; size: number; modified_ms: number }> = [];
      for (const [k, v] of files.entries()) {
        if (k.startsWith(prefix)) {
          const rest = k.slice(prefix.length);
          if (!rest.includes("/")) {
            out.push({
              name: rest,
              path: `${dir}\\${rest}`,
              is_dir: false,
              size: v.length,
              modified_ms: Date.now(),
            });
          }
        }
      }
      return out;
    },
    fsStat: async (p) => {
      const k = norm(p);
      if (files.has(k)) {
        return { exists: true, is_dir: false, is_file: true, size: files.get(k)!.length, modified_ms: 0 };
      }
      const prefix = k.replace(/\/+$/, "") + "/";
      for (const key of files.keys()) {
        if (key.startsWith(prefix)) {
          return { exists: true, is_dir: true, is_file: false, size: 0, modified_ms: 0 };
        }
      }
      return { exists: false, is_dir: false, is_file: false, size: 0, modified_ms: 0 };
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
    fetch: fetchImpl ?? (async () => new Response("", { status: 200 })),
  };

  return { bridge, files, readCounts };
}

describe("image pruning, monotonic context tracking, conversation slimming & autoStart migration", () => {
  it("pruneOldImagesInMessages keeps all user images and only the latest 2 tool images", () => {
    const mkImg = (id: string) => ({
      type: "image_url" as const,
      image_url: { url: `data:image/png;base64,${id}_${"A".repeat(100)}` },
    });

    const msgs: ChatMessage[] = [
      { role: "system", content: "sys" },
      {
        role: "user",
        content: [{ type: "text", text: "Reference photo" }, mkImg("user_ref")],
      },
      { role: "tool", tool_call_id: "t1", content: [{ type: "text", text: "render 1" }, mkImg("tool1")] },
      { role: "tool", tool_call_id: "t2", content: [{ type: "text", text: "render 2" }, mkImg("tool2")] },
      { role: "tool", tool_call_id: "t3", content: [{ type: "text", text: "render 3" }, mkImg("tool3")] },
      { role: "tool", tool_call_id: "t4", content: [{ type: "text", text: "render 4" }, mkImg("tool4")] },
    ];

    const pruned = pruneOldImagesInMessages(msgs, 2);
    // User reference photo untouched
    expect(Array.isArray(pruned[1].content)).toBe(true);
    // Tool 1 and Tool 2 stripped to text note
    expect(typeof pruned[2].content).toBe("string");
    expect(String(pruned[2].content)).toContain("Earlier tool image omitted");
    expect(typeof pruned[3].content).toBe("string");
    // Tool 3 and Tool 4 kept inline
    expect(Array.isArray(pruned[4].content)).toBe(true);
    expect(Array.isArray(pruned[5].content)).toBe(true);
  });

  it("tracks context fill monotonically across reasoning (<think>) and multi-step tool turns without backward drops", async () => {
    let callIdx = 0;
    const sseTurns = [
      // Turn 1: huge reasoning block (transient) + small tool call + exact server usage
      [
        `data: {"choices":[{"delta":{"reasoning_content":"${"thinking ".repeat(600)}"}}]}`,
        `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"list_dir","arguments":"{\\"Path\\":\\".\\"}"}}]}}]}`,
        `data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":12000,"completion_tokens":1500,"total_tokens":13500}}`,
        "data: [DONE]",
      ].join("\n\n") + "\n\n",
      // Turn 2: reasoning + final text + exact server usage
      [
        `data: {"choices":[{"delta":{"reasoning_content":"${"verify ".repeat(300)}"}}]}`,
        `data: {"choices":[{"delta":{"content":"All done."},"finish_reason":"stop"}],"usage":{"prompt_tokens":12250,"completion_tokens":600,"total_tokens":12850}}`,
        "data: [DONE]",
      ].join("\n\n") + "\n\n",
    ];

    const { bridge } = createFsMockBridge(async () => {
      const payload = sseTurns[Math.min(callIdx++, sseTurns.length - 1)];
      return new Response(payload, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    });

    const llm = new LlmClient(bridge);
    const observedCtx: number[] = [];
    const onEvent = (ev: AgentEvent) => {
      if (ev.type === "context-update") observedCtx.push(ev.estimatedContextTokens);
      if (ev.type === "stream-stats") observedCtx.push(ev.liveContextTokens);
      if (ev.type === "usage") observedCtx.push(ev.estimatedContextTokens);
    };

    await runAgent({
      bridge,
      llm,
      baseUrl: "http://127.0.0.1:8088/v1",
      model: "qwen4",
      workspacePath: "E:\\Proj",
      artifactsDir: "C:\\AppData\\Gleipnir\\brain\\c1",
      conversationId: "c1",
      mode: "auto",
      messages: [{ role: "user", content: "Inspect workspace" }],
      maxContext: 65536,
      autoCompactEnabled: false,
      onEvent,
    });

    expect(observedCtx.length).toBeGreaterThanOrEqual(4);
    // Every single reported context token value must be monotonic non-decreasing (no 20% -> 19.5% bounce)
    for (let i = 1; i < observedCtx.length; i++) {
      expect(observedCtx[i]).toBeGreaterThanOrEqual(observedCtx[i - 1]);
    }
    // Anchored near server prompt_tokens (~12,250+), NOT spiked by +1500 transient thinking then dropped
    expect(observedCtx[observedCtx.length - 1]).toBeGreaterThanOrEqual(12250);
    expect(observedCtx[observedCtx.length - 1]).toBeLessThan(13200);
  });

  it("slims inline base64 images on saveConversation and uses conversations/index.json for fast listConversations", async () => {
    const { bridge, files, readCounts } = createFsMockBridge();
    const conv = createEmptyConversation("E:\\Proj", "auto");
    conv.title = "Vision test";
    conv.lastContextTokens = 18500;
    conv.uiItems = [
      {
        id: "u1",
        kind: "user",
        content: "Check this",
        createdAt: Date.now(),
        attachments: [
          {
            id: "a1",
            name: "ref.png",
            path: "E:\\Proj\\ref.png",
            mimeType: "image/png",
            isImage: true,
            size: 50000,
            dataUrl: "data:image/png;base64," + "B".repeat(50_000),
          },
        ],
      },
      {
        id: "t1",
        kind: "tool",
        callId: "c1",
        name: "read_file",
        argumentsRaw: "{}",
        output: "ok",
        images: ["data:image/png;base64," + "C".repeat(50_000)],
        imagePaths: ["E:\\Proj\\out.png"],
        done: true,
      },
    ];

    await saveConversation(bridge, conv);

    // Persisted JSON must NOT contain the giant base64 strings for items with disk paths
    const rawSaved = files.get(`c:/appdata/gleipnir/conversations/${conv.id.toLowerCase()}.json`)!;
    expect(rawSaved).toBeTruthy();
    expect(rawSaved.length).toBeLessThan(2000);
    expect(rawSaved).not.toContain("BBBBBBBBBB");
    expect(rawSaved).not.toContain("CCCCCCCCCC");

    const loaded = await loadConversation(bridge, conv.id);
    expect(loaded?.lastContextTokens).toBe(18500);

    // First listConversations builds index.json
    const list1 = await listConversations(bridge);
    expect(list1).toHaveLength(1);
    expect(list1[0].id).toBe(conv.id);
    expect(files.has("c:/appdata/gleipnir/conversations/index.json")).toBe(true);

    // Second listConversations reads index.json WITHOUT re-reading the chat JSON
    const chatKey = `c:/appdata/gleipnir/conversations/${conv.id.toLowerCase()}.json`;
    const readsBefore = readCounts.get(chatKey) ?? 0;
    const list2 = await listConversations(bridge);
    expect(list2).toHaveLength(1);
    expect(readCounts.get(chatKey)).toBe(readsBefore);
  });

  it("rebuilds a stale index when a newer chat was committed before a crash", async () => {
    const { bridge } = createFsMockBridge();
    const conv = createEmptyConversation("C:/project");
    await saveConversation(bridge, conv);
    await listConversations(bridge);
    const list = bridge.fsListDir;
    bridge.fsListDir = async (dir) => (await list(dir)).map((entry) => ({
      ...entry, modified_ms: entry.name === "index.json" ? 1 : 2,
    }));
    await bridge.fsWriteText(`C:/AppData/Gleipnir/conversations/${conv.id}.json`,
      JSON.stringify({ ...conv, title: "Recovered" }), true);
    expect((await listConversations(bridge))[0].title).toBe("Recovered");
  });

  it("migrates legacy settingsVersion < 2 autoStart: true to false, while preserving explicit v2 opt-in", async () => {
    const { bridge, files } = createFsMockBridge();
    // Legacy settings.json without settingsVersion and with autoStart: true
    files.set(
      "c:/appdata/gleipnir/settings.json",
      JSON.stringify({ model: { autoStart: true, maxContext: 262144 } }),
    );

    const migrated = await loadSettings(bridge);
    expect(migrated.settingsVersion).toBe(CURRENT_SETTINGS_VERSION);
    expect(migrated.model.autoStart).toBe(false);
    expect(migrated.model.maxContext).toBe(262144);
    expect(migrated.memory.autoLearnEnabled).toBe(true);

    // Verify persisted on disk with settingsVersion: 2
    const persisted = JSON.parse(files.get("c:/appdata/gleipnir/settings.json")!);
    expect(persisted.settingsVersion).toBe(CURRENT_SETTINGS_VERSION);
    expect(persisted.model.autoStart).toBe(false);

    // Explicit opt-in on settingsVersion >= 2 must be preserved
    files.set(
      "c:/appdata/gleipnir/settings.json",
      JSON.stringify({ settingsVersion: CURRENT_SETTINGS_VERSION, model: { autoStart: true } }),
    );
    const optedIn = await loadSettings(bridge);
    expect(optedIn.model.autoStart).toBe(true);
  });

  it("deduplicates concurrent ModelManager.checkNow() calls via checkPromise", async () => {
    let fetchCount = 0;
    const { bridge } = createFsMockBridge(async () => {
      fetchCount++;
      await new Promise((r) => setTimeout(r, 30));
      return new Response(JSON.stringify({ data: [{ id: "qwen4-35b" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const mgr = new ModelManager(bridge);
    const [a, b] = await Promise.all([mgr.checkNow(), mgr.checkNow()]);
    expect(fetchCount).toBe(1);
    expect(a.state).toBe("ready");
    expect(b.state).toBe("ready");
    expect(b.modelId).toBe("qwen4-35b");
    vi.restoreAllMocks();
  });
});
