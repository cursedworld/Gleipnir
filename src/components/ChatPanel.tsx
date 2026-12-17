import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { useTranslation } from "react-i18next";
import gleipnirIcon from "../assets/gleipnir-icon.png";
import { computeContextBreakdown } from "../core/contextBreakdown";
import type { ChatAttachment, UiTimelineItem } from "../core/conversations";
import { basenameOfPath, type ThinkingEffort } from "../core/settings";
import type { QuestionItem, StepItem } from "../core/tools/types";
import { useAppStore, type RightTab } from "../store/appStore";
import { ContextPopover } from "./ContextPopover";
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
  return `${Math.round(tokens / 1024)}K`;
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

const StepsBar: React.FC<{ steps: StepItem[] }> = ({ steps }) => {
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
};

const ToolCard: React.FC<{ item: Extract<UiTimelineItem, { kind: "tool" }> }> = ({ item }) => {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);

  return (
    <div className={`tool-card ${item.isError ? "tool-error" : ""}`}>
      <button className="tool-card-header" onClick={() => setExpanded((v) => !v)}>
        <span className="tool-badge">{item.name}</span>
        <span className="tool-summary">{shortArgsSummary(item.argumentsRaw)}</span>
        <span className={`tool-status ${item.done ? (item.isError ? "err" : "ok") : "run"}`}>
          {item.done
            ? item.isError
              ? t("chat.toolError")
              : t("chat.toolDone")
            : t("chat.toolRunning")}
        </span>
        <span className="caret">{expanded ? "▾" : "▸"}</span>
      </button>
      {expanded && (
        <div className="tool-card-body">
          <div className="tool-sublabel">Args</div>
          <pre className="code-pre">{item.argumentsRaw}</pre>
          {item.output !== undefined && (
            <>
              <div className="tool-sublabel">Output</div>
              <pre className="code-pre">{item.output.slice(0, 4000)}</pre>
            </>
          )}
        </div>
      )}
    </div>
  );
};

