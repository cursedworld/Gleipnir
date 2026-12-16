import React, { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useAppStore } from "../store/appStore";

export const TasksTab: React.FC = () => {
  const { t } = useTranslation();
  const tasks = useAppStore((s) => s.tasks);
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
