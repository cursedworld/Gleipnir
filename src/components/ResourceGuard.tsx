import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { criticalMemory, launchBudget } from "../core/resourceGuard";
import { useAppStore } from "../store/appStore";

export function ResourceGuard() {
  const { t } = useTranslation();
  const resources = useAppStore((s) => s.resources);
  const refresh = useAppStore((s) => s.refreshResources);
  const model = useAppStore((s) => s.settings.model);
  const status = useAppStore((s) => s.modelStatus);
  const alert = useAppStore((s) => s.guardAlert);
  const active = status.state === "ready" || status.state === "starting";
  const strata = model.provider === "strata";
  const budget = resources && launchBudget(resources, model, strata);
  const critical = resources && criticalMemory(resources, strata && model.minVramMiB > 0);
  useEffect(() => { void refresh(); }, [refresh]);
  const change = async (field: "minRamMiB" | "minVramMiB", value: number) => {
    const { settings, updateSettings } = useAppStore.getState();
    await updateSettings({ ...settings, model: { ...settings.model, [field]: value } });
    void refresh();
  };

  return (
    <section className="resource-guard">
      <div className="info-row">
        <strong>{t("guard.title")}</strong>
        <button className="icon-btn" title={t("app.refresh")} onClick={() => void refresh()}>↻</button>
      </div>
      <div className="guard-stats">
        {(["ram", "vram"] as const).map((name) => {
          const free = resources?.[`${name}Free`];
          const total = resources?.[`${name}Total`];
          const gpu = name === "vram";
          const field = gpu ? "minVramMiB" : "minRamMiB";
          return (
            <div key={name}>
              <div className="muted">{name.toUpperCase()} · {t("guard.free")}</div>
              <div className="guard-value mono">
                {free != null && total ? `${(free/1024).toFixed(1)} / ${(total/1024).toFixed(1)} GiB` : "—"}
              </div>
              <meter min={0} max={total || 1} value={free ?? 0} low={model[field]} optimum={total || 1} />
              {(!gpu || strata) && (
                <label className="guard-min">
                  {t("guard.min")}
                  <select value={model[field]} onChange={(e) => void change(field, Number(e.target.value))}>
                    {(gpu ? [0, 2, 4, 6, 8, 10, 12, 16, 24] : [2, 4, 6, 8, 12, 16, 24, 32]).map((n) =>
                      <option key={n} value={n * 1024}>{n ? `${n} GiB` : t("guard.off")}</option>)}
                  </select>
                </label>
              )}
            </div>
          );
        })}
      </div>
      <div className="muted">{t("guard.explain")}</div>
      <div role="status" className="guard-warning">
        {alert || (active
          ? critical ? t("guard.critical") : status.launchedEcoMode ? t("guard.ecoActive") : ""
          : budget?.blocked ? t("guard.blocked", { reason: budget.blocked })
          : budget?.reduce ? t("guard.eco") : "")}
      </div>
    </section>
  );
}
