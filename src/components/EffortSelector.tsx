import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ThinkingEffort } from "../core/settings";

const EffortIcon: React.FC<{ effort: ThinkingEffort; size?: number }> = ({ effort, size = 14 }) => {
  if (effort === "auto") return <span aria-hidden="true">A</span>;
  if (effort === "off") {
    return (
      <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.4" />
        <path d="M4.5 11.5L11.5 4.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      </svg>
    );
  }
  if (effort === "low") {
    return (
      <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
          d="M8 2.5L9.4 6.6L13.5 8L9.4 9.4L8 13.5L6.6 9.4L2.5 8L6.6 6.6L8 2.5Z"
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (effort === "high") {
    return (
      <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
          d="M7.2 2L8.7 6.3L13 7.8L8.7 9.3L7.2 13.6L5.7 9.3L1.4 7.8L5.7 6.3L7.2 2Z"
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinejoin="round"
        />
        <path
          d="M12.7 2.2V4.8M11.4 3.5H14"
          stroke="currentColor"
          strokeWidth="1.3"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M8.8 1.8L3.4 9H7.6L6.8 14.2L12.6 7H8.4L8.8 1.8Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
    </svg>
  );
};

const EFFORT_OPTIONS: Array<{
  value: ThinkingEffort;
  labelKey: string;
  descKey: string;
}> = [
  { value: "auto", labelKey: "effort.auto", descKey: "effort.autoDesc" },
  { value: "off", labelKey: "effort.off", descKey: "effort.offDesc" },
  { value: "low", labelKey: "effort.low", descKey: "effort.lowDesc" },
  { value: "high", labelKey: "effort.high", descKey: "effort.highDesc" },
  { value: "xhigh", labelKey: "effort.max", descKey: "effort.maxDesc" },
];

export const EffortSelector: React.FC<{
  value: ThinkingEffort;
  disabled?: boolean;
  onChange: (next: ThinkingEffort) => void;
}> = ({ value, disabled, onChange }) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (target && rootRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const active = EFFORT_OPTIONS.find((o) => o.value === value) ?? EFFORT_OPTIONS[0];

  return (
    <div className="policy-anchor" ref={rootRef}>
      <button
        type="button"
        className={`policy-trigger effort-trigger-${value} ${open ? "open" : ""}`}
        disabled={disabled}
        title={t("effort.title")}
        onClick={() => setOpen((v) => !v)}
      >
        <EffortIcon effort={value} size={13} />
        <span>{t(active.labelKey)}</span>
        <span className="policy-caret">⌄</span>
      </button>

      {open && (
        <div className="policy-popover" role="menu" aria-label={t("effort.title")}>
          <div className="policy-pop-head">{t("effort.title")}</div>
          {EFFORT_OPTIONS.map((opt) => {
            const selected = opt.value === value;
            return (
              <button
                key={opt.value}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                className={`policy-option ${selected ? "selected" : ""}`}
                onClick={() => {
                  onChange(opt.value);
                  setOpen(false);
                }}
              >
                <span className="policy-opt-icon">
                  <EffortIcon effort={opt.value} size={16} />
                </span>
                <span className="policy-opt-text">
                  <span className="policy-opt-title">{t(opt.labelKey)}</span>
                  <span className="policy-opt-desc">{t(opt.descKey)}</span>
                </span>
                <span className="policy-opt-check">{selected ? "✓" : ""}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
