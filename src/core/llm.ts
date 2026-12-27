import {RequestPool} from "./scheduler";
import type { HostBridge } from "./bridge";
import type { ThinkingEffort } from "./settings";
import { extractFallbackToolCalls, type ParsedToolCall } from "./toolParse";

export function retryDelay(value:string|null, status:number):number|null {
  if (!value) return status===429 ? 1500 : 500;
  const clean = value.trim();
  if (!clean) return status===429 ? 1500 : 500;
  const ms = /^\d+(?:\.\d+)?$/.test(clean) ? Number(clean)*1000 : Date.parse(clean)-Date.now();
  return Number.isFinite(ms) && ms<=15000 ? Math.max(0, Math.round(ms)) : null;
}

function waitForRetry(ms:number, signal?:AbortSignal) {
  return new Promise<void>((resolve,reject)=>{
    signal?.throwIfAborted();
    const abort=()=>{ clearTimeout(timer); reject(signal?.reason); };
    const timer=setTimeout(()=>{ signal?.removeEventListener("abort",abort); resolve(); },ms);
    signal?.addEventListener("abort",abort,{once:true});
  });
}

export type ChatRole = "system" | "user" | "assistant" | "tool";

export type ChatContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface OpenAIToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface ChatMessage {
  role: ChatRole;
  content: string | ChatContentPart[] | null;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
  name?: string;
}

// The server parses tool arguments even in previous turns. Keep failed calls
// paired with their diagnostics; never replay or execute repaired history.
export function historyArguments(raw: string): string {
  if (typeof raw !== "string") return "{}";
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return raw;
  } catch { /* malformed or truncated by an older client */ }
  return "{}";
}

function mergeUserContent(
  a: ChatMessage["content"],
  b: ChatMessage["content"],
): ChatMessage["content"] {
  if (!Array.isArray(a) && !Array.isArray(b)) {
    const left = typeof a === "string" ? a : "";
    const right = typeof b === "string" ? b : "";
    if (!left) return right;
    if (!right) return left;
    return `${left}\n\n${right}`;
  }
  const toParts = (c: ChatMessage["content"]): ChatContentPart[] =>
    Array.isArray(c) ? c : typeof c === "string" && c ? [{ type: "text", text: c }] : [];
  return [...toParts(a), ...toParts(b)];
}

export function requestHistory(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  const seenCallIds = new Set<string>();
  let seq = 0;
  let i = 0;

  while (i < messages.length) {
    const m = messages[i];
    if (!m || typeof m !== "object") {
      i++;
      continue;
    }

    if (m.role === "tool") {
      // Drop orphaned tool results without an immediately preceding matching assistant batch.
      i++;
      continue;
    }

    if (m.role === "assistant") {
      const rawCalls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
      const validCalls: OpenAIToolCall[] = [];
      const remap = new Map<string, string>();
      const openIds: string[] = [];

      for (const call of rawCalls) {
        if (!call || typeof call !== "object" || !call.function || typeof call.function.name !== "string") continue;
        const fnName = call.function.name.trim();
        if (!fnName) continue;
        const origId = typeof call.id === "string" && call.id.trim() ? call.id.trim() : "";
        let id = origId || `recovered_call_${++seq}`;
        while (seenCallIds.has(id)) id = `recovered_call_${++seq}`;
        seenCallIds.add(id);
        if (origId && !remap.has(origId)) remap.set(origId, id);
        openIds.push(id);
        validCalls.push({
          id,
          type: "function",
          function: {
            name: fnName,
            arguments: historyArguments(call.function.arguments),
          },
        });
      }

      if (validCalls.length > 0) {
        out.push({
          ...m,
          content: m.content ?? "",
          tool_calls: validCalls,
        });
        const pending = new Set(openIds);
        const replies = new Map<string, ChatMessage>();
        i++;
        while (i < messages.length && messages[i]?.role === "tool") {
          const tm = messages[i];
          const rawId = typeof tm.tool_call_id === "string" ? tm.tool_call_id.trim() : "";
          const resolved = rawId ? (pending.has(rawId) ? rawId : remap.get(rawId) ?? "") : "";
          if (resolved && pending.has(resolved)) {
            pending.delete(resolved);
            replies.set(resolved, {
              ...tm,
              role: "tool",
              tool_call_id: resolved,
              content: tm.content ?? "",
            });
          }
          i++;
        }
        for (const id of openIds) {
          out.push(
            replies.get(id) ?? {
              role: "tool",
              tool_call_id: id,
              content: "Tool result unavailable in saved history.",
            },
          );
        }
        continue;
      }

      const { tool_calls: _drop, ...rest } = m;
      out.push({ ...rest, content: m.content ?? "" });
      i++;
      continue;
    }

    const normalized: ChatMessage = { ...m, content: m.content ?? "" };
    if (normalized.name === "gleipnir_summary") delete normalized.name;
    const prev = out[out.length - 1];
    if (normalized.role === "user" && prev?.role === "user") {
      out[out.length - 1] = {
        role: "user",
        ...(prev.name && prev.name === normalized.name ? { name: prev.name } : {}),
        content: mergeUserContent(prev.content, normalized.content),
      };
    } else {
      out.push(normalized);
    }
    i++;
  }

  return out;
}

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface LlmUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimated: boolean;
}

