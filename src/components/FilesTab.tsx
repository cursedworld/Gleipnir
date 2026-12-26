import { lsp, operations } from "../core/tools/codeTools";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { ask } from "@tauri-apps/plugin-dialog";
import Editor from "@monaco-editor/react";
import { useTranslation } from "react-i18next";
import { projectIndex, type IndexReport } from "../core/projectIndex";
import { resolveWorkspacePath } from "../core/tools/types";
import { FileDrafts, type FileDraft } from "../core/fileDrafts";
import type { DirEntry } from "../core/bridge";
import { useAppStore } from "../store/appStore";
import { setupOfflineMonaco } from "./monacoSetup";
import { useHorizontalResize } from "./useHorizontalResize";

setupOfflineMonaco();

export function detectLanguage(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".ts") || lower.endsWith(".tsx")) return "typescript";
  if (lower.endsWith(".js") || lower.endsWith(".jsx") || lower.endsWith(".mjs")) return "javascript";
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".rs")) return "rust";
  if (lower.endsWith(".py")) return "python";
  if (lower.endsWith(".md")) return "markdown";
  if (lower.endsWith(".css")) return "css";
  if (lower.endsWith(".html")) return "html";
  if (lower.endsWith(".yaml") || lower.endsWith(".yml")) return "yaml";
  if (lower.endsWith(".toml")) return "ini";
  if (lower.endsWith(".ps1")) return "powershell";
  return "plaintext";
}

interface TreeNodeProps {
  entry: DirEntry;
  depth: number;
  selectedPath: string | null;
  onSelectFile: (path: string) => void;
}

const TreeNode: React.FC<TreeNodeProps> = ({ entry, depth, selectedPath, onSelectFile }) => {
  const bridge = useAppStore((s) => s.bridge);
  const [expanded, setExpanded] = useState(false);
  const [children, setChildren] = useState<DirEntry[] | null>(null);

  const toggle = async () => {
    if (!entry.is_dir) {
      onSelectFile(entry.path);
      return;
    }
    if (!expanded && children === null) {
      try {
        const list = await bridge.fsListDir(entry.path);
        setChildren(list.filter((e) => e.name !== ".git" && e.name !== "node_modules" && e.name !== "target"));
      } catch {
        setChildren([]);
      }
    }
    setExpanded((v) => !v);
  };

  return (
    <div>
      <button
        className={`tree-row ${selectedPath === entry.path ? "selected" : ""}`}
        style={{ paddingLeft: `${8 + depth * 14}px` }}
        onClick={() => void toggle()}
        title={entry.path}
      >
        <span className="tree-icon">{entry.is_dir ? (expanded ? "▾" : "▸") : "·"}</span>
        <span className="tree-name">{entry.name}</span>
      </button>
      {expanded &&
        children?.map((child) => (
          <TreeNode
            key={child.path}
            entry={child}
            depth={depth + 1}
            selectedPath={selectedPath}
            onSelectFile={onSelectFile}
          />
        ))}
    </div>
  );
};

const fileDrafts = new FileDrafts();

export const FilesTab: React.FC = () => {
  const workspace = useAppStore((s) => s.activeConversation.workspacePath);
  return <WorkspaceFiles key={workspace} workspacePath={workspace} />;
};

