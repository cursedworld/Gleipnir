import { useTranslation } from "react-i18next";
import { useAppStore } from "../store/appStore";
import { speedReport } from "../core/basaltSpeed";
import { isAda26 } from "../core/basaltEngine";
import "./performance.css";

export function BasaltSpeed() {
  const { t } = useTranslation();
  const status = useAppStore(s => s.modelStatus);
  const settings = useAppStore(s => s.settings.model);
  const sm = useAppStore(s => s.resources?.computeCapability);
  const pending = useAppStore(s => s.pendingRestartForContext);
  const report = speedReport(useAppStore(s => s.performanceSamples));
  const plan = status.basaltPlan;
  const path = status.basaltExecutable ?? settings.scriptPath;
  return <details className="perf-panel">
    <summary>{t("speed.title")}<span>{report.current != null
      ? report.current.toFixed(1) + " " + t("speed.unit")
      : settings.speedProfile ? t("speed.mode") : "—"}</span></summary>
    {pending && <p>{t("speed.restart")}</p>}
    {settings.speedProfile && sm === "8.9" && !isAda26(path) && <p>{t("speed.install")}</p>}
    {plan && <>
      <p>{t("speed.slots")} ×{status.serverSlots ?? 1} · CPU {plan["pool-workers"] ?? t("basalt.elastic")}
        {" · "}KV {plan["kv-resident"] ?? t("basalt.elastic")} / {plan["max-context"]}</p>
      <p>DFlash2 ×{plan.spec} · {t("speed.swaps")} {plan["adapt-swaps"] ?? t("basalt.elastic")}</p>
    </>}
    <small>{t("speed.measure", {count: report.count})}</small>
    {report.current != null && <>
      <p>{t("speed.accept")} {report.acceptance == null ? "—" : report.acceptance.toFixed(1) + "%"}
        {" · "}{t("speed.window")} {report.width?.toFixed(2) ?? "—"}</p>
      <p>{t("speed.input")} {report.context?.toLocaleString() ?? "—"}
        {report.baseline != null && " · " + t("speed.before") + " " + report.baseline.toFixed(1) + " " + t("speed.unit")}</p>
      {!!report.drop && <p>{t("speed.drop", {percent:report.drop})}</p>}
      {report.hints.map(key => <p key={key}>{t("speed." + key)}</p>)}
      {report.drop > 0 && !report.hints.length && <small>{t("speed.unknown")}</small>}
    </>}
  </details>;
}
