import { digest, rank, mcpId } from "./routing";
import type { HostBridge, UnlistenFn } from "./bridge";
import type { McpConfigFile, McpServerConfigEntry } from "./mcpConfig";
import { toToolDefinition, type AgentTool, type ToolExecutionResult, type ToolImageAttachment } from "./tools/types";
import { estimateTokens } from "./llm";

export interface McpToolInfo {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
}

export type McpEntry = McpToolInfo & { server: string; identity?: string; generation?: number };

export type McpServerStatusState = "stopped" | "starting" | "ready" | "error";

export interface McpServerStatus {
  name: string;
  status: McpServerStatusState;
  error: string | null;
  toolCount: number;
  tools: Array<{ name: string; description: string }>;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanup?: () => void;
}

interface ServerRuntime {
  identity?: string;
  generation?: number;
  name: string;
  config: McpServerConfigEntry;
  transport: "stdio" | "http";
  status: McpServerStatusState;
  error: string | null;
  tools: McpToolInfo[];
  nextId: number;
  pending: Map<number, PendingRpc>;
  httpSessionId?: string;
  needsRefresh?: boolean;
}

const INIT_TIMEOUT_MS = 90_000;
const CALL_TIMEOUT_MS = 60_000;
const DEFAULT_RPC_TIMEOUT_MS = 30_000;

function isHttpEntry(entry: McpServerConfigEntry): boolean {
  return entry.type === "http" || (Boolean(entry.url) && !entry.command);
}

// SSE servers can keep the connection open after replying. Stop on the
// matching response and discard notifications / server-initiated requests.
export async function readRpcResponse(res: Response, id: unknown, signal?: AbortSignal): Promise<unknown> {
  const reader = res.body?.getReader();
  if (!reader) throw Error("Missing MCP response");
  const onAbort = () => { void reader.cancel().catch(() => {}); };
  if (signal?.aborted) {
    onAbort();
    throw Error("Cancelled");
  }
  signal?.addEventListener("abort", onAbort, { once: true });
  const decoder = new TextDecoder();
  let text = "", size = 0;
  let sse = res.headers.get("content-type")?.includes("text/event-stream");
  function response(raw: string) {
    let msg: { id?: unknown; method?: unknown; result?: unknown; error?: unknown } | undefined;
    try { msg = JSON.parse(raw); } catch { return undefined; }
    if (msg && typeof msg === "object" && !("method" in msg) && msg.id === id &&
        ("result" in msg || "error" in msg)) return msg;
  }
  try {
    for (;;) {
      signal?.throwIfAborted();
      const {value, done} = await reader.read();
      size += value?.byteLength ?? 0;
      if (size > 16*1024*1024) throw Error("MCP response exceeds 16 MiB");
      text += decoder.decode(value, {stream:!done});
      sse ||= /^\s*(?:event:|data:|:)/.test(text);
      if (sse) {
        const events = text.split(/\r?\n\r?\n/);
        text = done ? "" : events.pop()!;
        for (const event of events) {
          const raw = event.split(/\r?\n/).filter(l=>l.startsWith("data:")).map(l=>l.slice(5).trimStart()).join("\n");
          if (raw && raw !== "[DONE]") {
            const msg = response(raw);
            if (msg) return msg;
          }
        }
      }
      if (done) {
        const msg = !sse && response(text);
        if (msg) return msg;
        throw Error("Missing matching MCP response");
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    void reader.cancel().catch(()=>{});
  }
}

export function sanitizeMcpSchema(schema?: Record<string, unknown>): Record<string, unknown> {
  if (!schema || typeof schema !== "object") {
    return { type: "object", properties: {} };
  }
  const properties =
    schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
      ? schema.properties
      : {};
  const required = Array.isArray(schema.required)
    ? schema.required.filter((r): r is string => typeof r === "string")
    : undefined;
  return {
    type: "object",
    properties,
    ...(required && required.length > 0 ? { required } : {}),
  };
}

function summarizeSchemaParams(schema?: Record<string, unknown>): string {
  if (!schema || typeof schema !== "object") return "";
  const props = schema.properties as Record<string, unknown> | undefined;
  if (!props || typeof props !== "object") return "";
  const reqSet = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((x): x is string => typeof x === "string")
      : [],
  );
  const keys = Object.keys(props).slice(0, 6);
  if (keys.length === 0) return "";
  const formatted = keys.map((k) => (reqSet.has(k) ? `${k}*` : k));
  return formatted.join(", ");
}

function safeToolToken(s: string): string {
  return s.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "") || "tool";
}