const SubagentCard: React.FC<{ item: Extract<UiTimelineItem, { kind: "subagent" }> }> = ({
  item,
}) => {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="subagent-card">
      <button className="tool-card-header" onClick={() => setExpanded((v) => !v)}>
        <span className="tool-badge subagent-badge">
          {t("chat.subagent")}: {item.role} ({item.typeName})
        </span>
        <span className="tool-summary">{item.prompt.slice(0, 80)}</span>
        <span className={`tool-status ${item.done ? "ok" : "run"}`}>
          {item.done ? t("chat.toolDone") : t("chat.toolRunning")}
        </span>
        <span className="caret">{expanded ? "▾" : "▸"}</span>
      </button>
      {expanded && (
        <div className="tool-card-body">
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

export const ChatPanel: React.FC = () => {
  const { t } = useTranslation();
  const bridge = useAppStore((s) => s.bridge);
  const leftSidebarOpen = useAppStore((s) => s.leftSidebarOpen);
  const rightPanelOpen = useAppStore((s) => s.rightPanelOpen);
  const rightTab = useAppStore((s) => s.rightTab);
  const toggleLeftSidebar = useAppStore((s) => s.toggleLeftSidebar);
  const openRightTab = useAppStore((s) => s.openRightTab);

  const activeConversation = useAppStore((s) => s.activeConversation);
  const streamingText = useAppStore((s) => s.streamingText);
  const isRunning = useAppStore((s) => s.isRunning);
  const pendingApproval = useAppStore((s) => s.pendingApproval);
  const pendingQuestion = useAppStore((s) => s.pendingQuestion);

  const modelStatus = useAppStore((s) => s.modelStatus);
  const models = useAppStore((s) => s.settings.models);
  const activeModelId = useAppStore((s) => s.settings.activeModelId);
  const strataMetrics = useAppStore((s) => s.strataMetrics);
  const showSpeedInHeader = useAppStore((s) => s.settings.ui.showSpeedInHeader);
  const showGpuInHeader = useAppStore((s) => s.settings.ui.showGpuInHeader);
  const lastTps = useAppStore((s) => s.lastTps);
  const liveTps = useAppStore((s) => s.liveTps);
  const liveGeneratedTokens = useAppStore((s) => s.liveGeneratedTokens);
  const isCompacting = useAppStore((s) => s.isCompacting);
  const maxContext = useAppStore((s) => s.settings.model.maxContext);
  const autoCompactEnabled = useAppStore((s) => s.settings.model.autoCompactEnabled);
  const autoCompactPercent = useAppStore((s) => s.settings.model.autoCompactPercent);
  const thinkingEffort = useAppStore((s) => s.settings.model.thinkingEffort);
  const executionPolicy = useAppStore((s) => s.settings.executionPolicy);
  const webSearchEnabled = useAppStore((s) => s.settings.webSearchEnabled);
  const skills = useAppStore((s) => s.skills);
  const mcpTools = useAppStore((s) => s.mcpTools);
  const mcpPromptSection = useAppStore((s) => s.mcpPromptSection);
  const pendingRestartForContext = useAppStore((s) => s.pendingRestartForContext);
  const language = useAppStore((s) => s.settings.language);
  const setLanguage = useAppStore((s) => s.setLanguage);

  const sendMessage = useAppStore((s) => s.sendMessage);
  const proceedPlan = useAppStore((s) => s.proceedPlan);
  const compactActiveChat = useAppStore((s) => s.compactActiveChat);
  const stopAgent = useAppStore((s) => s.stopAgent);
  const resolveApproval = useAppStore((s) => s.resolveApproval);
  const resolveQuestion = useAppStore((s) => s.resolveQuestion);
  const setContextPreset = useAppStore((s) => s.setContextPreset);
  const setThinkingEffort = useAppStore((s) => s.setThinkingEffort);
  const setAutoCompact = useAppStore((s) => s.setAutoCompact);
  const setExecutionPolicy = useAppStore((s) => s.setExecutionPolicy);
  const restartModel = useAppStore((s) => s.restartModel);

  const [input, setInput] = useState("");
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [contextPopoverOpen, setContextPopoverOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [activeConversation.uiItems.length, streamingText, pendingApproval, pendingQuestion]);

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
    [bridge],
  );

  // Native Tauri OS Drag & Drop listener
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    try {
      const webview = getCurrentWebview();
      void webview
        .onDragDropEvent((event) => {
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
          unlisten = fn;
        })
        .catch(() => {});
    } catch {
      // Non-Tauri environment
    }
    return () => {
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

  const handleSend = () => {
    if ((!input.trim() && attachments.length === 0) || isRunning) return;
    const text = input;
    const toSend = attachments;
    setInput("");
    setAttachments([]);
    void sendMessage(text, toSend);
  };

  const breakdown = useMemo(
    () =>
      computeContextBreakdown({
        messages: activeConversation.messages,
        workspacePath: activeConversation.workspacePath,
        mode: activeConversation.mode,
        skills,
        mcpSection: mcpPromptSection,
        mcpTools,
        webSearchEnabled,
        maxContext,
        autoCompactEnabled,
        autoCompactPercent,
        liveGeneratedTokens: isRunning ? liveGeneratedTokens : 0,
      }),
    [
      activeConversation.messages,
      activeConversation.workspacePath,
      activeConversation.mode,
      skills,
      mcpPromptSection,
      mcpTools,
      webSearchEnabled,
      maxContext,
      autoCompactEnabled,
      autoCompactPercent,
      isRunning,
      liveGeneratedTokens,
    ],
  );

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
  const displayedTps = isRunning && liveTps > 0 ? liveTps : lastTps;
  const projectName = basenameOfPath(activeConversation.workspacePath || "Gleipnir");
  const activeModelProfile = models.find((m) => m.id === activeModelId) ?? models[0];

  const panelButtons: Array<{ id: RightTab; icon: string; title: string }> = [
    { id: "files", icon: "▤", title: t("tabs.files") },
    { id: "artifacts", icon: "◈", title: t("tabs.artifacts") },
    { id: "model", icon: "◉", title: t("tabs.model") },
    { id: "tasks", icon: "⌘", title: t("tabs.tasks") },
  ];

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
      <header className="chat-topbar">
        <div className="topbar-left">
          {!leftSidebarOpen && (
            <>
              <img src={gleipnirIcon} alt="Gleipnir" className="brand-logo" />
              <button
                className="icon-btn"
                title={t("app.toggleSidebar")}
                onClick={toggleLeftSidebar}
              >
                ◧
              </button>
            </>
          )}
          <div className="breadcrumb">
            <span className="breadcrumb-project">{projectName}</span>
            <span className="breadcrumb-sep">/</span>
            <span className="breadcrumb-title">{activeConversation.title}</span>
          </div>
        </div>

        <div className="topbar-right">
          {showSpeedInHeader && displayedTps > 0 && (
            <span
              className={`speed-pill ${isRunning && liveTps > 0 ? "live" : ""}`}
              title={t("model.speed")}
            >
              ⚡ {displayedTps} tok/s
              {isRunning && liveGeneratedTokens > 0 ? ` · ${liveGeneratedTokens} tok` : ""}
            </span>
          )}

          {showGpuInHeader &&
            modelStatus.state === "ready" &&
            strataMetrics &&
            strataMetrics.hardware.gpuMemUsedBytes !== null && (
              <button
                className="gpu-pill"
                onClick={() => openRightTab("model")}
                title={strataMetrics.hardware.gpuName ?? t("tabs.model")}
              >
                <span>
                  VRAM {(strataMetrics.hardware.gpuMemUsedBytes / 1024 ** 3).toFixed(1)}
                  {strataMetrics.hardware.gpuMemTotalBytes
                    ? `/${Math.round(strataMetrics.hardware.gpuMemTotalBytes / 1024 ** 3)}G`
                    : "G"}
                </span>
                {strataMetrics.hardware.gpuTemp !== null && (
                  <span>· {Math.round(strataMetrics.hardware.gpuTemp)}°C</span>
                )}
              </button>
            )}

          <button
            className="model-pill"
            onClick={() => openRightTab("model")}
            title={modelStatus.modelId ?? activeModelProfile?.name ?? t(`model.${modelStatus.state}`)}
          >
            <span className={`dot dot-${modelStatus.state}`} />
            {models.length > 1 && activeModelProfile && (
              <span className="model-pill-name truncate">{activeModelProfile.name}</span>
            )}
            <span>{t(`model.${modelStatus.state}`)}</span>
          </button>

          <button
            className="lang-switch"
            onClick={() => void setLanguage(language === "ru" ? "en" : "ru")}
            title="RU / EN"
          >
            {language.toUpperCase()}
          </button>

          <div className="topbar-divider" />

          {panelButtons.map((btn) => (
            <button
              key={btn.id}
              className={`icon-btn topbar-panel-btn ${
                rightPanelOpen && rightTab === btn.id ? "active" : ""
              }`}
              title={btn.title}
              onClick={() => openRightTab(btn.id)}
            >
              {btn.icon}
            </button>
          ))}
        </div>
      </header>

      <StepsBar steps={activeConversation.steps} />

      <div className="chat-messages" ref={scrollRef}>
        <div className="chat-column">
          {activeConversation.uiItems.length === 0 && !streamingText && (
            <div className="chat-empty">
              <img src={gleipnirIcon} alt="Gleipnir" className="empty-logo" />
              <h2>{t("chat.emptyTitle")}</h2>
              <p>{t("chat.emptyHint")}</p>
            </div>
          )}

          {activeConversation.uiItems.map((item) => {
            if (item.kind === "user") {
              return (
                <div key={item.id} className="msg msg-user">
                  <div className="msg-bubble">
                    {item.attachments && item.attachments.length > 0 && (
                      <div className="msg-attachments">
                        {item.attachments.map((att) =>
                          att.isImage && att.dataUrl ? (
                            <img
                              key={att.id}
                              src={att.dataUrl}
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
              );
            }
            if (item.kind === "assistant") {
              return (
                <div key={item.id} className="msg msg-assistant">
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
                      {item.metrics.ttftMs !== null && (
                        <span>· TTFT {(item.metrics.ttftMs / 1000).toFixed(2)}s</span>
                      )}
                    </div>
                  )}
                </div>
              );
            }
            if (item.kind === "tool") {
              return <ToolCard key={item.id} item={item} />;
            }
            if (item.kind === "subagent") {
              return <SubagentCard key={item.id} item={item} />;
            }
            if (item.kind === "plan") {
              return (
                <div key={item.id} className="interactive-card plan-card">
                  <div className="plan-card-header">
                    <span className="card-title">{t("chat.planReady")}</span>
                    <button
                      className="btn btn-primary btn-sm"
                      disabled={isRunning || item.approved}
                      onClick={() => void proceedPlan(item.id)}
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
              <div key={item.id} className={`notice-bar ${item.isError ? "notice-error" : ""}`}>
                {item.text}
              </div>
            );
          })}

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

          {streamingText && (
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
                <button
                  className="btn btn-secondary btn-sm"
                  onClick={() => resolveApproval("allow-always")}
                >
                  {t("chat.allowAlways")}
                </button>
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

      {isDragging && (
        <div className="drop-overlay">
          <div className="drop-overlay-box">{t("chat.dropHint")}</div>
        </div>
      )}

      <div className="composer-wrap">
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

            <textarea
              className="composer-input"
              rows={3}
              value={input}
              placeholder={t("chat.placeholder")}
              onChange={(e) => setInput(e.target.value)}
              onPaste={handlePaste}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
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

                {showSpeedInHeader && displayedTps > 0 && (
                  <span className={`tps-badge ${isRunning && liveTps > 0 ? "live" : ""}`}>
                    ⚡ {displayedTps} tok/s
                  </span>
                )}
              </div>

              <div className="composer-toolbar-right">
                <PolicySelector
                  value={executionPolicy}
                  disabled={isRunning}
                  onChange={(p) => void setExecutionPolicy(p)}
                />

                <select
                  className={`effort-select effort-${thinkingEffort}`}
                  value={thinkingEffort}
                  disabled={isRunning}
                  title={t("settings.thinkingEffort")}
                  onChange={(e) => void setThinkingEffort(e.target.value as ThinkingEffort)}
                >
                  <option value="off">{t("chat.effortOff")}</option>
                  <option value="low">{t("chat.effortLow")}</option>
                  <option value="high">{t("chat.effortHigh")}</option>
                  <option value="xhigh">{t("chat.effortMax")}</option>
                </select>

                {isRunning ? (
                  <button className="send-circle stop" title={t("chat.stop")} onClick={stopAgent}>
                    <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden="true">
                      <rect x="1.5" y="1.5" width="9" height="9" rx="1.8" fill="currentColor" />
                    </svg>
                  </button>
                ) : (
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
                canCompact={
                  !isRunning &&
                  activeConversation.messages.length >= 4 &&
                  modelStatus.state === "ready"
                }
                isRunning={isRunning}
                pendingRestartForContext={pendingRestartForContext}
                modelReady={modelStatus.state === "ready"}
                lastCompactedAt={activeConversation.lastCompactedAt}
                language={language}
                onChangeMaxContext={(val) => void setContextPreset(val)}
                onChangeAutoCompact={(enabled, pct) => void setAutoCompact(enabled, pct)}
                onCompactNow={() => {
                  setContextPopoverOpen(false);
                  void compactActiveChat();
                }}
                onRestartModel={() => void restartModel()}
                onClose={() => setContextPopoverOpen(false)}
              />
            )}
          </div>
        </div>
      </div>
    </main>
  );
};
