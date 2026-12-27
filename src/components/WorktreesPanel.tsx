import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { isTauri } from "@tauri-apps/api/core";
import { useAppStore } from "../store/appStore";
import { worktrees, type WorkerTree, type TreePreview } from "../core/worktrees";

function TreeRow({
  row,
  workspace,
  refresh,
  blocked,
}: {
  row: WorkerTree;
  workspace: string;
  refresh: () => void;
  blocked: boolean;
}) {
  const { t } = useTranslation();
  const apply = useAppStore((s) => s.applyWorkerTree);
  const [view, show] = useState<TreePreview>();
  const [paths, list] = useState<string[]>();
  const [error, fail] = useState("");
  const [confirm, ask] = useState<"remove" | "apply">();
  const [busy, setBusy] = useState(false);
  const client = worktrees(workspace);
  async function run(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    ask(undefined);
    fail("");
    try {
      await fn();
    } catch (e) {
      fail(String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="tree-row">
      <summary>
        {row.name} · {row.base.slice(0, 9)} · {(row.bytes / 1048576).toFixed(2)} MiB
        <small>
          {row.path || t("trees.noEdit")} {row.applied && "✓"}
        </small>
      </summary>
      <code>{row.root}</code>
      <div className="tree-buttons">
        <button
          className="btn btn-secondary btn-xs"
          disabled={busy}
          onClick={() => void run(async () => list(paths ? undefined : await client.paths(row.id)))}
        >
          {row.files} {t("trees.files")} · {t("trees.skipped")} {row.skipped}
        </button>
        {row.path && !row.applied && (
          <button
            className="btn btn-secondary btn-xs"
            disabled={busy}
            onClick={() => void run(async () => show(await client.preview(row.id)))}
          >
            {t("trees.preview")}
          </button>
        )}
        <button className="btn btn-secondary btn-xs" disabled={blocked || busy} onClick={() => ask("remove")}>
          {t("trees.remove")}
        </button>
      </div>
      {paths && <pre>{paths.join("\n")}</pre>}
      {view && (
        <>
          <strong>
            {row.path} · L{view.start}–{view.end}
          </strong>
          {view.peers.map((p) => (
            <div key={p.id} className={p.conflict ? "review-warning" : "muted"}>
              {p.conflict ? t("trees.conflict") : t("trees.other")} · {p.name} · L{p.start}–{p.end}
            </div>
          ))}
          <pre>
            {view.diff.split("\n").map((line, i) => (
              <span
                key={i}
                className={line.startsWith("+") ? "tree-add" : line.startsWith("-") ? "tree-del" : ""}
              >
                {line + "\n"}
              </span>
            ))}
          </pre>
          {view.working && (
            <details>
              <summary>{t("trees.current")}</summary>
              <pre>{view.working}</pre>
            </details>
          )}
          {view.conflict && <div className="review-warning">{view.conflict}</div>}
          {view.token && (
            <button className="btn btn-primary btn-xs" disabled={blocked || busy} onClick={() => ask("apply")}>
              {t("trees.apply")}
            </button>
          )}
        </>
      )}
      {confirm && (
        <div>
          <p>{t("trees." + confirm + "Confirm")}</p>
          <div className="tree-buttons">
            <button className="btn btn-secondary btn-xs" onClick={() => ask(undefined)}>
              {t("app.cancel")}
            </button>
            <button
              className="btn btn-primary btn-xs"
              disabled={blocked || busy}
              onClick={() =>
                void run(async () => {
                  if (confirm === "remove") await client.remove(row.id);
                  else if (view?.token) await apply(workspace, row.id, view.token);
                  show(undefined);
                  refresh();
                })
              }
            >
              {t("trees.confirm")}
            </button>
          </div>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </details>
  );
}

export function WorktreesPanel() {
  const { t } = useTranslation();
  const enabled = useAppStore((s) => s.settings.worktrees);
  const root = useAppStore((s) => s.activeConversation.workspacePath);
  const running = useAppStore((s) => s.isRunning);
  const blocked = useAppStore((s) => s.checkpointBusy || s.activeConversation.mode === "plan");
  const [rows, setRows] = useState<WorkerTree[]>([]);
  const [error, fail] = useState("");
  const [revision, tick] = useState(0);
  const refresh = () => tick((n) => n + 1);
  useEffect(() => {
    if (!isTauri() || !root) return;
    let active = true;
    worktrees(root)
      .list()
      .then(
        (result) => {
          if (active) {
            setRows(result);
            fail("");
          }
        },
        (err) => {
          if (active) fail(String(err));
        },
      );
    return () => {
      active = false;
    };
  }, [root, running, revision]);
  if (!root || (!enabled && !rows.length)) return null;
  return (
    <details className="tree-panel">
      <summary>Git worktrees · {rows.length}</summary>
      <div className="tree-buttons">
        <button className="btn btn-secondary btn-xs" onClick={refresh}>
          {t("app.refresh")}
        </button>
        <small>{running ? t("trees.wait") : t("trees.limit")}</small>
      </div>
      {error && <p role="alert">{error}</p>}
      {rows.map((row) => (
        <TreeRow
          key={row.id + ":" + revision + ":" + running}
          row={row}
          workspace={root}
          blocked={running || blocked}
          refresh={refresh}
        />
      ))}
    </details>
  );
}
