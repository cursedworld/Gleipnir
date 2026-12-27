import type { LineStats } from "../checkpoints";
import { isProtectedMemoryPath } from "../memory";
import {
  isPathInsideWorkspace,
  normalizedPath,
  resolveWorkspacePath,
  type AgentTool,
  type ToolContext,
} from "./types";

function resolveCleanPath(workspacePath: string, rawPath: string): string {
  const resolved = resolveWorkspacePath(workspacePath, rawPath);
  const clean = normalizedPath(resolved);
  return workspacePath.includes("\\") ? clean.replace(/\//g, "\\") : clean;
}

async function checkMemoryRoot(ctx: ToolContext, fullPath: string, appDataDir: string) {
  const root = isProtectedMemoryPath(fullPath, "", appDataDir) ? appDataDir : ctx.workspacePath;
  if (ctx.bridge.insideWorkspace && !await ctx.bridge.insideWorkspace(root, fullPath)) {
    throw new Error("Memory path outside its root");
  }
}

async function writeTracked(ctx: ToolContext, path: string, content: string, overwrite: boolean, append: boolean, expected?: string) {
  let lines: LineStats | undefined;
  await ctx.bridge.fsWriteText(path, content, overwrite, append, overwrite && !append, stats => { lines = stats; }, expected);
  ctx.emitEvent?.({ type: "file-written", path, lines });
}

function findAllOccurrences(haystack: string, needle: string): number[] {
  const positions: number[] = [];
  if (!needle) return positions;
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    positions.push(idx);
    idx = haystack.indexOf(needle, idx + 1);
  }
  return positions;
}

export interface SingleEdit {
  Target: string;
  Replacement: string;
}

export function applyAtomicEdits(original: string, edits: SingleEdit[]): { ok: true; content: string; count: number } | { ok: false; error: string } {
  if (edits.length === 0) {
    return { ok: false, error: "No edits provided." };
  }

  // Normalize CRLF -> LF internally if needed while preserving file line endings
  const useCrlf = original.includes("\r\n");
  const normOrig = useCrlf ? original.replace(/\r\n/g, "\n") : original;

  const located: Array<{ start: number; end: number; replacement: string; index: number }> = [];
  const errors: string[] = [];

  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i];
    if (typeof edit.Target !== "string" || edit.Target.length === 0) {
      errors.push(`Edit #${i + 1}: Target must be a non-empty string.`);
      continue;
    }
    if (typeof edit.Replacement !== "string") {
      errors.push(`Edit #${i + 1}: Replacement must be a string.`);
      continue;
    }

    const normTarget = useCrlf ? edit.Target.replace(/\r\n/g, "\n") : edit.Target;
    const normReplacement = useCrlf ? edit.Replacement.replace(/\r\n/g, "\n") : edit.Replacement;

    const positions = findAllOccurrences(normOrig, normTarget);
    if (positions.length === 0) {
      errors.push(`Edit #${i + 1}: Target not found in file.`);
    } else if (positions.length > 1) {
      errors.push(
        `Edit #${i + 1}: Target matched ${positions.length} times; provide more surrounding context so it matches uniquely.`,
      );
    } else {
      located.push({
        start: positions[0],
        end: positions[0] + normTarget.length,
        replacement: normReplacement,
        index: i,
      });
    }
  }

  if (errors.length > 0) {
    return { ok: false, error: `No edits were applied:\n${errors.join("\n")}` };
  }

  // Check for overlapping spans
  const sortedAsc = [...located].sort((a, b) => a.start - b.start);
  for (let i = 1; i < sortedAsc.length; i++) {
    if (sortedAsc[i].start < sortedAsc[i - 1].end) {
      return {
        ok: false,
        error: `No edits were applied: Edit #${sortedAsc[i - 1].index + 1} and Edit #${sortedAsc[i].index + 1} overlap.`,
      };
    }
  }

  // Apply from highest offset to lowest so indices stay valid
  // Map normalized match offsets back to the source without rewriting unrelated lines.
  const crlfOffsets: number[] = [];
  if (useCrlf) {
    for (const match of original.matchAll(/\r\n/g)) {
      crlfOffsets.push(match.index - crlfOffsets.length);
    }
  }
  let crlfCount = crlfOffsets.length;
  const sourceOffset = (offset: number) => {
    while (crlfCount && crlfOffsets[crlfCount - 1] >= offset) crlfCount--;
    return offset + crlfCount;
  };
  let updated = original;
  for (let i = sortedAsc.length - 1; i >= 0; i--) {
    const { start, end, replacement } = sortedAsc[i];
    const sourceEnd = sourceOffset(end);
    const sourceStart = sourceOffset(start);
    const text = useCrlf ? replacement.replace(/\n/g, "\r\n") : replacement;
    updated = updated.slice(0, sourceStart) + text + updated.slice(sourceEnd);
  }
  return { ok: true, content: updated, count: located.length };
}

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
};

