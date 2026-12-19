import { useTranslation } from "react-i18next";
import { speedSummary } from "../core/benchmark";
import { useAppStore } from "../store/appStore";

function Speed({ speed }: { speed: ReturnType<typeof speedSummary> }) {
  const { t } = useTranslation();
  return <div className="speed-values">
    <strong>{speed.engine ? "" : "≈"}{speed.tps?.toFixed(1) ?? "—"} tok/s</strong>
    {speed.ttft != null && <span>TTFT {(speed.ttft / 1000).toFixed(2)} s</span>}
    {speed.acceptance != null && <span>{t("basalt.accepted")} {speed.accepted}/{speed.offered} ({speed.acceptance}%)</span>}
    {speed.tokensPerWindow != null && <span>{speed.tokensPerWindow.toFixed(2)} {t("basalt.perWindow")}</span>}
    {speed.acceptance != null && <meter aria-label={t("basalt.accepted")} value={speed.acceptance} max={100} />}
  </div>;
}

export function InferenceSpeed() {
  const { t } = useTranslation();
  const bench = useAppStore(s => s.bench);
  const samples = useAppStore(s => s.performanceSamples);
  const start = useAppStore(s => s.runBenchmark);
  const stop = useAppStore(s => s.stopAgent);
  const ready = useAppStore(s => s.modelStatus.state === "ready" && !s.pendingRestartForContext);
  const busy = useAppStore(s => s.isRunning || s.setup.running || s.checkpointBusy);

  return <section className="basalt-box">
    <div className="info-row">
      <strong>{t("basalt.monitor")}</strong>
      {bench.step != null
        ? <button className="btn btn-danger btn-xs" onClick={() => stop()}>{t("app.cancel")}</button>
        : <button className="btn btn-secondary btn-xs" disabled={!ready || busy}
            onClick={() => void start()}>{t("basalt.test")}</button>}
    </div>
    {!!samples.length && <>
      <div className="muted">{t("basalt.recent", { count: samples.length })}</div>
      <Speed speed={speedSummary(samples)} />
    </>}
    <div className="muted">{t(ready ? "basalt.explain" : "basalt.ready")}</div>
    {bench.step != null && <div role="status">
      {bench.step === 0 ? t("basalt.warm") : `${bench.step}/3`}
      <progress aria-label={t("basalt.test")} max="4" value={bench.step} />
    </div>}
    {bench.error && <div className="notice-bar notice-error">{bench.error}</div>}
    {bench.results.map((result, i) => <div key={i} className="speed-result">
      <div className="muted">{result.name}</div>
      <Speed speed={result.speed} />
    </div>)}
  </section>;
}
