import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import { useAppStore } from "../store/appStore";
import { MarkdownView } from "./MarkdownView";
import { useHorizontalResize } from "./useHorizontalResize";

export const ArtifactsTab: React.FC = () => {
  const { t } = useTranslation();
  const artifacts = useAppStore((s) => s.activeConversation.artifacts);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const { width, dragging, onMouseDown, reset } = useHorizontalResize({
    storageKey: "gleipnir.artifactsListWidth",
    defaultWidth: 155,
    minWidth: 96,
    maxWidth: 380,
  });

  if (artifacts.length === 0) {
    return <div className="empty-pane">{t("artifacts.empty")}</div>;
  }

  const active = artifacts.find((a) => a.path === selectedPath) ?? artifacts[0];

  return (
    <div className="artifacts-tab" style={{ gridTemplateColumns: `${width}px minmax(0, 1fr)` }}>
      <div className="panel-slot">
        <div className="artifacts-list">
          {artifacts.map((a) => (
            <button
              key={a.path}
              className={`artifact-item ${active.path === a.path ? "active" : ""}`}
              onClick={() => setSelectedPath(a.path)}
            >
              {a.name}
            </button>
          ))}
        </div>
        <div
          className={`panel-resizer resizer-left ${dragging ? "dragging" : ""}`}
          onMouseDown={onMouseDown}
          onDoubleClick={reset}
        />
      </div>
      <div className="artifact-viewer">
        <div className="artifact-path">{active.path}</div>
        <MarkdownView content={active.content} enableMermaid={true} />
      </div>
    </div>
  );
};
