import type { HostBridge } from "./bridge";

export interface StrataMetricsSnapshot {
  engine: {
    model: string | null;
    maxContext: number | null;
    version: string | null;
    expertSlots: number | null;
    images: boolean;
  };
  live: {
    state: "idle" | "reading" | "generating" | "unloaded" | string;
    tokS: number | null;
    prefillTokSMean: number | null;
    generated: number | null;
    promptTokens: number | null;
    reused: number | null;
  };
  totals: {
    requests: number;
    promptTokens: number;
    outputTokens: number;
    reused: number;
    promptMs: number;
    decodeMs: number;
    since: number | null;
    avgDecodeTps: number | null;
    avgPrefillTps: number | null;
    minDecodeTps: number | null;
    maxDecodeTps: number | null;
    minPrefillTps: number | null;
    maxPrefillTps: number | null;
    promptReusedPct: number | null;
    avgPromptPerReq: number | null;
    avgOutputPerReq: number | null;
  };
  hardware: {
    gpuUtil: number | null;
    gpuName: string | null;
    gpuMemUsedBytes: number | null;
    gpuMemTotalBytes: number | null;
    gpuTemp: number | null;
    gpuPower: number | null;
    gpuPowerLimit: number | null;
    pcieGen: number | null;
    pcieGenMax: number | null;
    pcieWidth: number | null;
    pcieWidthMax: number | null;
    pcieRxMb: number | null;
    cpuPct: number | null;
    cpuCores: number | null;
    cpuThreads: number | null;
    ramUsedBytes: number | null;
    ramTotalBytes: number | null;
    diskReadMb: number | null;
    diskWriteMb: number | null;
  };
  history: {
    tokS: number[];
    prefillTokS: number[];
    gpuUtil: number[];
    gpuMemUsed: number[];
    gpuTemp: number[];
    gpuPower: number[];
    gpuPcieRxMb: number[];
    cpu: number[];
    ramUsed: number[];
    diskReadMb: number[];
  };
}

function numOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function strOrNull(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

function numSeries(v: unknown): number[] {
  if (!Array.isArray(v)) return [];
  const out: number[] = [];
  for (const item of v) {
    if (typeof item === "number" && Number.isFinite(item)) {
      out.push(item);
    } else if (Array.isArray(item) && typeof item[1] === "number" && Number.isFinite(item[1])) {
      // Handle [timestamp, value] tuple series if returned
      out.push(item[1]);
    }
  }
  return out;
}

export function parseStrataMetrics(raw: unknown): StrataMetricsSnapshot {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const eng = (obj.engine && typeof obj.engine === "object" ? obj.engine : {}) as Record<
    string,
    unknown
  >;
  const live = (obj.live && typeof obj.live === "object" ? obj.live : {}) as Record<
    string,
    unknown
  >;
  const tot = (obj.totals && typeof obj.totals === "object" ? obj.totals : {}) as Record<
    string,
    unknown
  >;
  const hw = (obj.hardware && typeof obj.hardware === "object" ? obj.hardware : {}) as Record<
    string,
    unknown
  >;
  const st = (
    obj.hardware_static && typeof obj.hardware_static === "object" ? obj.hardware_static : {}
  ) as Record<string, unknown>;
  const hist = (obj.history && typeof obj.history === "object" ? obj.history : {}) as Record<
    string,
    unknown
  >;
  const reqs = Array.isArray(obj.requests) ? (obj.requests as Array<Record<string, unknown>>) : [];

  const requestsCount = numOrNull(tot.requests) ?? 0;
  const promptTokens = numOrNull(tot.prompt_tokens) ?? 0;
  const outputTokens = numOrNull(tot.output_tokens) ?? 0;
  const reused = numOrNull(tot.reused) ?? 0;
  const promptMs = numOrNull(tot.prompt_ms) ?? 0;
  const decodeMs = numOrNull(tot.decode_ms) ?? 0;

  const avgDecodeTps =
    decodeMs > 0 && outputTokens > 0 ? Number((outputTokens / (decodeMs / 1000)).toFixed(1)) : null;
  const readTokens = Math.max(0, promptTokens - reused);
  const avgPrefillTps =
    promptMs > 0 && readTokens > 0 ? Math.round(readTokens / (promptMs / 1000)) : null;

  const decodeSamples: number[] = [];
  const prefillSamples: number[] = [];
  for (const r of reqs) {
    const d = numOrNull(r.decode_tok_s);
    if (d !== null && d > 0) decodeSamples.push(d);
    const pMs = numOrNull(r.prompt_ms);
    const pTok = numOrNull(r.prompt_tokens);
    const pReused = numOrNull(r.reused) ?? 0;
    if (pMs !== null && pMs > 0 && pTok !== null && pTok - pReused > 0) {
      prefillSamples.push((pTok - pReused) / (pMs / 1000));
    }
  }

  return {
    engine: {
      model: strOrNull(eng.model),
      maxContext: numOrNull(eng.max_context),
      version: strOrNull(eng.version),
      expertSlots: numOrNull(eng.expert_slots),
      images: Boolean(eng.images),
    },
    live: {
      state: strOrNull(live.state) ?? "idle",
      tokS: numOrNull(live.tok_s),
      prefillTokSMean: numOrNull(live.prefill_tok_s_mean),
      generated: numOrNull(live.generated),
      promptTokens: numOrNull(live.prompt_tokens),
      reused: numOrNull(live.reused),
    },
    totals: {
      requests: requestsCount,
      promptTokens,
      outputTokens,
      reused,
      promptMs,
      decodeMs,
      since: numOrNull(tot.since),
      avgDecodeTps,
      avgPrefillTps,
      minDecodeTps:
        decodeSamples.length > 0 ? Number(Math.min(...decodeSamples).toFixed(1)) : null,
      maxDecodeTps:
        decodeSamples.length > 0 ? Number(Math.max(...decodeSamples).toFixed(1)) : null,
      minPrefillTps: prefillSamples.length > 0 ? Math.round(Math.min(...prefillSamples)) : null,
      maxPrefillTps: prefillSamples.length > 0 ? Math.round(Math.max(...prefillSamples)) : null,
      promptReusedPct:
        promptTokens > 0 ? Math.round((100 * reused) / promptTokens) : null,
      avgPromptPerReq: requestsCount > 0 ? Math.round(promptTokens / requestsCount) : null,
      avgOutputPerReq:
        requestsCount > 0 ? Number((outputTokens / requestsCount).toFixed(1)) : null,
    },
    hardware: {
      gpuUtil: numOrNull(hw.gpu_util),
      gpuName: strOrNull(st.gpu_name),
      gpuMemUsedBytes: numOrNull(hw.gpu_mem_used),
      gpuMemTotalBytes: numOrNull(hw.gpu_mem_total),
      gpuTemp: numOrNull(hw.gpu_temp),
      gpuPower: numOrNull(hw.gpu_power),
      gpuPowerLimit: numOrNull(hw.gpu_power_limit),
      pcieGen: numOrNull(hw.gpu_pcie_gen),
      pcieGenMax: numOrNull(hw.gpu_pcie_gen_max),
      pcieWidth: numOrNull(hw.gpu_pcie_width),
      pcieWidthMax: numOrNull(hw.gpu_pcie_width_max),
      pcieRxMb: numOrNull(hw.gpu_pcie_rx_mb),
      cpuPct: numOrNull(hw.cpu),
      cpuCores: numOrNull(st.cores),
      cpuThreads: numOrNull(st.threads),
      ramUsedBytes: numOrNull(hw.ram_used),
      ramTotalBytes: numOrNull(hw.ram_total),
      diskReadMb: numOrNull(hw.disk_read_mb),
      diskWriteMb: numOrNull(hw.disk_write_mb),
    },
    history: {
      tokS: numSeries(hist.tok_s),
      prefillTokS: numSeries(hist.prefill_tok_s_mean),
      gpuUtil: numSeries(hist.gpu_util),
      gpuMemUsed: numSeries(hist.gpu_mem_used),
      gpuTemp: numSeries(hist.gpu_temp),
      gpuPower: numSeries(hist.gpu_power),
      gpuPcieRxMb: numSeries(hist.gpu_pcie_rx_mb),
      cpu: numSeries(hist.cpu),
      ramUsed: numSeries(hist.ram_used),
      diskReadMb: numSeries(hist.disk_read_mb),
    },
  };
}

export function deriveMetricsUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  const root = trimmed.replace(/\/v1$/i, "");
  return `${root}/metrics`;
}

export async function fetchStrataMetrics(
  bridge: HostBridge,
  baseUrl: string,
): Promise<StrataMetricsSnapshot | null> {
  const url = deriveMetricsUrl(baseUrl);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 2000);
  try {
    const res = await bridge.fetch(url, { method: "GET", signal: controller.signal });
    if (!res.ok) return null;
    const json = (await res.json()) as unknown;
    return parseStrataMetrics(json);
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
