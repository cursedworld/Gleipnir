import type { ChangeSummary, LineStats } from "./checkpoints";
import type { UiTimelineItem } from "./conversations";

export interface TurnActivity {
  commands: number;
  servers: string[];
  changes?: ChangeSummary;
}

type ActionItem = Extract<UiTimelineItem, { kind: "tool" | "subagent" }>;
export interface ActionGroup {
  kind: "activity";
  id: string;
  activity: TurnActivity;
  items: ActionItem[];
}

// Keep original tool cards in the saved timeline for recovery and older clients.
// Anchor the disclosure at the latest tool, before the final assistant reply.
export function groupTimeline(items: UiTimelineItem[]): (UiTimelineItem | ActionGroup)[] {
  const rows: (UiTimelineItem | ActionGroup)[] = [];
  let group: ActionGroup | undefined;
  let last = -1;
  function flush() {
    if (group && group.items.length) rows.splice(last, 0, group);
  }
  for (const item of items) {
    if (item.kind === "user") {
      flush();
      group = item.activity
        ? { kind: "activity", id: "activity-" + item.id, activity: item.activity, items: [] }
        : undefined;
    }
    if (group && (item.kind === "tool" || item.kind === "subagent")) {
      group.items.push(item);
      last = rows.length;
    } else {
      rows.push(item);
    }
  }
  flush();
  return rows;
}

// File probes can finish out of order. A reverted file contributes nothing.
export function trackEdits(workspace: string, probe: (path: string) => Promise<LineStats | null>,
  update: (summary: ChangeSummary) => void) {
  const root = workspace.replace(/\\/g, "/").replace(/\/+$/, "") + "/";
  const latest = new Map<string, number>();
  const files = new Map<string, LineStats>();
  let closed = false;
  return {
    close() { closed = true; },
    async written(fullPath: string) {
      const normalized = fullPath.replace(/\\/g, "/");
      if (!normalized.toLowerCase().startsWith(root.toLowerCase())) return;
      const path = normalized.slice(root.length);
      const key = path.toLowerCase();
      const version = (latest.get(key) ?? 0) + 1;
      latest.set(key, version);
      let delta;
      try {
        delta = await probe(path);
      } catch {
        // A skipped or excluded file must never interrupt a successful edit.
        delta = null;
      }
      if (closed || latest.get(key) !== version) return;
      if (delta) files.set(key, delta);
      else files.delete(key);
      const lines = { added: 0, removed: 0, partial: false };
      for (const row of files.values()) {
        lines.added += row.added;
        lines.removed += row.removed;
        lines.partial ||= row.partial;
      }
      update({ count: files.size, lines });
    },
  };
}
