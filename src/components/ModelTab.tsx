import React, { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { computeVramPlan } from "../core/model";
import { CONTEXT_PRESETS } from "../core/settings";
import { useAppStore } from "../store/appStore";

export const ModelTab: React.FC = () => {
  const { t } = useTranslation();
  const modelStatus = useAppStore((s) => s.modelStatus);
  const lastTps = useAppStore((s) => s.lastTps);
  const maxContext = useAppStore((s) => s.settings.model.maxContext);
  const ecoMode = useAppStore((s) => s.settings.model.ecoMode);
  const baseUrl = useAppStore((s) => s.settings.model.baseUrl);
  const pendingRestartForContext = useAppStore((s) => s.pendingRestartForContext);
  const setContextPreset = useAppStore((s) => s.setContextPreset);
  const startModel = useAppStore((s) => s.startModel);
  const stopModel = useAppStore((s) => s.stopModel);
  const restartModel = useAppStore((s) => s.restartModel);
  const getModelLogTail = useAppStore((s) => s.getModelLogTail);

  const [logs, setLogs] = useState("");

  const refreshLogs = useCallback(async () => {
    try {
      const tail = await getModelLogTail(120);
      setLogs(tail);
    } catch {
      // ignore
    }
  }, [getModelLogTail]);

  useEffect(() => {
    void refreshLogs();
    const timer = setInterval(() => void refreshLogs(), 3000);
    return () => clearInterval(timer);
  }, [refreshLogs]);

  const statusLabel = t(`model.${modelStatus.state}`);
  const vramPlan = computeVramPlan(maxContext, { ecoMode });

  return (
    <div className="model-tab">
      <div className="info-card">
        <div className="info-row">
          <span className="muted">{t("model.status")}</span>
          <span className={`status-badge state-${modelStatus.state}`}>
            <span className={`dot dot-${modelStatus.state}`} />
            {statusLabel}
          </span>
        </div>
        <div className="info-row">
          <span className="muted">{t("model.modelId")}</span>
          <span className="mono">{modelStatus.modelId ?? "—"}</span>
        </div>
        <div className="info-row">
          <span className="muted">API</span>
          <span className="mono">{baseUrl}</span>
        </div>
        <div className="info-row">
          <span className="muted">{t("model.speed")}</span>
          <span className="mono">{lastTps > 0 ? `${lastTps} tok/s` : "—"}</span>
        </div>
        <div className="info-row">
          <span className="muted">{t("model.contextLimit")}</span>
          <div className="ctx-preset-row">
            {CONTEXT_PRESETS.map((preset) => (
              <button
                key={preset}
                className={`preset-pill ${maxContext === preset ? "active" : ""}`}
                onClick={() => void setContextPreset(preset)}
              >
                {Math.round(preset / 1024)}K
              </button>
            ))}
            <span className="muted">· {ecoMode ? t("model.profileEco") : t("model.profileFull")}</span>
          </div>
        </div>
        <div className="vram-plan-box">
          <div className="vram-plan-title">{t("model.vramBudget")}</div>
          <div className="vram-plan-text">
            {t("model.vramSummary", {
              kv: vramPlan.kvFormat,
              kvMib: vramPlan.kvMib.toLocaleString(),
              slots: vramPlan.expertCacheSlots.toLocaleString(),
              expGib: vramPlan.expertCacheGib.toFixed(2),
              freeGib: (vramPlan.osHeadroomMib / 1024).toFixed(2),
            })}
          </div>
        </div>
        {modelStatus.error && <div className="notice-bar notice-error">{modelStatus.error}</div>}
        <div className="btn-row">
          <button
            className="btn btn-primary btn-sm"
            disabled={modelStatus.state === "starting" || modelStatus.state === "ready"}
            onClick={() => void startModel()}
          >
            ▶ {t("model.start")}
          </button>
          <button
            className="btn btn-danger btn-sm"
            disabled={modelStatus.state === "stopped"}
            onClick={() => void stopModel()}
          >
            ■ {t("model.stop")}
          </button>
          {(pendingRestartForContext || modelStatus.state === "ready") && (
            <button className="btn btn-secondary btn-sm" onClick={() => void restartModel()}>
              ↻ {t("model.restart")}
            </button>
          )}
        </div>
      </div>

      <div className="log-section">
        <div className="pane-toolbar">
          <span>{t("model.logs")}</span>
          <button className="icon-btn" onClick={() => void refreshLogs()} title={t("app.refresh")}>
            ↻
          </button>
        </div>
        <pre className="log-pre">{logs || t("model.noLogs")}</pre>
      </div>
    </div>
  );
};
