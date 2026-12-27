import {WorktreesPanel} from "./WorktreesPanel";
import { useWorkers, WorkersPanel, isActive } from "./WorkersPanel";
import React, { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { continueShell, writeShell, useAppStore } from "../store/appStore";

export const TasksTab: React.FC = () => {
  const { t } = useTranslation();
  const jobs = useAppStore(s=>s.activeConversation.shellJobs)??[];
  const workers = useWorkers();
  const workspace = useAppStore(s => s.activeConversation.workspacePath);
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
        {t("workers.processes")} {jobs.some(j => j.state === "running") && <b>{jobs.filter(j => j.state === "running").length}</b>}
      </button>
    </div>}
    <WorktreesPanel key={chatId + workspace}/>
    {selected ? <WorkersPanel workers={workers} selected={focus.key} /> : <Processes />}
  </>;
};

function Processes() {
  const { t, i18n } = useTranslation();
  const ru=i18n.language.startsWith("ru");
  const all = useAppStore(s => s.tasks);
  const jobs = useAppStore(s=>s.activeConversation.shellJobs)??[];
  const [now,tick]=React.useState(Date.now);
  const [error,fail]=React.useState("");
  const turn=useAppStore(s=>s.isRunning && !s.reviewing && !s.cpuTune?.running && s.activeConversation.uiItems.filter(i=>i.kind==="user").slice(-1)[0]?.id);
  const running=jobs.some(j=>j.state==="running");
  useEffect(()=>{
    if(!running)return;
    const timer=setInterval(()=>tick(Date.now()),1000);
    return ()=>clearInterval(timer);
  },[running]);
  const tasks=jobs.map(job=>{
    const row=all.find(t=>t.task_id===job.id);
    return {job,task_id:job.id,command:job.command,exit_code:job.exit,running:job.state==="running",
      changed:job.state==="running"?(row?.changed??job.changed):job.changed,output:row?.output??job.tail};
  });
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
        {error && <small role="alert">{error}</small>}
        {tasks.map((task) => (
          <div key={task.task_id} className="task-card">
            <div className="task-header">
              <span className={`tool-status ${task.running ? "run" : task.exit_code === 0 ? "ok" : "err"}`}>
                {task.job.state==="unknown" ? (ru?"Исход неизвестен":"Unknown outcome") : task.running ? t("tasks.running") : `${t("tasks.exited")}${task.exit_code != null ? ` (${task.exit_code})` : ""}`}
              </span>
              <code className="truncate task-cmd" title={task.command}>
                {task.command}
              </code>
              {task.running && (
                <button
                  className="btn btn-danger btn-xs"
                  onClick={() => void killTask(task.task_id).catch(e=>fail(String(e)))}
                >
                  {t("tasks.kill")}
                </button>
              )}
            </div>
            <small title={task.job.turn}>
              {ru?({server:"Сервер",input:"Ожидает ввода",finite:"Команда"})[task.job.kind]:task.job.kind}
              {" · "+Math.max(0,Math.floor(((task.running?now:task.job.changed)-task.job.started)/1000))+" s · "}
              {new Date(task.changed).toLocaleTimeString()}
              {task.running && (ru?" · без вывода ":" · quiet ")+Math.max(0,Math.floor((now-task.changed)/1000))+" s"}
            </small>
            {task.running && <form style={{display:"flex",gap:4,flexWrap:"wrap"}} onSubmit={e=>{
              e.preventDefault();
              const input=e.currentTarget.elements.namedItem("stdin") as HTMLInputElement;
              void writeShell(task.task_id,input.value).then(()=>{input.value="";fail("")},e=>fail(String(e)));
            }}>
              <input name="stdin" aria-label="stdin" autoComplete="off" style={{minWidth:0,flex:1}}/>
              <button className="btn btn-xs">{ru?"Ввод":"Send"}</button>
              {turn===task.job.turn && !task.job.detached && <button className="btn btn-xs" type="button"
                onClick={()=>continueShell(task.task_id)}>{ru?"Продолжить без ожидания":"Continue without waiting"}</button>}
            </form>}
            <pre className="code-pre task-output">{task.output || "(no output)"}</pre>
          </div>
        ))}
      </div>
    </div>
  );
};
