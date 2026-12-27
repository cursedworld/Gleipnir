import type { LlmMetrics } from "./llm";
import type { Resources } from "./resourceGuard";

export type SpeedSample = LlmMetrics & {
  promptSize?: number;
  generated?: number;
  hardware?: Pick<Resources, "ramFree" | "vramFree" | "gpuUtil" | "cpuPct" | "diskReadMb">;
};

function median(values: number[]) {
  const sorted = values.filter(Number.isFinite).sort((a,b) => a - b);
  const n = sorted.length;
  if (!n) return undefined;
  return (sorted[Math.floor((n-1)/2)] + sorted[Math.floor(n/2)]) / 2;
}

// Use engine measurements from substantial, completed replies. A short tool call
// and the wall-clock estimate of a streamed response are not decode benchmarks.
export function speedReport(samples: SpeedSample[]) {
  const rows = samples.slice(-12).filter(m => !m.interrupted && m.engineSpeed && (m.generated ?? 0) >= 32 &&
    m.decodeTps > 0 && Number.isFinite(m.decodeTps));
  const speeds = rows.map(m => m.decodeTps);
  const current = median(speeds.slice(-3));
  const baseline = speeds.length >= 6 ? median(speeds.slice(0,-3)) : undefined;
  const recent = rows.slice(-3);
  const offered = recent.reduce((n,r) => n + (r.drafts?.offered ?? 0),0);
  const accepted = recent.reduce((n,r) => n + (r.drafts?.accepted ?? 0),0);
  const count = recent.reduce((n,r) => n + (r.window?.count ?? 0),0);
  const width = count ? recent.reduce((n,r) => n + (r.window?.tokens ?? 0),0) / count : undefined;
  const acceptance = offered ? 100 * accepted / offered : undefined;
  const drop = baseline && current && current < baseline * 0.8 ? Math.round(100 * (1-current/baseline)) : 0;
  const hints: string[] = [];
  const often = (test: (h: NonNullable<SpeedSample["hardware"]>) => boolean) =>
    recent.filter(r => r.hardware && test(r.hardware)).length >= 2;
  if (often(h => h.ramFree < 2048)) hints.push("ram");
  if (often(h => h.vramFree != null && h.vramFree < 500)) hints.push("vram");
  if (offered >= 64 && acceptance != null && acceptance < 35) hints.push("draft");
  if (often(h => (h.gpuUtil ?? 100) < 70 && (h.cpuPct ?? 0) >= 85)) hints.push("cpu");
  if (often(h => (h.gpuUtil ?? 100) < 70 && (h.diskReadMb ?? 0) >= 200)) hints.push("disk");
  const context = recent[recent.length - 1]?.promptSize;
  if (context && context >= 32768 && drop) hints.push("context");
  return {current, baseline, drop, hints, acceptance, width, context, count:rows.length};
}
