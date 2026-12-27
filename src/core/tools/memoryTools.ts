import {
  getMemoryPaths,
  readMemoryText,
  parseLessonsMarkdown,
  removeMatchingLines,
  saveMemoryText,
  reviseLessons,
  upsertLessonEntries,
  upsertMarkdownBullet,
  type MemoryScope,
} from "../memory";
import type { AgentTool, ToolContext } from "./types";
import { commitNote, prepare, safeEntry, type NotesIO } from "../projectNotes";

export interface MemoryToolsOptions {
  getChatPinned: () => string;
  setChatPinned: (text: string) => void;
  autoLearnEnabled: boolean;
  notes?: NotesIO;
  ru?: boolean;
  onMemoryChanged: () => Promise<void>;
}

const VALID_SCOPES: MemoryScope[] = ["project", "global", "chat", "lesson_project", "lesson_global"];

function parseScope(raw: unknown): MemoryScope | null {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase() as MemoryScope;
  return VALID_SCOPES.includes(s) ? s : null;
}

export function createMemoryTools(opts: MemoryToolsOptions): AgentTool[] {
  const request = async (ctx: ToolContext, scope: string, detail: string) => {
    if (ctx.mode === "plan") throw Error("Read-only mode");
    const decision = await ctx.requestApproval({
      kind: "memory",
      untrusted: true,
      title: (opts.ru ? "Изменить память · " : "Change memory · ") + scope,
      detail,
    });
    ctx.signal?.throwIfAborted();
    if (decision === "deny") throw Error("User denied memory change");
  };
  async function checked(ctx: ToolContext, path: string) {
    const root = await ctx.bridge.getAppDataDir();
    if (ctx.bridge.insideWorkspace) {
      const paths = getMemoryPaths(root, ctx.workspacePath);
      const base = path === paths.globalPath || path === paths.globalLessonsPath ? root : ctx.workspacePath;
      if (!(await ctx.bridge.insideWorkspace(base, path))) throw Error("Memory path outside its root");
    }
  }
  async function apply(ctx: ToolContext, scope: string, path: string, old: string, next: string) {
    // Preview actual lines, including every removal caused by a broad match or the file cap.
    const a = old.split(/\r?\n/),
      b = next.split(/\r?\n/);
    const delta = (from: string[], to: string[], prefix: string) => {
      const left = new Map<string, number>();
      for (const line of to) left.set(line, (left.get(line) ?? 0) + 1);
      return from.flatMap((line) => {
        if (left.get(line)) {
          left.set(line, left.get(line)! - 1);
          return [];
        }
        return line.trim() ? [prefix + line] : [];
      });
    };
    const changes = [...delta(a, b, "− "), ...delta(b, a, "+ ")].join("\n");
    if (changes.length > 12000) throw Error("Too many changes. Edit memory manually.");
    await request(ctx, scope, path + "\n" + changes);
    if (path) {
      await checked(ctx, path);
      await saveMemoryText(ctx.bridge, path, next, old);
    } else {
      if (opts.getChatPinned() !== old) throw Error("Pinned notes changed");
      opts.setChatPinned(next);
    }
    await opts.onMemoryChanged();
  }
  const saveMemoryTool: AgentTool = {
    name: "save_memory",
    description:
      "Propose a durable rule or verified lesson. Each change needs user approval. Never store secrets or logs. " +
      (opts.notes
        ? "For a project fact prefer Scope=fact with Source (relative path of the supporting text file). Read the file first with read_file, without a line range. This stores a local note outside Git."
        : ""),
    readOnly: false,
    planAllowed: false,
    parameters: {
      type: "object",
      properties: {
        Scope: {
          type: "string",
          enum: opts.notes ? [...VALID_SCOPES, "fact"] : VALID_SCOPES,
          description:
            "'project' (GLEIPNIR.md), 'global' (MEMORY.md), 'chat' (current chat pinned note), 'lesson_project' (project mistake->fix), or 'lesson_global' (cross-project mistake->fix).",
        },
        ...(opts.notes
          ? { Source: { type: "string", description: "Relative project path. Required for fact." } }
          : {}),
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
      if (String(args.Scope).toLowerCase() === "fact" && opts.notes) {
        const book = await opts.notes.load();
        const note = await prepare(
          opts.notes,
          book,
          {
            topic: String(args.Topic ?? ""),
            text: String(args.Entry ?? ""),
            source: String(args.Source ?? ""),
          },
          "agent",
        );
        if ((await ctx.noteRevision?.(note.source)) !== note.digest)
          throw Error(
            "Read the current source with read_file without a line range before proposing a project fact.",
          );
        await request(
          ctx,
          opts.ru ? "Опыт проекта" : "Project notes",
          [note.topic, note.text, note.source].join("\n"),
        );
        await commitNote(opts.notes, book, note);
        return "Project note saved with approval.";
      }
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

      if (!safeEntry(entry + " " + (topic ?? "")) || entry.length > 240 || /[\n\r]/.test(entry + (topic ?? "")))
        throw Error("Invalid or sensitive memory entry");
      if ((scope === "lesson_project" || scope === "lesson_global") && !opts.autoLearnEnabled) {
        return "Auto-learning is disabled in Memory settings; tell the user or ask them to save this lesson manually.";
      }

      const appDataDir = await ctx.bridge.getAppDataDir();
      const paths = getMemoryPaths(appDataDir, ctx.workspacePath);

      if (scope === "chat") {
        const pinned = opts.getChatPinned();
        const res = upsertMarkdownBullet(pinned, entry, replaceMatch);
        if (res.action !== "duplicate") {
          await apply(ctx, scope, "", pinned, res.content);
        }
        return `Memory (${scope}) ${res.action}.`;
      }

      if (scope === "project" || scope === "global") {
        const targetPath = scope === "project" ? paths.projectPath : paths.globalPath;
        if (!targetPath) return `Error: No workspace path available for scope '${scope}'.`;
        await checked(ctx, targetPath);
        const existing = await readMemoryText(ctx.bridge, targetPath);
        const res = upsertMarkdownBullet(existing, entry, replaceMatch);
        if (res.action !== "duplicate") {
          await apply(ctx, scope, targetPath, existing, res.content);
        }
        return `Memory (${scope} -> ${targetPath}) ${res.action}.`;
      }

      // lesson_project or lesson_global
      const lessonScope: "project" | "global" = scope === "lesson_project" ? "project" : "global";
      const targetPath = lessonScope === "project" ? paths.projectLessonsPath : paths.globalLessonsPath;
      if (!targetPath) return `Error: No workspace path available for scope '${scope}'.`;

      await checked(ctx, targetPath);
      const existingRaw = await readMemoryText(ctx.bridge, targetPath);
      const existingEntries = parseLessonsMarkdown(existingRaw, lessonScope);
      const res = upsertLessonEntries(existingEntries, entry, lessonScope, topic, replaceMatch);
      if (res.action !== "duplicate") {
        await apply(ctx, scope, targetPath, existingRaw, reviseLessons(existingRaw, res.entries, lessonScope));
      }
      return `Lesson (${scope}) ${res.action}: ${res.savedLine}`;
    },
  };

  const removeMemoryTool: AgentTool = {
    name: "remove_memory",
    description: "Remove outdated, incorrect, or superseded lines from persistent memory or learned lessons.",
    readOnly: false,
    planAllowed: false,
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
        const pinned = opts.getChatPinned();
        const res = removeMatchingLines(pinned, match);
        if (res.removedCount > 0) {
          await apply(ctx, scope, "", pinned, res.content);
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

      await checked(ctx, targetPath);
      const existing = await readMemoryText(ctx.bridge, targetPath);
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
          await apply(ctx, scope, targetPath, existing, reviseLessons(existing, kept, lessonScope));
        }
        return `Removed ${removedCount} lesson(s) from ${scope}.`;
      }

      const res = removeMatchingLines(existing, match);
      if (res.removedCount > 0) {
        await apply(ctx, scope, targetPath, existing, res.content);
      }
      return `Removed ${res.removedCount} line(s) from ${scope}.`;
    },
  };

  return [saveMemoryTool, removeMemoryTool];
}
