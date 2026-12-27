import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ContextBreakdown } from "../core/contextBreakdown";
import { useAppStore } from "../store/appStore";
import { CONTEXT_PRESETS, formatContextPreset } from "../core/settings";

const AUTO_COMPACT_OPTIONS = [50, 60, 70, 75, 80, 85, 90, 95] as const;

function fmtTok(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${m.toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (tokens >= 1000) {
    const k = tokens / 1000;
    return k >= 100 ? `${Math.round(k)}K` : `${k.toFixed(1).replace(/\.0$/, "")}K`;
  }
  return String(tokens);
}

function fmtCtx(tokens: number): string {
  return formatContextPreset(tokens);
}

function fmtPct(tokens: number, maxContext: number): string {
  const pct = (tokens / Math.max(1, maxContext)) * 100;
  return `${pct.toFixed(1)}%`;
}

function fmtTimeAgo(ts: number, lang: string): string {
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 60) return lang === "ru" ? "только что" : "just now";
  const mins = Math.floor(sec / 60);
  if (mins < 60) return lang === "ru" ? `${mins} мин назад` : `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return lang === "ru" ? `${hrs} ч назад` : `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return lang === "ru" ? `${days} дн назад` : `${days}d ago`;
}

export interface ContextPopoverProps {
  breakdown: ContextBreakdown;
  canCompact: boolean;
  isRunning: boolean;
  pendingRestartForContext: boolean;
  modelReady: boolean;
  lastCompactedAt?: number;
  language: string;
  onChangeMaxContext: (maxContext: number) => void;
  onChangeAutoCompact: (enabled: boolean, percent?: number) => void;
  onCompactNow: () => void;
  onRestartModel: () => void;
  onOpenMemory?: () => void;
  onClose: () => void;
}

