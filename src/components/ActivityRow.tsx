import { memo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { ActionGroup } from "../core/activity";

interface Props {
  group: ActionGroup;
  onReview: (id: string) => void;
  renderCard: (item: ActionGroup["items"][number]) => ReactNode;
}

export const ActivityRow = memo(function ActivityRow({ group, onReview, renderCard }: Props) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const { changes, commands, servers } = group.activity;
  const lines = changes?.lines;
  const checkpoint = changes?.checkpointId;
  const parts: string[] = [];
  if (changes?.count) parts.push(t("activity.files", { count: changes.count }));
  if (commands) parts.push(t("activity.commands", { count: commands }));
  if (servers.length) parts.push(t("activity.servers", { names: servers.join(", ") }));
  const running = group.items.find(item => !item.done);
  if (running) parts.push(running.kind === "tool" ? running.name : running.role);
  if (!parts.length) parts.push(t("activity.actions", { count: group.items.length }));
  const label = parts.join(", ");
  const caption = running && parts.length === 1 ? label : label.charAt(0).toUpperCase() + label.slice(1);
  const errors = group.items.some(item => item.kind === "tool"
    ? item.isError : item.nestedTools.some(tool => tool.isError));

  return (
    <div className="activity-row">
      <button type="button" className="activity-toggle" aria-expanded={expanded}
        onClick={() => setExpanded(value => !value)}>
        {running && <span className="spin-glyph" aria-label={t("chat.toolRunning")}>⟳</span>}
        <span className="activity-label">{caption}</span>
        {errors && <span className="activity-error">{t("chat.toolError")}</span>}
        {lines && (lines.added > 0 || lines.removed > 0) && (
          <span className="activity-counts">
            <span className="activity-added">+{lines.added}</span>
            <span className="activity-removed">−{lines.removed}</span>
          </span>
        )}
        {lines?.partial && <span title={t("activity.partial")}>{t("activity.incomplete")}</span>}
        <svg className="activity-arrow" aria-hidden="true" width="12" height="12" viewBox="0 0 12 12">
          <path d="m4.5 3 3 3-3 3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </button>
      {expanded && (
        <div className="activity-details">
          {checkpoint && <button type="button" className="btn btn-secondary btn-xs"
            onClick={() => onReview(checkpoint)}>{t("changes.review")}</button>}
          {lines?.partial && <small className="muted">{t("activity.partial")}</small>}
          {group.items.map(renderCard)}
        </div>
      )}
    </div>
  );
});
