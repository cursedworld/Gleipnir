import { RemoteDetails } from "./Cluster";
import {WorkerRoute} from "./Routes";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { workersInChat, type WorkerInfo } from "../core/workerInfo";
import { useAppStore } from "../store/appStore";
import "./workers.css";

export function useWorkers() {
  const items = useAppStore(s => s.activeConversation.uiItems);
  return useMemo(() => workersInChat(items), [items]);
}

export const isActive = (w: WorkerInfo) => w.state === "queued" || w.state === "running";

function Elapsed({ worker }: { worker: WorkerInfo }) {
  const [now, setNow] = useState(Date.now);
  const live = worker.state === "running";
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);
  if (!worker.started || (!live && !worker.ended)) return null;
  const seconds = Math.max(0, Math.floor(((worker.ended ?? now) - worker.started) / 1000));
  return <time>{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}</time>;
}

function WorkerStatus({ worker }: { worker: WorkerInfo }) {
  const { t } = useTranslation();
  const phase = useAppStore(s => s.workerProgress[worker.key]?.phase);
  const count = useAppStore(s => s.workerProgress[worker.key]?.liveTokens);
  const remote=worker.job?.remote;
  const status = worker.state === "running" && phase ? phase : worker.state;
  return <span className="agent-state" data-phase={status}>
    {t("workers." + status)}
    {remote && (typeof (remote.tokens??remote.generated)==="number") && <span className="agent-count"> · {remote.tokens??remote.generated} tokens</span>}
    {status === "receiving" && !!count && <span className="agent-count"> · {t("workers.liveCount", { n: count })}</span>}
  </span>;
}

function WorkerLink({ worker }: { worker: WorkerInfo }) {
  const { t } = useTranslation();
  const show = useAppStore(s => s.showWorker);
  const selected = useAppStore(s => s.rightPanelOpen && s.rightTab === "tasks" &&
    s.workerFocus?.chat === s.activeConversation.id && s.workerFocus.key === worker.key);
  const role = worker.job ? t("workers." + worker.role) + " · " + worker.job.id : worker.role;
  return <button className="agent-link" aria-current={selected} title={[worker.name, role, worker.title].filter(Boolean).join(" · ")} onClick={() => show(worker.key)}>
    <span className="agent-line">
      <strong>{worker.name || role}</strong>
      <Elapsed worker={worker} />
      <span aria-hidden="true">›</span>
    </span>
    <span className="agent-subject">{worker.name && role + " · "}{worker.title}</span>
    {worker.job?.remote&&<small>{worker.job.remote.name} · {worker.job.remote.model}</small>}
    <WorkerStatus worker={worker} />
  </button>;
}

export function WorkerSidebar() {
  const workers = useWorkers();
  return <WorkerList workers={workers} />;
}

export function WorkerList({ workers }: { workers: WorkerInfo[] }) {
  const { t } = useTranslation();
  const show = useAppStore(s => s.showWorker);
  const active = workers.filter(isActive);
  if (!workers.length) return null;
  return <section className="agent-sidebar">
    <button className="agent-heading" onClick={() => show()}>
      <span>{t("workers.agents")}</span>
      {active.length > 0 && <b>{active.length}</b>}
      <span>{t("workers.all")} ›</span>
    </button>
    {active.length > 0 && <div className="agent-scroll">
      {active.map(worker => <WorkerLink key={worker.key} worker={worker} />)}
    </div>}
  </section>;
}

export function WorkersPanel({ workers, selected }: { workers: WorkerInfo[]; selected?: string }) {
  const { t } = useTranslation();
  const worker = workers.find(w => w.key === selected);
  if (worker) return <WorkerDetails key={worker.key} worker={worker} workers={workers} />;
  const active = workers.filter(isActive);
  const finished = workers.filter(w => !isActive(w));
  return <div className="agent-panel">
    {active.length > 0 && <h3>{t("workers.active")}</h3>}
    {active.map(w => <WorkerLink key={w.key} worker={w} />)}
    {finished.length > 0 && <h3>{t("workers.history")}</h3>}
    {finished.map(w => <WorkerLink key={w.key} worker={w} />)}
  </div>;
}

