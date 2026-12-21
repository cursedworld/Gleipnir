import { useWorkers, WorkersPanel, isActive } from "./WorkersPanel";
import React, { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useAppStore } from "../store/appStore";

export const TasksTab: React.FC = () => {
  const { t } = useTranslation();
  const tasks = useAppStore((s) => s.tasks);
  const workers = useWorkers();
  const chatId = useAppStore(s => s.activeConversation.id);
  const focus = useAppStore(s => s.workerFocus);
  const show = useAppStore(s => s.showWorker);
  const selected = workers.length > 0 && focus?.chat === chatId;
  const active = workers.filter(isActive).length;
  return <>
    {workers.length > 0 && <div className="worker-segments">
      <button aria-pressed={selected} onClick={() => show()}>
        {t("workers.agents")} {active > 0 && <b>{active}</b>}
      </button>
      <button aria-pressed={!selected} onClick={() => useAppStore.setState({ workerFocus: undefined })}>
        {t("workers.processes")} {tasks.some(task => task.running) && <b>{tasks.filter(task => task.running).length}</b>}
      </button>
    </div>}
    {selected ? <WorkersPanel workers={workers} selected={focus.key} /> : <Processes />}
  </>;
};

function Processes() {
  const { t } = useTranslation();
  const tasks = useAppStore(s => s.tasks);
  const refreshTasks = useAppStore((s) => s.refreshTasks);
  const killTask = useAppStore((s) => s.killTask);

  useEffect(() => {
    void refreshTasks();
  }, [refreshTasks]);

  if (tasks.length === 0) {
    return <div className="empty-pane">{t("tasks.empty")}</div>;
  }

  return (
    <div className="tasks-tab">
      <div className="pane-toolbar">
        <span>
          {t("tabs.tasks")} ({tasks.length})
        </span>
        <button className="icon-btn" onClick={() => void refreshTasks()} title={t("app.refresh")}>
          ↻
        </button>
      </div>
      <div className="tasks-list">
        {tasks.map((task) => (
          <div key={task.task_id} className="task-card">
            <div className="task-header">
              <span className={`tool-status ${task.running ? "run" : task.exit_code === 0 ? "ok" : "err"}`}>
                {task.running ? t("tasks.running") : `${t("tasks.exited")} (${task.exit_code})`}
              </span>
              <code className="truncate task-cmd" title={task.command}>
                {task.command}
              </code>
              {task.running && (
                <button
                  className="btn btn-danger btn-xs"
                  onClick={() => void killTask(task.task_id)}
                >
                  {t("tasks.kill")}
                </button>
              )}
            </div>
            <pre className="code-pre task-output">{task.output || "(no output)"}</pre>
          </div>
        ))}
      </div>
    </div>
  );
};