export type UsageScope = {
  kind?: "main" | "review" | "advisor" | "compact" | "memory" | "aggregate";
  worker?: { key: string; name: string; node?: string };
};

export interface LlmMetrics {
  reasoningTokens?: number;
  reasoningEstimated?: boolean;
  toolInput?: number;
  toolOutput?: number;
  interrupted?: boolean;
  ttftMs: number | null;
  totalMs: number;
  decodeTps: number;
  engineSpeed?: boolean;
  cachedTokens?: number;
  cacheWriteTokens?: number;
  prefillTps?: number;
  draftAcceptedPercent?: number;
  drafts?: { accepted: number; offered: number };
  window?: { tokens: number; count: number };
  toolCallSource: "none" | "structured" | "fallback";
  visionFallback?: boolean;
}

export interface LlmResponse {
  content: string;
  reasoningContent: string;
  toolCalls: ParsedToolCall[];
  usage: LlmUsage;
  metrics: LlmMetrics;
  finishReason: string | null;
}

export interface StreamStats {
  liveTps: number;
  generatedTokens: number;
  retainedTokens: number;
  ttftMs: number | null;
}

export interface LlmCallOptions {
  scope?: UsageScope;
  baseUrl: string;
  model: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  toolChoice?: "auto" | "none";
  temperature?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  reasoningEffort?: Exclude<ThinkingEffort, "auto">;
  reasoningBudgetTokens?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
  onReasoningDelta?: (delta: string) => void;
  onAdmitted?: () => void;
  onStreamStats?: (stats: StreamStats) => void;
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 3.5);
}

export function extractTextFromContent(content: ChatMessage["content"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part.type === "text" ? part.text : "[image]"))
    .join("\n");
}

export function countImageParts(content: ChatMessage["content"]): number {
  if (!Array.isArray(content)) return 0;
  return content.filter((p) => p.type === "image_url").length;
}

export function hasImageParts(messages: ChatMessage[]): boolean {
  return messages.some((m) => countImageParts(m.content) > 0);
}

export function stripImagePartsForFallback(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((m) => {
    if (!Array.isArray(m.content)) return m;
    const imgCount = countImageParts(m.content);
    if (imgCount === 0) return m;
    const textParts = m.content
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text)
      .join("\n");
    const note =
      "\n[System note: Image attachment(s) omitted because the active model does not have a vision encoder enabled. Inspect the saved attachment path(s) via tools if needed.]";
    return {
      ...m,
      content: `${textParts}${note}`.trim(),
    };
  });
}

/**
 * Simple FIFO async mutex ensuring at most one concurrent LLM call
 * (required for Strata single-slot `parallel: 1` serving).
 */
