import React, { useCallback, useEffect, useState } from "react";
import Editor from "@monaco-editor/react";
import { useTranslation } from "react-i18next";
import type { DirEntry } from "../core/bridge";
import { useAppStore } from "../store/appStore";
import { setupOfflineMonaco } from "./monacoSetup";
import { useHorizontalResize } from "./useHorizontalResize";

setupOfflineMonaco();

function detectLanguage(filePath: string): string {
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

export const FilesTab: React.FC = () => {
  const { t } = useTranslation();
  const bridge = useAppStore((s) => s.bridge);
  const workspacePath = useAppStore((s) => s.activeConversation.workspacePath);

  const [entries, setEntries] = useState<DirEntry[]>([]);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [content, setContent] = useState("");
  const [savedContent, setSavedContent] = useState("");
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const { width: treeWidth, dragging, onMouseDown, reset } = useHorizontalResize({
    storageKey: "gleipnir.filesTreeWidth",
    defaultWidth: 185,
    minWidth: 110,
    maxWidth: 420,
  });

  const loadRoot = useCallback(async () => {
    if (!workspacePath) return;
    try {
      const list = await bridge.fsListDir(workspacePath);
      setEntries(list.filter((e) => e.name !== ".git" && e.name !== "node_modules" && e.name !== "target"));
    } catch {
      setEntries([]);
    }
  }, [bridge, workspacePath]);

  useEffect(() => {
    void loadRoot();
  }, [loadRoot]);

  const openFile = async (filePath: string) => {
    try {
      const res = await bridge.fsReadText(filePath);
      setSelectedPath(filePath);
      setContent(res.content);
      setSavedContent(res.content);
      setStatusMsg(null);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const saveFile = useCallback(async () => {
    if (!selectedPath) return;
    try {
      await bridge.fsWriteText(selectedPath, content, true, false);
      setSavedContent(content);
      setStatusMsg(t("files.saved"));
      setTimeout(() => setStatusMsg(null), 1500);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    }
  }, [bridge, selectedPath, content, t]);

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

  const dirty = selectedPath !== null && content !== savedContent;

  return (
    <div className="files-tab" style={{ gridTemplateColumns: `${treeWidth}px minmax(0, 1fr)` }}>
      <div className="panel-slot">
        <div className="files-tree">
          <div className="pane-toolbar">
            <span className="truncate" title={workspacePath}>
              {workspacePath.split(/[\\/]/).pop() || workspacePath}
            </span>
            <button className="icon-btn" title={t("app.refresh")} onClick={() => void loadRoot()}>
              ↻
            </button>
          </div>
          <div className="tree-scroll">
            {entries.length === 0 ? (
              <div className="empty-hint">{t("files.emptyDir")}</div>
            ) : (
              entries.map((entry) => (
                <TreeNode
                  key={entry.path}
                  entry={entry}
                  depth={0}
                  selectedPath={selectedPath}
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
        {selectedPath ? (
          <>
            <div className="pane-toolbar">
              <span className="truncate" title={selectedPath}>
                {selectedPath.split(/[\\/]/).pop()} {dirty ? "●" : ""}
              </span>
              <div className="toolbar-right">
                {statusMsg && <span className="status-pill">{statusMsg}</span>}
                <button
                  className="btn btn-primary btn-xs"
                  disabled={!dirty}
                  onClick={() => void saveFile()}
                  title={t("files.saveHint")}
                >
                  {t("app.save")}
                </button>
              </div>
            </div>
            <div className="monaco-wrap">
              <Editor
                height="100%"
                theme="vs-dark"
                language={detectLanguage(selectedPath)}
                value={content}
                onChange={(val) => setContent(val ?? "")}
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
          <div className="empty-pane">{t("files.noFileSelected")}</div>
        )}
      </div>
    </div>
  );
};
