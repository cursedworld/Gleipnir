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
  const leftSidebarOpen = useAppStore((s) => s.leftSidebarOpen);
  const rightPanelOpen = useAppStore((s) => s.rightPanelOpen);
  const rightTab = useAppStore((s) => s.rightTab);
  const setRightTab = useAppStore((s) => s.setRightTab);
  const setRightPanelOpen = useAppStore((s) => s.setRightPanelOpen);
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

  const layoutClass = [
    "workspace-layout",
    leftSidebarOpen ? "has-left" : "no-left",
    rightPanelOpen ? "has-right" : "no-right",
  ].join(" ");

  return (
    <div className="app-shell">
      <div className={layoutClass}>
        {leftSidebarOpen && <Sidebar />}
        <ChatPanel />

        {rightPanelOpen && (
          <section className="right-panel">
            <div className="right-tabs">
              <div className="right-tabs-list">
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
              <button
                className="icon-btn"
                title={t("app.toggleRightPanel")}
                onClick={() => setRightPanelOpen(false)}
              >
                ×
              </button>
            </div>

            <div className="right-panel-body">
              {rightTab === "files" && <FilesTab />}
              {rightTab === "artifacts" && <ArtifactsTab />}
              {rightTab === "model" && <ModelTab />}
              {rightTab === "tasks" && <TasksTab />}
            </div>
          </section>
        )}
      </div>

      <SettingsModal />
    </div>
  );
}

export default App;