const WorkspaceFiles: React.FC<{ workspacePath: string }> = ({ workspacePath }) => {
  const { t } = useTranslation();
  const bridge = useAppStore((s) => s.bridge);

  const [entries, setEntries] = useState<DirEntry[]>([]);
  const [file, setFile] = useState<FileDraft | null>(null);
  const selectedPath = file?.path;
  const openRequest = useRef(0);
  const [mapOpen, setMapOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState<IndexReport | null>(null);
  const [indexError, setIndexError] = useState("");
  const [revision, setRevision] = useState(0);
  const rebuild = useRef(false);
  const reveal = useRef<(line: number) => void>(undefined);
  const targetLine = useRef(1);
  useEffect(() => {
    if (!workspacePath) return;
    let current = true;
    setIndex(null);
    setIndexError("");
    const timer = window.setTimeout(() => {
      const pending = projectIndex(workspacePath, query.trim(), rebuild.current);
      rebuild.current = false;
      void pending.then((report) => {
        if (current) setIndex(report);
      }, (error) => {
        if (current) setIndexError(String(error));
      });
    }, 250);
    return () => { current = false; window.clearTimeout(timer); };
  }, [workspacePath, query, revision]);
  const position = useRef<() => { lineNumber: number; column: number } | null>(undefined);
  const [report, setReport] = useState("");
  const [checking, setChecking] = useState(false);
  const lookup = useRef<AbortController>(undefined);
  useEffect(() => {
    setReport("");
    setChecking(false);
    return () => lookup.current?.abort();
  }, [file, revision]);
  async function queryLanguage(operation: typeof operations[number]) {
    if (!file || checking || dirty) return;
    const controller = new AbortController();
    lookup.current = controller;
    const cursor = position.current?.();
    const relative = file.path.replace(/\\/g, "/").slice(workspacePath.replace(/[\\/]+$/, "").length + 1);
    setChecking(true);
    setReport("");
    try {
      const result = await lsp(workspacePath, relative, operation, cursor?.lineNumber, cursor?.column, controller.signal);
      if (!controller.signal.aborted) setReport(result);
    } catch (err) {
      if (!controller.signal.aborted) setReport(String(err));
    } finally {
      if (!controller.signal.aborted) setChecking(false);
    }
  }
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const { width: treeWidth, dragging, onMouseDown, reset } = useHorizontalResize({
    storageKey: "gleipnir.filesTreeWidth",
    defaultWidth: 185,
    minWidth: 110,
    maxWidth: 420,
  });

  const rootRequest=useRef(0);
  const loadRoot = useCallback(async () => {
    const request=++rootRequest.current;
    if (!workspacePath) { setEntries([]); return; }
    try {
      const list = await bridge.fsListDir(workspacePath);
      if (request!==rootRequest.current) return;
      setEntries(list.filter((e) => e.name !== ".git" && e.name !== "node_modules" && e.name !== "target"));
    } catch {
      if (request===rootRequest.current) setEntries([]);
    }
  }, [bridge, workspacePath]);

  useEffect(() => {
    openRequest.current++;
    setFile(null);
    setEntries([]);
    void loadRoot();
  }, [loadRoot]);

  const openFile = async (filePath: string, line = 1) => {
    const request = ++openRequest.current;
    try {
      const opened = await fileDrafts.open(bridge, filePath);
      if (openRequest.current !== request) return;
      targetLine.current = line;
      if (filePath === selectedPath) reveal.current?.(line);
      setFile(opened);
      setStatusMsg(null);
    } catch (err) {
      if (openRequest.current === request) setStatusMsg(String(err));
    }
  };

  const dirty = !!file && file.content !== file.original;
  const saveFile = useCallback(async () => {
    if (!file || !dirty || saving) return;
    const request = openRequest.current;
    setSaving(true);
    try {
      const saved = await fileDrafts.save(bridge, file, t("files.conflict"));
      setRevision((n) => n + 1);
      setFile((current) => current?.path === saved.path ? saved : current);
      if (openRequest.current === request) setStatusMsg(t("files.saved"));
    } catch (err) {
      if (openRequest.current === request) setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }, [bridge, file, dirty, saving, t]);

  const reloadFile = async () => {
    if (!file || saving) return;
    const request = openRequest.current;
    if (dirty && !(await ask(t("files.discard"), { kind: "warning" }))) return;
    if (request !== openRequest.current) return;
    try {
      const fresh = await fileDrafts.reload(bridge, file);
      if (request !== openRequest.current) return;
      setFile(fresh);
      setStatusMsg(null);
    } catch (err) {
      if (request === openRequest.current) setStatusMsg(String(err));
    }
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s" && selectedPath) {
        e.preventDefault();
        void saveFile();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [saveFile, selectedPath]);

  return (
    <div className="files-tab" style={{ gridTemplateColumns: `${treeWidth}px minmax(0, 1fr)` }}>
      <div className="panel-slot">
        <div className="files-tree">
          <div className="pane-toolbar">
            <span className="truncate" title={workspacePath}>
              {workspacePath.split(/[\\/]/).pop() || workspacePath}
            </span>
            <button className="icon-btn" title={t("files.rebuild")} onClick={() => {
              rebuild.current = true;
              setRevision((n) => n + 1);
              void loadRoot();
            }}>
              ↻
            </button>
          </div>
          <div className="index-search">
            <button className="btn btn-secondary btn-xs" aria-pressed={mapOpen}
              onClick={() => setMapOpen(!mapOpen)}>{t(mapOpen ? "files.tree" : "files.map")}</button>
            <input type="search" className="text-input" aria-label={t("files.search")}
              placeholder={t("files.search")} value={query} onChange={(e) => setQuery(e.target.value)} />
            <div className="muted" role="status">{indexError || (index
              ? t("files.indexed", { files: index.files, symbols: index.symbols }) +
                (index.partial ? " · " + t("files.partial") : "")
              : workspacePath ? t("files.indexing") : "")}</div>
          </div>
          <div className="tree-scroll">
            {mapOpen ? index?.hits.length ? index.hits.map(hit => (
              <div key={hit.path} className="map-entry">
                <button onClick={() => void openFile(resolveWorkspacePath(workspacePath, hit.path))}>{hit.path}</button>
                {(["callers", "tests", "calls", "imports", "importedBy"] as const).map(kind => hit.links?.[kind]?.length ? (
                  <details key={kind} open={!!query.trim()}>
                    <summary>{t(`files.${kind}`)} · {hit.links[kind]!.length}</summary>
                    {hit.links[kind]!.map(path => <button key={path} title={path} onClick={() => setQuery(path)}>{path}</button>)}
                  </details>
                ) : null)}
              </div>
            )) : index && <div className="empty-hint">{t("files.noMatch")}</div> : query.trim() ? (
              index && (index.hits.length === 0
                ? <div className="empty-hint">{t("files.noMatch")}</div>
                : index.hits.map((hit) => (
                  <button className="tree-row index-result" key={hit.path} title={hit.path}
                    onClick={() => void openFile(resolveWorkspacePath(workspacePath, hit.path), hit.symbols[0]?.line)}>
                    <span>{hit.path}</span>
                    {hit.symbols[0] && <small>{hit.symbols[0].name} · L{hit.symbols[0].line}</small>}
                  </button>
                )))
            ) : entries.length === 0 ? (
              <div className="empty-hint">{t("files.emptyDir")}</div>
            ) : (
              entries.map((entry) => (
                <TreeNode
                  key={entry.path}
                  entry={entry}
                  depth={0}
                  selectedPath={selectedPath ?? null}
                  onSelectFile={(p) => void openFile(p)}
                />
              ))
            )}
          </div>
        </div>
        <div
          className={`panel-resizer resizer-left ${dragging ? "dragging" : ""}`}
          onMouseDown={onMouseDown}
          onDoubleClick={reset}
        />
      </div>

      <div className="files-editor">
        {file && selectedPath ? (
          <>
            <div className="pane-toolbar">
              <span className="truncate" title={selectedPath}>
                {selectedPath.split(/[\\/]/).pop()} {dirty ? "●" : ""}
              </span>
              <div className="toolbar-right">
                {checking ? <button className="icon-btn" onClick={() => { lookup.current?.abort(); setChecking(false); }}>LSP ×</button> :
                  <select className="lsp-select" value="" aria-label="LSP" title={t("files.lspHint")}
                    disabled={dirty || saving} onChange={e => void queryLanguage(e.target.value as typeof operations[number])}>
                    <option disabled value="">LSP</option>
                    {operations.map(op => <option key={op} value={op}>{t(`files.${op}`)}</option>)}
                  </select>}
                <button
                  className="icon-btn"
                  title={t("app.refresh")}
                  disabled={saving}
                  onClick={() => void reloadFile()}
                >
                  ↻
                </button>
                <button
                  className="btn btn-primary btn-xs"
                  disabled={!dirty || saving}
                  onClick={() => void saveFile()}
                  title={t("files.saveHint")}
                >
                  {t("app.save")}
                </button>
              </div>
            </div>
            {statusMsg && (
              <div role="status" className={statusMsg === t("files.saved") ? "status-pill" : "notice-bar notice-error"}>
                {statusMsg}
              </div>
            )}
            {report && <div className="lsp-report" role="status">
              <button className="icon-btn" onClick={() => setReport("")}>×</button>{report}
            </div>}
            <div className="monaco-wrap">
              <Editor
                height="100%"
                theme="vs-dark"
                language={detectLanguage(selectedPath)}
                key={selectedPath}
                onMount={(editor) => {
                  position.current = () => editor.getPosition();
                  reveal.current = (line) => {
                    editor.setPosition({ lineNumber: line, column: 1 });
                    editor.revealLineInCenter(line);
                  };
                  reveal.current(targetLine.current);
                }}
                value={file.content}
                onChange={(val) => {
                  setFile(fileDrafts.edit(file, val ?? ""));
                  setStatusMsg(null);
                }}
                options={{
                  minimap: { enabled: false },
                  fontSize: 13,
                  wordWrap: "on",
                  automaticLayout: true,
                  tabSize: 2,
                }}
              />
            </div>
          </>
        ) : (
          <div className="empty-pane">{statusMsg ?? t("files.noFileSelected")}</div>
        )}
      </div>
    </div>
  );
};
