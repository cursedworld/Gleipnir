import { RequirementsCard } from "./RequirementsCard";
import {RouteCard} from "./Routes";
import {duration} from "../core/duration";
import {UsageCard} from "./UsageCard";
import {WorkerGroup} from "./WorkerGroup";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { useTranslation } from "react-i18next";
import gleipnirIcon from "../assets/gleipnir-icon.png";
import { groupTimeline } from "../core/activity";
import { EditSummary } from "./EditSummary";
import { ActivityRow, MemoryUpdate, ScriptPreview, commandSummary } from "./ActivityRow";
import { ReviewCard } from "./ReviewCard";
import { findSafeCompactionSplit } from "../core/context";
import { computeContextBreakdown, liveBreakdown } from "../core/contextBreakdown";
import type { ChatAttachment, UiTimelineItem } from "../core/conversations";
import { basenameOfPath, formatContextPreset } from "../core/settings";
import type { QuestionItem, StepItem } from "../core/tools/types";
import { useAppStore } from "../store/appStore";
import { ContextPopover } from "./ContextPopover";
import { EffortSelector } from "./EffortSelector";
import { MarkdownView } from "./MarkdownView";
import { PolicySelector } from "./PolicySelector";

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp"]);

function guessMimeType(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  if (ext === "png") return "image/png";
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "webp") return "image/webp";
  if (ext === "gif") return "image/gif";
  if (ext === "bmp") return "image/bmp";
  return "application/octet-stream";
}

function isImageFileName(name: string): boolean {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return IMAGE_EXTS.has(ext);
}

function formatContextLabel(tokens: number): string {
  return formatContextPreset(tokens);
}

function shortArgsSummary(raw: string): string {
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    const pairs = Object.entries(obj)
      .slice(0, 2)
      .map(([k, v]) => {
        const str = typeof v === "string" ? v : JSON.stringify(v);
        return `${k}=${str.length > 48 ? str.slice(0, 45) + "..." : str}`;
      });
    return pairs.join(", ");
  } catch {
    return raw.slice(0, 80);
  }
}

