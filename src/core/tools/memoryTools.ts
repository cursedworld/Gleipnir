import {
  getMemoryPaths,
  parseLessonsMarkdown,
  removeMatchingLines,
  saveMemoryText,
  serializeLessonsMarkdown,
  upsertLessonEntries,
  upsertMarkdownBullet,
  type MemoryScope,
} from "../memory";
import type { AgentTool } from "./types";

export interface MemoryToolsOptions {
  getChatPinned: () => string;
  setChatPinned: (text: string) => void;
  autoLearnEnabled: boolean;
  onMemoryChanged: () => Promise<void>;
}

const VALID_SCOPES: MemoryScope[] = [
  "project",
  "global",
  "chat",
  "lesson_project",
  "lesson_global",
];

function parseScope(raw: unknown): MemoryScope | null {
  const s = String(raw ?? "").trim().toLowerCase() as MemoryScope;
  return VALID_SCOPES.includes(s) ? s : null;
}

async function readTextSafe(
  readFn: (p: string) => Promise<{ content: string }>,
  statFn: (p: string) => Promise<{ exists: boolean; is_dir: boolean }>,
  filePath: string,
): Promise<string> {
  if (!filePath) return "";
  try {
    const st = await statFn(filePath);
    if (!st.exists || st.is_dir) return "";
    const { content } = await readFn(filePath);
    return content;
  } catch {
    return "";
  }
}

