import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ReviewCard } from "../../components/ReviewCard";
import { ActivityRow } from "../../components/ActivityRow";
import i18n from "../../i18n";
import { groupTimeline, trackEdits, type ActionGroup } from "../activity";
import type { UiTimelineItem } from "../conversations";
import type { LineStats } from "../checkpoints";

const tool = { id: "a", kind: "tool", name: "edit_file", callId: "1", argumentsRaw: "{}", done: true } as const;
const activity = { commands: 2, servers: ["UnityMCP"],
  changes: { count: 5, lines: { added: 12, removed: 5, partial: false }, checkpointId: "c" } };

describe("activity disclosure", () => {
  it("defaults to a closed review with visible issues and a separate diff action", () => {
    const html = renderToStaticMarkup(<ReviewCard onReview={vi.fn()} report={{
      status: "complete", checked: 2, skipped: 0, excerpts: 2, partial: true,
      feedback: "Review feedback", issues: [{ kind: "json", path: "config.json" }],
    }} />);
    expect(html).toContain('<details class="review-card"><summary>');
    const [summary, body] = html.split("</summary>");
    expect(summary).toContain("Self-Review");
    expect(summary).toContain("Замечания · 1");
    expect(summary).not.toContain("Review feedback");
    expect(body).toContain("Review feedback");
    expect(body).toContain("config.json");
    expect(body).toContain("Открыть diff");
  });

  it("groups by user turn, preserving text, notices and legacy cards", () => {
    const user = { id: "u", kind: "user", content: "request", createdAt: 0 } as const;
    const items: UiTimelineItem[] = [
      user, tool, { ...user, id: "u1", activity }, { ...tool, id: "b" },
      { id: "n", kind: "notice", text: "warning" }, { ...tool, id: "c" },
      { id: "out", kind: "assistant", content: "done", createdAt: 2 },
      { ...user, id: "u2", activity: { commands: 0, servers: [] } },
      { ...tool, id: "d" },
    ];
    const rows = groupTimeline(items);
    expect(rows.map(row => row.id)).toEqual(["u", "a", "u1", "n", "activity-u1", "out", "u2", "activity-u2"]);
    expect(rows[4]).toMatchObject({ activity, items: [{ id: "b" }, { id: "c" }] });
    expect(rows[7]).toMatchObject({ items: [{ id: "d" }] });
  });

  it("renders the reference counts in both languages with details initially closed", async () => {
    const group: ActionGroup = { kind: "activity", id: "g", items: [tool], activity };
    const render = () => renderToStaticMarkup(<ActivityRow group={group} onReview={vi.fn()} renderCard={() => "details"} />);
    await i18n.changeLanguage("en");
    try {
      const html = render();
      expect(html).toContain("Edited 5 files, ran 2 commands, used UnityMCP");
      expect(html).toContain("+12");
      expect(html).toContain("−5");
      expect(html).toContain('aria-expanded="false"');
      expect(html).not.toContain("details");
    } finally {
      await i18n.changeLanguage("ru");
    }
    expect(render()).toContain("Изменено 5 файлов, запущено 2 команды");
    expect(i18n.t("activity.files", { count: 21 })).toBe("изменён 21 файл");
  });

  it("ignores stale and out-of-workspace samples and drops restored files", async () => {
    let release!: (stats: LineStats) => void;
    const delayed = new Promise<LineStats>(resolve => { release = resolve; });
    const probe = vi.fn().mockReturnValueOnce(delayed)
      .mockResolvedValueOnce({ added: 3, removed: 2, partial: false }).mockResolvedValue(null);
    const update = vi.fn();
    const edits = trackEdits("C:/ws", probe, update);
    const old = edits.written("C:/ws/main.rs");
    await edits.written("c:\\ws\\Main.rs");
    release({ added: 100, removed: 0, partial: false });
    await old;
    expect(update).toHaveBeenCalledExactlyOnceWith({ count: 1, lines: { added: 3, removed: 2, partial: false } });
    await edits.written("C:/ws-other/main.rs");
    expect(probe).toHaveBeenCalledTimes(2);
    await edits.written("C:/ws/main.rs");
    expect(update).toHaveBeenLastCalledWith({ count: 0, lines: { added: 0, removed: 0, partial: false } });
    const late = edits.written("C:/ws/main.rs");
    edits.close();
    await late;
    expect(update).toHaveBeenCalledTimes(2);
  });
});
