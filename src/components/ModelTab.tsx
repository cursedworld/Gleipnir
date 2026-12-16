import React, { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { computeVramPlan } from "../core/model";
import { CONTEXT_PRESETS } from "../core/settings";
import { useAppStore } from "../store/appStore";
import { HardwareMonitor } from "./HardwareMonitor";

export const ModelTab: React.FC = () => {
  const { t } = useTranslation();
  const modelStatus = useAppStore((s) => s.modelStatus);
  const strataMetrics = useAppStore((s) => s.strataMetrics);
  const modelSettings = useAppStore((s) => s.settings.model);
  const pendingRestartForContext = useAppStore((s) => s.pendingRestartForContext);
  const setContextPreset = useAppStore((s) => s.setContextPreset);
  const startModel = useAppStore((s) => s.startModel);
  const stopModel = useAppStore((s) => s.stopModel);
  const restartModel = useAppStore((s) => s.restartModel);
  const getModelLogTail = useAppStore((s) => s.getModelLogTail);
  const refreshStrataMetrics = useAppStore((s) => s.refreshStrataMetrics);

  const [logsOpen, setLogsOpen] = useState(false);
  const [logs, setLogs] = useState("");
  const [busyAction, setBusyAction] = useState<"start" | "stop" | "restart" | null>(null);

  const runAction = async (kind: "start" | "stop" | "restart", fn: () => Promise<void>) => {
    if (busyAction) return;
    setBusyAction(kind);
    try {
      await fn();
    } finally {
      setBusyAction(null);
    }
  };

  const refreshLogs = useCallback(async () => {
    try {
      const tail = await getModelLogTail(120);
      setLogs(tail);
    } catch {
      // ignore
    }
  }, [getModelLogTail]);

  useEffect(() => {
    void refreshStrataMetrics();
  }, [refreshStrataMetrics]);

  useEffect(() => {
    if (!logsOpen) return;
    void refreshLogs();
    const timer = setInterval(() => void refreshLogs(), 3000);
    return () => clearInterval(timer);
  }, [logsOpen, refreshLogs]);

  const statusLabel = t(`model.${modelStatus.state}`);
  const vramPlan = computeVramPlan(modelSettings.maxContext, {
    ecoMode: modelSettings.ecoMode,
    kvFormat: modelSettings.kvFormat,
    customVramReserveMib: modelSettings.customVramReserveMib,
  });

  return (
    <div className="model-tab">
      <div className="info-card">
        <div className="info-row">
          <span className={`status-badge state-${modelStatus.state}`}>
            <span className={`dot dot-${modelStatus.state}`} />
            {statusLabel}
          </span>
          <div className="btn-row">
            <button
              className="btn btn-primary btn-xs"
              disabled={busyAction !== null || modelStatus.state === "starting" || modelStatus.state === "ready"}
              onClick={() => void runAction("start", startModel)}
            >
              ▶ {t("model.start")}
            </button>
            <button
              className="btn btn-danger btn-xs"
              disabled={busyAction !== null || modelStatus.state === "stopped"}
              onClick={() => void runAction("stop", stopModel)}
            >
              ■ {t("model.stop")}
            </button>
            {(pendingRestartForContext || modelStatus.state === "ready" || modelStatus.state === "error") && (
              <button
                className="btn btn-secondary btn-xs"
                disabled={busyAction !== null}
                onClick={() => void runAction("restart", restartModel)}
              >
                ↻ {t("model.restart")}
              </button>
            )}
          </div>
        </div>

        <div className="info-row">
          <span className="muted">{t("model.contextLimit")}</span>
          <div className="ctx-preset-row">
            {CONTEXT_PRESETS.map((preset) => (
              <button
                key={preset}
                className={`preset-pill ${modelSettings.maxContext === preset ? "active" : ""}`}
                onClick={() => void setContextPreset(preset)}
              >
                {Math.round(preset / 1024)}K
              </button>
            ))}
            <span className="muted">
              · {modelSettings.kvFormat} ·{" "}
              {modelSettings.ecoMode ? t("model.profileEco") : t("model.profileFull")}
            </span>
          </div>
        </div>

        <div className={`vram-plan-box ${vramPlan.vramOverflowWarning ? "vram-warn" : ""}`}>
          <div className="vram-plan-title">{t("model.vramBudget")}</div>
          <div className="vram-plan-text">
            {t("model.vramSummary", {
              kv: vramPlan.kvFormat,
              kvMib: vramPlan.kvMib.toLocaleString(),
              startupSlots: vramPlan.startupExpertSlots.toLocaleString(),
              slots: vramPlan.expertCacheSlots.toLocaleString(),
              expGib: vramPlan.expertCacheGib.toFixed(2),
              reserveMib: vramPlan.vramReserveMib.toLocaleString(),
              freeGib: Math.max(0, vramPlan.guaranteedFreeMib / 1024).toFixed(2),
            })}
          </div>
          {vramPlan.vramOverflowWarning && (
            <div className="vram-overflow-msg">{t("model.vramOverflowWarning")}</div>
          )}
        </div>

        {modelStatus.error && <div className="notice-bar notice-error">{modelStatus.error}</div>}
      </div>

      <HardwareMonitor metrics={strataMetrics} />

      <div className="log-collapsible">
        <button className="pane-toolbar log-toggle-btn" onClick={() => setLogsOpen((v) => !v)}>
          <span>
            {logsOpen ? "▾" : "▸"} {t("model.logs")}
          </span>
          {logsOpen && (
            <span
              className="icon-btn"
              onClick={(e) => {
                e.stopPropagation();
                void refreshLogs();
              }}
              title={t("app.refresh")}
            >
              ↻
            </span>
          )}
        </button>
        {logsOpen && <pre className="log-pre log-pre-compact">{logs || t("model.noLogs")}</pre>}
      </div>
    </div>
  );
};