const StepsBar: React.FC<{ steps: StepItem[] }> = React.memo(({ steps }) => {
  const { t } = useTranslation();
  const [openSteps, setOpenSteps] = useState(true);
  if (steps.length === 0) return null;
  const doneCount = steps.filter((s) => s.status === "done").length;

  return (
    <div className="steps-bar">
      <div className="steps-inner">
        <button className="steps-header" onClick={() => setOpenSteps((v) => !v)}>
          <span>
            {t("chat.stepsTitle")} ({doneCount}/{steps.length})
          </span>
          <span>{openSteps ? "▾" : "▸"}</span>
        </button>
        {openSteps && (
          <ul className="steps-list">
            {steps.map((s, idx) => (
              <li key={idx} className={`step-item step-${s.status}`}>
                <span className="step-icon">
                  {s.status === "done"
                    ? "✓"
                    : s.status === "in_progress"
                      ? "●"
                      : s.status === "failed"
                        ? "✕"
                        : "○"}
                </span>
                <span>{s.title}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
});

const lazyImageCache = new Map<string, string>();

const LazyImage: React.FC<{
  dataUrl?: string;
  filePath?: string;
  mimeType?: string;
  alt: string;
  className?: string;
  title?: string;
  onClick?: () => void;
}> = ({ dataUrl, filePath, mimeType, alt, className, title, onClick }) => {
  const bridge = useAppStore((s) => s.bridge);
  const [src, setSrc] = useState<string | null>(() => {
    if (dataUrl) return dataUrl;
    if (filePath && lazyImageCache.has(filePath)) return lazyImageCache.get(filePath)!;
    return null;
  });

  useEffect(() => {
    if (dataUrl) {
      setSrc(dataUrl);
      return;
    }
    if (!filePath) return;
    const cached = lazyImageCache.get(filePath);
    if (cached) {
      setSrc(cached);
      return;
    }
    let cancelled = false;
    const mime = mimeType || guessMimeType(filePath);
    void bridge
      .fsReadBinaryBase64(filePath, 10 * 1024 * 1024)
      .then((b64) => {
        if (cancelled) return;
        const resolved = `data:${mime === "application/octet-stream" ? "image/png" : mime};base64,${b64}`;
        lazyImageCache.set(filePath, resolved);
        setSrc(resolved);
      })
      .catch(() => {
        // file may have been moved or removed
      });
    return () => {
      cancelled = true;
    };
  }, [bridge, dataUrl, filePath, mimeType]);

  if (!src) {
    return filePath ? (
      <span className="att-chip" title={filePath}>
        🖼 {basenameOfPath(filePath)}
      </span>
    ) : null;
  }

  return (
    <img src={src} alt={alt} className={className} title={title} onClick={onClick} />
  );
};

const ToolCard: React.FC<{ item: Extract<UiTimelineItem, { kind: "tool" }>; checkpoint?:string }> = React.memo(
  ({ item, checkpoint }) => {
    const summary = commandSummary(item);
    const lines = item.done && !item.isError ? item.action?.writtenLines : undefined;
    const { t } = useTranslation();
    const [expanded, setExpanded] = useState(false);
    const [zoomedIdx, setZoomedIdx] = useState<number | null>(null);

    const imgEntries: Array<{ dataUrl?: string; filePath?: string }> =
      item.images && item.images.length > 0
        ? item.images.map((dataUrl, i) => ({ dataUrl, filePath: item.imagePaths?.[i] }))
        : (item.imagePaths ?? []).map((filePath) => ({ filePath }));

    return (
      <div className={`tool-card ${item.isError ? "tool-error" : ""}`}>
        <div className="action-line">
          <button type="button" className="tool-card-header" aria-expanded={expanded}
            title={summary.path || summary.label} onClick={() => setExpanded(v=>!v)}>
            {!item.done && <span className="spin-glyph" aria-label={t("chat.toolRunning")}>⟳</span>}
            <span>{t("activity."+summary.verb)}</span>
            <span className="action-title">{summary.label}</span>
            {item.isError && <span className="activity-error">{t("chat.toolError")}</span>}
          </button>
          {lines && (lines.added>0 || lines.removed>0) && <button type="button" className="activity-counts"
            title={checkpoint?t("changes.review"):summary.label}
            onClick={()=>checkpoint && summary.path?openChanges(checkpoint,summary.path):setExpanded(true)}>
            <span className="activity-added">+{lines.added}</span><span className="activity-removed">−{lines.removed}</span>
          </button>}
          <button type="button" className="action-chevron" aria-expanded={expanded} aria-label={summary.label}
            onClick={()=>setExpanded(v=>!v)}>›</button>
          {!expanded && imgEntries.length>0 && <button className="action-thumb" type="button"
            aria-label={summary.label} onClick={()=>setExpanded(true)}>
            <LazyImage {...imgEntries[0]} alt={item.name} className="action-preview"/>
          </button>}
        </div>
        {expanded && <ScriptPreview item={item} />}
        {expanded && imgEntries.length > 0 && (
          <div className="tool-result-images">
            {imgEntries.map((entry, idx) => (
              <LazyImage
                key={idx}
                dataUrl={entry.dataUrl}
                filePath={entry.filePath}
                alt={`${item.name} #${idx + 1}`}
                className={`tool-result-img ${zoomedIdx === idx ? "zoomed" : ""}`}
                onClick={() => setZoomedIdx((cur) => (cur === idx ? null : idx))}
              />
            ))}
          </div>
        )}
        {expanded && (
          <div className="tool-card-body">
            <div className="tool-sublabel">{item.name} · {t("activity.args")}</div>
            <pre className="code-pre">{item.argumentsRaw}</pre>
            {item.output !== undefined && (
              <>
                <div className="tool-sublabel">{t("activity.output")}</div>
                <pre className="code-pre">{item.output.slice(0, 4000)}</pre>
              </>
            )}
          </div>
        )}
      </div>
    );
  },
);

const SubagentCard: React.FC<{ item: Extract<UiTimelineItem, { kind: "subagent" }> }> = React.memo(
  ({ item }) => {
    const { t } = useTranslation();
    const [expanded, setExpanded] = useState(false);
    const showWorker = useAppStore(s => s.showWorker);

    return (
      <div className="subagent-card">
        <button className="tool-card-header" onClick={() => setExpanded((v) => !v)}>
          <span className="tool-badge subagent-badge">
            {t("chat.subagent")}: {item.name && item.name + " · "}{item.role} ({item.typeName})
          </span>
          <span className="tool-summary">{item.prompt.slice(0, 80)}</span>
          <span className={`tool-status ${item.outcome ? "err" : item.done ? "ok" : "run"}`}>
            {item.outcome ? t("workers." + item.outcome) : item.done ? t("chat.toolDone") : t("chat.toolRunning")}
          </span>
          <span className="caret">{expanded ? "▾" : "▸"}</span>
        </button>
        {expanded && (
          <div className="tool-card-body">
            <button className="worker-open" onClick={() => showWorker(item.subagentId)}>{t("workers.details")} ↗</button>
            <div className="tool-sublabel">Prompt</div>
            <pre className="code-pre">{item.prompt}</pre>
            {item.nestedTools.length > 0 && (
              <div className="nested-tools">
                {item.nestedTools.map((nt, i) => (
                  <div key={i} className="nested-tool-row">
                    <code>{nt.name}</code>: {shortArgsSummary(nt.argumentsRaw)}
                  </div>
                ))}
              </div>
            )}
            {item.output !== undefined && (
              <>
                <div className="tool-sublabel">Result</div>
                <MarkdownView content={item.output} />
              </>
            )}
          </div>
        )}
      </div>
    );
  },
);

const openChanges = (id: string,path?:string) => useAppStore.getState().showCheckpoint(id,path);

function actionCard(item: Extract<UiTimelineItem, { kind: "tool" | "subagent" }>, checkpoint?:string) {
  return item.kind === "tool" ? <ToolCard key={item.id} item={item} checkpoint={checkpoint} /> : <SubagentCard key={item.id} item={item} />;
}

const TimelineItemRow: React.FC<{
  item: UiTimelineItem;
  showSpeedInHeader: boolean;
  isRunning: boolean;
  onProceedPlan: (planId: string) => void;
  onContinue: () => void;
}> = React.memo(({ item, showSpeedInHeader, isRunning, onProceedPlan, onContinue }) => {
  const { t } = useTranslation();

  if (item.kind === "user") {
    return (<>
      <div className="msg msg-user">
        <div className="msg-bubble">
          {item.attachments && item.attachments.length > 0 && (
            <div className="msg-attachments">
              {item.attachments.map((att) =>
                att.isImage && (att.dataUrl || att.path) ? (
                  <LazyImage
                    key={att.id}
                    dataUrl={att.dataUrl}
                    filePath={att.path}
                    mimeType={att.mimeType}
                    alt={att.name}
                    className="msg-att-thumb"
                    title={att.path || att.name}
                  />
                ) : (
                  <span key={att.id} className="att-chip" title={att.path || att.name}>
                    📎 {att.name}
                  </span>
                ),
              )}
            </div>
          )}
          {item.content && <div className="msg-user-text">{item.content}</div>}
        </div>
      </div>
      <RouteCard trace={item.routes?.main}/>
      {item.tasks?.length ? <WorkerGroup tasks={item.tasks}/> : null}</>
    );
  }
  if (item.kind === "assistant") {
    return (
      <div className="msg msg-assistant">
        {item.reasoning && item.reasoning.trim().length > 0 && (
          <details className="reasoning-block">
            <summary className="reasoning-summary">{t("chat.thinking")}</summary>
            <div className="reasoning-body">{item.reasoning}</div>
          </details>
        )}
        <MarkdownView content={item.content} />
        {showSpeedInHeader && item.metrics && item.metrics.decodeTps > 0 && (
          <div className="msg-metrics">
            <span>⚡ {item.metrics.decodeTps} tok/s</span>
            <span>· {item.metrics.completionTokens} tok</span>
            {item.metrics.cachedTokens != null && <span>· KV {item.metrics.cachedTokens.toLocaleString()} tok</span>}
            {item.metrics.draftAcceptedPercent != null && <span>· Draft ✓ {item.metrics.draftAcceptedPercent}%</span>}
            {item.metrics.ttftMs !== null && (
              <span>· TTFT {(item.metrics.ttftMs / 1000).toFixed(2)}s</span>
            )}
          </div>
        )}
      </div>
    );
  }
  if (item.kind === "tool") {
    if (item.memoryUpdated && item.done && !item.isError) return <MemoryUpdate item={item} />;
    return <ToolCard item={item} />;
  }
  if (item.kind === "subagent") {
    return <SubagentCard item={item} />;
  }
  if (item.kind === "requirements") return <RequirementsCard report={item.report} />;
  if (item.kind === "review") {
    return <ReviewCard report={item.report} onReview={() => openChanges(item.checkpointId)} />;
  }
  if (item.kind === "plan") {
    return (
      <div className="interactive-card plan-card">
        <div className="plan-card-header">
          <span className="card-title">{t("chat.planReady")}</span>
          <button
            className="btn btn-primary btn-sm"
            disabled={isRunning || item.approved}
            onClick={() => onProceedPlan(item.id)}
          >
            {item.approved ? "✓ " : ""}
            {t("chat.proceed")}
          </button>
        </div>
        <MarkdownView content={item.plan} />
      </div>
    );
  }
  return (
    <div
      className={`notice-bar ${item.isError ? "notice-error" : ""} ${
        item.action === "continue" || item.checkpointId ? "notice-with-action" : ""
      }`}
    >
      <span>{item.text}</span>
      {item.checkpointId && (
        <button className="btn btn-secondary btn-xs"
          onClick={() => useAppStore.getState().showCheckpoint(item.checkpointId!)}>
          {t("changes.review")}
        </button>
      )}
      {item.action === "continue" && (
        <button
          type="button"
          className="btn btn-primary btn-xs"
          disabled={isRunning}
          onClick={onContinue}
        >
          {t("chat.continue")}
        </button>
      )}
    </div>
  );
});

const LiveSpeedBadge: React.FC = () => {
  const showSpeedInHeader = useAppStore((s) => s.settings.ui.showSpeedInHeader);
  const isRunning = useAppStore((s) => s.isRunning);
  const liveTps = useAppStore((s) => s.liveTps);
  const lastTps = useAppStore((s) => s.lastTps);

  const displayedTps = isRunning && liveTps > 0 ? liveTps : lastTps;
  if (!showSpeedInHeader || displayedTps <= 0) return null;

  return (
    <span className={`tps-badge ${isRunning && liveTps > 0 ? "live" : ""}`}>
      ⚡ {displayedTps} tok/s
    </span>
  );
};

const StreamingBubble: React.FC<{ onGrow: () => void }> = ({ onGrow }) => {
  const { t } = useTranslation();
  const streamingText = useAppStore((s) => s.streamingText);
  const showSpeedInHeader = useAppStore((s) => s.settings.ui.showSpeedInHeader);
  const liveTps = useAppStore((s) => s.liveTps);
  const liveGeneratedTokens = useAppStore((s) => s.liveGeneratedTokens);

  useEffect(() => {
    if (streamingText) onGrow();
  }, [streamingText, onGrow]);

  if (!streamingText) return null;

  return (
    <div className="msg msg-assistant streaming">
      <MarkdownView content={streamingText} enableMermaid={false} />
      {showSpeedInHeader && liveTps > 0 && (
        <div className="msg-metrics live">
          <span>⚡ {liveTps} tok/s</span>
          <span>· {liveGeneratedTokens} tok</span>
          <span>· {t("chat.generating")}...</span>
        </div>
      )}
    </div>
  );
};

const ContextControl: React.FC = () => {
  const { t } = useTranslation();
  const messages = useAppStore((s) => s.activeConversation.messages);
  const workspacePath = useAppStore((s) => s.activeConversation.workspacePath);
  const mode = useAppStore((s) => s.activeConversation.mode);
  const lastCompactedAt = useAppStore((s) => s.activeConversation.lastCompactedAt);
  const skills = useAppStore((s) => s.skills);
  const route = useAppStore(s=>{
    const items=s.activeConversation.uiItems;
    for(let i=items.length-1;i>=0;i--){
      const item=items[i];
      if(item.kind==="user")return item.routes?.main;
    }
  });
  const memoryBundle = useAppStore((s) => s.memoryBundle);
  const smartContext = useAppStore(s => s.settings.smartContext);
  const smallModel = useAppStore(s => s.settings.model.smallModel === true);
  const task = useAppStore(s => {
    const items = s.activeConversation.uiItems;
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (item.kind === "user" && !item.continuation) return item.content;
      if (item.kind === "plan" && item.approved) return item.plan;
    }
    return "";
  });
  const mcpTools = useAppStore((s) => s.mcpTools);
  const mcpPromptSection = useAppStore((s) => s.mcpPromptSection);
  const autoLearnEnabled = useAppStore((s) => s.settings.memory.autoLearnEnabled);
  const webSearchEnabled = useAppStore((s) => s.settings.webSearchEnabled);
  const maxContext = useAppStore((s) => s.settings.model.maxContext);
  const autoCompactEnabled = useAppStore((s) => s.settings.model.autoCompactEnabled);
  const autoCompactPercent = useAppStore((s) => s.settings.model.autoCompactPercent);
  const isRunning = useAppStore((s) => s.isRunning);
  const lastContextTokens = useAppStore((s) => s.lastContextTokens);
  const pendingRestartForContext = useAppStore((s) => s.pendingRestartForContext);
  const modelReady = useAppStore((s) => s.modelStatus.state === "ready");
  const language = useAppStore((s) => s.settings.language);

  const setContextPreset = useAppStore((s) => s.setContextPreset);
  const setAutoCompact = useAppStore((s) => s.setAutoCompact);
  const compactActiveChat = useAppStore((s) => s.compactActiveChat);
  const restartModel = useAppStore((s) => s.restartModel);
  const openSettings = useAppStore((s) => s.openSettings);
  const convId = useAppStore((s) => s.activeConversation.id);
  const noteSelection = useAppStore((s) => s.noteSelection);

  const [contextPopoverOpen, setContextPopoverOpen] = useState(false);

  const activeNotes =
    noteSelection && noteSelection.chat === convId && noteSelection.workspace === workspacePath && !noteSelection.error
      ? noteSelection
      : undefined;

  const baseBreakdown = useMemo(
    () =>
      computeContextBreakdown({
        messages,
        workspacePath,
        mode,
        skills, route,
        smartContext,
        smallModel,
        task,
        mcpSection: mcpPromptSection,
        mcpTools,
        webSearchEnabled,
        autoLearnEnabled,
        projectFacts: !!activeNotes,
        projectNotesTokens: activeNotes?.tokens ?? 0,
        maxContext,
        autoCompactEnabled,
        autoCompactPercent,
        memoryTokens: memoryBundle?.totalTokens ?? 0,
        memoryFiles: (memoryBundle?.files ?? []).map((f) => ({
          id: f.id,
          label: f.label,
          path: f.path,
          tokens: f.tokens,
        })),
      }),
    [
      messages,
      workspacePath,
      mode,
      skills, route,
      smartContext,
      smallModel,
      task,
      mcpPromptSection,
      mcpTools,
      webSearchEnabled,
      autoLearnEnabled,
      activeNotes,
      maxContext,
      autoCompactEnabled,
      autoCompactPercent,
      memoryBundle,
    ],
  );

  const breakdown = liveBreakdown(baseBreakdown, lastContextTokens);
  const ctxPctExact = breakdown.usedPct;
  const ctxPctInt = Math.round(ctxPctExact);
  const ctxSeverity =
    autoCompactEnabled && ctxPctExact >= autoCompactPercent
      ? "hot"
      : ctxPctExact >= Math.max(55, autoCompactPercent - 15)
        ? "warn"
        : "normal";
  const ringRadius = 8.5;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const ringOffset = ringCircumference * (1 - ctxPctExact / 100);

  return (
    <div className="ctx-anchor">
      <button
        type="button"
        className={`ctx-trigger-btn sev-${ctxSeverity} ${contextPopoverOpen ? "open" : ""}`}
        title={`${t("context.title")}: ${breakdown.usedTokens.toLocaleString()} / ${maxContext.toLocaleString()} (${ctxPctInt}%)`}
        onClick={() => setContextPopoverOpen((v) => !v)}
      >
        <svg className="ctx-ring" width="22" height="22" viewBox="0 0 22 22" aria-hidden="true">
          <circle className="ctx-ring-track" cx="11" cy="11" r={ringRadius} />
          <circle
            className={`ctx-ring-fill sev-${ctxSeverity}`}
            cx="11"
            cy="11"
            r={ringRadius}
            strokeDasharray={ringCircumference}
            strokeDashoffset={ringOffset}
          />
        </svg>
        <span className="ctx-trigger-pct">{ctxPctInt}%</span>
      </button>

      {contextPopoverOpen && (
        <ContextPopover
          breakdown={breakdown}
          canCompact={!isRunning && modelReady && findSafeCompactionSplit(messages, (smallModel || maxContext <= 8192) && messages.length <= 6 ? 2 : 4) >= 0}
          isRunning={isRunning}
          pendingRestartForContext={pendingRestartForContext}
          modelReady={modelReady}
          lastCompactedAt={lastCompactedAt}
          language={language}
          onChangeMaxContext={(val) => void setContextPreset(val)}
          onChangeAutoCompact={(enabled, pct) => void setAutoCompact(enabled, pct)}
          onCompactNow={() => {
            setContextPopoverOpen(false);
            void compactActiveChat();
          }}
          onRestartModel={() => void restartModel()}
          onOpenMemory={() => {
            setContextPopoverOpen(false);
            openSettings("memory");
          }}
          onClose={() => setContextPopoverOpen(false)}
        />
      )}
    </div>
  );
};

const QuestionCard: React.FC<{
  questions: QuestionItem[];
  onSubmit: (answer: string) => void;
}> = ({ questions, onSubmit }) => {
  const { t } = useTranslation();
  const [answers, setAnswers] = useState<Record<number, string[]>>({});
  const [otherText, setOtherText] = useState<Record<number, string>>({});

  const toggle = (qIdx: number, opt: string, multi: boolean) => {
    setAnswers((prev) => {
      const cur = prev[qIdx] ?? [];
      if (!multi) return { ...prev, [qIdx]: [opt] };
      return {
        ...prev,
        [qIdx]: cur.includes(opt) ? cur.filter((x) => x !== opt) : [...cur, opt],
      };
    });
  };

  const handleSubmit = () => {
    const lines = questions.map((q, idx) => {
      const chosen = [...(answers[idx] ?? [])];
      const extra = (otherText[idx] ?? "").trim();
      if (extra) chosen.push(extra);
      return `Q${idx + 1} (${q.question}): ${chosen.join(", ") || "(no answer)"}`;
    });
    onSubmit(lines.join("\n"));
  };

  return (
    <div className="interactive-card question-card">
      <div className="card-title">{t("chat.questionTitle")}</div>
      {questions.map((q, idx) => {
        const selected = answers[idx] ?? [];
        const multi = Boolean(q.is_multi_select);
        return (
          <div key={idx} className="question-block">
            <div className="question-text">{q.question}</div>
            <div className="question-options">
              {q.options.map((opt) => (
                <label key={opt} className="option-row">
                  <input
                    type={multi ? "checkbox" : "radio"}
                    name={`q_${idx}`}
                    checked={selected.includes(opt)}
                    onChange={() => toggle(idx, opt, multi)}
                  />
                  <span>{opt}</span>
                </label>
              ))}
            </div>
            <input
              className="text-input"
              placeholder={t("chat.otherOption")}
              value={otherText[idx] ?? ""}
              onChange={(e) => setOtherText((prev) => ({ ...prev, [idx]: e.target.value }))}
            />
          </div>
        );
      })}
      <button className="btn btn-primary btn-sm" onClick={handleSubmit}>
        {t("chat.submitAnswer")}
      </button>
    </div>
  );
};

interface ChatDraft {
  input: string;
  attachments: ChatAttachment[];
}

const EMPTY_DRAFT: ChatDraft = { input: "", attachments: [] };

export function TaskTimer() {
  const start = useAppStore(s => s.taskStartedAt);
  const ru = useAppStore(s => s.settings.language === "ru");
  const [, tick] = useState(0);
  useEffect(() => {
    if (start === undefined) return;
    const interval = window.setInterval(() => tick(n => n+1), 1000);
    return () => window.clearInterval(interval);
  }, [start]);
  if (start === undefined) return null;
  return <TaskDuration ms={performance.now() - start} ru={ru} live/>;
}

function TaskDuration({ms,ru,live=false}:{ms:number;ru:boolean;live?:boolean}) {
  return <div className="task-elapsed" role={live ? "timer" : undefined} aria-live="off">
    <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
      <circle cx="10" cy="10" r="8"/><path d="M10 5v5l3 2"/>
    </svg>
    {ru ? "Время задачи" : "Task time"} <time>{duration(ms)}</time>
  </div>;
}

export const ChatPanel: React.FC = () => {
  const { t } = useTranslation();
  const bridge = useAppStore((s) => s.bridge);

  const activeConversation = useAppStore((s) => s.activeConversation);
  const isRunning = useAppStore((s) => s.isRunning);
  const pendingApproval = useAppStore((s) => s.pendingApproval);
  const pendingQuestion = useAppStore((s) => s.pendingQuestion);

  const modelStatus = useAppStore((s) => s.modelStatus);
  const showSpeedInHeader = useAppStore((s) => s.settings.ui.showSpeedInHeader);
  const phase = useAppStore(s=>s.phase);
  const reviewing = useAppStore((s) => s.reviewing);
  const isCompacting = useAppStore((s) => s.isCompacting);
  const maxContext = useAppStore((s) => s.settings.model.maxContext);
  const thinkingEffort = useAppStore((s) => s.settings.model.thinkingEffort);
  const executionPolicy = useAppStore((s) => s.settings.executionPolicy);
  const pendingRestartForContext = useAppStore((s) => s.pendingRestartForContext);

  const sendMessage = useAppStore((s) => s.sendMessage);
  const proceedPlan = useAppStore((s) => s.proceedPlan);
  const stopAgent = useAppStore((s) => s.stopAgent);
  const resolveApproval = useAppStore((s) => s.resolveApproval);
  const resolveQuestion = useAppStore((s) => s.resolveQuestion);
  const setThinkingEffort = useAppStore((s) => s.setThinkingEffort);
  const setExecutionPolicy = useAppStore((s) => s.setExecutionPolicy);
  const restartModel = useAppStore((s) => s.restartModel);

  const draftKey = JSON.stringify([activeConversation.id, activeConversation.workspacePath]);
  const [drafts, setDrafts] = useState<Record<string, ChatDraft>>({});
  const { input, attachments } = drafts[draftKey] ?? EMPTY_DRAFT;
  // Async readers retain the key of the chat where the attachment was selected.
  const updateDraft = useCallback((update: (draft: ChatDraft) => ChatDraft) => {
    setDrafts((all) => {
      const next = update(all[draftKey] ?? EMPTY_DRAFT);
      if (!next.input && next.attachments.length === 0) {
        if (!(draftKey in all)) return all;
        const copy = { ...all };
        delete copy[draftKey];
        return copy;
      }
      return { ...all, [draftKey]: next };
    });
  }, [draftKey]);
  const setAttachments = useCallback((change: (items: ChatAttachment[]) => ChatAttachment[]) => {
    updateDraft((draft) => ({ ...draft, attachments: change(draft.attachments) }));
  }, [updateDraft]);
  const [isDragging, setIsDragging] = useState(false);
  const [showScrollBottom, setShowScrollBottom] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const isPinnedRef = useRef(true);

  const scrollIfPinned = useCallback(() => {
    const el = scrollRef.current;
    if (el && isPinnedRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, []);

  const jumpToBottom = useCallback(() => {
    const el = scrollRef.current;
    isPinnedRef.current = true;
    setShowScrollBottom(false);
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, []);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const pinned = distance <= 64;
    isPinnedRef.current = pinned;
    const shouldShow = !pinned && el.scrollHeight > el.clientHeight + 80;
    setShowScrollBottom((prev) => (prev === shouldShow ? prev : shouldShow));
  }, []);

  const handleWheel = useCallback((e: React.WheelEvent<HTMLDivElement>) => {
    if (e.deltaY < 0) {
      isPinnedRef.current = false;
    }
  }, []);

  // Re-pin and scroll to bottom when switching conversations
  useEffect(() => {
    isPinnedRef.current = true;
    setShowScrollBottom(false);
    const raf = requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
    return () => cancelAnimationFrame(raf);
  }, [activeConversation.id]);

  // Sticky auto-scroll when new items arrive (only if user stayed at bottom)
  useEffect(() => {
    scrollIfPinned();
  }, [
    activeConversation.uiItems.length,
    pendingApproval,
    pendingQuestion,
    isCompacting,
    scrollIfPinned,
  ]);

  const attachLocalPaths = useCallback(
    async (paths: string[]) => {
      const added: ChatAttachment[] = [];
      for (const filePath of paths) {
        try {
          const stat = await bridge.fsStat(filePath);
          if (!stat.exists || stat.is_dir) continue;
          const name = basenameOfPath(filePath);
          const isImage = isImageFileName(name);
          const mimeType = guessMimeType(name);
          let dataUrl: string | undefined;
          if (isImage && stat.size <= 10 * 1024 * 1024) {
            try {
              const b64 = await bridge.fsReadBinaryBase64(filePath, 10 * 1024 * 1024);
              dataUrl = `data:${mimeType};base64,${b64}`;
            } catch {
              // ignore preview failure
            }
          }
          added.push({
            id: `att_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
            name,
            path: filePath,
            mimeType,
            isImage,
            size: stat.size,
            dataUrl,
          });
        } catch {
          // ignore unreadable path
        }
      }
      if (added.length > 0) {
        setAttachments((prev) => [...prev, ...added]);
      }
    },
    [bridge, setAttachments],
  );

  // Native Tauri OS Drag & Drop listener
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    try {
      const webview = getCurrentWebview();
      void webview
        .onDragDropEvent((event) => {
          if (disposed) return;
          if (event.payload.type === "over" || event.payload.type === "enter") {
            setIsDragging(true);
          } else if (event.payload.type === "leave") {
            setIsDragging(false);
          } else if (event.payload.type === "drop") {
            setIsDragging(false);
            if (Array.isArray(event.payload.paths) && event.payload.paths.length > 0) {
              void attachLocalPaths(event.payload.paths);
            }
          }
        })
        .then((fn) => {
          if (disposed) fn();
          else unlisten = fn;
        })
        .catch(() => {});
    } catch {
      // Non-Tauri environment
    }
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [attachLocalPaths]);

  const handlePickFiles = async () => {
    try {
      const selected = await open({
        multiple: true,
        directory: false,
      });
      if (Array.isArray(selected)) {
        await attachLocalPaths(selected);
      } else if (typeof selected === "string" && selected) {
        await attachLocalPaths([selected]);
      }
    } catch (err) {
      console.error("Failed to pick files:", err);
    }
  };

  const attachBrowserFiles = (fileList: FileList | File[]) => {
    const arr = Array.from(fileList);
    for (const file of arr) {
      const isImage = file.type.startsWith("image/") || isImageFileName(file.name);
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = typeof reader.result === "string" ? reader.result : undefined;
        setAttachments((prev) => [
          ...prev,
          {
            id: `att_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
            name: file.name || (isImage ? `screenshot_${Date.now()}.png` : "file"),
            path: "",
            mimeType: file.type || guessMimeType(file.name || "image.png"),
            isImage,
            size: file.size,
            dataUrl,
          },
        ]);
      };
      reader.readAsDataURL(file);
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === "file") {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      attachBrowserFiles(files);
    }
  };

  const [statsKey,setStatsKey]=useState(0);
  const [hiddenHint, setHiddenHint] = useState("");
  const hint = hiddenHint !== draftKey + input && /^\/[a-z]*$/i.test(input)
    && "/stats".startsWith(input.toLowerCase()) && input !== "/stats";
  const completeCommand = () => {
    updateDraft(d => ({ ...d, input: "/stats" }));
    textareaRef.current?.focus();
  };
  useEffect(()=>setStatsKey(0),[activeConversation.id]);
  const handleSend = useCallback(() => {
    if(input.trim()==="/stats"){
      setStatsKey(n=>n+1);
      updateDraft(d=>({...d,input:""}));
      return;
    }
    if ((!input.trim() && attachments.length === 0) || isRunning) return;
    isPinnedRef.current = true;
    setShowScrollBottom(false);
    setStatsKey(0);
    void sendMessage(input, attachments, {
      onAccepted: () => {
        updateDraft((draft) => ({
          input: draft.input === input ? "" : draft.input,
          attachments: draft.attachments.filter((att) => !attachments.includes(att)),
        }));
      },
    });
    requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
  }, [input, attachments, isRunning, sendMessage, updateDraft]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    if (input) el.style.height = `${Math.min(180, el.scrollHeight)}px`;
  }, [draftKey, input]);

  const handleContinue = useCallback(() => {
    if (isRunning) return;
    isPinnedRef.current = true;
    setShowScrollBottom(false);
    void sendMessage(t("chat.continuePrompt"), [], { continuation: true });
    requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
  }, [isRunning, sendMessage, t]);

  const handleProceedPlan = useCallback(
    (planId: string) => {
      void proceedPlan(planId);
    },
    [proceedPlan],
  );

  const timerRu = useAppStore(s=>s.settings.language==="ru");
  const timeline = useMemo(() => groupTimeline(activeConversation.uiItems), [activeConversation.uiItems]);
  const isEmpty = activeConversation.uiItems.length === 0 && !statsKey;
  const recovery = !isRunning && activeConversation.recovery;

  return (
    <main
      className={`chat-panel ${isDragging ? "dragging" : ""}`}
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={() => setIsDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragging(false);
        if (e.dataTransfer?.files?.length) {
          attachBrowserFiles(e.dataTransfer.files);
        }
      }}
    >
      <StepsBar steps={activeConversation.steps} />

      <div
        className="chat-messages"
        ref={scrollRef}
        onScroll={handleScroll}
        onWheel={handleWheel}
      >
        <div className={`chat-column ${isEmpty ? "is-empty" : ""}`}>
          {isEmpty && (
            <div className="chat-empty">
              <img src={gleipnirIcon} alt="Gleipnir" className="empty-logo" />
              <h2>{t("chat.emptyTitle")}</h2>
              <p>{t("chat.emptyHint")}</p>
            </div>
          )}

          {timeline.map((item) => item.kind === "activity" ? (
            <ActivityRow key={item.id} group={item} onReview={openChanges} renderCard={actionCard} />
          ) : item.kind === "duration" ? (
            <TaskDuration key={item.id} ms={item.durationMs} ru={timerRu}/>
          ) : item.kind === "edits" ? (
            <EditSummary key={item.id} changes={item.changes} />
          ) : (
            <TimelineItemRow
              key={item.id}
              item={item}
              showSpeedInHeader={showSpeedInHeader}
              isRunning={isRunning}
              onProceedPlan={handleProceedPlan}
              onContinue={handleContinue}
            />
          ))}

          <StreamingBubble onGrow={scrollIfPinned} />
          {isRunning && <TaskTimer />}
          {statsKey>0 && <UsageCard key={statsKey} close={()=>setStatsKey(0)}/>}
          {phase && (
            <div role="status" className="compacting-banner">
              <span className="spin-glyph">⟳</span> {t(`quality.${phase}`)}
            </div>
          )}
          {reviewing && (
            <div role="status" className="compacting-banner">
              <span className="spin-glyph">⟳</span> {t("review.running")}
            </div>
          )}
          {isCompacting && (
            <div className="compacting-banner">
              <span className="spin-glyph">⟳</span>
              <span>
                {t(
                  isCompacting.reason === "manual"
                    ? "chat.compactingManual"
                    : "chat.compactingAuto",
                  { before: isCompacting.beforeTokens.toLocaleString() },
                )}
              </span>
            </div>
          )}


          {pendingApproval && (
            <div className="interactive-card approval-card">
              <div className="card-title">
                {t("chat.approvalTitle")}: {pendingApproval.request.title}
              </div>
              <pre className="code-pre">{pendingApproval.request.detail}</pre>
              <div className="approval-actions">
                <button className="btn btn-primary btn-sm" onClick={() => resolveApproval("allow")}>
                  {t("chat.allow")}
                </button>
                {pendingApproval.request.kind!=="mcp" && pendingApproval.request.kind!=="patch" && pendingApproval.request.kind!=="memory" && <button
                  className="btn btn-secondary btn-sm"
                  onClick={() => resolveApproval("allow-always")}
                >
                  {t("chat.allowAlways")}
                </button>}
                <button className="btn btn-danger btn-sm" onClick={() => resolveApproval("deny")}>
                  {t("chat.deny")}
                </button>
              </div>
            </div>
          )}

          {pendingQuestion && (
            <QuestionCard questions={pendingQuestion.questions} onSubmit={resolveQuestion} />
          )}
        </div>
      </div>

      {showScrollBottom && (
        <button
          type="button"
          className="scroll-bottom-btn"
          title={t("chat.scrollToBottom")}
          aria-label={t("chat.scrollToBottom")}
          onClick={() => jumpToBottom()}
        >
          ↓
        </button>
      )}

      {isDragging && (
        <div className="drop-overlay">
          <div className="drop-overlay-box">{t("chat.dropHint")}</div>
        </div>
      )}

      <div className="composer-wrap">
        {recovery && (
          <section className="notice-bar recovery-banner" role="status">
            <div>
              <strong>{t("chat.recovered")}</strong>
              <div>{recovery.pendingTool
                ? t("chat.unknownOutcome", { name: recovery.pendingTool })
                : t("chat.recoveryHint")}</div>
            </div>
            <div className="recovery-actions">
              {recovery.checkpointId && (
                <button className="btn btn-secondary btn-xs"
                  onClick={() => useAppStore.getState().showCheckpoint(recovery.checkpointId!)}>
                  {t("changes.review")}
                </button>
              )}
              <button className="btn btn-secondary btn-xs"
                onClick={() => void useAppStore.getState().dismissRecovery()}>
                {t("chat.dismissRecovery")}
              </button>
              <button className="btn btn-primary btn-xs"
                onClick={() => void sendMessage(t("chat.resumePrompt"), [], { resume: true })}>
                {t("chat.resume")}
              </button>
            </div>
          </section>
        )}
        <div className="composer-outer">
          <div className="composer-card">
            {attachments.length > 0 && (
              <div className="att-preview-strip">
                {attachments.map((att) => (
                  <div key={att.id} className="att-preview-item" title={att.path || att.name}>
                    {att.isImage && att.dataUrl ? (
                      <img src={att.dataUrl} alt={att.name} className="att-thumb" />
                    ) : (
                      <span className="att-file-label">📎 {att.name}</span>
                    )}
                    <button
                      className="att-remove-btn"
                      onClick={() => setAttachments((prev) => prev.filter((x) => x.id !== att.id))}
                      title={t("app.delete")}
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            )}

            {hint && <button type="button" className="slash-hint" id="command-hint"
              onMouseDown={e => e.preventDefault()} onClick={completeCommand}>
              <strong>/stats</strong><span>{t("chat.statsHint")}</span><kbd>Tab</kbd>
            </button>}
            <textarea
              aria-describedby={hint ? "command-hint" : undefined}
              ref={textareaRef}
              className="composer-input"
              rows={2}
              value={input}
              placeholder={t("chat.placeholder")}
              onChange={(e) => {
                const value = e.target.value;
                setHiddenHint("");
                updateDraft((draft) => ({ ...draft, input: value }));
              }}
              onPaste={handlePaste}
              onKeyDown={(e) => {
                if (hint && !e.nativeEvent.isComposing && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
                  if (e.key === "Tab") {
                    e.preventDefault();
                    completeCommand();
                    return;
                  }
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setHiddenHint(draftKey + input);
                    return;
                  }
                }
                if (
                  e.key === "Enter" &&
                  !e.shiftKey &&
                  !e.altKey &&
                  !e.nativeEvent.isComposing
                ) {
                  e.preventDefault();
                  handleSend();
                }
              }}
            />

            <div className="composer-toolbar">
              <div className="composer-toolbar-left">
                <button
                  className="icon-btn composer-plus"
                  title={t("chat.attach")}
                  disabled={isRunning}
                  onClick={() => void handlePickFiles()}
                >
                  +
                </button>

                {pendingRestartForContext && modelStatus.state === "ready" && (
                  <button
                    className="restart-chip"
                    disabled={isRunning}
                    onClick={() => void restartModel()}
                  >
                    ↻ {t("chat.restartForContext", { ctx: formatContextLabel(maxContext) })}
                  </button>
                )}

                <LiveSpeedBadge />
              </div>

              <div className="composer-toolbar-right">
                <PolicySelector
                  value={executionPolicy}
                  disabled={isRunning}
                  onChange={(p) => void setExecutionPolicy(p)}
                />

                <EffortSelector
                  value={thinkingEffort}
                  disabled={isRunning}
                  onChange={(eff) => void setThinkingEffort(eff)}
                />

                {isRunning && (
                  <button className="send-circle stop" title={t("chat.stop")} onClick={() => stopAgent()}>
                    <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden="true">
                      <rect x="1.5" y="1.5" width="9" height="9" rx="1.8" fill="currentColor" />
                    </svg>
                  </button>
                )}
                {(!isRunning || input.trim()==="/stats") && (
                  <button
                    className="send-circle"
                    title={t("chat.send")}
                    disabled={!input.trim() && attachments.length === 0}
                    onClick={handleSend}
                  >
                    <svg
                      width="15"
                      height="15"
                      viewBox="0 0 16 16"
                      fill="none"
                      aria-hidden="true"
                    >
                      <path
                        d="M3.25 8H12.75M12.75 8L8.75 4M12.75 8L8.75 12"
                        stroke="currentColor"
                        strokeWidth="1.9"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </button>
                )}
              </div>
            </div>
          </div>

          <ContextControl />
        </div>
      </div>
    </main>
  );
};
