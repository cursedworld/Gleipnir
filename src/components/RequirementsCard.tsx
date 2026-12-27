import { memo } from "react";
import { useTranslation } from "react-i18next";
import type { Checklist } from "../core/requirements";

const icons = { verified: "✓", pending: "…", unchecked: "○", changed: "◇", stale: "↻", failed: "×" };

export const RequirementsCard = memo(function RequirementsCard({ report }: { report: Checklist }) {
  const { t } = useTranslation();
  const { rows, review, repairs, revision, limited } = report;
  const done = rows.filter((r) => r.state === "verified").length;
  return (
    <details className="review-card requirements-card">
      <summary>
        <span className="review-arrow" aria-hidden="true">
          ›
        </span>
        <strong>{t("requirements.title")}</strong>
        <span>
          {done}/{rows.length}
          {limited ? "+" : ""}
        </span>
        {rows.some((r) => r.state === "failed" || r.state === "stale") && (
          <span className="review-warning">{t("requirements.attention")}</span>
        )}
      </summary>
      <div className="requirements-body">
        <div className="muted">{t("requirements.revision", { revision, repairs })}</div>
        {review && <div>Self-Review · {t("requirements.review." + review)}</div>}
        {rows.map((row, i) => (
          <div key={i} className="requirement-row">
            <span aria-hidden="true" data-state={row.state}>
              {icons[row.state]}
            </span>
            <div>
              <div>{row.title}</div>
              <div data-state={row.state}>{t("requirements." + row.state)}</div>
              {row.files.map((file) => (
                <code key={file}>{file}</code>
              ))}
              {row.checks.map((check, j) => (
                <div key={j} className="muted">
                  {check.scope || "."} · {check.kind} · r{check.revision} · {t("requirements." + check.state)}
                  {check.count !== undefined && " (" + check.count + ")"}
                </div>
              ))}
            </div>
          </div>
        ))}
        {limited && <div className="review-warning">{t("requirements.limited")}</div>}
        <div className="muted">{t("requirements.hint")}</div>
      </div>
    </details>
  );
});
