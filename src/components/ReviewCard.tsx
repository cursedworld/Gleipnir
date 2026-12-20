import { useTranslation } from "react-i18next";
import type { ReviewReport } from "../core/selfReview";

export function ReviewCard({ report, onReview }: { report: ReviewReport; onReview: () => void }) {
  const { t } = useTranslation();
  const warnings = report.issues.length;
  return (
    <details className="review-card">
      <summary>
        <span className="review-arrow" aria-hidden="true">›</span>
        <strong>Self-Review</strong>
        {warnings > 0 && <span className="review-warning">{t("review.warnings", { count: warnings })}</span>}
        {report.status === "failed" && <span className="review-warning">{t("review.unavailable")}</span>}
        {report.status !== "complete" && report.status !== "failed" &&
          <span className="muted">{t("review.localOnly")}</span>}
      </summary>
      <div className="review-body">
        <div className="review-scope">
          <span className="muted">{t("review.scope", { ...report })}</span>
          <button type="button" className="btn btn-secondary btn-xs" onClick={onReview}>
            {t("changes.review")}
          </button>
        </div>
        {warnings > 0 && (
          <ul>{report.issues.map(({ path, kind, detail }) => (
            <li key={path + kind}><code>{path}</code> · {t(`review.${kind}`)} {detail}</li>
          ))}</ul>
        )}
        {report.status === "complete"
          ? <div className="review-text">{report.feedback}</div>
          : <div>{t(`review.${report.status}`)}</div>}
        {report.partial && <small className="muted">{t("review.partial")}</small>}
      </div>
    </details>
  );
}
