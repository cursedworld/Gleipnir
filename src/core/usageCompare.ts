import type { HostBridge } from "./bridge";
import type { LlmResponse } from "./llm";

export type Counters = { input: number; output: number; cached: number };
const blank = (): Counters => ({ input: 0, output: 0, cached: 0 });
const metrics = {
  basalt_prompt_tokens_total: "input",
  basalt_generation_tokens_total: "output",
  basalt_prefix_cache_hit_tokens_total: "cached",
} as const;

// Prometheus returns numeric metrics, without the recent request history in /metrics JSON.
export function parseCounters(text: string): Counters {
  const sum = blank();
  const seen = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^(\w+)(?:\{.*\})?\s+([\d.eE+-]+)\s*$/.exec(line);
    if (!match || !Object.prototype.hasOwnProperty.call(metrics,match[1])) continue;
    const key = metrics[match[1] as keyof typeof metrics];
    const n = Number(match[2]);
    if (!Number.isSafeInteger(n) || n < 0) throw Error("Invalid Basalt counter");
    sum[key] += n;
    seen.add(key);
  }
  if (seen.size !== 3) throw Error("Missing Basalt counters");
  return sum;
}

export function delta(now: Counters, start: Counters) {
  const values = {input: now.input-start.input, output: now.output-start.output, cached: now.cached-start.cached};
  if (Object.values(values).some(n => n < 0)) throw Error("Counters reset");
  return values;
}

export class UsageCompare {
  private endpoints = new Map<string, Counters>();
  private start?: { endpoint: string; server: Counters; client: Counters; time: number };

  baseline(endpoint: string) {
    return this.start?.endpoint === endpoint ? this.start.time : undefined;
  }

  record(endpoint: string, response: LlmResponse) {
    const saved = this.endpoints.get(endpoint) ?? blank();
    saved.input += response.usage.promptTokens;
    saved.output += response.usage.completionTokens;
    saved.cached += response.metrics.cachedTokens ?? 0;
    this.endpoints.set(endpoint, saved);
  }

  async sample(bridge: HostBridge, endpoint: string, restart=false) {
    const base = new URL(endpoint);
    if (base.protocol !== "http:" || base.hostname !== "127.0.0.1" || base.username || base.password)
      throw Error("Only local Basalt is supported");
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 4000);
    try {
      const res = await bridge.fetch(base.origin+"/metrics?format=prometheus", {signal: abort.signal, cache:"no-store"});
      if (!res.ok) throw Error("No metrics");
      const server = parseCounters(await res.text());
      const client = {...(this.endpoints.get(endpoint) ?? blank())};
      if (restart) this.start = { endpoint, server, client, time: Date.now() };
      if (!this.start || this.start.endpoint !== endpoint) throw Error("Set baseline first");
      return { time: this.start.time, server: delta(server,this.start.server), client: delta(client,this.start.client) };
    } finally {
      clearTimeout(timer);
    }
  }
}
