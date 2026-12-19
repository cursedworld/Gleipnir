import type { LlmClient, LlmMetrics } from "./llm";

export function speedSummary(samples: LlmMetrics[]) {
  const median = (items: number[]) => {
    const sorted = items.sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length === 0 ? null : sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  };
  let offered = 0, accepted = 0, tokens = 0, windows = 0;
  for (const row of samples) {
    offered += row.drafts?.offered ?? 0;
    accepted += row.drafts?.accepted ?? 0;
    tokens += row.window?.tokens ?? 0;
    windows += row.window?.count ?? 0;
  }
  return {
    tps: median(samples.map(r => r.decodeTps).filter(n => n > 0)),
    engine: samples.every(r => r.engineSpeed),
    ttft: median(samples.flatMap(r => r.ttftMs == null ? [] : [r.ttftMs])),
    accepted, offered,
    acceptance: offered ? Math.round(100 * accepted / offered) : null,
    tokensPerWindow: windows ? tokens / windows : null,
  };
}

export interface BenchResult {
  name: string;
  speed: ReturnType<typeof speedSummary>;
}

// Always reuse the selected local server. No process start, agent tools,
// conversation history, MCP access, or persistence of generated text.
export async function benchmark(
  llm: Pick<LlmClient, "chatCompletion">, baseUrl: string, model: string,
  signal: AbortSignal, onStep: (step: number) => void,
) {
  const url = new URL(baseUrl);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      !["http:", "https:"].includes(url.protocol)) throw new Error("Local server required");
  const measured: LlmMetrics[] = [];
  for (let step = 0; step <= 3; step++) {
    signal.throwIfAborted();
    onStep(step);
    const result = await llm.chatCompletion({
      baseUrl, model, signal, temperature: 0, reasoningEffort: "off",
      maxTokens: step ? 256 : 32,
      messages: [{ role: "user", content:
        `Run ${step}. Write a complete TypeScript LRU cache with typed keys, expiry, and five unit tests. Return only code.` }],
    });
    signal.throwIfAborted();
    if (!step) continue;
    if (result.usage.completionTokens < 16 || result.metrics.decodeTps <= 0) {
      throw new Error("Insufficient generation data");
    }
    measured.push(result.metrics);
  }
  return speedSummary(measured);
}
