import React from "react";
import { useTranslation } from "react-i18next";
import { useAppStore } from "../store/appStore";
import { speedSummary } from "../core/speedSummary";
import { formatContextPreset } from "../core/settings";
import type { StrataMetricsSnapshot } from "../core/strataMetrics";

type SparkTone = "ok" | "warn" | "info";

const Sparkline: React.FC<{
  values: number[];
  max?: number | null;
  tone?: SparkTone;
}> = ({ values, max, tone = "ok" }) => {
  const clean = values.filter((v) => Number.isFinite(v));
  if (!clean.length) return null;
  const series = clean.length >= 2 ? clean : [clean[0], clean[0]];

  const width = 200;
  const height = 34;
  const topPad = 4;
  const botPad = 2;
  const usableH = height - topPad - botPad;

  const observedMax = Math.max(...series, 1);
  const ceiling = max && max > 0 ? Math.max(max, observedMax) : observedMax;

  const points = series.map((v, i) => {
    const x = (i / Math.max(1, series.length - 1)) * width;
    const norm = Math.max(0, Math.min(1, v / ceiling));
    const y = topPad + (1 - norm) * usableH;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });

  const linePath = `M ${points.join(" L ")}`;
  const areaPath = `${linePath} L ${width},${height} L 0,${height} Z`;

  return (
    <svg
      className={`hw-spark tone-${tone}`}
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
    >
      <path className="hw-spark-area" d={areaPath} />
      <path className="hw-spark-line" d={linePath} />
    </svg>
  );
};

function fmtGb(bytes: number | null, digits = 1): string {
  if (bytes === null) return "—";
  return (bytes / 1024 ** 3).toFixed(digits);
}

function fmtCtx(ctx: number | null): string {
  if (!ctx) return "";
  return formatContextPreset(ctx);
}

function fmtCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return String(n);
}

