import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { ArtifactsTab } from "./components/ArtifactsTab";
import { ChatPanel } from "./components/ChatPanel";
import { FilesTab } from "./components/FilesTab";
import { ModelTab } from "./components/ModelTab";
import { SettingsModal } from "./components/SettingsModal";
import { Sidebar } from "./components/Sidebar";
import { TasksTab } from "./components/TasksTab";
import { useAppStore, type RightTab } from "./store/appStore";
import "./App.css";

export function App() {
  const { t } = useTranslation();
  const init = useAppStore((s) => s.init);
  const rightTab = useAppStore((s) => s.rightTab);
  const setRightTab = useAppStore((s) => s.setRightTab);
  const modelStatus = useAppStore((s) => s.modelStatus);
  const language = useAppStore((s) => s.settings.language);
  const setLanguage = useAppStore((s) => s.setLanguage);
  const skillsCount = useAppStore((s) => s.skills.filter((sk) => sk.enabled).length);
  const artifactsCount = useAppStore((s) => s.activeConversation.artifacts.length);
  const runningTasksCount = useAppStore((s) => s.tasks.filter((tk) => tk.running).length);

  useEffect(() => {
    void init();
  }, [init]);

  const tabs: Array<{ id: RightTab; label: string; badge?: number }> = [
    { id: "files", label: t("tabs.files") },
    { id: "artifacts", label: t("tabs.artifacts"), badge: artifactsCount || undefined },
    { id: "model", label: t("tabs.model") },
    { id: "tasks", label: t("tabs.tasks"), badge: runningTasksCount || undefined },
  ];

  return (
    <div className="app-shell">
      <div className="workspace-layout">
        <Sidebar />
        <ChatPanel />

        <section className="right-panel">
          <div className="right-tabs">
            {tabs.map((tab) => (
              <button
                key={tab.id}
                className={`tab-btn ${rightTab === tab.id ? "active" : ""}`}
                onClick={() => setRightTab(tab.id)}
              >
                {tab.label}
                {tab.badge !== undefined && <span className="tab-badge">{tab.badge}</span>}
              </button>
            ))}
          </div>

          <div className="right-panel-body">
            {rightTab === "files" && <FilesTab />}
            {rightTab === "artifacts" && <ArtifactsTab />}
            {rightTab === "model" && <ModelTab />}
            {rightTab === "tasks" && <TasksTab />}
          </div>
        </section>
      </div>

      <footer className="status-bar">
        <div className="status-left">
          <span className={`dot dot-${modelStatus.state}`} />
          <span>{t(`model.${modelStatus.state}`)}</span>
          {modelStatus.modelId && <span className="mono muted">· {modelStatus.modelId}</span>}
        </div>
        <div className="status-right">
          <span className="muted">Skills: {skillsCount}</span>
          <button
            className="lang-switch"
            onClick={() => void setLanguage(language === "ru" ? "en" : "ru")}
            title="Switch RU / EN"
          >
            {language.toUpperCase()}
          </button>
        </div>
      </footer>

      <SettingsModal />
    </div>
  );
}

export default App;
