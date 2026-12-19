import type { LlmMetrics } from "./llm";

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
    ttft: median(samples.flatMap(r => r.ttftMs == null ? [] : [r.ttftMs])),
    accepted, offered,
    acceptance: offered ? Math.round(100 * accepted / offered) : null,
    tokensPerWindow: windows ? tokens / windows : null,
  };
}
