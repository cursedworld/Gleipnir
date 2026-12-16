import path from "node:path";
import { describe, expect, it } from "vitest";
import { NodeBridge } from "../../../scripts/nodeBridge";
import { runAgent } from "../agent";
import type { LlmCallOptions, LlmClient, LlmResponse } from "../llm";
import { createCallMcpTool, McpHub } from "../mcp";

const FIXTURE_PATH = path.resolve(process.cwd(), "scripts", "fixtures", "echo-mcp.mjs");

describe("McpHub stdio JSON-RPC integration", () => {
  it("spawns echo-mcp.mjs, completes handshake, lists tools, and round-trips echo via agent", async () => {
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
      expect(statuses).toEqual([
        { name: "echo_srv", status: "ready", error: null, toolCount: 1 },
      ]);
      expect(hub.describeForPrompt()).toContain("echo_srv: echo");

      // Direct round-trip with Cyrillic text
      const echoed = await hub.callTool("echo_srv", "echo", { text: "тест" });
      expect(echoed).toBe("тест");

      // Through runAgent with scripted LLM calling call_mcp_tool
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
                  name: "call_mcp_tool",
                  argumentsRaw: JSON.stringify({
                    ServerName: "echo_srv",
                    ToolName: "echo",
                    Arguments: { text: "тест" },
                  }),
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

      const agentRes = await runAgent({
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
        extraTools: [createCallMcpTool(hub)],
      });

      const toolMsg = agentRes.messages.find((m) => m.role === "tool" && m.tool_call_id === "mcp_1");
      expect(toolMsg?.content).toBe("тест");
      expect(agentRes.finalText).toBe("MCP echo returned: тест");
    } finally {
      await hub.stopAll();
    }
  }, 15_000);
});
