import React, { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useTranslation } from "react-i18next";
import gleipnirIcon from "../assets/gleipnir-icon.png";
import { basenameOfPath } from "../core/settings";
import { useAppStore, type RightTab } from "../store/appStore";

export const TitleBar: React.FC = () => {
  const { t } = useTranslation();
  const leftSidebarOpen = useAppStore((s) => s.leftSidebarOpen);
  const rightPanelOpen = useAppStore((s) => s.rightPanelOpen);
  const rightTab = useAppStore((s) => s.rightTab);
  const toggleLeftSidebar = useAppStore((s) => s.toggleLeftSidebar);
  const openRightTab = useAppStore((s) => s.openRightTab);

  const activeConversation = useAppStore((s) => s.activeConversation);
  const isRunning = useAppStore((s) => s.isRunning);
  const modelStatus = useAppStore((s) => s.modelStatus);
  const models = useAppStore((s) => s.settings.models);
  const activeModelId = useAppStore((s) => s.settings.activeModelId);
  const monitorMetrics = useAppStore((s) => s.monitorMetrics);
  const showSpeedInHeader = useAppStore((s) => s.settings.ui.showSpeedInHeader);
  const showGpuInHeader = useAppStore((s) => s.settings.ui.showGpuInHeader);
  const lastTps = useAppStore((s) => s.lastTps);
  const liveTps = useAppStore((s) => s.liveTps);
  const liveGeneratedTokens = useAppStore((s) => s.liveGeneratedTokens);
  const language = useAppStore((s) => s.settings.language);
  const setLanguage = useAppStore((s) => s.setLanguage);

  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    try {
      const win = getCurrentWindow();
      void win.isMaximized().then(setMaximized).catch(() => {});
      void win
        .onResized(() => {
          void win.isMaximized().then(setMaximized).catch(() => {});
        })
        .then((fn) => {
          if (disposed) fn(); else unlisten = fn;
        })
        .catch(() => {});
    } catch {
      // non-Tauri browser preview
    }
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const handleMinimize = () => {
    try {
      void getCurrentWindow().minimize();
    } catch {
      // ignore
    }
  };

  const handleToggleMaximize = () => {
    try {
      void getCurrentWindow().toggleMaximize();
    } catch {
      // ignore
    }
  };

  const handleClose = () => {
    try {
      void getCurrentWindow().close();
    } catch {
      // ignore
    }
  };

  const displayedTps = isRunning && liveTps > 0 ? liveTps : lastTps;
  const projectName = basenameOfPath(activeConversation.workspacePath || "Gleipnir");
  const activeModelProfile = models.find((m) => m.id === activeModelId) ?? models[0];

  const panelButtons: Array<{ id: RightTab; icon: string; title: string }> = [
    { id: "files", icon: "▤", title: t("tabs.files") },
    { id: "changes", icon: "±", title: t("tabs.changes") },
    { id: "artifacts", icon: "◈", title: t("tabs.artifacts") },
    { id: "model", icon: "◉", title: t("tabs.model") },
    { id: "tasks", icon: "⌘", title: t("tabs.tasks") },
  ];

  return (
    <header className="titlebar" onDoubleClick={(e) => {
      if ((e.target as HTMLElement).closest("button, select, input")) return;
      handleToggleMaximize();
    }}>
      <div className="titlebar-left" data-tauri-drag-region>
        <div className="titlebar-brand" data-tauri-drag-region>
          <img src={gleipnirIcon} alt="Gleipnir" className="brand-logo" />
        </div>
        <button
          type="button"
          className={`icon-btn titlebar-toggle ${leftSidebarOpen ? "active" : ""}`}
          title={t("app.toggleSidebar")}
          onClick={toggleLeftSidebar}
        >
          ◧
        </button>

        <div className="breadcrumb" data-tauri-drag-region>
          <span className="breadcrumb-project" data-tauri-drag-region>
            {projectName}
          </span>
          <span className="breadcrumb-sep" data-tauri-drag-region>
            /
          </span>
          <span
            className="breadcrumb-title"
            title={activeConversation.title}
            data-tauri-drag-region
          >
            {activeConversation.title}
          </span>
        </div>
      </div>

      <div className="titlebar-right">
        {showSpeedInHeader && displayedTps > 0 && (
          <span
            className={`speed-pill ${isRunning && liveTps > 0 ? "live" : ""}`}
            title={t("model.speed")}
          >
            ⚡ {displayedTps} tok/s
            {isRunning && liveGeneratedTokens > 0 ? ` · ${liveGeneratedTokens} tok` : ""}
          </span>
        )}

        {showGpuInHeader &&
          modelStatus.state === "ready" &&
          monitorMetrics &&
          monitorMetrics.hardware.gpuMemUsedBytes !== null && (
            <button
              type="button"
              className="gpu-pill"
              onClick={() => openRightTab("model")}
              title={monitorMetrics.hardware.gpuName ?? t("tabs.model")}
            >
              <span>
                VRAM {(monitorMetrics.hardware.gpuMemUsedBytes / 1024 ** 3).toFixed(1)}
                {monitorMetrics.hardware.gpuMemTotalBytes
                  ? `/${Math.round(monitorMetrics.hardware.gpuMemTotalBytes / 1024 ** 3)}G`
                  : "G"}
              </span>
              {monitorMetrics.hardware.gpuTemp !== null && (
                <span>· {Math.round(monitorMetrics.hardware.gpuTemp)}°C</span>
              )}
            </button>
          )}

        <button
          type="button"
          className="model-pill"
          onClick={() => openRightTab("model")}
          title={modelStatus.modelId ?? activeModelProfile?.name ?? t(`model.${modelStatus.state}`)}
        >
          <span className={`dot dot-${modelStatus.state}`} />
          {models.length > 1 && activeModelProfile && (
            <span className="model-pill-name truncate">{activeModelProfile.name}</span>
          )}
          <span>{t(`model.${modelStatus.state}`)}</span>
        </button>

        <button
          type="button"
          className="lang-switch"
          onClick={() => void setLanguage(language === "ru" ? "en" : "ru")}
          title="RU / EN"
        >
          {language.toUpperCase()}
        </button>

        <div className="topbar-divider" />

        {panelButtons.map((btn) => (
          <button
            key={btn.id}
            type="button"
            className={`icon-btn topbar-panel-btn ${
              rightPanelOpen && rightTab === btn.id ? "active" : ""
            }`}
            title={btn.title}
            onClick={() => openRightTab(btn.id)}
          >
            {btn.icon}
          </button>
        ))}

        <div className="topbar-divider" />

        <div className="win-controls">
          <button
            type="button"
            className="win-btn"
            aria-label="Minimize"
            onClick={handleMinimize}
          >
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
              <path d="M1 5H9" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
            </svg>
          </button>
          <button
            type="button"
            className="win-btn"
            aria-label={maximized ? "Restore" : "Maximize"}
            onClick={handleToggleMaximize}
          >
            {maximized ? (
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                <rect x="1.5" y="3" width="5.5" height="5.5" rx="0.8" stroke="currentColor" strokeWidth="1.1" />
                <path
                  d="M3.2 3V1.8C3.2 1.4 3.5 1.1 3.9 1.1H8.2C8.6 1.1 8.9 1.4 8.9 1.8V6.1C8.9 6.5 8.6 6.8 8.2 6.8H7"
                  stroke="currentColor"
                  strokeWidth="1.1"
                />
              </svg>
            ) : (
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                <rect x="1.5" y="1.5" width="7" height="7" rx="1" stroke="currentColor" strokeWidth="1.15" />
              </svg>
            )}
          </button>
          <button
            type="button"
            className="win-btn win-btn-close"
            aria-label="Close"
            onClick={handleClose}
          >
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
              <path
                d="M2 2L8 8M8 2L2 8"
                stroke="currentColor"
                strokeWidth="1.25"
                strokeLinecap="round"
              />
            </svg>
          </button>
        </div>
      </div>
    </header>
  );
};