function detectImageMime(filePath: string): string | null {
  const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
  return IMAGE_MIME_BY_EXT[ext] ?? null;
}

export function createFsTools(): AgentTool[] {
  const readFileTool: AgentTool = {
    name: "read_file",
    description:
      "Read a UTF-8 text file (with optional 1-based StartLine/EndLine) or an image file (PNG/JPG/WEBP/GIF/BMP).",
    readOnly: true,
    parallelSafe: true,
    planAllowed: true,
    parameters: {
      type: "object",
      properties: {
        Path: { type: "string", description: "File path (absolute or relative to workspace)" },
        StartLine: { type: "integer", description: "1-based start line (optional)" },
        EndLine: { type: "integer", description: "1-based end line inclusive (optional)" },
      },
      required: ["Path"],
    },
    async execute(args, ctx) {
      const rawPath = String(args.Path ?? "").trim();
      if (!rawPath) throw new Error("Missing required parameter 'Path'.");
      const fullPath = resolveWorkspacePath(ctx.workspacePath, rawPath);
      const imageMime = detectImageMime(fullPath);
      if (imageMime && typeof ctx.bridge.fsReadBinaryBase64 === "function") {
        const stat = await ctx.bridge.fsStat(fullPath);
        if (!stat.exists || stat.is_dir) {
          throw new Error(`Image file not found: ${fullPath}`);
        }
        const maxBytes = 10 * 1024 * 1024;
        if (stat.size > maxBytes) {
          throw new Error(`Image file too large (${stat.size} bytes; max 10 MB): ${fullPath}`);
        }
        const b64 = await ctx.bridge.fsReadBinaryBase64(fullPath, maxBytes);
        return {
          text: `Image file: ${fullPath} (${stat.size} bytes)`,
          images: [
            {
              mimeType: imageMime,
              dataUrl: `data:${imageMime};base64,${b64}`,
              savedPath: fullPath,
            },
          ],
        };
      }
      const start = typeof args.StartLine === "number" ? args.StartLine : 1;
      const end = typeof args.EndLine === "number" ? args.EndLine : undefined;
      const res = await (start === 1 && end === undefined
        ? ctx.bridge.fsReadText(fullPath) : ctx.bridge.fsReadText(fullPath, start, end)).catch(async error => {
        const name = fullPath.split(/[\\/]/).pop() ?? "";
        if (ctx.workspacePath && /^[\p{L}\d_. -]{1,150}$/u.test(name) && !/^\.+$/.test(name) &&
            /not found|no such file|cannot find|os error [23]\b|ENOENT|не удается найти/i.test(String(error))) {
          const files = await ctx.bridge.findFiles(ctx.workspacePath, "**/" + name, 5).catch(() => []);
          if (files.length) throw Error(String(error) + "\nPossible paths (verify before use): " + JSON.stringify(files));
        }
        throw error;
      });
      if (start === 1 && end === undefined) ctx.observeRead?.(fullPath, res.content, res.has_bom);
      const lines = res.content ? res.content.split("\n") : [];
      const numbered = lines.map((l, i) => `${start + i}: ${l}`).join("\n");
      return `File: ${fullPath} (total lines: ${res.total_lines})\n${numbered}`;
    },
  };

  const writeFileTool: AgentTool = {
    name: "write_file",
    description: "Create or overwrite/append a text file. Parent directories are created automatically.",
    readOnly: false,
    planAllowed: false,
    parameters: {
      type: "object",
      properties: {
        Path: { type: "string", description: "Target file path" },
        Content: { type: "string", description: "Text content to write" },
        Overwrite: { type: "boolean", description: "Overwrite if file already exists" },
        Append: { type: "boolean", description: "Append to end of file" },
      },
      required: ["Path", "Content"],
    },
    async execute(args, ctx) {
      const rawPath = String(args.Path ?? "").trim();
      if (!rawPath) throw new Error("Missing required parameter 'Path'.");
      const fullPath = resolveCleanPath(ctx.workspacePath, rawPath);
      if (typeof args.Content !== "string") throw new Error("Content must be a string.");
      const content = args.Content;
      const { Overwrite: overwrite = false, Append: append = false } = args;
      if (typeof overwrite !== "boolean" || typeof append !== "boolean") {
        throw new Error("Overwrite and Append must be booleans.");
      }

      const appDataDir = typeof ctx.bridge.getAppDataDir === "function"
        ? await ctx.bridge.getAppDataDir().catch(() => "")
        : "";
      if (isProtectedMemoryPath(fullPath, ctx.workspacePath, appDataDir)) {
        if (ctx.isSubagent) {
          return `Error: Subagents cannot modify persistent memory files (${fullPath}).`;
        }
        const decision = await ctx.requestApproval({
          kind: "memory",
          untrusted: true,
          title: `Modify memory file`,
          detail: `${fullPath}\n${content.slice(0, 2000)}`,
        });
        ctx.signal?.throwIfAborted();
        if (decision === "deny") {
          return `User denied modifying memory file: ${fullPath}`;
        }
        await checkMemoryRoot(ctx, fullPath, appDataDir);
      } else if (!isPathInsideWorkspace(ctx.workspacePath, fullPath) ||
          (ctx.bridge.insideWorkspace && !await ctx.bridge.insideWorkspace(ctx.workspacePath, fullPath))) {
        const decision = await ctx.requestApproval({
          kind: "write-outside",
          title: `Write outside workspace`,
          detail: fullPath,
        });
        if (decision === "deny") {
          return `User denied writing file outside workspace: ${fullPath}`;
        }
      }

      await writeTracked(ctx, fullPath, content, overwrite, append);
      return `Wrote ${content.length} chars to ${fullPath}.`;
    },
  };

  const editFileTool: AgentTool = {
    name: "edit_file",
    description:
      "Replace exact Target text with Replacement in an existing file, or apply multiple atomic Edits[].",
    readOnly: false,
    planAllowed: false,
    parameters: {
      type: "object",
      properties: {
        Path: { type: "string", description: "File path to edit" },
        Target: { type: "string", description: "Exact unique text to replace" },
        Replacement: { type: "string", description: "Replacement text" },
        Edits: {
          type: "array",
          description: "List of atomic {Target, Replacement} edits",
          items: {
            type: "object",
            properties: {
              Target: { type: "string" },
              Replacement: { type: "string" },
            },
            required: ["Target", "Replacement"],
          },
        },
      },
      required: ["Path"],
    },
    async execute(args, ctx) {
      const rawPath = String(args.Path ?? "").trim();
      if (!rawPath) throw new Error("Missing required parameter 'Path'.");
      const fullPath = resolveCleanPath(ctx.workspacePath, rawPath);

      const appDataDir = typeof ctx.bridge.getAppDataDir === "function"
        ? await ctx.bridge.getAppDataDir().catch(() => "")
        : "";
      const isMemoryTarget = isProtectedMemoryPath(fullPath, ctx.workspacePath, appDataDir);
      if (isMemoryTarget) {
        if (ctx.isSubagent) {
          return `Error: Subagents cannot modify persistent memory files (${fullPath}).`;
        }
        const preview = (Array.isArray(args.Edits) ? args.Edits : [args])
          .map((e: any) => `− ${String(e?.Target ?? "").slice(0, 400)}\n+ ${String(e?.Replacement ?? "").slice(0, 400)}`)
          .join("\n")
          .slice(0, 2000);
        const decision = await ctx.requestApproval({
          kind: "memory",
          untrusted: true,
          title: `Edit memory file`,
          detail: `${fullPath}\n${preview}`,
        });
        ctx.signal?.throwIfAborted();
        if (decision === "deny") {
          return `User denied editing memory file: ${fullPath}`;
        }
        await checkMemoryRoot(ctx, fullPath, appDataDir);
      } else if (!isPathInsideWorkspace(ctx.workspacePath, fullPath) ||
          (ctx.bridge.insideWorkspace && !await ctx.bridge.insideWorkspace(ctx.workspacePath, fullPath))) {
        const decision = await ctx.requestApproval({
          kind: "write-outside",
          title: `Edit outside workspace`,
          detail: fullPath,
        });
        if (decision === "deny") {
          return `User denied editing file outside workspace: ${fullPath}`;
        }
      }

      const { content: original, has_bom } = await ctx.bridge.fsReadText(fullPath);
      if (!Array.isArray(args.Edits) &&
          (typeof args.Target !== "string" || typeof args.Replacement !== "string")) {
        throw new Error("Both Target and Replacement are required strings.");
      }
      if (args.Edits !== undefined && !Array.isArray(args.Edits)) {
        throw new Error("Edits must be an array.");
      }
      const edits = (args.Edits ?? [args]) as SingleEdit[];

      const applied = applyAtomicEdits(original, edits);
      if (!applied.ok) {
        return `Error editing ${fullPath}: ${applied.error}`;
      }

      await writeTracked(ctx, fullPath, (has_bom ? "\uFEFF" : "") + applied.content, true, false, (has_bom ? "\uFEFF" : "") + original);
      return `Applied ${applied.count} edit(s) to ${fullPath}.`;
    },
  };

  const listDirTool: AgentTool = {
    name: "list_dir",
    description: "List files and subdirectories in a directory.",
    readOnly: true,
    parallelSafe: true,
    planAllowed: true,
    parameters: {
      type: "object",
      properties: {
        Path: { type: "string", description: "Directory path" },
      },
      required: ["Path"],
    },
    async execute(args, ctx) {
      const fullPath = resolveWorkspacePath(ctx.workspacePath, String(args.Path ?? "."));
      const entries = await ctx.bridge.fsListDir(fullPath);
      if (entries.length === 0) return `${fullPath} is empty.`;
      return entries
        .map((e) => (e.is_dir ? `[DIR]  ${e.name}` : `[FILE] ${e.name} (${e.size} B)`))
        .join("\n");
    },
  };

  const findFilesTool: AgentTool = {
    name: "find_files",
    description: "Find files matching a glob pattern (e.g. '*.ts', '**/*.py').",
    readOnly: true,
    parallelSafe: true,
    planAllowed: true,
    parameters: {
      type: "object",
      properties: {
        Root: { type: "string", description: "Root directory to search" },
        Glob: { type: "string", description: "Glob pattern" },
      },
      required: ["Root", "Glob"],
    },
    async execute(args, ctx) {
      const root = resolveWorkspacePath(ctx.workspacePath, String(args.Root ?? "."));
      const glob = String(args.Glob ?? "*");
      const files = await ctx.bridge.findFiles(root, glob, 500);
      if (files.length === 0) return `No files matching '${glob}' under ${root}.`;
      return files.join("\n");
    },
  };

  const searchTextTool: AgentTool = {
    name: "search_text",
    description: "Search text or regex across files in a directory (respects .gitignore).",
    readOnly: true,
    parallelSafe: true,
    planAllowed: true,
    parameters: {
      type: "object",
      properties: {
        Root: { type: "string", description: "Root directory" },
        Pattern: { type: "string", description: "Text or regex pattern" },
        IsRegex: { type: "boolean", description: "Treat Pattern as regex (default false)" },
        Glob: { type: "string", description: "Optional file glob filter (e.g. '*.ts')" },
      },
      required: ["Root", "Pattern"],
    },
    async execute(args, ctx) {
      const root = resolveWorkspacePath(ctx.workspacePath, String(args.Root ?? "."));
      const pattern = String(args.Pattern ?? "");
      const isRegex = Boolean(args.IsRegex ?? false);
      const glob = typeof args.Glob === "string" && args.Glob ? args.Glob : undefined;
      const matches = await ctx.bridge.searchText(root, pattern, isRegex, glob, 200);
      if (matches.length === 0) return `No matches for '${pattern}' in ${root}.`;
      return matches.map((m) => `${m.path}:${m.line}: ${m.text}`).join("\n");
    },
  };

  return [readFileTool, writeFileTool, editFileTool, listDirTool, findFilesTool, searchTextTool];
}
