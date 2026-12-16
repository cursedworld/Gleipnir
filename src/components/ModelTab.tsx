import React, { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAppStore } from "../store/appStore";

export const ModelTab: React.FC = () => {
  const { t } = useTranslation();
  const modelStatus = useAppStore((s) => s.modelStatus);
  const lastTps = useAppStore((s) => s.lastTps);
  const maxContext = useAppStore((s) => s.settings.model.maxContext);
  const ecoMode = useAppStore((s) => s.settings.model.ecoMode);
  const baseUrl = useAppStore((s) => s.settings.model.baseUrl);
  const startModel = useAppStore((s) => s.startModel);
  const stopModel = useAppStore((s) => s.stopModel);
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
          <span className="mono">
            {maxContext.toLocaleString()} · {ecoMode ? t("model.profileEco") : t("model.profileFull")}
          </span>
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