export class McpHub {
  private readonly bridge: HostBridge;
  private generation = 0;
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
      tools: s.tools.map((t) => ({ name: t.name, description: t.description })),
    }));
  }

  hasReadyServers(): boolean {
    for (const s of this.servers.values()) {
      if (s.status === "ready" && s.tools.length > 0) return true;
    }
    return false;
  }

  listAllTools(): McpEntry[] {
    const out: McpEntry[] = [];
    for (const s of this.servers.values()) {
      if (s.status !== "ready" || s.tools.length === 0) continue;
      for (const tool of s.tools) {
        out.push({
          server: s.name, identity: s.identity, generation: s.generation,
          name: tool.name,
          description: tool.description || "",
          inputSchema: tool.inputSchema,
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
        const short = desc.length > 72 ? `${desc.slice(0, 69)}...` : desc;
        const params = summarizeSchemaParams(t.inputSchema);
        const sig = params ? `${t.name}(${params})` : t.name;
        return short ? `${sig}: ${short}` : sig;
      });
      lines.push(`- ${s.name}: ${toolStrs.join("; ")}`);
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
        const detail = ev.stderr
          ? `Process exited (code ${ev.code}): ${ev.stderr.slice(-400)}`
          : `Process exited with code ${ev.code}`;
        for (const [, p] of rt.pending) {
          clearTimeout(p.timer);
          p.reject(new Error(`MCP server '${ev.id}' ${detail}`));
        }
        rt.pending.clear();
        if (rt.status !== "stopped") {
          rt.status = "error";
          rt.error = detail;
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
      method?: string;
      id?: number;
      result?: unknown;
      error?: { code?: number; message?: string };
    };
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (msg?.method === "notifications/tools/list_changed") {
      if (rt.status === "ready") {
        // Invalidate immediately, including approvals waiting in an open dialog.
        rt.status = "starting";
        rt.needsRefresh = false;
        this.notify();
        void this.refreshTools(rt).catch(err => {
          if (this.servers.get(rt.name) === rt && rt.status === "starting") {
            rt.status = "error"; rt.error = String(err); this.notify();
          }
        });
      } else if (rt.status === "starting") {
        rt.needsRefresh = true;
      }
    }
    if (!msg || typeof msg !== "object" || "method" in msg) return;
    if (typeof msg.id === "number") {
      const pending = rt.pending.get(msg.id);
      if (!pending) return;
      rt.pending.delete(msg.id);
      clearTimeout(pending.timer);
      pending.cleanup?.();
      if (msg.error) {
        pending.reject(
          new Error(`MCP error ${msg.error.code ?? ""}: ${msg.error.message ?? "Unknown error"}`),
        );
      } else {
        pending.resolve(msg.result);
      }
    }
  }

  private async sendHttpRpc(
    rt: ServerRuntime,
    payload: Record<string, unknown>,
    timeoutMs: number,
    expectResponse: boolean,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const url = rt.config.url?.trim();
    if (!url) throw new Error(`MCP HTTP server '${rt.name}' has no url`);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort(signal?.reason);
    if (signal?.aborted) controller.abort(signal.reason);
    else signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(rt.config.headers ?? {}),
      };
      if (rt.httpSessionId) {
        headers["Mcp-Session-Id"] = rt.httpSessionId;
      }

      const res = await this.bridge.fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      const sid = res.headers.get("mcp-session-id") ?? res.headers.get("Mcp-Session-Id");
      if (sid) rt.httpSessionId = sid;

      if (!res.ok) {
        void res.body?.cancel().catch(()=>{});
        const errBody = res.statusText;
        throw new Error(`HTTP ${res.status}: ${errBody.slice(0, 300) || res.statusText}`);
      }

      if (!expectResponse || res.status === 202 || res.status === 204) {
        void res.body?.cancel().catch(()=>{});
        return undefined;
      }

      const msg = await readRpcResponse(res, payload.id, controller.signal) as {result?:unknown;error?:{code?:number;message?:string}};
      if (msg?.error) {
        throw new Error(`MCP error ${msg.error.code ?? ""}: ${msg.error.message ?? "Unknown error"}`);
      }
      return msg?.result;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  private async sendRequest(
    rt: ServerRuntime,
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<unknown> {
    signal?.throwIfAborted();
    const id = rt.nextId++;
    const payloadObj: Record<string, unknown> = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    if (rt.transport === "http") {
      return this.sendHttpRpc(rt, payloadObj, timeoutMs, true, signal);
    }

    const payload = JSON.stringify(payloadObj);
    const promise = new Promise<unknown>((resolve, reject) => {
      const onAbort = () => {
        const pending = rt.pending.get(id);
        if (!pending) return;
        clearTimeout(pending.timer);
        rt.pending.delete(id);
        pending.cleanup?.();
        reject(new Error(`MCP request '${method}' to '${rt.name}' cancelled`));
      };
      const cleanup = () => signal?.removeEventListener("abort", onAbort);
      const timer = setTimeout(() => {
        rt.pending.delete(id);
        cleanup();
        reject(new Error(`MCP request '${method}' to '${rt.name}' timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      rt.pending.set(id, { resolve, reject, timer, cleanup });
    });

    void this.bridge.mcpSend(rt.name, payload).catch(error => {
      const pending = rt.pending.get(id);
      if (!pending) return;
      clearTimeout(pending.timer);
      pending.cleanup?.();
      rt.pending.delete(id);
      pending.reject(error);
    });
    return promise;
  }

  private async sendNotification(
    rt: ServerRuntime,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<void> {
    const payloadObj: Record<string, unknown> = {
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    };
    if (rt.transport === "http") {
      await this.sendHttpRpc(rt, payloadObj, 10_000, false).catch(() => {});
      return;
    }
    await this.bridge.mcpSend(rt.name, JSON.stringify(payloadObj));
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
        transport: isHttpEntry(entry) ? "http" : "stdio",
        status: "starting",
        error: null,
        tools: [],
        nextId: 1,
        pending: new Map(),
      };
      this.servers.set(name, rt);
    }
    this.notify();

    await Promise.all(Array.from(this.servers.values()).map((rt) => this.startSingle(rt)));
  }

  async startOne(name: string, entry: McpServerConfigEntry): Promise<void> {
    await this.stopOne(name);
    if (entry.enabled === false) return;
    await this.ensureListeners();

    const rt: ServerRuntime = {
      name,
      config: entry,
      transport: isHttpEntry(entry) ? "http" : "stdio",
      status: "starting",
      error: null,
      tools: [],
      nextId: 1,
      pending: new Map(),
    };
    this.servers.set(name, rt);
    this.notify();
    await this.startSingle(rt);
  }

  async stopOne(name: string): Promise<void> {
    const rt = this.servers.get(name);
    if (rt) {
      rt.status = "stopped";
      for (const [, p] of rt.pending) {
        clearTimeout(p.timer);
        p.reject(new Error(`MCP server '${name}' stopped`));
      }
      rt.pending.clear();
      this.servers.delete(name);
      if (rt.transport === "stdio") {
        await this.bridge.mcpKill(name).catch(() => {});
      }
      this.notify();
    } else {
      await this.bridge.mcpKill(name).catch(() => {});
    }
  }

  async restartOne(name: string, entry: McpServerConfigEntry): Promise<void> {
    await this.startOne(name, { ...entry, enabled: true });
  }

  private async startSingle(rt: ServerRuntime): Promise<void> {
    try {
      if (rt.transport === "stdio") {
        if (!rt.config.command?.trim()) {
          throw new Error("Missing command for stdio MCP server");
        }
        await this.bridge.mcpSpawn(
          rt.name,
          rt.config.command,
          rt.config.args ?? [],
          rt.config.env,
          rt.config.cwd,
        );
      }

      await this.sendRequest(
        rt,
        "initialize",
        {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "Gleipnir", version: "0.18.3" },
        },
        INIT_TIMEOUT_MS,
      );

      await this.sendNotification(rt, "notifications/initialized");

      rt.identity = await digest([rt.name, rt.config]);
      await this.refreshTools(rt);
    } catch (err) {
      if (rt.status !== "stopped") {
        rt.status = "error";
        rt.error = err instanceof Error ? err.message : String(err);
      }
    }
    this.notify();
  }

  private async refreshTools(rt: ServerRuntime) {
    do {
      rt.needsRefresh = false;
      const listRes = (await this.sendRequest(rt, "tools/list", {}, DEFAULT_RPC_TIMEOUT_MS)) as {
        tools?: Array<{
          name?: string;
          description?: string;
          inputSchema?: Record<string, unknown>;
        }>;
      };

      if (this.servers.get(rt.name) !== rt || rt.status !== "starting") return;
      rt.generation = ++this.generation;
      rt.tools = (listRes?.tools ?? [])
        .filter((t) => typeof t.name === "string" && t.name.length > 0)
        .map((t) => ({
          name: t.name!,
          description: typeof t.description==="string" ? t.description : "",
          inputSchema: t.inputSchema,
        }));
    } while (rt.needsRefresh && this.servers.get(rt.name) === rt && rt.status === "starting");
    rt.status = "ready";
    rt.error = null;
    this.notify();
  }

  async callToolRich(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolExecutionResult> {
    const rt = this.servers.get(serverName);
    if (!rt) {
      throw new Error(`Unknown MCP server '${serverName}'`);
    }
    if (rt.status !== "ready") {
      throw new Error(`MCP server '${serverName}' is not ready (status: ${rt.status})`);
    }

    if (rt.tools.filter(tool => tool.name === toolName).length !== 1) {
      throw Error("Unknown or ambiguous MCP tool. Refresh the catalog.");
    }
    const res = (await this.sendRequest(
      rt,
      "tools/call",
      {
        name: toolName,
        arguments: args,
      },
      CALL_TIMEOUT_MS,
      signal,
    )) as {
      content?: Array<{
        type?: string;
        text?: string;
        data?: string;
        mimeType?: string;
        resource?: { blob?: string; mimeType?: string; text?: string; uri?: string };
        [k: string]: unknown;
      }>;
      isError?: boolean;
    };

    const items = Array.isArray(res?.content) ? res.content : [];
    const textParts: string[] = [];
    const images: ToolImageAttachment[] = [];

    for (const item of items) {
      if (item.type === "text" && typeof item.text === "string") {
        textParts.push(item.text);
      } else if (item.type === "image" && typeof item.data === "string" && item.data.length > 0) {
        const mimeType =
          typeof item.mimeType === "string" && item.mimeType.trim()
            ? item.mimeType.trim()
            : "image/png";
        const dataUrl = item.data.startsWith("data:")
          ? item.data
          : `data:${mimeType};base64,${item.data}`;
        images.push({ mimeType, dataUrl });
      } else if (
        item.type === "resource" &&
        item.resource &&
        typeof item.resource.blob === "string" &&
        item.resource.blob.length > 0 &&
        typeof item.resource.mimeType === "string" &&
        item.resource.mimeType.startsWith("image/")
      ) {
        const mimeType = item.resource.mimeType.trim();
        const dataUrl = item.resource.blob.startsWith("data:")
          ? item.resource.blob
          : `data:${mimeType};base64,${item.resource.blob}`;
        images.push({ mimeType, dataUrl });
      } else {
        textParts.push(JSON.stringify(item));
      }
    }

    const joined = textParts.join("\n").trim();

    if (res?.isError) {
      return {
        text: `MCP tool error: ${joined || "Unknown tool error"}`,
        ...(images.length > 0 ? { images } : {}),
      };
    }

    if (!joined && images.length === 0) {
      return { text: JSON.stringify(res ?? {}) };
    }

    return {
      text: joined,
      ...(images.length > 0 ? { images } : {}),
    };
  }

  async callTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<string> {
    const rich = await this.callToolRich(serverName, toolName, args);
    if (rich.text) return rich.text;
    if (rich.images && rich.images.length > 0) {
      return `[${rich.images.length} image(s) returned]`;
    }
    return "";
  }

  async stopAll(): Promise<void> {
    const stdioNames: string[] = [];
    for (const rt of this.servers.values()) {
      rt.status = "stopped";
      if (rt.transport === "stdio") stdioNames.push(rt.name);
      for (const [, p] of rt.pending) {
        clearTimeout(p.timer);
        p.reject(new Error("MCP hub stopped"));
      }
      rt.pending.clear();
    }
    this.servers.clear();

    for (const name of stdioNames) {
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

/**
 * Exposes each ready MCP server's tools directly as first-class OpenAI function tools
 * (`mcp__<server>__<tool>`) with their exact JSON schemas so local models like Qwen4
 * can invoke Blender / Unity / Playwright tools accurately on the first attempt.
 */
export function createMcpDirectTools(hub: Pick<McpHub, "callToolRich" | "listAllTools">, maxDirectTools = 40): AgentTool[] {
  return directTools(hub, hub.listAllTools().slice(0, maxDirectTools));
}

function directTools(hub: Pick<McpHub, "callToolRich">, all: McpEntry[]): AgentTool[] {
  const seen = new Set<string>();
  const out: AgentTool[] = [];

  for (const item of all) {
    const rawName = `mcp__${safeToolToken(item.server)}__${safeToolToken(item.name)}`;
    let toolName = rawName.slice(0, 64);
    let suffix = 2;
    while (seen.has(toolName)) {
      toolName = `${rawName.slice(0, 60)}_${suffix++}`;
    }
    seen.add(toolName);

    const server = item.server;
    const remoteTool = item.name;
    out.push({
      name: toolName,
      mcpTarget: { server, name: remoteTool },
      description: `[MCP ${server}] ${item.description || remoteTool}`,
      readOnly: false,
      planAllowed: false,
      parameters: sanitizeMcpSchema(item.inputSchema),
      async execute(args, ctx) {
        const rich = ctx.signal
          ? await hub.callToolRich(server, remoteTool, args, ctx.signal)
          : await hub.callToolRich(server, remoteTool, args);
        ctx.emitEvent?.({ type: "mcp-used", server });
        return rich.images && rich.images.length > 0 ? rich : rich.text;
      },
    });
  }
  return out;
}

function rankCatalog(entries: McpEntry[], query: string) {
  const words = [...new Set(query.slice(0, 4096).toLowerCase().split(/[^\p{L}\p{N}]+/u)
    .filter(w => w.length >= 3 && !["the", "and", "for", "with", "mcp", "для", "как", "это"].includes(w)))].slice(0, 32);
  const needle = query.trim().toLowerCase();
  return entries.map((item, index) => {
    const name = item.name.toLowerCase();
    const server = item.server.toLowerCase();
    const desc = item.description.slice(0, 280).toLowerCase();
    let score = name === needle ? 1000 : 0;
    for (const w of words) {
      if (name.includes(w)) score += 5;
      if (server.includes(w)) score += 3;
      if (desc.includes(w)) score++;
    }
    return { item, index, score };
  }).sort((a, b) => b.score - a.score);
}

function searchMcpTools(entries: McpEntry[], bilingual = false): AgentTool {
  return {
    name: "search_mcp_tools",
    description: "Discover connected tools by server or English keywords. Use an exact tool name to see its argument schema, then call call_mcp_tool.",
    readOnly: true,
    planAllowed: false,
    parameters: { type: "object", properties: {
      Query: { type: "string", description: "Name or keywords. Empty lists tools." },
      ServerName: { type: "string" },
      Offset: { type: "integer", minimum: 0, description: "Result offset, or character offset for a large exact schema" },
    }, required: ["Query"] },
    async execute(args) {
      const query = String(args.Query ?? "").trim();
      const server = String(args.ServerName ?? "").trim();
      const offset = Math.max(0, Math.floor(Number(args.Offset) || 0));
      const pool = server ? entries.filter(t => t.server === server) : entries;
      const exact = pool.filter(t => t.name.toLowerCase() === query.toLowerCase());
      if (exact.length === 1) {
        const item = exact[0];
        const schema = JSON.stringify({ ServerName: item.server, ToolName: item.name,
          description: item.description.slice(0, 400), schema: item.inputSchema ?? {} });
        if (schema.length <= 6000) return schema;
        const next = offset + 6000;
        const part = schema.slice(offset, next);
        return next < schema.length ? `${part}\n[More schema available. Repeat with Offset=${next}]` : part;
      }
      const matches = bilingual && query
        ? rank(pool.map(item => ({...item,id:mcpId(item.server,item.name)})),{task:query,role:"main"})
        : rankCatalog(pool, query).filter(row => !query || row.score > 0);
      if (!matches.length) return "No matches. Try a shorter English keyword or an empty Query.";
      return JSON.stringify({ total: matches.length, offset,
        tools: matches.slice(offset, offset + 10).map(({ item }) => ({
          ServerName: item.server, ToolName: item.name, description: item.description.slice(0, 150),
        })) });
    },
  };
}

// Build the same bounded catalog for the actual request and context meter.
// Allocate names before ranking, so collisions never silently redirect calls.
export function planMcp(entries: McpEntry[], task: string, maxContext: number,
  hub: Pick<McpHub, "callToolRich">, priority?: McpEntry[]) {
  if (!entries.length) return { tools: [], direct: [], section: "", hint: "" };
  const direct: Array<{ server: string; name: string; tokens: number }> = [];
  const tools: AgentTool[] = [];
  let remaining = Math.min(1200, Math.floor(maxContext * 0.075));
  const order = priority ?? (entries.length <= 8 ? entries : []);
  if (order.length) {
    const wrappers = directTools(hub, entries);
    for (const item of order) {
      const tool = wrappers[entries.indexOf(item)];
      if (!tool || direct.length >= 8) continue;
      const tokens = estimateTokens(JSON.stringify(toToolDefinition(tool)));
      if (tokens > remaining) continue;
      remaining -= tokens;
      tools.push(tool);
      direct.push({name:item.name, server:item.server, tokens});
    }
  }
  const full = direct.length === entries.length;
  const matches = full ? [] : (priority ?? rankCatalog(entries, task).filter(row => row.score > 0).map(row=>row.item))
    .filter(item=>!direct.some(d=>d.name===item.name && d.server===item.server))
    .slice(0, 4).map(item => JSON.stringify([item.server, item.name]));
  const hint = matches.length ? "Check schemas with search_mcp_tools for " + matches.join(", ") : "";
  const servers = [...new Set(entries.map(e => e.server))].map(name => JSON.stringify(name)).join(", ");
  if (!full || priority) tools.push(searchMcpTools(entries, !!priority));
  tools.push(createCallMcpTool(hub));
  return { tools, direct, hint, section: servers.slice(0, 600) + (full ? "" :
    "\nUse search_mcp_tools for other capabilities or exact argument schemas before calling call_mcp_tool.") };
}

export function createCallMcpTool(hub: Pick<McpHub, "callToolRich">): AgentTool {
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
    async execute(args, ctx) {
      const serverName = String(args.ServerName ?? "").trim();
      const toolName = String(args.ToolName ?? "").trim();
      const toolArgs =
        args.Arguments && typeof args.Arguments === "object" && !Array.isArray(args.Arguments)
          ? (args.Arguments as Record<string, unknown>)
          : {};
      if (!serverName || !toolName) {
        return "Error: ServerName and ToolName are required.";
      }
      const rich = ctx.signal
        ? await hub.callToolRich(serverName, toolName, toolArgs, ctx.signal)
        : await hub.callToolRich(serverName, toolName, toolArgs);
      ctx.emitEvent?.({ type: "mcp-used", server: serverName });
      return rich.images && rich.images.length > 0 ? rich : rich.text;
    },
  };
}
