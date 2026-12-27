import { pathKey, workspaceFileKey } from "./platform";
import type { ChangeSummary, LineStats } from "./checkpoints";
import type { UiTimelineItem } from "./conversations";

export interface TurnActivity {
  paths?: string[];
  writtenLines?: LineStats;
  reads?: string[];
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

interface TimeRow {
  kind: "duration";
  id: string;
  durationMs: number;
}

interface EditRow {
  kind: "edits";
  id: string;
  changes: ChangeSummary;
}

// Compiler output and metadata-only rewrites stay available in full diff.
export function editReport(summary: ChangeSummary): ChangeSummary {
  if (!summary.files?.length) return summary;
  const files = summary.files.filter(({path,lines}) => {
    if (lines.added || lines.removed) return true;
    if (!lines.partial) return false;
    return !/\.(?:obj|o|exe|dll|pdb|ilk|exp|lib|a|so|dylib|pch|class|pyc|tlog|idb|ipdb|iobj)$/i.test(path);
  });
  if (files.length === summary.files.length) return summary;
  const lines = {added:0,removed:0,partial:false};
  for (const file of files) {
    lines.added += file.lines.added;
    lines.removed += file.lines.removed;
    lines.partial ||= file.lines.partial;
  }
  return { ...summary, count: files.length, files, lines };
}

function summarize(items: ActionItem[], total: TurnActivity, single: boolean): TurnActivity {
  const servers: string[] = [];
  const paths = new Set<string>();
  const reads = new Set<string>();
  const written = { added: 0, removed: 0, partial: false };
  let measured = false;
  let commands = 0;
  for (const item of items) {
    commands += item.action?.commands ?? (item.kind === "tool" && item.name === "run_command" ? 1 : 0);
    servers.push(...item.action?.servers ?? []);
    if (item.action?.writtenLines) {
      const stats = item.action.writtenLines;
      measured = true;
      written.added += stats.added;
      written.removed += stats.removed;
      written.partial ||= stats.partial;
    }
    for (const path of item.action?.paths ?? []) paths.add(pathKey(path));
    if (item.kind === "tool" && item.name === "read_file" && item.done && !item.isError) {
      try {
        const { Path, path } = JSON.parse(item.argumentsRaw);
        const name = String(Path ?? path ?? "").split(/[\\/]/).pop();
        if (name) reads.add(name);
      } catch { /* Keep malformed calls available in the expanded row. */ }
    }
  }
  const summary: TurnActivity = { commands, servers, reads: [...reads], ...(paths.size && {paths:[...paths]}) };
  if (single && (!measured || total.changes?.checkpointId)) return { ...summary, ...total, servers: servers.length ? servers : total.servers };
  if (paths.size) {
    const files = measured ? [] : total.changes?.files?.filter(file => [...paths].some(path =>
      path.endsWith("/" + (path.startsWith("/") && !path.startsWith("//") ? file.path : file.path.toLowerCase())))) ?? [];
    const lines = { added: 0, removed: 0, partial: false };
    for (const file of files) {
      lines.added += file.lines.added;
      lines.removed += file.lines.removed;
      lines.partial ||= file.lines.partial;
    }
    summary.changes = { count: paths.size, lines: measured ? written : lines, checkpointId: total.changes?.checkpointId };
  }
  return summary;
}

// Preserve text/notice order and legacy cards. Only adjacent actions collapse.
// Build the final card from the checkpoint, including edits made by shell or MCP.
export function groupTimeline(items: UiTimelineItem[]): (UiTimelineItem | ActionGroup | EditRow | TimeRow)[] {
  const rows: (UiTimelineItem | ActionGroup | EditRow | TimeRow)[] = [];
  let turn: Extract<UiTimelineItem, { kind: "user" }> | undefined;
  let groups: ActionGroup[] = [];
  let replyEnd = -1;
  function finish() {
    if (turn && typeof turn.durationMs === "number" && Number.isFinite(turn.durationMs)) {
      rows.splice(replyEnd < 0 ? rows.length : replyEnd, 0,
        {kind:"duration", id:"duration-"+turn.id, durationMs:turn.durationMs});
    }
    replyEnd = -1;
    if (!turn?.activity) return;
    const { changes } = turn.activity;
    const displayed = changes ? { ...turn.activity, changes: editReport(changes) } : turn.activity;
    for (const group of groups) group.activity = summarize(group.items, displayed, groups.length === 1);
    if (changes?.checkpointId && changes.files?.length) {
      rows.push({ kind: "edits", id: "edits-" + turn.id, changes });
    }
    groups = [];
  }
  for (const item of items) {
    if (item.kind === "user") {
      finish();
      turn = item;
    }
    // Keep a committed memory change visible even between two collapsed tool batches.
    if (item.kind === "tool" && item.memoryUpdated && item.done && !item.isError) {
      rows.push(item);
      continue;
    }
    if (turn?.activity && (item.kind === "tool" || item.kind === "subagent")) {
      const prev = rows[rows.length - 1];
      if (prev?.kind === "activity") prev.items.push(item);
      else {
        const group: ActionGroup = { kind: "activity", id: "activity-" + item.id,
          activity: turn.activity, items: [item] };
        groups.push(group);
        rows.push(group);
      }
    } else {
      rows.push(item);
      if (item.kind === "assistant" && item.content.trim()) replyEnd = rows.length;
    }
  }
  finish();
  return rows;
}

// File probes can finish out of order. A reverted file contributes nothing.
export function trackEdits(workspace: string, probe: (path: string) => Promise<LineStats | null>,
  update: (summary: ChangeSummary) => void) {
  const root = workspace.replace(/\\/g, "/").replace(/\/+$/, "") + "/";
  const latest = new Map<string, number>();
  const files = new Map<string, { path: string; lines: LineStats }>();
  let closed = false;
  return {
    close() { closed = true; },
    async written(fullPath: string) {
      const normalized = fullPath.replace(/\\/g, "/");
      if (!pathKey(normalized).startsWith(pathKey(root))) return;
      const path = normalized.slice(root.length);
      const key = workspaceFileKey(workspace, path);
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
      if (delta) files.set(key, { path, lines: delta });
      else files.delete(key);
      const lines = { added: 0, removed: 0, partial: false };
      for (const row of files.values()) {
        lines.added += row.lines.added;
        lines.removed += row.lines.removed;
        lines.partial ||= row.lines.partial;
      }
      update({ count: files.size, lines, files: Array.from(files.values()) });
    },
  };
}
