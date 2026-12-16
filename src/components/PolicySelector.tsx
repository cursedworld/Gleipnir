import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ExecutionPolicy } from "../core/settings";

const PolicyIcon: React.FC<{ policy: ExecutionPolicy; size?: number }> = ({ policy, size = 14 }) => {
  if (policy === "review") {
    return (
      <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect
          x="3.2"
          y="7"
          width="9.6"
          height="6.8"
          rx="1.6"
          stroke="currentColor"
          strokeWidth="1.4"
        />
        <path
          d="M5.4 7V5.2a2.6 2.6 0 0 1 5.2 0V7"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  if (policy === "auto") {
    return (
      <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
          d="M8 2L3 4.2V8c0 3.1 2.1 5.3 5 6.2 2.9-.9 5-3.1 5-6.2V4.2L8 2Z"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M8 2L3 4.2V8c0 3.1 2.1 5.3 5 6.2 2.9-.9 5-3.1 5-6.2V4.2L8 2Z"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      <path d="M8 5.4V8.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      <circle cx="8" cy="10.7" r="0.8" fill="currentColor" />
    </svg>
  );
};

const OPTIONS: Array<{
  value: ExecutionPolicy;
  labelKey: string;
  descKey: string;
}> = [
  { value: "review", labelKey: "policy.review", descKey: "policy.reviewDesc" },
  { value: "auto", labelKey: "policy.auto", descKey: "policy.autoDesc" },
  { value: "turbo", labelKey: "policy.turbo", descKey: "policy.turboDesc" },
];

export const PolicySelector: React.FC<{
  value: ExecutionPolicy;
  disabled?: boolean;
  onChange: (next: ExecutionPolicy) => void;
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

  const active = OPTIONS.find((o) => o.value === value) ?? OPTIONS[0];

  return (
    <div className="policy-anchor" ref={rootRef}>
      <button
        type="button"
        className={`policy-trigger policy-${value} ${open ? "open" : ""}`}
        disabled={disabled}
        title={t("policy.title")}
        onClick={() => setOpen((v) => !v)}
      >
        <PolicyIcon policy={value} size={13} />
        <span>{t(active.labelKey)}</span>
        <span className="policy-caret">⌄</span>
      </button>

      {open && (
        <div className="policy-popover" role="menu" aria-label={t("policy.title")}>
          <div className="policy-pop-head">{t("policy.title")}</div>
          {OPTIONS.map((opt) => {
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
                  <PolicyIcon policy={opt.value} size={16} />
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
