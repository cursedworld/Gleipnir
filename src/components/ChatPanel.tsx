import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { UiTimelineItem } from "../core/conversations";
import type { QuestionItem, StepItem } from "../core/tools/types";
import { useAppStore } from "../store/appStore";
import { MarkdownView } from "./MarkdownView";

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
  const [open, setOpen] = useState(true);
  if (steps.length === 0) return null;
  const doneCount = steps.filter((s) => s.status === "done").length;

  return (
    <div className="steps-bar">
      <button className="steps-header" onClick={() => setOpen((v) => !v)}>
        <span>
          {t("chat.stepsTitle")} ({doneCount}/{steps.length})
        </span>
        <span>{open ? "▾" : "▸"}</span>
      </button>
      {open && (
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
  const activeConversation = useAppStore((s) => s.activeConversation);
  const streamingText = useAppStore((s) => s.streamingText);
  const isRunning = useAppStore((s) => s.isRunning);
  const pendingApproval = useAppStore((s) => s.pendingApproval);
  const pendingQuestion = useAppStore((s) => s.pendingQuestion);
  const lastTps = useAppStore((s) => s.lastTps);
  const lastContextTokens = useAppStore((s) => s.lastContextTokens);
  const maxContext = useAppStore((s) => s.settings.model.maxContext);
  const setMode = useAppStore((s) => s.setMode);
  const sendMessage = useAppStore((s) => s.sendMessage);
  const proceedPlan = useAppStore((s) => s.proceedPlan);
  const stopAgent = useAppStore((s) => s.stopAgent);
  const resolveApproval = useAppStore((s) => s.resolveApproval);
  const resolveQuestion = useAppStore((s) => s.resolveQuestion);

  const [input, setInput] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [activeConversation.uiItems.length, streamingText, pendingApproval, pendingQuestion]);

  const handleSend = () => {
    if (!input.trim() || isRunning) return;
    const text = input;
    setInput("");
    void sendMessage(text);
  };

  const ctxPct = Math.min(100, Math.round((lastContextTokens / Math.max(1, maxContext)) * 100));

  return (
    <main className="chat-panel">
      <StepsBar steps={activeConversation.steps} />

      <div className="chat-messages" ref={scrollRef}>
        {activeConversation.uiItems.length === 0 && !streamingText && (
          <div className="chat-empty">
            <h2>{t("chat.emptyTitle")}</h2>
            <p>{t("chat.emptyHint")}</p>
          </div>
        )}

        {activeConversation.uiItems.map((item) => {
          if (item.kind === "user") {
            return (
              <div key={item.id} className="msg msg-user">
                <div className="msg-bubble">{item.content}</div>
              </div>
            );
          }
          if (item.kind === "assistant") {
            return (
              <div key={item.id} className="msg msg-assistant">
                <MarkdownView content={item.content} />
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

        {streamingText && (
          <div className="msg msg-assistant streaming">
            <MarkdownView content={streamingText} enableMermaid={false} />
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

      <div className="composer">
        <div className="composer-meta">
          <div className="mode-toggle">
            <button
              className={`mode-btn ${activeConversation.mode === "plan" ? "active" : ""}`}
              disabled={isRunning}
              onClick={() => setMode("plan")}
            >
              {t("chat.modePlan")}
            </button>
            <button
              className={`mode-btn ${activeConversation.mode === "execute" ? "active" : ""}`}
              disabled={isRunning}
              onClick={() => setMode("execute")}
            >
              {t("chat.modeExecute")}
            </button>
          </div>

          <div className="metrics-strip">
            <div className="ctx-meter" title={`${lastContextTokens} / ${maxContext} tokens`}>
              <span>
                {t("chat.context")}: {ctxPct}%
              </span>
              <div className="ctx-bar">
                <div className="ctx-fill" style={{ width: `${ctxPct}%` }} />
              </div>
            </div>
            {lastTps > 0 && <span className="tps-badge">{lastTps} tok/s</span>}
          </div>
        </div>

        <div className="composer-row">
          <textarea
            className="composer-input"
            rows={3}
            value={input}
            placeholder={t("chat.placeholder")}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                e.preventDefault();
                handleSend();
              }
            }}
          />
          {isRunning ? (
            <button className="btn btn-danger composer-send" onClick={stopAgent}>
              ■ {t("chat.stop")}
            </button>
          ) : (
            <button
              className="btn btn-primary composer-send"
              disabled={!input.trim()}
              onClick={handleSend}
            >
              {t("chat.send")}
            </button>
          )}
        </div>
      </div>
    </main>
  );
};
