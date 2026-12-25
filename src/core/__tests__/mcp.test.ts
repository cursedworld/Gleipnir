import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { NodeBridge } from "../../../scripts/nodeBridge";
import { runAgent } from "../agent";
import type { HostBridge } from "../bridge";
import type { LlmCallOptions, LlmClient, LlmResponse } from "../llm";
import { createCallMcpTool, createMcpDirectTools, McpHub, planMcp } from "../mcp";
import { importExternalMcps, parseMcpJsonSnippet } from "../mcpConfig";

const FIXTURE_PATH = path.resolve(process.cwd(), "scripts", "fixtures", "echo-mcp.mjs");

describe("McpHub stdio, HTTP, direct tools, and multi-app import", () => {
  it("prioritizes relevant tools beyond the first 40 and discovers omitted schemas without calling them", async () => {
    const entries = Array.from({ length: 70 }, (_, i) => ({
      server: "Other", name: `unused_${i}`, description: "An unrelated tool. ".repeat(10),
      inputSchema: { properties: { detail: { type: "string" } } },
    }));
    entries.push({ ...entries[0], server: "UnityMCP", name: "get_scene", description: "Scene tree" });
    const hub = { callToolRich: vi.fn(async () => ({ text: "result" })) };
    const catalog = planMcp(entries, "Unity get_scene", 8192, hub);
    expect(catalog.direct).toEqual([]);
    expect(catalog.hint).toContain("get_scene");
    const other = planMcp(entries, "unused_1", 8192, hub);
    expect(other.section).toEqual(catalog.section);
    expect(other.tools.map(t => t.name)).toEqual(catalog.tools.map(t => t.name));
    expect(other.hint).not.toEqual(catalog.hint);
    expect(catalog.direct.reduce((n, t) => n + t.tokens, 0)).toBeLessThanOrEqual(614);
    expect(catalog.section).not.toContain("unrelated");
    const search = catalog.tools.find(t => t.name === "search_mcp_tools")!;
    const schema = await search.execute({ Query: "unused_65" }, {} as never);
    expect(JSON.parse(String(schema))).toMatchObject({ ServerName: "Other", ToolName: "unused_65",
      schema: { properties: { detail: { type: "string" } } } });
    expect(hub.callToolRich).not.toHaveBeenCalled();
    await catalog.tools.find(t => t.name === "call_mcp_tool")!.execute({
      ServerName: "Other", ToolName: "unused_65", Arguments: { detail: "ok" },
    }, {} as never);
    expect(hub.callToolRich).toHaveBeenCalledWith("Other", "unused_65", { detail: "ok" });
  });

  it("pages oversized schemas and keeps direct calls distinct across name collisions", async () => {
    const hub = { callToolRich: vi.fn(async () => ({ text: "ok" })) };
    const entries = ["a.b", "a-b", "a_b"].map(server => ({ server, name: "check",
      description: "check", inputSchema: { properties: {} } }));
    const large = { server: "large", name: "big", description: "big",
      inputSchema: { properties: { argument: { description: "x".repeat(13000) + "end-of-schema" } } } };
    const catalog = planMcp([...entries, large], "check", 32768, hub);
    const tools = catalog.tools.filter(t => t.name.startsWith("mcp__"));
    expect(new Set(tools.map(t => t.name)).size).toBe(3);
    for (const tool of tools) await tool.execute({}, {} as never);
    expect(hub.callToolRich.mock.calls).toEqual(entries.map(t => [t.server, "check", {}]));
    const search = catalog.tools.find(t => t.name === "search_mcp_tools")!;
    expect(await search.execute({ Query: "big" }, {} as never)).toContain("Offset=6000");
    expect(await search.execute({ Query: "big", Offset: 12000 }, {} as never)).toContain("end-of-schema");
  });

  it("spawns echo-mcp.mjs, exposes direct OpenAI tools, and round-trips Cyrillic via agent", async () => {
    const bridge = new NodeBridge();
    const hub = new McpHub(bridge);

    try {
      await hub.startAll({
        mcpServers: {
          echo_srv: {
            command: "node",
            args: [FIXTURE_PATH],
            enabled: true,
          },
        },
      });

      expect(hub.hasReadyServers()).toBe(true);
      const statuses = hub.getStatuses();
      expect(statuses).toHaveLength(1);
      expect(statuses[0].name).toBe("echo_srv");
      expect(statuses[0].status).toBe("ready");
      expect(statuses[0].toolCount).toBe(1);
      expect(statuses[0].tools[0].name).toBe("echo");
      expect(hub.describeForPrompt()).toContain("echo_srv: echo");

      // Direct MCP tool wrapper exposes real schema + invokes hub
      const directTools = createMcpDirectTools(hub);
      expect(directTools).toHaveLength(1);
      expect(directTools[0].name).toBe("mcp__echo_srv__echo");
      const directResult = await directTools[0].execute({ text: "блендер" }, {} as never);
      expect(directResult).toBe("блендер");

      // Through runAgent calling the direct MCP tool
      let step = 0;
      const fakeLlm = {
        chatCompletion: async (_opts: LlmCallOptions): Promise<LlmResponse> => {
          step++;
          if (step === 1) {
            return {
              content: "",
              reasoningContent: "",
              toolCalls: [
                {
                  id: "mcp_1",
                  name: "mcp__echo_srv__echo",
                  argumentsRaw: JSON.stringify({ text: "тест" }),
                },
              ],
              usage: { promptTokens: 50, completionTokens: 20, totalTokens: 70, estimated: true },
              metrics: { ttftMs: 5, totalMs: 10, decodeTps: 100, toolCallSource: "structured" },
              finishReason: "tool_calls",
            };
          }
          return {
            content: "MCP echo returned: тест",
            reasoningContent: "",
            toolCalls: [],
            usage: { promptTokens: 60, completionTokens: 10, totalTokens: 70, estimated: true },
            metrics: { ttftMs: 5, totalMs: 10, decodeTps: 100, toolCallSource: "none" },
            finishReason: "stop",
          };
        },
      } as unknown as LlmClient;

      const used: string[] = [];
      const agentRes = await runAgent({
        onEvent: event => { if (event.type === "mcp-used") used.push(event.server); },
        bridge,
        llm: fakeLlm,
        baseUrl: "http://127.0.0.1:8088/v1",
        model: "fake",
        workspacePath: process.cwd(),
        artifactsDir: path.join(await bridge.getAppDataDir(), "brain", "mcp-test"),
        conversationId: "mcp-test",
        mode: "execute",
        messages: [{ role: "user", content: "вызови echo через MCP с текстом тест" }],
        mcpSection: hub.describeForPrompt(),
        extraTools: [...createMcpDirectTools(hub), createCallMcpTool(hub)],
      });

      const toolMsg = agentRes.messages.find((m) => m.role === "tool" && m.tool_call_id === "mcp_1");
      expect(used).toEqual(["echo_srv"]);
      expect(toolMsg?.content).toBe("тест");
      expect(agentRes.finalText).toBe("MCP echo returned: тест");
    } finally {
      await hub.stopAll();
    }
  }, 15_000);

  it("supports Streamable HTTP MCP transport with JSON and SSE responses", async () => {
    const fakeBridge = {
      onMcpMessage: async () => () => {},
      onMcpExit: async () => () => {},
      mcpKill: async () => {},
      fetch: async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          id?: number;
          method?: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (body.method === "initialize") {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18" } }),
            {
              status: 200,
              headers: { "Content-Type": "application/json", "Mcp-Session-Id": "sess_1" },
            },
          );
        }
        if (body.method === "notifications/initialized") {
          return new Response("", { status: 202 });
        }
        if (body.method === "tools/list") {
          const sse = `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "get_scene",
                  description: "Inspect Blender scene",
                  inputSchema: { type: "object", properties: { detail: { type: "boolean" } } },
                },
              ],
            },
          })}\n\n`;
          return new Response(sse, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          });
        }
        if (body.method === "tools/call") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { content: [{ type: "text", text: "Cube, Camera, Light" }] },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
    } as unknown as HostBridge;

    const hub = new McpHub(fakeBridge);
    await hub.startOne("blender_http", {
      type: "http",
      url: "http://127.0.0.1:8080/mcp",
      enabled: true,
    });

    expect(hub.getStatuses()[0].status).toBe("ready");
    expect(hub.getStatuses()[0].toolCount).toBe(1);
    const out = await hub.callTool("blender_http", "get_scene", { detail: true });
    expect(out).toBe("Cube, Camera, Light");
    await hub.stopAll();
  });

  it("aborts in-flight HTTP MCP tool calls immediately and skips non-JSON SSE frames", async () => {
    const { readRpcResponse } = await import("../mcp");
    const sse = new Response("data: not-json\n\ndata: {\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{\"ok\":true}}\n\n", {
      headers: { "Content-Type": "text/event-stream" },
    });
    expect(await readRpcResponse(sse, 7)).toEqual({ jsonrpc: "2.0", id: 7, result: { ok: true } });

    const hungFetch = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_res, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }));
    let reqCount = 0;
    const hub = new McpHub({
      mcpKill: async () => {},
      onMcpMessage: async () => () => {},
      onMcpExit: async () => () => {},
      fetch: async (url: string, init?: RequestInit) => {
        reqCount++;
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (body.method === "initialize") return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2024-11-05", capabilities: {} } }), { headers: { "Content-Type": "application/json" } });
        if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (body.method === "tools/list") return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "slow", description: "slow" }] } }), { headers: { "Content-Type": "application/json" } });
        return hungFetch(url, init);
      },
    } as unknown as HostBridge);
    await hub.startOne("hung", { type: "http", url: "http://127.0.0.1:9999/mcp", enabled: true });
    const ac = new AbortController();
    const call = hub.callToolRich("hung", "slow", {}, ac.signal);
    ac.abort();
    await expect(call).rejects.toThrow();
    expect(reqCount).toBeGreaterThanOrEqual(3);
    await hub.stopAll();
  });

  it("parses JSON snippets and imports blender + unityMCP from external configs", async () => {
    const single = parseMcpJsonSnippet(
      JSON.stringify({ command: "uvx", args: ["mcp-for-blender"] }),
      "blender",
    );
    expect(single.blender).toEqual({
      type: "stdio",
      command: "uvx",
      args: ["mcp-for-blender"],
      enabled: true,
    });

    const files = new Map<string, string>([
      [
        "C:\\mock\\.gemini\\config\\mcp_config.json",
        JSON.stringify({
          mcpServers: {
            unityMCP: { serverUrl: "http://127.0.0.1:8080/mcp", type: "http", disabled: false },
            blender: { command: "uvx", args: ["mcp-for-blender"] },
          },
        }),
      ],
    ]);

    const fakeBridge = {
      fsStat: async (p: string) => ({
        exists: files.has(p),
        is_dir: false,
        is_file: files.has(p),
        size: 0,
        modified_ms: 0,
      }),
      fsReadText: async (p: string) => ({ content: files.get(p) ?? "", total_lines: 1 }),
      fsListDir: async () => [],
    } as unknown as HostBridge;

    const res = await importExternalMcps(
      fakeBridge,
      { mcpServers: {} },
      {
        configFiles: ["C:\\mock\\.gemini\\config\\mcp_config.json"],
        pluginsRoot: "C:\\mock\\missing_plugins",
      },
    );

    expect(res.addedCount).toBe(2);
    expect(res.config.mcpServers.blender.command).toBe("uvx");
    expect(res.config.mcpServers.blender.enabled).toBe(false);
    expect(res.config.mcpServers.unityMCP.type).toBe("http");
    expect(res.config.mcpServers.unityMCP.url).toBe("http://127.0.0.1:8080/mcp");
    expect(res.config.mcpServers.unityMCP.enabled).toBe(false);
  });

  it("extracts MCP image content blocks cleanly without stringifying base64 into text", async () => {
    const fakeBridge = {
      onMcpMessage: async () => () => {},
      onMcpExit: async () => () => {},
      mcpKill: async () => {},
      fetch: async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method?: string };
        if (body.method === "initialize") {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18" } }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (body.method === "notifications/initialized") {
          return new Response("", { status: 202 });
        }
        if (body.method === "tools/list") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                tools: [{ name: "look", description: "Capture viewport", inputSchema: { type: "object", properties: {} } }],
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (body.method === "tools/call") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                content: [
                  { type: "text", text: "ok" },
                  { type: "image", data: "AAAA", mimeType: "image/png" },
                ],
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
    } as unknown as HostBridge;

    const hub = new McpHub(fakeBridge);
    await hub.startOne("blender_img", {
      type: "http",
      url: "http://127.0.0.1:8080/mcp",
      enabled: true,
    });

    const rich = await hub.callToolRich("blender_img", "look", {});
    expect(rich.text).toBe("ok");
    expect(rich.images).toEqual([{ mimeType: "image/png", dataUrl: "data:image/png;base64,AAAA" }]);

    const directTools = createMcpDirectTools(hub);
    expect(directTools).toHaveLength(1);
    const directOut = await directTools[0].execute({}, {} as never);
    expect(typeof directOut).toBe("object");
    if (typeof directOut === "object") {
      expect(directOut.text).toBe("ok");
      expect(directOut.text).not.toContain("AAAA");
      expect(directOut.images).toHaveLength(1);
    }

    await hub.stopAll();
  });
});
