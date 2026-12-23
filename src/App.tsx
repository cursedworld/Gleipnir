import { TransferDialog } from "./components/Cluster";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArtifactsTab } from "./components/ArtifactsTab";
import { ChangesTab } from "./components/ChangesTab";
import { ChatPanel } from "./components/ChatPanel";
import { FilesTab } from "./components/FilesTab";
import { ModelTab } from "./components/ModelTab";
import { SettingsModal } from "./components/SettingsModal";
import { Sidebar } from "./components/Sidebar";
import { TasksTab } from "./components/TasksTab";
import { TitleBar } from "./components/TitleBar";
import { useAppStore, type RightTab } from "./store/appStore";
import {refreshFleet} from "./core/fleet";
import "./App.css";

const DEFAULT_LEFT_WIDTH = 252;
const DEFAULT_RIGHT_WIDTH = 460;
const MIN_LEFT_WIDTH = 180;
const MAX_LEFT_WIDTH = 440;
const MIN_RIGHT_WIDTH = 320;

function readSavedWidth(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = window.localStorage.getItem(key);
    const parsed = raw ? Number(raw) : NaN;
    if (Number.isFinite(parsed)) {
      return Math.max(min, Math.min(max, Math.round(parsed)));
    }
  } catch {
    // ignore storage errors
  }
  return fallback;
}

export function App() {
  const { t } = useTranslation();
  const init = useAppStore((s) => s.init);
  const leftSidebarOpen = useAppStore((s) => s.leftSidebarOpen);
  const rightPanelOpen = useAppStore((s) => s.rightPanelOpen);
  const rightTab = useAppStore((s) => s.rightTab);
  const setRightTab = useAppStore((s) => s.setRightTab);
  const setRightPanelOpen = useAppStore((s) => s.setRightPanelOpen);
  const artifactsCount = useAppStore((s) => s.activeConversation.artifacts.length);
  const runningTasksCount = useAppStore((s) => s.activeConversation.shellJobs?.filter(j=>j.state==="running").length??0);

  const [leftWidth, setLeftWidth] = useState<number>(() =>
    readSavedWidth("gleipnir.leftWidth", DEFAULT_LEFT_WIDTH, MIN_LEFT_WIDTH, MAX_LEFT_WIDTH),
  );
  const [rightWidth, setRightWidth] = useState<number>(() =>
    readSavedWidth("gleipnir.rightWidth", DEFAULT_RIGHT_WIDTH, MIN_RIGHT_WIDTH, 960),
  );
  const [draggingSide, setDraggingSide] = useState<"left" | "right" | null>(null);
  const latestWidthRef = useRef({ left: leftWidth, right: rightWidth });
  latestWidthRef.current = { left: leftWidth, right: rightWidth };

  useEffect(() => {
    void init();
    const timer=setInterval(()=>{
      const {settings,initialized}=useAppStore.getState();
      if(initialized)void refreshFleet(settings.fleet??[],settings.cluster?.enabled?settings.cluster.nodes:[]);
    },5000);
    const refresh = () => {
      const state = useAppStore.getState();
      if (state.initialized) void state.reloadSkills(true);
    };
    window.addEventListener("focus", refresh);
    return () => {clearInterval(timer);window.removeEventListener("focus", refresh)};
  }, [init]);

  const startResize = useCallback((side: "left" | "right", e: React.MouseEvent) => {
    e.preventDefault();
    setDraggingSide(side);
    const startX = e.clientX;
    const startLeft = latestWidthRef.current.left;
    const startRight = latestWidthRef.current.right;

    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    const onMove = (ev: MouseEvent) => {
      const dx = ev.clientX - startX;
      if (side === "left") {
        const next = Math.max(MIN_LEFT_WIDTH, Math.min(MAX_LEFT_WIDTH, Math.round(startLeft + dx)));
        latestWidthRef.current.left = next;
        setLeftWidth(next);
      } else {
        const maxRight = Math.max(MIN_RIGHT_WIDTH, Math.floor(window.innerWidth * 0.68));
        const next = Math.max(MIN_RIGHT_WIDTH, Math.min(maxRight, Math.round(startRight - dx)));
        latestWidthRef.current.right = next;
        setRightWidth(next);
      }
    };

    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      setDraggingSide(null);
      try {
        if (side === "left") {
          window.localStorage.setItem("gleipnir.leftWidth", String(latestWidthRef.current.left));
        } else {
          window.localStorage.setItem("gleipnir.rightWidth", String(latestWidthRef.current.right));
        }
      } catch {
        // ignore storage errors
      }
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }, []);

  const resetWidth = useCallback((side: "left" | "right") => {
    if (side === "left") {
      setLeftWidth(DEFAULT_LEFT_WIDTH);
      try {
        window.localStorage.setItem("gleipnir.leftWidth", String(DEFAULT_LEFT_WIDTH));
      } catch {
        // ignore
      }
    } else {
      setRightWidth(DEFAULT_RIGHT_WIDTH);
      try {
        window.localStorage.setItem("gleipnir.rightWidth", String(DEFAULT_RIGHT_WIDTH));
      } catch {
        // ignore
      }
    }
  }, []);

  const tabs: Array<{ id: RightTab; label: string; badge?: number }> = [
    { id: "files", label: t("tabs.files") },
    { id: "changes", label: t("tabs.changes") },
    { id: "artifacts", label: t("tabs.artifacts"), badge: artifactsCount || undefined },
    { id: "model", label: t("tabs.model") },
    { id: "tasks", label: t("tabs.tasks"), badge: runningTasksCount || undefined },
  ];

  const gridTemplateColumns =
    leftSidebarOpen && rightPanelOpen
      ? `${leftWidth}px minmax(360px, 1fr) ${rightWidth}px`
      : leftSidebarOpen
        ? `${leftWidth}px minmax(0, 1fr)`
        : rightPanelOpen
          ? `minmax(360px, 1fr) ${rightWidth}px`
          : "minmax(0, 1fr)";

  return (
    <div className="app-shell">
      <TitleBar />
      <div className="workspace-layout" style={{ gridTemplateColumns }}>
        {leftSidebarOpen && (
          <div className="panel-slot panel-slot-left">
            <Sidebar />
            <div
              className={`panel-resizer resizer-left ${draggingSide === "left" ? "dragging" : ""}`}
              onMouseDown={(e) => startResize("left", e)}
              onDoubleClick={() => resetWidth("left")}
            />
          </div>
        )}

        <ChatPanel />

        {rightPanelOpen && (
          <section className="right-panel">
            <div
              className={`panel-resizer resizer-right ${draggingSide === "right" ? "dragging" : ""}`}
              onMouseDown={(e) => startResize("right", e)}
              onDoubleClick={() => resetWidth("right")}
            />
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
              {rightTab === "changes" && <ChangesTab />}
              {rightTab === "artifacts" && <ArtifactsTab />}
              {rightTab === "model" && <ModelTab />}
              {rightTab === "tasks" && <TasksTab />}
            </div>
          </section>
        )}
      </div>

      <SettingsModal />
      <TransferDialog />
    </div>
  );
}

export default App;
