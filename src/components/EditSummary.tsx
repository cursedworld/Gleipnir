import { workspaceFileKey } from "../core/platform";
import { editReport } from "../core/activity";
import { memo, useState } from "react";
import { ask } from "@tauri-apps/plugin-dialog";
import { useTranslation } from "react-i18next";
import { checkpoints, type ChangeSummary } from "../core/checkpoints";
import { useAppStore } from "../store/appStore";

export const EditSummary = memo(function EditSummary({ changes }: { changes: ChangeSummary }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [message, setMessage] = useState("");
  const workspace = useAppStore(s => s.activeConversation.workspacePath);
  const busy = useAppStore(s => s.isRunning || s.checkpointBusy);
  const open = useAppStore(s => s.showCheckpoint);
  const { files, lines, count, checkpointId: id } = editReport(changes);
  const hidden = (changes.files?.length ?? 0) - count;
  if (!id || !files) return null;
  if (!files.length) return <button className="btn btn-secondary btn-xs" onClick={()=>open(id)}>
    {t("activity.otherChanges",{count:hidden})}
  </button>;
  const displayed = new Set(files.map(file=>workspaceFileKey(workspace,file.path)));

  async function undo(checkpoint: string) {
    const state = useAppStore.getState();
    if (state.isRunning || state.checkpointBusy || state.activeConversation.workspacePath !== workspace) return;
    useAppStore.setState({ checkpointBusy: true });
    setMessage("");
    try {
      const api = checkpoints(workspace);
      const rows = (await api.changes(checkpoint)).filter(row => displayed.has(workspaceFileKey(workspace,row.path)));
      if (rows.some(row => row.status === "conflict")) {
        setMessage(t("changes.locked"));
        open(checkpoint);
        return;
      }
      const ready = rows.filter(row => row.status === "ready");
      if (!ready.length) return setMessage(t("activity.restored"));
      const prompt = t("changes.confirm", {
        n: ready.length, removed: ready.filter(row => row.type === "added").length,
      });
      const paths = ready.slice(0, 10).map(row => row.path).join("\n");
      if (!await ask(`${prompt}\n\n${paths}${ready.length > 10 ? "\n…" : ""}`, { kind: "warning" })) return;
      if (useAppStore.getState().activeConversation.workspacePath !== workspace) return;
      const inverse = await api.restore(checkpoint, ready);
      setMessage(t("activity.restored"));
      open(inverse);
      await Promise.all([state.reloadSkills(), state.reloadMemory()]);
    } catch (err) {
      setMessage(String(err));
    } finally {
      useAppStore.setState({ checkpointBusy: false });
    }
  }

  const max = files.reduce((n, f) => Math.max(n, f.lines.added + f.lines.removed), 1);
  return <section className="edit-summary">
    <header>
      <button onClick={() => open(id)} title={t("changes.review")}>
        <svg width="15" height="15" viewBox="0 0 16 16" stroke="currentColor" fill="none" aria-hidden="true">
          <rect x="1.5" y="1.5" width="13" height="13" rx="2"/><path d="M5 6h6M8 3v6M5 11h6"/>
        </svg>
        <span className="edit-caption">{t("activity.files", { count })}</span>
        <span className="activity-added">+{lines.added}</span>
        <span className="activity-removed">−{lines.removed}</span>
        {lines.partial && <span title={t("activity.partial")}>{t("activity.incomplete")}</span>}
      </button>
      <button disabled={busy} onClick={() => void undo(id)}>{t("activity.undo")}</button>
    </header>
    {(expanded ? files : files.slice(0, 3)).map(({ path, lines: l }) => (
      <button key={path} className="edit-file" title={path} onClick={() => open(id, path)}
        aria-label={path + " · " + (l.partial ? t("activity.partial") : `+${l.added} −${l.removed}`)}>
        <svg width="14" height="14" viewBox="0 0 16 16" stroke="currentColor" fill="none" aria-hidden="true">
          {/\.(tsx?|jsx?|py|rs|cpp|cs|go|lua|java|css|html)$/i.test(path)
            ? <path d="M6 4 2 8l4 4m4-8 4 4-4 4"/> : <path d="M3 2h7l3 3v9H3ZM9 2v4h4"/>}
        </svg>
        <span className="truncate">{path.split(/[\\/]/).pop()}</span>
        <span className="edit-counts" aria-hidden="true">
          {l.partial ? t("activity.incomplete") : <>
            <span className="activity-added">+{l.added}</span>
            <span className="activity-removed">−{l.removed}</span>
          </>}
        </span>
        <span className="edit-bars" aria-hidden="true">
          {l.added > 0 && <i style={{ width: Math.max(3, l.added / max * 48) }} />}
          {l.removed > 0 && <i style={{ width: Math.max(3, l.removed / max * 48), background: "var(--err)" }} />}
        </span>
      </button>
    ))}
    {files.length > 3 && <button className="edit-more" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? t("activity.less") : t("activity.more", { count: files.length - 3 })}
    </button>}
    {hidden>0 && <button className="edit-other" onClick={()=>open(id)}>
      {t("activity.otherChanges",{count:hidden})}
    </button>}
    {message && <small role="status">{message}</small>}
  </section>;
});