export const ContextPopover: React.FC<ContextPopoverProps> = ({
  breakdown,
  canCompact,
  isRunning,
  pendingRestartForContext,
  modelReady,
  lastCompactedAt,
  language,
  onChangeMaxContext,
  onChangeAutoCompact,
  onCompactNow,
  onRestartModel,
  onOpenMemory,
  onClose,
}) => {
  const { t } = useTranslation();
  const selection = useAppStore((s) => s.activeConversation.selection);
  const rootRef = useRef<HTMLDivElement>(null);
  const [openMcp, setOpenMcp] = useState(false);
  const [openMemory, setOpenMemory] = useState(false);
  const [openSkills, setOpenSkills] = useState(false);

  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (rootRef.current?.contains(target)) return;
      if (target.closest(".ctx-trigger-btn")) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose]);

  const { maxContext } = breakdown;
  const segPct = (tokens: number) => `${Math.max(0, Math.min(100, (tokens / maxContext) * 100))}%`;

  const autoSelectVal = breakdown.autoCompactEnabled ? String(breakdown.autoCompactPercent) : "off";

  return (
    <div className="ctx-popover" ref={rootRef} role="dialog" aria-label={t("context.title")}>
      <div className="ctx-pop-header">
        <span className="ctx-pop-title">{t("context.title")}</span>
        <div className="ctx-pop-header-right">
          <select
            className="ctx-inline-select"
            value={maxContext}
            disabled={isRunning}
            title={t("settings.maxContext")}
            onChange={(e) => onChangeMaxContext(Number(e.target.value))}
          >
            {CONTEXT_PRESETS.map((preset) => (
              <option key={preset} value={preset}>
                {fmtCtx(preset)}
              </option>
            ))}
          </select>
          {pendingRestartForContext && modelReady && (
            <button
              className="restart-chip"
              disabled={isRunning}
              onClick={onRestartModel}
              title={t("chat.restartForContext", { ctx: fmtCtx(maxContext) })}
            >
              ↻
            </button>
          )}
        </div>
      </div>

      {selection && (selection.files > 0 || selection.saved > 0) && (
        <div className="notice-bar">
          {t("context.selection", selection)}
          {selection.fragments?.map((row, i) => (
            <details key={i} style={{ marginTop: 6, overflowWrap: "anywhere" }}>
              <summary style={{ cursor: "pointer" }}>≈{row.tokens} · {row.text.split(" — ")[0].replace(/\s*\[(path|symbol|hub|name|test|caller|import)\](?:\s+.*)?$/, (_, reason) => " · " + t("context.indexReason." + reason))}</summary>
              <code>{row.text}</code>
            </details>
          ))}
        </div>
      )}
      <div className="ctx-pop-summary">
        <span className="ctx-pop-used">{Math.round(breakdown.usedPct)}% {t("context.used")}</span>
        <span className="ctx-pop-totals mono">
          {fmtTok(breakdown.usedTokens)} / {fmtCtx(maxContext)}
        </span>
      </div>

      <div className="ctx-seg-bar" aria-hidden="true">
        {breakdown.messagesTokens > 0 && (
          <div className="ctx-seg seg-messages" style={{ width: segPct(breakdown.messagesTokens) }} />
        )}
        {breakdown.mcpToolsTokens > 0 && (
          <div className="ctx-seg seg-mcp-tools" style={{ width: segPct(breakdown.mcpToolsTokens) }} />
        )}
        {breakdown.systemToolsTokens > 0 && (
          <div className="ctx-seg seg-sys-tools" style={{ width: segPct(breakdown.systemToolsTokens) }} />
        )}
        {breakdown.systemPromptTokens > 0 && (
          <div className="ctx-seg seg-sys-prompt" style={{ width: segPct(breakdown.systemPromptTokens) }} />
        )}
        {breakdown.skillsTokens > 0 && (
          <div className="ctx-seg seg-skills" style={{ width: segPct(breakdown.skillsTokens) }} />
        )}
        {breakdown.memoryTokens > 0 && (
          <div className="ctx-seg seg-memory" style={{ width: segPct(breakdown.memoryTokens) }} />
        )}
        {breakdown.mcpInstructionsTokens > 0 && (
          <div className="ctx-seg seg-mcp-inst" style={{ width: segPct(breakdown.mcpInstructionsTokens) }} />
        )}
        <div className="ctx-seg-spacer" />
        {breakdown.autoCompactBufferTokens > 0 && (
          <div
            className="ctx-seg seg-buffer"
            style={{ width: segPct(breakdown.autoCompactBufferTokens) }}
          />
        )}
      </div>

      <div className="ctx-autocompact-row">
        <span>{t("context.autoCompactAt")}</span>
        <select
          className="ctx-inline-select"
          value={autoSelectVal}
          onChange={(e) => {
            const v = e.target.value;
            if (v === "off") {
              onChangeAutoCompact(false);
            } else {
              onChangeAutoCompact(true, Number(v));
            }
          }}
        >
          <option value="off">{t("context.off")}</option>
          {AUTO_COMPACT_OPTIONS.map((pct) => (
            <option key={pct} value={String(pct)}>
              {pct}% ({fmtTok(Math.floor(maxContext * (pct / 100)))})
            </option>
          ))}
        </select>
      </div>
      <div className="ctx-pop-hint">{t("context.autoCompactDesc")}</div>

      <div className="ctx-rows">
        <div className="ctx-row">
          <span className="ctx-dot seg-messages" />
          <span className="ctx-row-label">{t("context.messages")}</span>
          <span className="ctx-row-tok mono">{fmtTok(breakdown.messagesTokens)}</span>
          <span className="ctx-row-pct mono">{fmtPct(breakdown.messagesTokens, maxContext)}</span>
        </div>

        <div className="ctx-row">
          <span className="ctx-dot seg-mcp-tools" />
          <span className="ctx-row-label">{t("context.mcpTools")}</span>
          <span className="ctx-row-tok mono">{fmtTok(breakdown.mcpToolsTokens)}</span>
          <span className="ctx-row-pct mono">{fmtPct(breakdown.mcpToolsTokens, maxContext)}</span>
        </div>

        <div className="ctx-row">
          <span className="ctx-dot seg-sys-tools" />
          <span className="ctx-row-label">{t("context.systemTools")}</span>
          <span className="ctx-row-tok mono">{fmtTok(breakdown.systemToolsTokens)}</span>
          <span className="ctx-row-pct mono">{fmtPct(breakdown.systemToolsTokens, maxContext)}</span>
        </div>

        <div className="ctx-row">
          <span className="ctx-dot seg-sys-prompt" />
          <span className="ctx-row-label">{t("context.systemPrompt")}</span>
          <span className="ctx-row-tok mono">{fmtTok(breakdown.systemPromptTokens)}</span>
          <span className="ctx-row-pct mono">{fmtPct(breakdown.systemPromptTokens, maxContext)}</span>
        </div>

        <div className="ctx-row">
          <span className="ctx-dot seg-skills" />
          <span className="ctx-row-label">{t("context.skills")}</span>
          <span className="ctx-row-tok mono">{fmtTok(breakdown.skillsTokens)}</span>
          <span className="ctx-row-pct mono">{fmtPct(breakdown.skillsTokens, maxContext)}</span>
        </div>

        <div className="ctx-row">
          <span className="ctx-dot seg-memory" />
          {onOpenMemory ? (
            <button
              type="button"
              className="ctx-row-label ctx-row-link"
              onClick={onOpenMemory}
            >
              {t("context.memoryFiles")}
            </button>
          ) : (
            <span className="ctx-row-label">{t("context.memoryFiles")}</span>
          )}
          <span className="ctx-row-tok mono">{fmtTok(breakdown.memoryTokens)}</span>
          <span className="ctx-row-pct mono">{fmtPct(breakdown.memoryTokens, maxContext)}</span>
        </div>

        {breakdown.mcpInstructionsTokens > 0 && (
          <div className="ctx-row">
            <span className="ctx-dot seg-mcp-inst" />
            <span className="ctx-row-label">{t("context.mcpInstructions")}</span>
            <span className="ctx-row-tok mono">{fmtTok(breakdown.mcpInstructionsTokens)}</span>
            <span className="ctx-row-pct mono">
              {fmtPct(breakdown.mcpInstructionsTokens, maxContext)}
            </span>
          </div>
        )}
      </div>

      <div className="ctx-divider" />

      <div className="ctx-rows">
        {breakdown.autoCompactEnabled && (
          <div className="ctx-row">
            <span className="ctx-dot seg-buffer" />
            <span className="ctx-row-label">{t("context.buffer")}</span>
            <span className="ctx-row-tok mono">{fmtTok(breakdown.autoCompactBufferTokens)}</span>
            <span className="ctx-row-pct mono">
              {fmtPct(breakdown.autoCompactBufferTokens, maxContext)}
            </span>
          </div>
        )}
        <div className="ctx-row">
          <span className="ctx-dot seg-free" />
          <span className="ctx-row-label">{t("context.freeSpace")}</span>
          <span className="ctx-row-tok mono">{fmtTok(breakdown.freeSpaceTokens)}</span>
          <span className="ctx-row-pct mono">{fmtPct(breakdown.freeSpaceTokens, maxContext)}</span>
        </div>
      </div>

      <div className="ctx-divider" />

      <div className="ctx-disclosures">
        <button
          type="button"
          className="ctx-disc-btn"
          onClick={() => setOpenMcp((v) => !v)}
        >
          <span>{openMcp ? "▾" : "▸"} {t("context.mcpTools")}</span>
          <span className="mono muted">{breakdown.mcpToolItems.length}</span>
        </button>
        {openMcp && (
          <div className="ctx-disc-list">
            {breakdown.mcpToolItems.length === 0 ? (
              <div className="ctx-disc-empty">{t("context.none")}</div>
            ) : (
              breakdown.mcpToolItems.map((it) => (
                <div key={`${it.server}:${it.name}`} className="ctx-disc-item">
                  <span className="truncate">{it.server} / {it.name}</span>
                  <span className="mono muted">{fmtTok(it.tokens)}</span>
                </div>
              ))
            )}
          </div>
        )}

        <button
          type="button"
          className="ctx-disc-btn"
          onClick={() => setOpenMemory((v) => !v)}
        >
          <span>{openMemory ? "▾" : "▸"} {t("context.memoryFiles")}</span>
          <span className="mono muted">{breakdown.memoryFiles.length}</span>
        </button>
        {openMemory && (
          <div className="ctx-disc-list">
            {breakdown.memoryFiles.length === 0 ? (
              <div className="ctx-disc-empty">
                {onOpenMemory ? (
                  <button type="button" className="ctx-row-link" onClick={onOpenMemory}>
                    {t("memory.addMemoryHint")}
                  </button>
                ) : (
                  t("context.none")
                )}
              </div>
            ) : (
              breakdown.memoryFiles.map((mf) => (
                <div key={mf.id} className="ctx-disc-item">
                  {onOpenMemory ? (
                    <button
                      type="button"
                      className="ctx-row-link truncate"
                      title={mf.path}
                      onClick={onOpenMemory}
                    >
                      {mf.label}
                    </button>
                  ) : (
                    <span className="truncate" title={mf.path}>
                      {mf.label}
                    </span>
                  )}
                  <span className="mono muted">{fmtTok(mf.tokens)}</span>
                </div>
              ))
            )}
          </div>
        )}

        <button
          type="button"
          className="ctx-disc-btn"
          onClick={() => setOpenSkills((v) => !v)}
        >
          <span>{openSkills ? "▾" : "▸"} {t("context.skills")}</span>
          <span className="mono muted">{breakdown.enabledSkills.length}</span>
        </button>
        {openSkills && (
          <div className="ctx-disc-list">
            {breakdown.enabledSkills.length === 0 ? (
              <div className="ctx-disc-empty">{t("context.none")}</div>
            ) : (
              breakdown.enabledSkills.map((sk) => (
                <div key={sk.name} className="ctx-disc-item">
                  <span className="truncate">{sk.name}</span>
                  <span className="mono muted">{fmtTok(sk.tokens)}</span>
                </div>
              ))
            )}
          </div>
        )}
      </div>

      <div className="ctx-pop-footer">
        <span className="muted">
          {breakdown.autoCompactEnabled
            ? t("context.untilAutoCompact", { tokens: fmtTok(breakdown.untilAutoCompactTokens) })
            : t("chat.autoCompactOff")}
        </span>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={!canCompact}
          onClick={onCompactNow}
        >
          {t("context.compactSession")}
        </button>
      </div>

      {lastCompactedAt && (
        <div className="ctx-pop-compacted">
          {t("context.compactedAgo", { time: fmtTimeAgo(lastCompactedAt, language) })}
        </div>
      )}
    </div>
  );
};
