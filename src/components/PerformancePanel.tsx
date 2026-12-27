import { useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { compare, lab, regression, release, summary, type Sample, type Slots } from "../core/performance";
import { useAppStore } from "../store/appStore";
import "./performance.css";

function seconds(ms: number) {
  return (ms / 1000).toFixed(2) + " s";
}
const choices = [1, 2] as const;
function Results({ rows, busy }: { rows: Sample[]; busy: boolean }) {
  const { t } = useTranslation();
  const [deleting, setDeleting] = useState(false);
  const versions = Array.from(new Set(rows.map((r) => r.version))).sort((a, b) =>
    b.localeCompare(a, "en", { numeric: true }),
  );
  const current = rows.filter((r) => r.version === release);
  const reason = compare(current);
  return (
    <details className="perf-group">
      <summary>
        {t("perf." + rows[0].kind)} · {rows[0].example.slice(0, 8)} / {rows[0].profile.slice(0, 6)}
        <span className={reason === "winner" ? "perf-good" : ""}>
          {current.length ? t("perf." + reason) : t("perf.history")}
        </span>
      </summary>
      {versions.map((v, index) => {
        const results = rows.filter((r) => r.version === v);
        const older = rows.filter((r) => r.version === versions[index + 1]);
        const stats = choices.map((n) => summary(results.filter((r) => r.slots === n)));
        function line(label: string, format: (s: ReturnType<typeof summary>) => string | number) {
          return (
            <div className="perf-line">
              <span>{label}</span>
              {stats.map((s, i) => (
                <b key={i}>{s.count ? format(s) : "—"}</b>
              ))}
            </div>
          );
        }
        return (
          <div key={v} className="perf-version">
            <div className="perf-line">
              <strong>v{v}</strong>
              <strong>×1</strong>
              <strong>×2</strong>
            </div>
            {line(t("perf.count"), (s) => s.approved + " / " + s.count)}
            {line(t("perf.time"), (s) => (s.ms ? seconds(s.ms) : "—"))}
            {stats[0].ms > 0 && stats[1].ms > 0 && (
              <p>
                {t("perf.delta")} · {((stats[1].ms / stats[0].ms - 1) * 100).toFixed(1)}%
              </p>
            )}
            {line(t("perf.errors"), (s) => s.errors)}
            {line(t("perf.overlap"), (s) => s.overlap)}
            {line("Self-Review", (s) => seconds(s.reviewMs))}
            {line(t("perf.review"), (s) => s.reviewTokens)}
            {line(t("perf.input"), (s) => s.input)}
            {line(t("perf.output"), (s) => s.output)}
            {line(t("perf.cache"), (s) => (s.cacheReports ? s.cached : "—"))}
            {line(t("perf.coverage"), (s) => s.cacheReports + " / " + s.requests)}
            {line(t("perf.reads"), (s) => s.rereads)}
            {line(t("perf.chars"), (s) => s.rereadChars)}
            {line(t("perf.api"), (s) => s.api)}
            {line(t("perf.compat"), (s) => s.compatibility + s.vision)}
            {line(t("perf.tools"), (s) => s.toolErrors)}
            {line(t("perf.repair"), (s) => s.repairs)}
            {line(t("perf.loops"), (s) => s.loops)}
            {line("min RAM · MiB", (s) => (s.ram ? Math.floor(s.ram) : "—"))}
            {line("min VRAM · MiB", (s) => (s.vram ? Math.floor(s.vram) : "—"))}
            {stats.some((s) => s.estimated) && <small>{t("perf.estimate")}</small>}
            {choices.map((n) => {
              const liveId = lab.current?.row.id;
              const change = regression(
                results.filter((r) => r.slots === n && r.id !== liveId),
                older.filter((r) => r.slots === n && r.id !== liveId),
              );
              return change ? (
                <p key={n} className={change === "stable" ? "perf-good" : "perf-warn"}>
                  ×{n} · v{versions[index + 1]} → v{v} · {t("perf." + change)}
                </p>
              ) : null;
            })}
            {results
              .slice()
              .reverse()
              .map((r, i) => (
                <div key={r.id} className="perf-run">
                  <span>
                    #{results.length - i} · ×{r.slots} · {seconds(r.ms)} ·{" "}
                    {lab.current?.row.id === r.id ? t("perf.saving") : t("perf." + r.grade)}{" "}
                    {r.unsafe && " · RAM/VRAM !"} {r.checkFailed && " · " + t("perf.check")}
                  </span>
                  {!busy && r.grade === "pending" && (
                    <div className="btn-row">
                      <button
                        className="btn btn-secondary btn-xs"
                        disabled={r.checkFailed}
                        onClick={() => lab.grade(r.id, "pass")}
                      >
                        {t("perf.pass")}
                      </button>
                      <button className="btn btn-secondary btn-xs" onClick={() => lab.grade(r.id, "fail")}>
                        {t("perf.fail")}
                      </button>
                    </div>
                  )}
                </div>
              ))}
          </div>
        );
      })}
      <div className="btn-row">
        <button
          className="btn btn-secondary btn-xs"
          disabled={busy}
          onClick={() => (deleting ? lab.remove(rows[0].example, rows[0].profile) : setDeleting(true))}
        >
          {t(deleting ? "perf.confirm" : "perf.delete")}
        </button>
        {deleting && (
          <button className="btn btn-secondary btn-xs" onClick={() => setDeleting(false)}>
            {t("app.cancel")}
          </button>
        )}
      </div>
    </details>
  );
}
export function PerformancePanel() {
  const { t } = useTranslation();
  const { armed, rows, category, reason, error } = useSyncExternalStore(lab.subscribe, lab.snapshot);
  const [clear, ask] = useState(false);
  const chatId = useAppStore((s) => s.activeConversation.id);
  const fresh = useAppStore(
    (s) => !s.activeConversation.messages.length && !s.activeConversation.shellJobs?.length,
  );
  const settings = useAppStore((s) => s.settings);
  const pending = useAppStore((s) => s.pendingRestartForContext);
  const running = useAppStore((s) => s.isRunning);
  const status = useAppStore((s) => s.modelStatus);
  const ready = useAppStore((s) => s.secondSlotReady);
  const hasResources = useAppStore((s) => s.resources !== null && s.resources.vramFree != null);
  const eligible =
    !settings.model.speedProfile && settings.model.slotMode === "auto" &&
    !settings.cluster?.enabled &&
    status.state === "ready" &&
    !!status.launchedMaxContext &&
    !pending;

  const groups = new Map<string, Sample[]>();
  for (const row of rows) {
    const key = row.example + row.profile;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(row);
  }
  const arm = (slots: Slots) => lab.arm({ slots, chat: chatId, model: settings.activeModelId });
  return (
    <details className="perf-panel">
      <summary>
        {t("perf.title")} <span>{armed ? "×" + armed.slots : rows.length || ""}</span>
        {reason && !["outside", "fixed", "more", "context"].includes(reason) && (
          <small>
            {category ? t("perf." + category) + " · " : ""}
            {t("perf." + reason)}
          </small>
        )}
      </summary>
      {reason && ["fixed", "more", "context"].includes(reason) && (
        <p role="status">
          {category ? t("perf." + category) + " · " : ""}
          {t("perf." + reason)}
        </p>
      )}
      <p>{t("perf.hint")}</p>
      {!eligible ? (
        <p className="perf-warn">{t("perf.outside")}</p>
      ) : (
        !fresh && !running && <p>{t("perf.fresh")}</p>
      )}
      {eligible && status.serverSlots !== 2 && <p className="perf-warn">{t("perf.memory")}</p>}
      {eligible && status.serverSlots === 2 && !ready && <p className="perf-warn">{t("perf.wait")}</p>}
      {armed ? (
        <div className="btn-row">
          <span>
            ×{armed.slots} · {t(armed.chat === chatId ? "perf.armed" : "perf.rejected")}
          </span>
          <button className="btn btn-secondary btn-xs" disabled={running} onClick={() => lab.arm()}>
            {t("app.cancel")}
          </button>
        </div>
      ) : (
        <div className="btn-row">
          {choices.map((n) => (
            <button
              key={n}
              className="btn btn-secondary btn-xs"
              disabled={
                running || !eligible || !fresh || !hasResources || error || (n === 2 && (!ready || status.serverSlots !== 2))
              }
              onClick={() => arm(n)}
            >
              {t("perf.next")} ×{n}
            </button>
          ))}
        </div>
      )}
      <p>{t("perf.privacy")}</p>
      {!!rows.length && <small>{t("perf.legend")}</small>}
      {Array.from(groups)
        .reverse()
        .map(([key, group]) => (
          <Results key={key} rows={group} busy={running} />
        ))}
      {(!!rows.length || error) && (
        <div className="btn-row">
          <button
            disabled={running}
            className="btn btn-secondary btn-xs"
            onClick={() => {
              if (clear) lab.remove();
              ask(!clear);
            }}
          >
            {t(clear ? "perf.confirm" : "perf.clear")}
          </button>
          {clear && (
            <button className="btn btn-secondary btn-xs" onClick={() => ask(false)}>
              {t("app.cancel")}
            </button>
          )}
        </div>
      )}
    </details>
  );
}
