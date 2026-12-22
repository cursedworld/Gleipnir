import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SlotMode } from "../core/resourceGuard";

const modes = ["single", "auto", "two"] as const;

export function SlotSelector({ value, onChange }: { value: SlotMode; onChange: (mode: SlotMode) => void }) {
  const { t } = useTranslation();
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [active, setActive] = useState<number | null>(null);

  useEffect(() => {
    if (active === null) return;
    root.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')[active]?.focus();
  }, [active]);

  const close = () => {
    setActive(null);
    trigger.current?.focus();
  };
  return <div className="form-field">
    <span id={id}>{t("workers.mode")}</span>
    <div className="policy-anchor slot-selector" ref={root}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setActive(null); }}
      onKeyDown={event => {
        if (event.key === "Escape" && active !== null) {
          event.stopPropagation();
          close();
        } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
          event.preventDefault();
          const step = event.key === "ArrowDown" ? 1 : -1;
          setActive(event.key === "Home" ? 0 : event.key === "End" ? modes.length - 1 :
            active === null ? modes.indexOf(value) : (active + step + modes.length) % modes.length);
        }
      }}>
      <button type="button" ref={trigger} aria-haspopup="menu" aria-expanded={active !== null}
        aria-labelledby={id+" "+id+"-value"} className={"text-input policy-trigger"+(active !== null ? " open" : "")}
        onClick={() => setActive(active === null ? modes.indexOf(value) : null)}>
        <span id={id+"-value"}>{t("workers."+value)}</span><span className="policy-caret">⌄</span>
      </button>
      {active !== null && <div className="policy-popover" role="menu" aria-labelledby={id}>
        {modes.map((mode,i) => <button type="button" role="menuitemradio" key={mode}
          aria-checked={mode === value} tabIndex={active === i ? 0 : -1}
          className={"policy-option"+(value === mode ? " selected" : "")}
          onMouseDown={event => event.preventDefault()}
          onClick={() => { onChange(mode); close(); }}>
          <span className="policy-opt-icon" aria-hidden="true">{["1","A","2"][i]}</span>
          <span className="policy-opt-text">
            <span className="policy-opt-title">{t("workers."+mode)}</span>
            <span className="policy-opt-desc">{t("workers."+mode+"Hint")}</span>
          </span>
          <span className="policy-opt-check" aria-hidden="true">{mode === value ? "✓" : ""}</span>
        </button>)}
      </div>}
    </div>
    <small>{t("workers.hint")}</small>
  </div>;
}
