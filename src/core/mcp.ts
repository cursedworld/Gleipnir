import type { HostBridge, UnlistenFn } from "./bridge";
import type { McpConfigFile, McpServerConfigEntry } from "./mcpConfig";
import type { AgentTool } from "./tools/types";

export interface McpToolInfo {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
}

export type McpServerStatusState = "stopped" | "starting" | "ready" | "error";

export interface McpServerStatus {
  name: string;
  status: McpServerStatusState;
  error: string | null;
  toolCount: number;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ServerRuntime {
  name: string;
  config: McpServerConfigEntry;
  status: McpServerStatusState;
  error: string | null;
  tools: McpToolInfo[];
  nextId: number;
  pending: Map<number, PendingRpc>;
}

const RPC_TIMEOUT_MS = 30_000;

export class McpHub {
  private readonly bridge: HostBridge;
  private servers = new Map<string, ServerRuntime>();
  private unlistenMsg: UnlistenFn | null = null;
  private unlistenExit: UnlistenFn | null = null;
  private listeners = new Set<(statuses: McpServerStatus[]) => void>();

  constructor(bridge: HostBridge) {
    this.bridge = bridge;
  }

  subscribe(cb: (statuses: McpServerStatus[]) => void): () => void {
    this.listeners.add(cb);
    cb(this.getStatuses());
    return () => this.listeners.delete(cb);
  }

  private notify(): void {
    const snap = this.getStatuses();
    for (const cb of this.listeners) cb(snap);
  }

  getStatuses(): McpServerStatus[] {
    return Array.from(this.servers.values()).map((s) => ({
      name: s.name,
      status: s.status,
      error: s.error,
      toolCount: s.tools.length,
    }));
  }

  hasReadyServers(): boolean {
    for (const s of this.servers.values()) {
      if (s.status === "ready" && s.tools.length > 0) return true;
    }
    return false;
  }

  listAllTools(): Array<{ server: string; name: string; description: string }> {
    const out: Array<{ server: string; name: string; description: string }> = [];
    for (const s of this.servers.values()) {
      if (s.status !== "ready" || s.tools.length === 0) continue;
      for (const tool of s.tools) {
        out.push({
          server: s.name,
          name: tool.name,
          description: tool.description || "",
        });
      }
    }
    return out;
  }

  describeForPrompt(): string {
    const lines: string[] = [];
    for (const s of this.servers.values()) {
      if (s.status !== "ready" || s.tools.length === 0) continue;
      const toolStrs = s.tools.map((t) => {
        const desc = t.description.replace(/\s+/g, " ").trim();
        const short = desc.length > 80 ? `${desc.slice(0, 77)}...` : desc;
        return short ? `${t.name} (${short})` : t.name;
      });
      lines.push(`- ${s.name}: ${toolStrs.join(", ")}`);
    }
    return lines.join("\n");
  }

  private async ensureListeners(): Promise<void> {
    if (!this.unlistenMsg) {
      this.unlistenMsg = await this.bridge.onMcpMessage((ev) => {
        this.handleLine(ev.id, ev.line);
      });
    }
    if (!this.unlistenExit) {
      this.unlistenExit = await this.bridge.onMcpExit((ev) => {
        const rt = this.servers.get(ev.id);
        if (!rt) return;
        for (const [, p] of rt.pending) {
          clearTimeout(p.timer);
          p.reject(new Error(`MCP server '${ev.id}' exited (code ${ev.code})`));
        }
        rt.pending.clear();
        if (rt.status !== "stopped") {
          rt.status = "error";
          rt.error = `Process exited with code ${ev.code}`;
          this.notify();
        }
      });
    }
  }

  private handleLine(serverId: string, line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    const rt = this.servers.get(serverId);
    if (!rt) return;

    let msg: {
      id?: number;
      result?: unknown;
      error?: { code?: number; message?: string };
    };
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (typeof msg.id === "number") {
      const pending = rt.pending.get(msg.id);
      if (!pending) return;
      rt.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) {
        pending.reject(
          new Error(`MCP error ${msg.error.code ?? ""}: ${msg.error.message ?? "Unknown error"}`),
        );
      } else {
        pending.resolve(msg.result);
      }
    }
  }

  private async sendRequest(
    rt: ServerRuntime,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> {
    const id = rt.nextId++;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });

    const promise = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        rt.pending.delete(id);
        reject(new Error(`MCP request '${method}' to '${rt.name}' timed out after 30s`));
      }, RPC_TIMEOUT_MS);
      rt.pending.set(id, { resolve, reject, timer });
    });

    await this.bridge.mcpSend(rt.name, payload);
    return promise;
  }

  private async sendNotification(
    rt: ServerRuntime,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<void> {
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    });
    await this.bridge.mcpSend(rt.name, payload);
  }

  async startAll(config: McpConfigFile): Promise<void> {
    await this.stopAll();
    await this.ensureListeners();

    const entries = Object.entries(config.mcpServers ?? {});
    for (const [name, entry] of entries) {
      if (entry.enabled === false) continue;
      const rt: ServerRuntime = {
        name,
        config: entry,
        status: "starting",
        error: null,
        tools: [],
        nextId: 1,
        pending: new Map(),
      };
      this.servers.set(name, rt);
    }
    this.notify();

    await Promise.all(
      Array.from(this.servers.values()).map((rt) => this.startSingle(rt)),
    );
  }

  private async startSingle(rt: ServerRuntime): Promise<void> {
    try {
      await this.bridge.mcpSpawn(
        rt.name,
        rt.config.command,
        rt.config.args ?? [],
        rt.config.env,
        rt.config.cwd,
      );

      await this.sendRequest(rt, "initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "Gleipnir", version: "0.1.0" },
      });

      await this.sendNotification(rt, "notifications/initialized");

      const listRes = (await this.sendRequest(rt, "tools/list", {})) as {
        tools?: Array<{
          name?: string;
          description?: string;
          inputSchema?: Record<string, unknown>;
        }>;
      };

      rt.tools = (listRes?.tools ?? [])
        .filter((t) => typeof t.name === "string" && t.name.length > 0)
        .map((t) => ({
          name: t.name!,
          description: t.description ?? "",
          inputSchema: t.inputSchema,
        }));
      rt.status = "ready";
      rt.error = null;
    } catch (err) {
      rt.status = "error";
      rt.error = err instanceof Error ? err.message : String(err);
    }
    this.notify();
  }

  async callTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<string> {
    const rt = this.servers.get(serverName);
    if (!rt) {
      throw new Error(`Unknown MCP server '${serverName}'`);
    }
    if (rt.status !== "ready") {
      throw new Error(`MCP server '${serverName}' is not ready (status: ${rt.status})`);
    }

    const res = (await this.sendRequest(rt, "tools/call", {
      name: toolName,
      arguments: args,
    })) as {
      content?: Array<{ type?: string; text?: string; [k: string]: unknown }>;
      isError?: boolean;
    };

    const items = Array.isArray(res?.content) ? res.content : [];
    const flattened = items
      .map((item) => (item.type === "text" && typeof item.text === "string" ? item.text : JSON.stringify(item)))
      .join("\n");

    if (res?.isError) {
      return `MCP tool error: ${flattened || "Unknown tool error"}`;
    }
    return flattened || JSON.stringify(res ?? {});
  }

  async stopAll(): Promise<void> {
    const names = Array.from(this.servers.keys());
    for (const rt of this.servers.values()) {
      rt.status = "stopped";
      for (const [, p] of rt.pending) {
        clearTimeout(p.timer);
        p.reject(new Error("MCP hub stopped"));
      }
      rt.pending.clear();
    }
    this.servers.clear();

    for (const name of names) {
      await this.bridge.mcpKill(name).catch(() => {});
    }

    if (this.unlistenMsg) {
      this.unlistenMsg();
      this.unlistenMsg = null;
    }
    if (this.unlistenExit) {
      this.unlistenExit();
      this.unlistenExit = null;
    }
    this.notify();
  }
}

export function createCallMcpTool(hub: McpHub): AgentTool {
  return {
    name: "call_mcp_tool",
    description: "Call a tool exposed by a connected MCP server listed in the system prompt.",
    readOnly: false,
    planAllowed: false,
    parameters: {
      type: "object",
      properties: {
        ServerName: { type: "string", description: "Connected MCP server name" },
        ToolName: { type: "string", description: "Tool name on that MCP server" },
        Arguments: {
          type: "object",
          description: "JSON arguments object for the tool",
        },
      },
      required: ["ServerName", "ToolName", "Arguments"],
    },
    async execute(args) {
      const serverName = String(args.ServerName ?? "").trim();
      const toolName = String(args.ToolName ?? "").trim();
      const toolArgs =
        args.Arguments && typeof args.Arguments === "object" && !Array.isArray(args.Arguments)
          ? (args.Arguments as Record<string, unknown>)
          : {};
      if (!serverName || !toolName) {
        return "Error: ServerName and ToolName are required.";
      }
      return hub.callTool(serverName, toolName, toolArgs);
    },
  };
}