function WorkerDetails({ worker, workers }: { worker: WorkerInfo; workers: WorkerInfo[] }) {
  const { t } = useTranslation();
  const show = useAppStore(s => s.showWorker);
  const cancel = useAppStore(s => s.cancelWorker);
  const { job } = worker;
  const role = job ? t("workers." + worker.role) + " · " + job.id : worker.role;
  const live = useAppStore(s => isActive(worker) ? s.workerProgress[worker.key] : undefined);
  const trace = live ?? worker.trace;
  const total = (trace?.tokens ?? 0) + (live?.liveTokens ?? 0);
  return <section className="agent-panel">
    <div className="agent-actions">
      <button className="worker-open" onClick={() => show()}>‹ {t("workers.agents")}</button>
      {job && isActive(worker) && <button className="btn btn-danger btn-xs"
        onClick={() => cancel(job.turn, job.id)}>{t("app.cancel")}</button>}
    </div>
    <h2>{worker.name || role}</h2>
    {!job?.remote&&job?.routing&&<small>{job.routing}</small>}
    {job?.waiting&&isActive(worker)&&<button className="btn btn-secondary btn-xs"
      onClick={()=>useAppStore.getState().runWaitingLocally(job.turn,job.id)}>
      {useAppStore.getState().settings.language==="ru"?"Выполнить локально":"Run locally"}</button>}
    {job?.remote && <RemoteDetails job={job}/>}
    {worker.name && <small>{role}</small>}
    <div className="agent-line">
      <WorkerStatus worker={worker} />
      <Elapsed worker={worker} />
    </div>
    {worker.started && <small>{new Date(worker.started).toLocaleString()}</small>}
    {(trace || worker.state === "queued") && <div className="agent-metrics">
      <div><span>{t("workers.steps")}</span><strong>{trace?.steps ?? 0}{job && " / " + job.limit.steps}</strong></div>
      <div><span>{t("workers.outputTokens")}</span><strong>{total}{job && " / " + job.limit.tokens}</strong></div>
    </div>}
    {job && <small>{t("workers.limits", { seconds: job.limit.ms / 1000, windowSize: job.limit.context })}</small>}
    {job && job.dependencies.length > 0 && <div className="agent-deps">
      {t("workers.depends")}
      {job.dependencies.map(id => <button className="worker-open" key={id}
        onClick={() => show(job.turn + "/" + id)}>
          {[workers.find(w => w.key === job.turn + "/" + id)?.name, id].filter(Boolean).join(" · ")} ↗
        </button>)}
    </div>}
    <WorkerRoute owner={worker.key}/>
    {job?.tree && <><h3>Git worktree · {job.tree.base.slice(0,10)}</h3>
      <p>{job.tree.root}</p><small>{job.tree.files} {t("trees.files")} · {(job.tree.bytes/1048576).toFixed(2)} MiB</small>
      {job.tree.path && <p>{job.tree.path}</p>}</>}
    {job?.treeError && <p>{t("trees.fallback")} · {job.treeError}</p>}
    <h3>{t("workers.assignment")}</h3>
    <p>{worker.prompt}</p>
    {!!trace?.calls.length && <>
      <h3>{t("workers.calls")}</h3>
      {trace.calls.map(call => {
        const state = call.state === "running" && !isActive(worker) ? "interrupted" : call.state;
        return <div className="agent-call" key={call.id}>
          <div className="agent-line">
            <code>{call.name}</code>
            <span className="agent-state" data-phase={state}>{t("workers." + state)}</span>
          </div>
          {call.path && <small>{call.path}</small>}
        </div>;
      })}
    </>}
    {live?.draft && <><h3>{t("workers.draft")}</h3><p>{live.draft}</p></>}
    {worker.report && <><h3>{t("workers.result")}</h3><p>{worker.report}</p></>}
  </section>;
}