export class AsyncMutex {
  private chain: Promise<void> = Promise.resolve();

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = this.chain;
    this.chain = prev.then(() => next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

interface EngineTimings {
  predicted_per_second?: number;
  prompt_per_second?: number;
  cache_n?: number;
  decode_windows?: number;
  decode_window_tokens?: number;
  draft_n?: number;
  draft_n_accepted?: number;
}

export interface SseAccumulator {
  timings?: EngineTimings;
  content: string;
  reasoningContent: string;
  toolCallsByIndex: Map<number, { id: string; explicitId?: boolean; name: string; argumentsRaw: string }>;
  lastToolIndex?: number;
  usage: { completion_tokens_details?: {reasoning_tokens?:number}; prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; prompt_tokens_details?: {cached_tokens?:number}; cache_creation_input_tokens?:number; cache_read_input_tokens?:number } | null;
  finishReason: string | null;
  firstTokenAtMs: number | null;
  streamedChars: number;
  streamedRetainedChars: number;
  done: boolean;
}

export function createSseAccumulator(): SseAccumulator {
  return {
    content: "",
    reasoningContent: "",
    toolCallsByIndex: new Map(),
    usage: null,
    finishReason: null,
    firstTokenAtMs: null,
    streamedChars: 0,
    streamedRetainedChars: 0,
    done: false,
  };
}

/**
 * Process a single SSE `data:` payload line into the accumulator.
 */
export function processSseDataLine(
  acc: SseAccumulator,
  rawLine: string,
  nowMs: number,
  callbacks?: {
    onTextDelta?: (delta: string) => void;
    onReasoningDelta?: (delta: string) => void;
  },
): void {
  const line = rawLine.trim();
  if (!line || !line.startsWith("data:")) return;
  const payload = line.slice(5).trim();
  if (!payload) return;
  if (payload === "[DONE]") {
    acc.done = true;
    return;
  }

  let parsed: {
    choices?: Array<{
      delta?: {
        content?: string | null;
        reasoning_content?: string | null;
        reasoning?: string | null;
        tool_calls?: Array<{
          index?: number;
          id?: string;
          function?: {
            name?: string;
            arguments?: string;
          };
        }>;
      };
      finish_reason?: string | null;
    }>;
    timings?: EngineTimings;
    usage?: SseAccumulator["usage"];
  };

  try {
    parsed = JSON.parse(payload);
  } catch {
    return;
  }

  if (parsed.timings) acc.timings = { ...acc.timings, ...parsed.timings };
  if (parsed.usage) {
    acc.usage = { ...acc.usage, ...parsed.usage };
  }

  const choice = parsed.choices?.[0];
  if (!choice) return;

  if (choice.finish_reason) {
    acc.finishReason = choice.finish_reason;
  }

  const delta = choice.delta;
  if (!delta) return;

  const reasoningDelta =
    typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0
      ? delta.reasoning_content
      : typeof delta.reasoning === "string" && delta.reasoning.length > 0
        ? delta.reasoning
        : "";
  if (reasoningDelta) {
    if (acc.firstTokenAtMs === null) acc.firstTokenAtMs = nowMs;
    acc.reasoningContent += reasoningDelta;
    acc.streamedChars += reasoningDelta.length;
    callbacks?.onReasoningDelta?.(reasoningDelta);
  }

  if (typeof delta.content === "string" && delta.content.length > 0) {
    if (acc.firstTokenAtMs === null) acc.firstTokenAtMs = nowMs;
    acc.content += delta.content;
    acc.streamedChars += delta.content.length;
    acc.streamedRetainedChars += delta.content.length;
    callbacks?.onTextDelta?.(delta.content);
  }

  if (Array.isArray(delta.tool_calls)) {
    for (const [position, tc] of delta.tool_calls.entries()) {
      if (acc.firstTokenAtMs === null) acc.firstTokenAtMs = nowMs;
      const prior = tc.id ? [...acc.toolCallsByIndex].find(([, c]) => c.id === tc.id) : undefined;
      const nextFree = () =>
        acc.toolCallsByIndex.size > 0 ? Math.max(...acc.toolCallsByIndex.keys()) + 1 : 0;
      let idx: number;
      if (prior) {
        idx = prior[0];
      } else if (typeof tc.index === "number") {
        const currentAtIdx = acc.toolCallsByIndex.get(tc.index);
        idx = tc.id && currentAtIdx?.explicitId && currentAtIdx.id !== tc.id ? nextFree() : tc.index;
      } else if (tc.id) {
        idx = acc.toolCallsByIndex.has(position) ? nextFree() : position;
      } else if (delta.tool_calls.length === 1 && position === 0 && acc.lastToolIndex !== undefined && acc.toolCallsByIndex.has(acc.lastToolIndex)) {
        idx = acc.lastToolIndex;
      } else {
        idx = position;
      }
      let existing = acc.toolCallsByIndex.get(idx);
      if (!existing) {
        existing = {
          id: tc.id || `call_${idx + 1}`,
          explicitId: !!tc.id,
          name: "",
          argumentsRaw: "",
        };
        acc.toolCallsByIndex.set(idx, existing);
      } else if (tc.id) {
        existing.id = tc.id;
        existing.explicitId = true;
      }
      acc.lastToolIndex = idx;
      if (tc.function?.name) {
        existing.name += tc.function.name;
        acc.streamedChars += tc.function.name.length;
        acc.streamedRetainedChars += tc.function.name.length;
      }
      if (tc.function?.arguments) {
        const fragment = typeof tc.function.arguments === "string" ? tc.function.arguments : JSON.stringify(tc.function.arguments);
        existing.argumentsRaw += fragment;
        acc.streamedChars += fragment.length;
        acc.streamedRetainedChars += fragment.length;
      }
    }
  }
}

export class LlmClient {
  private readonly bridge: HostBridge;
  private readonly workerPool = new RequestPool();
  cpuWorker?: {base:string; url:string; model:string};
  private readonly pool = new RequestPool(()=>this.slots(),()=>this.kvBudget);
  slots:()=>number = ()=>1;
  kvBudget=Infinity;
  includeUsage = false;
  onUsage?: (opts:LlmCallOptions) => (response:LlmResponse) => void;
  onRequestStart?:()=>()=>void;
  onRetry?:(cause:"api"|"compatibility"|"vision")=>void;
  onTrialRetry?:()=>((cause:"api"|"compatibility"|"vision")=>void)|undefined;
  refreshSlots(){this.pool.pump();}

  constructor(bridge: HostBridge) {
    this.bridge = bridge;
  }

  async chatCompletion(opts: LlmCallOptions): Promise<LlmResponse> {
    const report=this.onUsage?.(opts);
    const retry=this.onTrialRetry?.() ?? this.onRetry;
    const cost=Math.ceil(estimateTokens(JSON.stringify([opts.messages,opts.tools]))*1.2)+(opts.maxTokens ?? 16384);
    const worker=opts.scope?.worker && opts.baseUrl===this.cpuWorker?.base ? this.cpuWorker : undefined;
    return (worker?this.workerPool:this.pool).run(cost,opts.signal,async ()=>{
      if(worker&&worker!==this.cpuWorker)throw Error("CPU worker stopped");
      opts.onAdmitted?.();
      const end=this.onRequestStart?.();
      try {
        return await this.chatCompletionUnlocked(worker?{...opts,baseUrl:worker.url,model:worker.model}:opts,false,report,this.includeUsage,1,4,retry);
      } finally {end?.();}
    });
  }

  private async chatCompletionUnlocked(
    opts: LlmCallOptions,
    isVisionRetry: boolean,
    report?: (response:LlmResponse) => void,
    requestUsage = this.includeUsage,
    retries = 1,
    compatRetries = 4,
    retryReport?: (cause:"api"|"compatibility"|"vision") => void,
  ): Promise<LlmResponse> {
    const url = `${opts.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    const body: Record<string, unknown> = {
      model: opts.model,
      messages: requestHistory(opts.messages),
      stream: true,
      temperature: opts.temperature ?? 0.6,
      max_tokens: opts.maxTokens ?? 16384,
    };
    if (requestUsage) body.stream_options = { include_usage: true };
    if (typeof opts.topP === "number") body.top_p = opts.topP;
    if (typeof opts.topK === "number") body.top_k = opts.topK;
    if (typeof opts.minP === "number" && opts.minP > 0) body.min_p = opts.minP;
    if (opts.reasoningEffort) {
      if (opts.reasoningEffort === "off") {
        body.reasoning_effort = "none";
        body.chat_template_kwargs = { enable_thinking: false };
      } else {
        body.reasoning_effort = opts.reasoningEffort;
        if (typeof opts.reasoningBudgetTokens === "number" && opts.reasoningBudgetTokens > 0) {
          body.thinking_budget_tokens = Math.floor(opts.reasoningBudgetTokens);
        }
      }
    }
    if (opts.tools && opts.tools.length > 0) {
      body.tools = opts.tools;
      body.tool_choice = opts.toolChoice ?? "auto";
    }

    const startedAt = Date.now();
    const routing = this.cpuWorker;
    const res = await this.bridge.fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: opts.signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      if (routing !== this.cpuWorker) throw Error("CPU worker configuration changed");
      const notifyRetry = retryReport ?? this.onRetry;
      if (requestUsage && (res.status === 400 || res.status === 422) && /stream_options|include_usage/i.test(errText)) {
        notifyRetry?.("compatibility");
        return this.chatCompletionUnlocked(opts, isVisionRetry, report, false, retries, compatRetries, notifyRetry);
      }
      // Only retry a rejected HTTP request. Never replay a stream or tool execution.
      if (compatRetries > 0 && (res.status === 400 || res.status === 422) &&
          /unsupported|unknown|not (?:allowed|permitted|supported)|unexpected|extra inputs/i.test(errText)) {
        const next = { ...opts };
        const lowerErr = errText.toLowerCase();
        let removed = false;
        for (const [field, key] of [["top_k","topK"],["min_p","minP"],["top_p","topP"],
          ["reasoning_effort","reasoningEffort"],["chat_template_kwargs","reasoningEffort"],
          ["thinking_budget_tokens","reasoningBudgetTokens"]] as const) {
          if (field in body && lowerErr.includes(field)) { delete next[key]; removed = true; }
        }
        if (removed) {
          notifyRetry?.("compatibility");
          return this.chatCompletionUnlocked(next,isVisionRetry,report,requestUsage,retries,compatRetries - 1,notifyRetry);
        }
      }
      if (retries > 0 && [429,500,503].includes(res.status) &&
          !/out of memory|\boom\b|context (?:length|window|size)|too (?:many tokens|long)|parse error|invalid (?:json|arguments)|template error/i.test(errText)) {
        const delay = retryDelay(res.headers?.get("retry-after"),res.status);
        if (delay !== null) {
          await waitForRetry(delay,opts.signal);
          if (routing !== this.cpuWorker) throw Error("CPU worker configuration changed");
          notifyRetry?.("api");
          return this.chatCompletionUnlocked(opts,isVisionRetry,report,requestUsage,0,compatRetries,notifyRetry);
        }
      }
      if (!isVisionRetry && (res.status === 400 || res.status === 422) && hasImageParts(opts.messages)) {
        notifyRetry?.("vision");
        return this.chatCompletionUnlocked(
          {
            ...opts,
            messages: stripImagePartsForFallback(opts.messages),
          },
          true, report, requestUsage, retries, compatRetries, notifyRetry,
        );
      }
      throw new Error(`LLM HTTP ${res.status}: ${errText.slice(0, 500)}`);
    }

    // Deliver the first token immediately. Combine bursts from a speculative
    // window before asking React to render the entire growing Markdown again.
    let pending = "";
    let lastFlush = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      clearTimeout(timer);
      timer = undefined;
      if (!pending) return;
      const chunk = pending;
      pending = "";
      lastFlush = Date.now();
      opts.onTextDelta?.(chunk);
    };
    const deltas = {
      onTextDelta: (delta: string) => {
        pending += delta;
        const wait = 32 - (Date.now() - lastFlush);
        if (lastFlush === 0 || wait <= 0) flush();
        else timer ??= setTimeout(flush, wait);
      },
      onReasoningDelta: (delta: string) => {
        flush();
        opts.onReasoningDelta?.(delta);
      },
    };

    const acc = createSseAccumulator();
    const reader = res.body?.getReader();
    let lastStatsEmitMs = 0;

    const maybeEmitStats = (nowMs: number, force = false) => {
      if (!opts.onStreamStats || acc.firstTokenAtMs === null || acc.streamedChars === 0) return;
      if (!force && lastStatsEmitMs > 0 && nowMs - lastStatsEmitMs < 100) return;
      lastStatsEmitMs = nowMs;
      const generatedTokens = Math.max(1, Math.ceil(acc.streamedChars / 3.5));
      const retainedTokens =
        acc.streamedRetainedChars > 0 ? Math.ceil(acc.streamedRetainedChars / 3.5) : 0;
      const elapsedMs = Math.max(1, nowMs - acc.firstTokenAtMs);
      const liveTps = elapsedMs < 150 ? 0 : Number(((generatedTokens * 1000) / elapsedMs).toFixed(1));
      opts.onStreamStats({
        liveTps,
        generatedTokens,
        retainedTokens,
        ttftMs: Math.max(0, acc.firstTokenAtMs - startedAt),
      });
    };

    let interrupted = false;
    let streamError: unknown;
    try {
      if (reader) {
        const cancel=()=>{void reader.cancel().catch(()=>{});};
        opts.signal?.addEventListener("abort",cancel,{once:true});
        if(opts.signal?.aborted)cancel();
        const decoder = new TextDecoder("utf-8");
        let buffer = "";
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() ?? "";
            for (const line of lines) {
              const now = Date.now();
              processSseDataLine(acc, line, now, deltas);
              maybeEmitStats(now);
              if (acc.done) break;
            }
            if (acc.done) break;
          }
          if (buffer.trim() && !acc.done) {
            const now = Date.now();
            processSseDataLine(acc, buffer, now, deltas);
            maybeEmitStats(now, true);
          }
        } finally {
          opts.signal?.removeEventListener("abort",cancel);
          reader.releaseLock();
          flush();
        }
      } else {
        const text = await res.text();
        try {
          for (const line of text.split(/\r?\n/)) {
            processSseDataLine(acc, line, Date.now(), deltas);
          }
        } finally {
          flush();
        }
        maybeEmitStats(Date.now(), true);
      }

      opts.signal?.throwIfAborted();
      // A clean HTTP EOF can still be a truncated SSE turn. Never execute partial calls.
      if (!acc.done && !acc.finishReason) {
        throw new Error("Response stream ended before completion.");
      }
    } catch (error) {
      // Account for tokens already received, but never return partial tool calls.
      if (!report || (!acc.streamedChars && !acc.usage && !opts.signal?.aborted)) throw error;
      interrupted = true;
      streamError = error;
    }

    const endedAt = Date.now();
    const totalMs = Math.max(1, endedAt - startedAt);
    const ttftMs = acc.firstTokenAtMs !== null ? Math.max(0, acc.firstTokenAtMs - startedAt) : null;

    let toolCalls: ParsedToolCall[] = Array.from(acc.toolCallsByIndex.entries())
      .sort(([a], [b]) => a - b)
      .map(([, tc]) => ({
        id: tc.id,
        name: tc.name.trim(),
        argumentsRaw: tc.argumentsRaw,
      }))
      .filter((tc) => tc.name.length > 0);

    let finalContent = acc.content;
    let toolCallSource: LlmMetrics["toolCallSource"] =
      toolCalls.length > 0 ? "structured" : "none";

    if (acc.finishReason !== "length" && toolCalls.length === 0 && finalContent.includes("<tool_call>")) {
      const fallback = extractFallbackToolCalls(finalContent);
      if (fallback.toolCalls.length > 0) {
        toolCalls = fallback.toolCalls;
        finalContent = fallback.content;
        toolCallSource = "fallback";
      }
    }

    const promptTextChars = opts.messages.reduce(
      (sum, m) =>
        sum +
        extractTextFromContent(m.content).length +
        (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0),
      0,
    );
    const imageTokens = opts.messages.reduce((sum, m) => sum + countImageParts(m.content) * 512, 0);
    const completionChars =
      acc.content.length +
      acc.reasoningContent.length +
      toolCalls.reduce((s, tc) => s + tc.name.length + tc.argumentsRaw.length, 0);

    const valid = (n?: number): n is number => Number.isSafeInteger(n) && n! >= 0;
    const u = acc.usage;
    const schemaChars = opts.tools?.length ? JSON.stringify(opts.tools).length : 0;
    const toolChars = opts.messages.reduce((n, m) => n + (m.role === "tool" ? extractTextFromContent(m.content).length : 0)
      + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0), schemaChars);
    const cached = u?.prompt_tokens_details?.cached_tokens ?? u?.cache_read_input_tokens ?? acc.timings?.cache_n;
    const total = u?.total_tokens;
    const promptCount = valid(u?.prompt_tokens) ? u.prompt_tokens :
      valid(total) && valid(u?.completion_tokens) && total >= u.completion_tokens ? total - u.completion_tokens : undefined;
    const completionCount = valid(u?.completion_tokens) ? u.completion_tokens :
      valid(total) && valid(promptCount) && total >= promptCount ? total - promptCount : undefined;
    const promptTokens = promptCount ?? Math.max(valid(cached) ? cached : 0, Math.ceil((promptTextChars + schemaChars) / 3.5) + imageTokens);
    const completionTokens = completionCount ?? Math.ceil(completionChars / 3.5);
    const totalTokens = promptTokens + completionTokens;
    const hasUsage = promptCount !== undefined && completionCount !== undefined;
    const reasoning = u?.completion_tokens_details?.reasoning_tokens;
    const reasoningTokens = Math.min(completionTokens, valid(reasoning) ? reasoning : estimateTokens(acc.reasoningContent));
    const toolOutputChars = toolCalls.reduce((n,c) => n + c.name.length + c.argumentsRaw.length, 0);

    const decodeMs =
      acc.firstTokenAtMs !== null ? Math.max(1, endedAt - acc.firstTokenAtMs) : totalMs;
    const { predicted_per_second: speed, draft_n: offered, draft_n_accepted: accepted } =
      acc.timings ?? {};
    const prefill = acc.timings?.prompt_per_second;
    const windows = acc.timings?.decode_windows;
    const tokens = acc.timings?.decode_window_tokens;
    const engineSpeed = typeof speed === "number" && Number.isFinite(speed) && speed > 0;
    const decodeTps = engineSpeed ? Number(speed.toFixed(1))
      : completionTokens > 0 && decodeMs >= 10 ? Number(((completionTokens * 1000) / decodeMs).toFixed(1)) : 0;

    const response: LlmResponse = {
      content: finalContent,
      reasoningContent: acc.reasoningContent,
      toolCalls,
      usage: {
        promptTokens,
        completionTokens,
        totalTokens,
        estimated: !hasUsage,
      },
      metrics: {
        ttftMs,
        totalMs,
        decodeTps,
        engineSpeed,
        cacheWriteTokens: u?.cache_creation_input_tokens,
        interrupted, reasoningTokens: valid(reasoning) || acc.reasoningContent ? reasoningTokens : undefined, reasoningEstimated: !valid(reasoning) && !!acc.reasoningContent,
        toolInput: Math.min(promptTokens, Math.ceil(toolChars / 3.5)),
        toolOutput: Math.min(completionTokens - reasoningTokens, Math.ceil(toolOutputChars / 3.5)),
        ...(typeof prefill === "number" && Number.isFinite(prefill) && prefill > 0 && { prefillTps: prefill }),
        ...(valid(cached) && cached <= promptTokens && { cachedTokens: cached }),
        ...(typeof offered === "number" && Number.isSafeInteger(offered) && offered > 0 &&
          typeof accepted === "number" && Number.isSafeInteger(accepted) && accepted >= 0 && accepted <= offered &&
          { drafts: { accepted, offered }, draftAcceptedPercent: Math.round(100 * accepted / offered) }),
        ...(typeof windows === "number" && Number.isSafeInteger(windows) && windows > 0 &&
          typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens > 0 &&
          { window: { tokens, count: windows } }),
        toolCallSource,
        ...(isVisionRetry ? { visionFallback: true } : {}),
      },
      finishReason: acc.finishReason,
    };
    report?.(response);
    if (interrupted) throw streamError;
    return response;
  }
}
