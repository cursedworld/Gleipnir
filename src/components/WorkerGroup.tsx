import { taskKey } from "../core/workerInfo";
import {useEffect,useState} from "react";
import {useTranslation} from "react-i18next";
import {pendingTask,type TaskRow} from "../core/background";
import {useAppStore} from "../store/appStore";

export function WorkerGroup({tasks}:{tasks:TaskRow[]}){
  const {t}=useTranslation();
  const showWorker = useAppStore(s => s.showWorker);
  const cancel=useAppStore(s=>s.cancelWorker);
  const [now,setNow]=useState(Date.now);
  const active=tasks.some(pendingTask);
  useEffect(()=>{
    if(!active)return;
    const id=setInterval(()=>setNow(Date.now()),1000);
    return ()=>clearInterval(id);
  },[active]);
  return <details className="worker-group">
    <summary>{t("workers.title")} · {tasks.filter(j=>!pendingTask(j)).length}/{tasks.length}</summary>
    {tasks.map(job=><div key={job.id} className="worker-job">
      <div><strong><button className="worker-open" onClick={() => showWorker(taskKey(job))}>
          {job.name && job.name + " · "}{t("workers."+job.role)} · {job.id} ↗
        </button></strong>
        <span data-state={job.state}>{t("workers."+job.state)}</span>
        {job.started && <time>{Math.max(0,Math.floor(((job.ended??now)-job.started)/1000))}s</time>}
        {pendingTask(job) && <button className="btn btn-secondary btn-xs" onClick={()=>cancel(job.turn,job.id)}>{t("app.cancel")}</button>}
      </div>
      {job.remote&&<small>{job.remote.name} · {job.remote.model}</small>}
      <span>{job.title}</span>
      {job.report && <details><summary>{t("workers.result")}</summary><pre>{job.report}</pre></details>}
    </div>)}
  </details>;
}