export const HardwareMonitor: React.FC<{ metrics: StrataMetricsSnapshot | null }> = ({ metrics }) => {
  const { t } = useTranslation();

  const timing = useAppStore(s => s.responseTiming);
  const seconds = (ms?: number) => ms == null ? "—" : `${(ms / 1000).toFixed(2)} s`;
  const samples = useAppStore(s => s.performanceSamples);
  const speed = React.useMemo(() => speedSummary(samples), [samples]);
  const liveTps = useAppStore(s => s.settings.model.provider === "basalt" && s.isRunning ? s.liveTps : 0);

  const cpu = useAppStore(s=>s.settings.model.provider==="cpu");
  const resource = useAppStore(s=>s.resources);
  const peak = useAppStore(s=>s.cpuPeakMiB);
  if (cpu) return <section className="hw-card hw-card-wide">
    <div className="hw-card-head">llama.cpp · CPU</div>
    <div className="hw-kv-table">
      <div className="hw-kv-row"><span>CPU</span><span>{resource?.cpuPct==null?"—":resource.cpuPct.toFixed(0)+"%"}</span></div>
      <div className="hw-kv-row"><span>{t("cpu.peak")}</span><span>{peak?(peak/1024).toFixed(1)+" GiB":"—"}</span></div>
      <div className="hw-kv-row"><span>TTFT</span><span>{seconds(timing?.firstTokenMs)}</span></div>
      <div className="hw-kv-row"><span>{t("monitor.decodeAvg")}</span><span>{speed.tps==null?"—":speed.tps.toFixed(1)+" t/s"}</span></div>
    </div>
  </section>;

  if (!metrics) {
    return (
      <div className="hw-offline-card">
        <div className="muted">{t("monitor.offline")}</div>
      </div>
    );
  }

  const { engine, live, totals, hardware: hw, history } = metrics;

  const decodeNowOrAvg = liveTps || (live.state === "generating" && live.tokS !== null ? live.tokS : totals.avgDecodeTps);
  const prefillNowOrAvg =
    live.state !== "idle" && live.prefillTokSMean !== null
      ? live.prefillTokSMean
      : totals.avgPrefillTps;

  const pcieGen = hw.pcieGenMax ?? hw.pcieGen;
  const pcieWidth = hw.pcieWidth ? `x${hw.pcieWidth}` : "";
  const diskBig = (hw.diskReadMb ?? 0) >= 1000;
  const diskVal =
    hw.diskReadMb === null
      ? "—"
      : diskBig
        ? (hw.diskReadMb / 1024).toFixed(2)
        : hw.diskReadMb.toFixed(hw.diskReadMb < 10 ? 1 : 0);

  const sinceTime = totals.since
    ? new Date(totals.since * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : "—";

  const ramPct =
    hw.ramUsedBytes !== null && hw.ramTotalBytes && hw.ramTotalBytes > 0
      ? Math.round((100 * hw.ramUsedBytes) / hw.ramTotalBytes)
      : null;
  const ramFreeBytes =
    hw.ramUsedBytes !== null && hw.ramTotalBytes !== null
      ? Math.max(0, hw.ramTotalBytes - hw.ramUsedBytes)
      : null;

  return (
    <div className="hw-grid">
      {/* 1. Model summary card */}
      <div className="hw-card hw-card-wide">
        <div className="hw-card-head">
          <span className="hw-icon">ⓘ</span>
          <span>{t("monitor.model")}</span>
        </div>
        <div className="hw-model-name truncate" title={engine.model ?? ""}>
          {engine.model ?? "—"}
        </div>
        <div className="hw-sub">
          {[engine.maxContext ? `${fmtCtx(engine.maxContext)} context` : null, engine.version ? `engine v${engine.version}` : null]
            .filter(Boolean)
            .join(" · ") || "—"}
        </div>
        <div className="hw-kv-table">
          <div className="hw-kv-row">
            <span>{t("monitor.decodeAvg")}</span>
            <span className="mono">{totals.avgDecodeTps !== null ? `${totals.avgDecodeTps} t/s` : "—"}</span>
          </div>
          <div className="hw-kv-row">
            <span>{t("monitor.prefillAvg")}</span>
            <span className="mono">{totals.avgPrefillTps !== null ? `${totals.avgPrefillTps} t/s` : "—"}</span>
          </div>
          <div className="hw-kv-row">
            <span>{t("monitor.perRequest")}</span>
            <span className="mono">
              {totals.avgPromptPerReq !== null
                ? `${totals.avgPromptPerReq.toLocaleString()} in · ${totals.avgOutputPerReq} out`
                : "—"}
            </span>
          </div>
          <div className="hw-kv-row">
            <span>{t("monitor.promptReused")}</span>
            <span className="mono">{totals.promptReusedPct !== null ? `${totals.promptReusedPct}%` : "—"}</span>
          </div>
          {speed.tps != null && <div className="hw-kv-row">
            <span>{t("basalt.recent", { count: samples.length })}</span>
            <span className="mono">{speed.tps.toFixed(1)} t/s</span>
          </div>}
          {speed.ttft != null && <div className="hw-kv-row">
            <span>TTFT</span><span className="mono">{(speed.ttft / 1000).toFixed(2)} s</span>
          </div>}
          {speed.acceptance != null && <div className="hw-kv-row">
            <span>Draft · {t("basalt.accepted")}</span>
            <span className="mono">{speed.accepted}/{speed.offered} ({speed.acceptance}%)</span>
          </div>}
          {speed.tokensPerWindow != null && <div className="hw-kv-row">
            <span>{t("basalt.perWindow")}</span><span className="mono">{speed.tokensPerWindow.toFixed(2)}</span>
          </div>}
          <div className="hw-kv-row">
            <span>{t("monitor.since")}</span>
            <span className="mono">
              {sinceTime} · {totals.requests} req
            </span>
          </div>
        </div>
      </div>

      {/* 2. Speed card (Decode + Prefill) */}
      <div className="hw-card hw-card-wide">
        <div className="hw-card-head">
          <span className="hw-icon">◔</span>
          <span>{t("monitor.speed")}</span>
        </div>
        <div className="hw-speed-cols">
          <div>
            <div className="hw-big">
              {decodeNowOrAvg !== null ? decodeNowOrAvg.toFixed(1) : "—"}
              <span className="hw-unit"> t/s</span>
            </div>
            <div className="hw-sub">
              {liveTps > 0 || live.state === "generating" ? t("monitor.decodeNow") : t("monitor.decodeAvgLabel")}
            </div>
            {totals.minDecodeTps !== null && totals.maxDecodeTps !== null && (
              <div className="hw-mini">
                min {totals.minDecodeTps} · max {totals.maxDecodeTps}
              </div>
            )}
          </div>
          <div>
            <div className="hw-big">
              {prefillNowOrAvg !== null ? Math.round(prefillNowOrAvg) : "—"}
              <span className="hw-unit"> t/s</span>
            </div>
            <div className="hw-sub">
              {live.state === "reading" ? t("monitor.prefillNow") : t("monitor.prefillAvgLabel")}
            </div>
            {totals.minPrefillTps !== null && totals.maxPrefillTps !== null && (
              <div className="hw-mini">
                min {totals.minPrefillTps} · max {totals.maxPrefillTps}
              </div>
            )}
          </div>
        </div>
        <Sparkline values={history.tokS} tone="ok" />
      </div>

      {/* 3. GPU load */}
      <div className="hw-card">
        <div className="hw-card-head">
          <span className="hw-icon">▤</span>
          <span>{t("monitor.gpuLoad")}</span>
        </div>
        <div className="hw-big">
          {hw.gpuUtil !== null ? Math.round(hw.gpuUtil) : "—"}
          <span className="hw-unit"> %</span>
        </div>
        <div className="hw-sub truncate" title={hw.gpuName ?? ""}>
          {hw.gpuName ?? "—"}
        </div>
        <Sparkline values={history.gpuUtil} max={100} tone="ok" />
      </div>

      {/* 4. VRAM */}
      <div className="hw-card">
        <div className="hw-card-head">
          <span className="hw-icon">◫</span>
          <span>VRAM</span>
        </div>
        <div className="hw-big">
          {fmtGb(hw.gpuMemUsedBytes, 1)}
          <span className="hw-unit">
            {hw.gpuMemTotalBytes ? ` / ${fmtGb(hw.gpuMemTotalBytes, 0)} GB` : " GB"}
          </span>
        </div>
        <div className="hw-sub">
          {engine.expertSlots !== null
            ? t("monitor.expertsCached", { count: engine.expertSlots.toLocaleString() })
            : "—"}
        </div>
        <Sparkline values={history.gpuMemUsed} max={hw.gpuMemTotalBytes} tone="ok" />
      </div>

      {/* 5. GPU Temp */}
      <div className="hw-card">
        <div className="hw-card-head">
          <span className="hw-icon">🌡</span>
          <span>{t("monitor.gpuTemp")}</span>
        </div>
        <div className="hw-big">
          {hw.gpuTemp !== null ? Math.round(hw.gpuTemp) : "—"}
          <span className="hw-unit"> °C</span>
        </div>
        <div className="hw-sub">&nbsp;</div>
        <Sparkline values={history.gpuTemp} max={90} tone="warn" />
      </div>

      {/* 6. Power */}
      <div className="hw-card">
        <div className="hw-card-head">
          <span className="hw-icon">⚡</span>
          <span>{t("monitor.power")}</span>
        </div>
        <div className="hw-big">
          {hw.gpuPower !== null ? Math.round(hw.gpuPower) : "—"}
          <span className="hw-unit"> W</span>
        </div>
        <div className="hw-sub">
          {hw.gpuPowerLimit !== null
            ? t("monitor.powerLimit", { limit: Math.round(hw.gpuPowerLimit) })
            : "—"}
        </div>
        <Sparkline values={history.gpuPower} max={hw.gpuPowerLimit} tone="ok" />
      </div>

      {/* 7. PCIe */}
      <div className="hw-card">
        <div className="hw-card-head">
          <span className="hw-icon">☍</span>
          <span>PCIe</span>
        </div>
        <div className="hw-big">
          {pcieGen ? `Gen${pcieGen}` : "—"}
          {pcieWidth && <span className="hw-unit"> {pcieWidth}</span>}
        </div>
        <div className="hw-sub">
          {hw.pcieRxMb !== null
            ? `to GPU ${hw.pcieRxMb.toFixed(hw.pcieRxMb < 10 ? 1 : 0)} MB/s`
            : "—"}
        </div>
        <Sparkline values={history.gpuPcieRxMb} tone="info" />
      </div>

      {/* 8. CPU */}
      <div className="hw-card">
        <div className="hw-card-head">
          <span className="hw-icon">✺</span>
          <span>CPU</span>
        </div>
        <div className="hw-big">
          {hw.cpuPct !== null ? Math.round(hw.cpuPct) : "—"}
          <span className="hw-unit"> %</span>
        </div>
        <div className="hw-sub">
          {hw.cpuCores && hw.cpuThreads
            ? t("monitor.coresThreads", { cores: hw.cpuCores, threads: hw.cpuThreads })
            : "—"}
        </div>
        <Sparkline values={history.cpu} max={100} tone="ok" />
      </div>

      {/* 9. Disk read */}
      <div className="hw-card">
        <div className="hw-card-head">
          <span className="hw-icon">⛁</span>
          <span>{t("monitor.diskRead")}</span>
        </div>
        <div className="hw-big">
          {diskVal}
          <span className="hw-unit"> {diskBig ? "GB/s" : "MB/s"}</span>
        </div>
        <div className="hw-sub">
          {hw.diskWriteMb !== null ? `write ${hw.diskWriteMb.toFixed(1)} MB/s` : "—"}
        </div>
        <Sparkline values={history.diskReadMb} tone="info" />
      </div>

      {/* 10. System RAM */}
      <div className="hw-card">
        <div className="hw-card-head">
          <span className="hw-icon">▤</span>
          <span>{t("monitor.ram")}</span>
        </div>
        <div className="hw-big">
          {fmtGb(hw.ramUsedBytes, 1)}
          <span className="hw-unit">
            {hw.ramTotalBytes ? ` / ${fmtGb(hw.ramTotalBytes, 0)} GB` : " GB"}
          </span>
        </div>
        <div className="hw-sub">
          {ramPct !== null && ramFreeBytes !== null
            ? t("monitor.ramFree", { pct: ramPct, free: fmtGb(ramFreeBytes, 1) })
            : "—"}
        </div>
        <Sparkline
          values={history.ramUsed}
          max={hw.ramTotalBytes}
          tone={ramPct !== null && ramPct >= 85 ? "warn" : "ok"}
        />
      </div>

      <div className="hw-response">
        <div className="hw-card">
          <div className="hw-card-head">{t("monitor.response")}</div>
          <div className="hw-kv-table">
            <div className="hw-kv-row"><span>{t("monitor.prep")}</span><span>{seconds(timing?.prepMs)}</span></div>
            <div className="hw-kv-row"><span>TTFT</span><span>{seconds(timing?.firstTokenMs)}</span></div>
            <div className="hw-kv-row"><span>{t("monitor.firstText")}</span><span>{seconds(timing?.textMs)}</span></div>
            <div className="hw-kv-row"><span>{t("monitor.cached")}</span><span>{timing?.cached ?? "—"}</span></div>
          </div>
        </div>
        {/* Prompt Cache */}
        <div className="hw-card">
          <div className="hw-card-head">
            <span className="hw-icon">♻</span>
            <span>{t("monitor.promptCache")}</span>
          </div>
          <div className="hw-big">
            {totals.promptReusedPct !== null ? totals.promptReusedPct : "—"}
            <span className="hw-unit"> %</span>
          </div>
          <div className="hw-sub truncate">
            {totals.promptTokens > 0 && totals.promptReusedPct !== null
              ? t("monitor.cacheStats", {
                  reused: fmtCompactTokens(totals.reused),
                  prompt: fmtCompactTokens(totals.promptTokens),
                  out: fmtCompactTokens(totals.outputTokens),
                })
              : "—"}
          </div>
          <Sparkline values={history.prefillTokS} tone="info" />
        </div>
      </div>
    </div>
  );
};