export function createMemoryTools(opts: MemoryToolsOptions): AgentTool[] {
  const saveMemoryTool: AgentTool = {
    name: "save_memory",
    description:
      "Save a concise, durable rule, user preference, or verified mistake->fix lesson to persistent non-compacted memory. Never save temporary logs or guesses.",
    readOnly: false,
    planAllowed: true,
    parameters: {
      type: "object",
      properties: {
        Scope: {
          type: "string",
          enum: VALID_SCOPES,
          description:
            "'project' (GLEIPNIR.md), 'global' (MEMORY.md), 'chat' (current chat pinned note), 'lesson_project' (project mistake->fix), or 'lesson_global' (cross-project mistake->fix).",
        },
        Entry: {
          type: "string",
          description: "Concise 1-2 sentence actionable rule or fact (<= 240 chars).",
        },
        Topic: {
          type: "string",
          description: "Optional short topic tag for lessons, e.g. 'blender', 'python', 'powershell'.",
        },
        ReplaceMatch: {
          type: "string",
          description: "Optional substring of an outdated existing memory line to replace.",
        },
      },
      required: ["Scope", "Entry"],
    },
    async execute(args, ctx) {
      const scope = parseScope(args.Scope);
      if (!scope) {
        return `Error: Invalid Scope '${String(args.Scope ?? "")}'. Use one of: ${VALID_SCOPES.join(", ")}.`;
      }
      const entry = String(args.Entry ?? "").trim();
      if (!entry) {
        return "Error: Missing required parameter 'Entry'.";
      }
      const topic = typeof args.Topic === "string" ? args.Topic : undefined;
      const replaceMatch = typeof args.ReplaceMatch === "string" ? args.ReplaceMatch : undefined;

      if ((scope === "lesson_project" || scope === "lesson_global") && !opts.autoLearnEnabled) {
        return "Auto-learning is disabled in Memory settings; tell the user or ask them to save this lesson manually.";
      }

      const appDataDir = await ctx.bridge.getAppDataDir();
      const paths = getMemoryPaths(appDataDir, ctx.workspacePath);

      if (scope === "chat") {
        const res = upsertMarkdownBullet(opts.getChatPinned(), entry, replaceMatch);
        if (res.action !== "duplicate") {
          opts.setChatPinned(res.content);
          await opts.onMemoryChanged();
        }
        return `Memory (${scope}) ${res.action}.`;
      }

      if (scope === "project" || scope === "global") {
        const targetPath = scope === "project" ? paths.projectPath : paths.globalPath;
        if (!targetPath) return `Error: No workspace path available for scope '${scope}'.`;
        const existing = await readTextSafe(
          (p) => ctx.bridge.fsReadText(p),
          (p) => ctx.bridge.fsStat(p),
          targetPath,
        );
        const res = upsertMarkdownBullet(existing, entry, replaceMatch);
        if (res.action !== "duplicate") {
          await saveMemoryText(ctx.bridge, targetPath, res.content);
          await opts.onMemoryChanged();
        }
        return `Memory (${scope} -> ${targetPath}) ${res.action}.`;
      }

      // lesson_project or lesson_global
      const lessonScope: "project" | "global" = scope === "lesson_project" ? "project" : "global";
      const targetPath =
        lessonScope === "project" ? paths.projectLessonsPath : paths.globalLessonsPath;
      if (!targetPath) return `Error: No workspace path available for scope '${scope}'.`;

      const existingRaw = await readTextSafe(
        (p) => ctx.bridge.fsReadText(p),
        (p) => ctx.bridge.fsStat(p),
        targetPath,
      );
      const existingEntries = parseLessonsMarkdown(existingRaw, lessonScope);
      const res = upsertLessonEntries(existingEntries, entry, lessonScope, topic, replaceMatch);
      if (res.action !== "duplicate") {
        const heading =
          lessonScope === "project" ? "Project Learned Lessons" : "Global Learned Lessons";
        await saveMemoryText(ctx.bridge, targetPath, serializeLessonsMarkdown(res.entries, heading));
        await opts.onMemoryChanged();
      }
      return `Lesson (${scope}) ${res.action}: ${res.savedLine}`;
    },
  };

  const removeMemoryTool: AgentTool = {
    name: "remove_memory",
    description:
      "Remove outdated, incorrect, or superseded lines from persistent memory or learned lessons.",
    readOnly: false,
    planAllowed: true,
    parameters: {
      type: "object",
      properties: {
        Scope: {
          type: "string",
          enum: VALID_SCOPES,
          description: "Target memory scope to prune.",
        },
        Match: {
          type: "string",
          description: "Case-insensitive substring matching the line(s) to remove.",
        },
      },
      required: ["Scope", "Match"],
    },
    async execute(args, ctx) {
      const scope = parseScope(args.Scope);
      if (!scope) {
        return `Error: Invalid Scope '${String(args.Scope ?? "")}'. Use one of: ${VALID_SCOPES.join(", ")}.`;
      }
      const match = String(args.Match ?? "").trim();
      if (!match) {
        return "Error: Missing required parameter 'Match'.";
      }

      const appDataDir = await ctx.bridge.getAppDataDir();
      const paths = getMemoryPaths(appDataDir, ctx.workspacePath);

      if (scope === "chat") {
        const res = removeMatchingLines(opts.getChatPinned(), match);
        if (res.removedCount > 0) {
          opts.setChatPinned(res.content);
          await opts.onMemoryChanged();
        }
        return `Removed ${res.removedCount} line(s) from chat memory.`;
      }

      const targetPath =
        scope === "project"
          ? paths.projectPath
          : scope === "global"
            ? paths.globalPath
            : scope === "lesson_project"
              ? paths.projectLessonsPath
              : paths.globalLessonsPath;
      if (!targetPath) return `Error: No path available for scope '${scope}'.`;

      const existing = await readTextSafe(
        (p) => ctx.bridge.fsReadText(p),
        (p) => ctx.bridge.fsStat(p),
        targetPath,
      );
      if (!existing.trim()) {
        return `No entries found in ${scope}.`;
      }

      if (scope === "lesson_project" || scope === "lesson_global") {
        const lessonScope: "project" | "global" = scope === "lesson_project" ? "project" : "global";
        const parsed = parseLessonsMarkdown(existing, lessonScope);
        const needle = match.toLowerCase();
        const kept = parsed.filter(
          (l) => !l.text.toLowerCase().includes(needle) && !l.rawLine.toLowerCase().includes(needle),
        );
        const removedCount = parsed.length - kept.length;
        if (removedCount > 0) {
          const heading =
            lessonScope === "project" ? "Project Learned Lessons" : "Global Learned Lessons";
          await saveMemoryText(ctx.bridge, targetPath, serializeLessonsMarkdown(kept, heading));
          await opts.onMemoryChanged();
        }
        return `Removed ${removedCount} lesson(s) from ${scope}.`;
      }

      const res = removeMatchingLines(existing, match);
      if (res.removedCount > 0) {
        await saveMemoryText(ctx.bridge, targetPath, res.content);
        await opts.onMemoryChanged();
      }
      return `Removed ${res.removedCount} line(s) from ${scope}.`;
    },
  };

  return [saveMemoryTool, removeMemoryTool];
}
