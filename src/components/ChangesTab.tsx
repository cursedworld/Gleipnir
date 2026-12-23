import { matchesWorkspaceFile } from "../core/platform";
import { useEffect, useMemo, useRef, useState } from "react";
import { DiffEditor, type MonacoDiffEditor } from "@monaco-editor/react";
import { ask } from "@tauri-apps/plugin-dialog";
import { useTranslation } from "react-i18next";
import { checkpoints, type Change, type Checkpoint, type Preview } from "../core/checkpoints";
import { useAppStore } from "../store/appStore";
import { detectLanguage } from "./FilesTab";
import "./changes.css";

// Drafts never reach disk until the checkpoint's optimistic restore succeeds.
const drafts = new Map<string, {expected:string|null; text:string}>();

export function ChangesTab() {
  const workspace = useAppStore((s) => s.activeConversation.workspacePath);
  return <ProjectChanges key={workspace} workspace={workspace} />;
}

function ProjectChanges({ workspace }: { workspace: string }) {
  const { t } = useTranslation();
  const api = useMemo(() => checkpoints(workspace), [workspace]);
  const running = useAppStore((s) => s.isRunning || s.checkpointBusy);
  const requested = useAppStore((s) => s.checkpointId);
  const requestedPath = useAppStore(s => s.checkpointPath);
  const revision = useAppStore((s) => s.checkpointRevision);
  const [items, setItems] = useState<Checkpoint[]>([]);
  const [id, setId] = useState("");
  const [changes, setChanges] = useState<Change[]>([]);
  const [file, setFile] = useState<Change>();
  const [preview, setPreview] = useState<Preview | null>();
  const [error, setError] = useState("");
  const [wide, setWide] = useState(false);
  const [label, setLabel] = useState("");
  const [dirty, setDirty] = useState(false);
  const [loading, setLoading] = useState(true);
  const editor = useRef<MonacoDiffEditor | null>(null);
  const draftKey = JSON.stringify([workspace,id,file?.path]);
  const draft = drafts.get(draftKey);
  const current = items.find((s) => s.id === id);
  const available = changes.filter((c) => c.status === "ready");
  const canEdit = !!file && file.type === "modified" && file.status === "ready";
  const stale = !!draft && (draft.expected !== file?.expected || !canEdit);
  const format = (s: Checkpoint) => [
    new Date(s.stamp).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }),
    t(`changes.${s.kind}`), s.label,
  ].filter(Boolean).join(" · ");

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    setFile(undefined);
    setId("");
    setChanges([]);
    api.list().then((list) => {
      if (!active) return;
      const validIds = new Set(list.map((s) => s.id));
      for (const k of drafts.keys()) {
        try {
          const [ws, cid] = JSON.parse(k) as [string, string];
          if (ws === workspace && !validIds.has(cid)) drafts.delete(k);
        } catch {
          drafts.delete(k);
        }
      }
      setItems(list);
      const match = list.find((s) => s.id === requested);
      if (requested && !match) {
        setError(t("changes.expired"));
        setId(list[0]?.id ?? "");
        if (!list.length) setLoading(false);
        return;
      }
      setId(match?.id ?? list[0]?.id ?? "");
      if (!list.length) setLoading(false);
    }).catch((e) => {
      if (active) { setError(String(e)); setLoading(false); }
    });
    return () => { active = false; };
  }, [api, requested, revision, t]);

  useEffect(() => {
    if (!id) return;
    let active = true;
    setLoading(true);
    setChanges([]);
    setFile(undefined);
    api.changes(id).then((rows) => {
      if (!active) return;
      setChanges(rows);
      setFile((id === requested && rows.find(row => matchesWorkspaceFile(workspace,row.path,requestedPath))) || rows[0]);
    }).catch((e) => { if (active) setError(String(e)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [id, api, items, requested, requestedPath, workspace]);

  useEffect(() => {
    let active = true;
    setPreview(undefined);
    setDirty(drafts.has(JSON.stringify([workspace,id,file?.path])));
    editor.current = null;
    if (file) {
      api.preview(id, file).then((data) => { if (active) setPreview(data); })
        .catch((e) => { if (active) setError(String(e)); });
    }
    return () => { active = false; };
  }, [api, id, file, workspace]);

  useEffect(() => {
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape") setWide(false); };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, []);

  function refresh(focus: string | null) {
    useAppStore.setState((s) => ({
      checkpointId: focus, checkpointRevision: s.checkpointRevision + 1,
    }));
  }

  async function perform(task: () => Promise<string | null>) {
    const state = useAppStore.getState();
    if (state.isRunning || state.checkpointBusy || state.activeConversation.workspacePath !== workspace) return;
    useAppStore.setState({ checkpointBusy: true });
    setError("");
    try {
      const focus = await task();
      if (useAppStore.getState().activeConversation.workspacePath === workspace) refresh(focus);
    } catch (err) {
      setError(String(err));
    } finally {
      useAppStore.setState({ checkpointBusy: false });
    }
  }

  async function restore(rows: Change[], partial = false) {
    const replacement = partial ? editor.current?.getModifiedEditor().getModel()?.getValue(0, true) : undefined;
    if (!rows.length || (partial && replacement === undefined)) return;
    const message = t(partial ? "changes.confirmPartial" : "changes.confirm", {
      n: rows.length, removed: rows.filter((c) => c.type === "added").length,
    });
    const paths = rows.slice(0, 10).map((r) => r.path).join("\n");
    if (!(await ask(`${message}\n\n${paths}${rows.length > 10 ? "\n…" : ""}`, { kind: "warning" }))) return;
    await perform(async () => {
      const inverse = await api.restore(id, rows, replacement);
      if (partial && drafts.get(draftKey)?.text === replacement) drafts.delete(draftKey);
      const state = useAppStore.getState();
      await Promise.all([state.reloadSkills(), state.reloadMemory()]);
      return inverse;
    });
  }

  return (
    <section className={`changes-panel${wide ? " changes-expanded" : ""}`}>
      <div className="pane-toolbar">
        <strong>{t("changes.title")}</strong>
        <div className="toolbar-right">
          <button className="icon-btn" disabled={running || dirty} onClick={() => refresh(id || null)}
            title={t("app.refresh")}>↻</button>
          <button className="icon-btn" onClick={() => setWide(!wide)} title={t("changes.expand")}>
            {wide ? "✕" : "⤢"}
          </button>
        </div>
      </div>
      <form className="snap-create" onSubmit={(e) => {
        e.preventDefault();
        void perform(async () => {
          const point = await api.create(label.trim());
          setLabel("");
          return point.id;
        });
      }}>
        <input className="text-input" maxLength={100} placeholder={t("changes.name")} value={label}
          onChange={(e) => setLabel(e.target.value)} />
        <button className="btn btn-secondary btn-xs" disabled={running || dirty || !workspace}>
          + {t("changes.create")}
        </button>
      </form>
      {error && <div role="alert" className="notice-bar notice-error">{error}</div>}
      {items.length > 0 && (
        <div className="snap-pick">
          <select className="text-input" aria-label={t("changes.title")} value={id} disabled={dirty}
            onChange={(e) => { setId(e.target.value); setError(""); }}>
            {!id && <option disabled value="">—</option>}
            {items.map((s) => <option key={s.id} value={s.id}>{format(s)}</option>)}
          </select>
          <button className="icon-btn" disabled={running || dirty || !id} title={t("changes.delete")}
            onClick={async () => {
              if (await ask(t("changes.deleteAsk"), { kind: "warning" })) {
                await perform(async () => { await api.remove(id); return null; });
              }
            }}>×</button>
        </div>
      )}
      {!!current?.skipped && <div className="guard-warning">{t("changes.skipped", { n: current.skipped })}</div>}
      {loading ? <div className="empty-pane">{t("changes.loading")}</div> :
        !file && error ? null : !file ? <div className="empty-pane">{t(items.length ? "changes.clean" : "changes.empty")}</div> :
          <>
            <div className="snap-heading">
              <span>{t("changes.summary", { n: changes.length })}</span>
              <button className="btn btn-danger btn-xs" disabled={running || dirty || !available.length}
                onClick={() => void restore(available)}>
                {t(available.length === changes.length ? "changes.all" : "changes.remaining", { n: available.length })}
              </button>
            </div>
            <div className="snap-files">
              {changes.map((row) => (
                <button key={row.path} disabled={dirty && row !== file} className={row === file ? "active" : ""}
                  onClick={() => setFile(row)} title={row.path}>
                  <b className={row.type}>{({ added: "+", deleted: "−", modified: "~" })[row.type]}</b>
                  <span className="truncate">{row.path}</span>
                  {row.status !== "ready" && <small>{t(`changes.${row.status}`)}</small>}
                </button>
              ))}
            </div>
            <div className="snap-heading">
              <span className="truncate" title={file.path}>{t("changes.before")} → {t(current?.count == null ? "changes.disk" : "changes.after")}</span>
              {preview && <><button className="btn btn-secondary btn-xs" title={t("workers.prev")} onClick={()=>editor.current?.goToDiff("previous")}>↑</button>
              <button className="btn btn-secondary btn-xs" title={t("workers.next")} onClick={()=>editor.current?.goToDiff("next")}>↓</button></>}
              <button className="btn btn-secondary btn-xs" disabled={running || dirty || file.status !== "ready"}
                onClick={() => void restore([file])}>{t("changes.one")}</button>
            </div>
            <div className="snap-diff">
              {draft && stale ? <div role="alert">
                <p>{t("cpu.staleDraft")}</p>
                <textarea className="text-input" rows={10} readOnly value={draft.text}/>
                <button className="btn btn-secondary" onClick={()=>{drafts.delete(draftKey);setDirty(false)}}>
                  {t("cpu.discardDraft")}
                </button>
              </div> : preview === null ? <div className="empty-pane">{t("changes.binary")}</div> :
                preview && <DiffEditor key={id + file.path} original={preview.before} modified={draft?.text ?? preview.after}
                  keepCurrentOriginalModel keepCurrentModifiedModel
                  language={detectLanguage(file.path)} theme="vs-dark"
                  onMount={(instance) => {
                    editor.current = instance;
                    const reveal=()=>{
                      const first=instance.getLineChanges()?.[0];
                      if(!first)return;
                      instance.getModifiedEditor().revealLineInCenter(Math.max(1,first.modifiedStartLineNumber));
                      instance.getModifiedEditor().setPosition({lineNumber:Math.max(1,first.modifiedStartLineNumber),column:1});
                      return true;
                    };
                    let ready: { dispose: () => void } | undefined;
                    if(!reveal()){
                      ready=instance.onDidUpdateDiff(()=>{if(reveal()){ready?.dispose();ready=undefined;}});
                    }
                    const model = instance.getModifiedEditor().getModel();
                    const original = instance.getOriginalEditor().getModel();
                    const initial = preview.after.replace(/\r\n?/g,"\n");
                    const watch = model?.onDidChangeContent(() => {
                      const text = model.getValue(0,true);
                      const changed = text.replace(/\r\n?/g,"\n") !== initial;
                      if (changed) drafts.set(draftKey,{expected:file.expected,text});
                      else drafts.delete(draftKey);
                      setDirty(changed);
                    });
                    // Monaco must detach the widget before disposing either model.
                    instance.onDidDispose(() => {
                      ready?.dispose();
                      watch?.dispose();
                      queueMicrotask(()=>{ model?.dispose(); original?.dispose(); });
                    });
                  }}
                  options={{
                    readOnly: !canEdit || running, originalEditable: false,
                    renderSideBySide: wide, renderMarginRevertIcon: true, renderGutterMenu: true,
                    automaticLayout: true, ignoreTrimWhitespace: false, fontSize: 12,
                    minimap: { enabled: false }, scrollBeyondLastLine: false,
                  }} />}
            </div>
            {dirty && !stale && <div className="snap-heading">
              <button className="btn btn-secondary btn-xs"
                onClick={() => {
                  drafts.delete(draftKey);
                  setDirty(false);
                  if (preview) editor.current?.getModifiedEditor().setValue(preview.after);
                }}>
                {t("app.cancel")}
              </button>
              <button className="btn btn-primary btn-xs" disabled={running || !canEdit || !preview} onClick={() => void restore([file], true)}>
                {t("changes.apply")}
              </button>
            </div>}
            <div className="snap-hint">{t(file.status === "conflict" ? "changes.locked" : canEdit ? "changes.edit" : "changes.kept")}</div>
          </>}
      <div className="snap-hint">{t("changes.limit")}</div>
    </section>
  );
}
