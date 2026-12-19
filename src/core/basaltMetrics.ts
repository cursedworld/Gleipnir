import type { LlmMetrics, LlmUsage } from "./llm";
import type { Resources } from "./resourceGuard";
import { parseStrataMetrics, type StrataMetricsSnapshot as Monitor } from "./strataMetrics";

function append(values: number[], next: number | null) {
  return next == null ? values : [...values, next].slice(-60);
}

export function startBasaltMonitor(model: string | null, maxContext: number): Monitor {
  const state = parseStrataMetrics({ engine: { model, max_context: maxContext } });
  state.totals.since = Date.now() / 1000;
  return state;
}

export function sampleHardware(state: Monitor, r: Resources): Monitor {
  const mib = 1024 ** 2;
  const hw = {
    ...state.hardware,
    gpuName: r.gpuName ?? null,
    gpuUtil: r.gpuUtil ?? null,
    gpuTemp: r.gpuTemp ?? null,
    gpuPower: r.gpuPower ?? null,
    gpuPowerLimit: r.gpuPowerLimit ?? null,
    pcieGen: r.pcieGen ?? null,
    pcieWidth: r.pcieWidth ?? null,
    cpuPct: r.cpuPct ?? null,
    diskReadMb: r.diskReadMb ?? null,
    diskWriteMb: r.diskWriteMb ?? null,
    ramUsedBytes: (r.ramTotal - r.ramFree) * mib,
    ramTotalBytes: r.ramTotal * mib,
    gpuMemTotalBytes: r.vramTotal === null ? null : r.vramTotal * mib,
    gpuMemUsedBytes: r.vramTotal === null || r.vramFree === null ? null : (r.vramTotal - r.vramFree) * mib,
  };
  const h = state.history;
  return { ...state, hardware: hw, history: {
    ...h,
    gpuUtil: append(h.gpuUtil, hw.gpuUtil),
    gpuMemUsed: append(h.gpuMemUsed, hw.gpuMemUsedBytes),
    gpuTemp: append(h.gpuTemp, hw.gpuTemp),
    gpuPower: append(h.gpuPower, hw.gpuPower),
    cpu: append(h.cpu, hw.cpuPct),
    diskReadMb: append(h.diskReadMb, hw.diskReadMb),
    ramUsed: append(h.ramUsed, hw.ramUsedBytes),
  } };
}

export function recordResponse(state: Monitor, usage: LlmUsage, m: LlmMetrics): Monitor {
  const totals = { ...state.totals };
  totals.requests++;
  totals.promptTokens += usage.promptTokens;
  totals.outputTokens += usage.completionTokens;
  totals.avgPromptPerReq = Math.round(totals.promptTokens / totals.requests);
  totals.avgOutputPerReq = +(totals.outputTokens / totals.requests).toFixed(1);
  // Only report a reuse percentage when the server supplied cache data.
  if (m.cachedTokens != null && (totals.requests === 1 || totals.promptReusedPct != null)) {
    totals.reused += Math.min(m.cachedTokens, usage.promptTokens);
    totals.promptReusedPct = totals.promptTokens ? Math.round(100 * totals.reused / totals.promptTokens) : null;
  } else {
    totals.promptReusedPct = null;
  }
  const history = { ...state.history };
  if (m.decodeTps > 0) {
    history.tokS = append(history.tokS, m.decodeTps);
    totals.minDecodeTps = Math.min(totals.minDecodeTps ?? Infinity, m.decodeTps);
    totals.maxDecodeTps = Math.max(totals.maxDecodeTps ?? 0, m.decodeTps);
  }
  if (m.prefillTps) {
    history.prefillTokS = append(history.prefillTokS, m.prefillTps);
    totals.minPrefillTps = Math.round(Math.min(totals.minPrefillTps ?? Infinity, m.prefillTps));
    totals.maxPrefillTps = Math.round(Math.max(totals.maxPrefillTps ?? 0, m.prefillTps));
  }
  const mean = (values: number[]) => values.reduce((sum, n) => sum + n, 0) / values.length;
  if (history.tokS.length) totals.avgDecodeTps = +mean(history.tokS).toFixed(1);
  if (history.prefillTokS.length) totals.avgPrefillTps = Math.round(mean(history.prefillTokS));
  return { ...state, totals, history };
}
