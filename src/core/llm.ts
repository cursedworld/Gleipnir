import {RequestPool} from "./scheduler";
import type { HostBridge } from "./bridge";
import type { ThinkingEffort } from "./settings";
import { extractFallbackToolCalls, type ParsedToolCall } from "./toolParse";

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

export interface LlmMetrics {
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
  toolCallsByIndex: Map<number, { id: string; name: string; argumentsRaw: string }>;
  usage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; prompt_tokens_details?: {cached_tokens?:number}; cache_creation_input_tokens?:number; cache_read_input_tokens?:number } | null;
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
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; prompt_tokens_details?: {cached_tokens?:number}; cache_creation_input_tokens?:number; cache_read_input_tokens?:number };
  };

  try {
    parsed = JSON.parse(payload);
  } catch {
    return;
  }

  if (parsed.timings) acc.timings = { ...acc.timings, ...parsed.timings };
  if (parsed.usage) {
    acc.usage = parsed.usage;
  }

  const choice = parsed.choices?.[0];
  if (!choice) return;

  if (choice.finish_reason) {
    acc.finishReason = choice.finish_reason;
  }

  const delta = choice.delta;
  if (!delta) return;

  if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) {
    if (acc.firstTokenAtMs === null) acc.firstTokenAtMs = nowMs;
    acc.reasoningContent += delta.reasoning_content;
    acc.streamedChars += delta.reasoning_content.length;
    callbacks?.onReasoningDelta?.(delta.reasoning_content);
  }

  if (typeof delta.content === "string" && delta.content.length > 0) {
    if (acc.firstTokenAtMs === null) acc.firstTokenAtMs = nowMs;
    acc.content += delta.content;
    acc.streamedChars += delta.content.length;
    acc.streamedRetainedChars += delta.content.length;
    callbacks?.onTextDelta?.(delta.content);
  }

  if (Array.isArray(delta.tool_calls)) {
    for (const [position,tc] of delta.tool_calls.entries()) {
      if (acc.firstTokenAtMs === null) acc.firstTokenAtMs = nowMs;
      const prior = tc.id && [...acc.toolCallsByIndex].find(([,c]) => c.id === tc.id);
      const idx = typeof tc.index === "number" ? tc.index : prior ? prior[0] :
        tc.id && acc.toolCallsByIndex.has(position) ? Math.max(...acc.toolCallsByIndex.keys()) + 1 : position;
      let existing = acc.toolCallsByIndex.get(idx);
      if (!existing) {
        existing = {
          id: tc.id || `call_${idx + 1}`,
          name: "",
          argumentsRaw: "",
        };
        acc.toolCallsByIndex.set(idx, existing);
      }
      if (tc.id) existing.id = tc.id;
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
  private readonly pool = new RequestPool(()=>this.slots(),()=>this.kvBudget);
  slots:()=>number = ()=>1;
  kvBudget=Infinity;
  onUsage?: (model:string, response:LlmResponse)=>void;
  refreshSlots(){this.pool.pump();}

  constructor(bridge: HostBridge) {
    this.bridge = bridge;
  }

  async chatCompletion(opts: LlmCallOptions): Promise<LlmResponse> {
    const report=this.onUsage;
    const cost=Math.ceil(estimateTokens(JSON.stringify([opts.messages,opts.tools]))*1.2)+(opts.maxTokens ?? 16384);
    return this.pool.run(cost,opts.signal,async ()=>{
      opts.onAdmitted?.();
      const response=await this.chatCompletionUnlocked(opts,false);
      report?.(opts.model,response);
      return response;
    });
  }

  private async chatCompletionUnlocked(
    opts: LlmCallOptions,
    isVisionRetry: boolean,
  ): Promise<LlmResponse> {
    const url = `${opts.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    const body: Record<string, unknown> = {
      model: opts.model,
      messages: opts.messages,
      stream: true,
      temperature: opts.temperature ?? 0.6,
      max_tokens: opts.maxTokens ?? 16384,
    };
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
    const res = await this.bridge.fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: opts.signal,
    });

    if (!res.ok) {
      if (!isVisionRetry && (res.status === 400 || res.status === 422) && hasImageParts(opts.messages)) {
        return this.chatCompletionUnlocked(
          {
            ...opts,
            messages: stripImagePartsForFallback(opts.messages),
          },
          true,
        );
      }
      const errText = await res.text().catch(() => "");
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

    const hasUsage =
      acc.usage !== null &&
      typeof acc.usage.prompt_tokens === "number" &&
      typeof acc.usage.completion_tokens === "number";

    const promptTokens = hasUsage
      ? acc.usage!.prompt_tokens!
      : estimateTokens("x".repeat(promptTextChars)) + imageTokens;
    const completionTokens = hasUsage
      ? acc.usage!.completion_tokens!
      : estimateTokens("x".repeat(completionChars));
    const totalTokens = hasUsage
      ? acc.usage!.total_tokens ?? promptTokens + completionTokens
      : promptTokens + completionTokens;

    const decodeMs =
      acc.firstTokenAtMs !== null ? Math.max(1, endedAt - acc.firstTokenAtMs) : totalMs;
    const { predicted_per_second: speed, cache_n: reused, draft_n: offered, draft_n_accepted: accepted } =
      acc.timings ?? {};
    const prefill = acc.timings?.prompt_per_second;
    const windows = acc.timings?.decode_windows;
    const cached = acc.usage?.prompt_tokens_details?.cached_tokens ?? acc.usage?.cache_read_input_tokens ?? reused;
    const tokens = acc.timings?.decode_window_tokens;
    const engineSpeed = typeof speed === "number" && Number.isFinite(speed) && speed > 0;
    const decodeTps = engineSpeed ? Number(speed.toFixed(1))
      : completionTokens > 0 && decodeMs >= 10 ? Number(((completionTokens * 1000) / decodeMs).toFixed(1)) : 0;

    return {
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
        cacheWriteTokens: acc.usage?.cache_creation_input_tokens,
        ...(typeof prefill === "number" && Number.isFinite(prefill) && prefill > 0 && { prefillTps: prefill }),
        ...(typeof cached === "number" && Number.isSafeInteger(cached) && cached >= 0 && { cachedTokens: cached }),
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
  }
}
