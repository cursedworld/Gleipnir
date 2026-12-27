import { invoke } from "@tauri-apps/api/core";
import { isPathInsideWorkspace, normalizedPath, resolveWorkspacePath, type AgentTool } from "./tools/types";
import type { Proposal } from "./background";

export interface WorkerTree {
  id: string;
  name: string;
  base: string;
  root: string;
  bytes: number;
  files: number;
  skipped: number;
  applied: boolean;
  path?: string | null;
}
export interface TreePreview {
  start: number;
  end: number;
  token?: string;
  diff: string;
  working: string;
  conflict?: string;
  peers: { id: string; name: string; start: number; end: number; conflict: boolean }[];
}
export function worktrees(workspace: string, checkpoint?: () => string | undefined) {
  const call = <T>(kind: string, args: object = {}) =>
    invoke<T>("worktree", { workspace, action: { kind, ...args } });
  return {
    create: (name: string) => call<WorkerTree>("create", { name }),
    paths: (id: string) => call<string[]>("paths", { id }),
    list: () => call<WorkerTree[]>("list"),
    preview: (id: string) => call<TreePreview>("preview", { id }),
    stage: (id: string, path: string, p: Proposal) =>
      call<WorkerTree>("stage", { id, path, original: p.original, content: p.content }),
    apply: (id: string, token: string, point = checkpoint?.()) => {
      if (!point) throw Error("Missing checkpoint");
      return call<WorkerTree>("apply", { id, token, checkpoint: point });
    },
    remove: (id: string) => call<void>("remove", { id }),
  };
}
export type TreeService = ReturnType<typeof worktrees>;
export function relativeFile(root: string, path: string) {
  if (!isPathInsideWorkspace(root, path)) throw Error("Outside worker directory");
  const relative = normalizedPath(resolveWorkspacePath(root, path)).slice(normalizedPath(root).length + 1);
  if (relative.split("/").some((p) => p.startsWith("."))) throw Error("Hidden worker path");
  return relative;
}

// Workers never receive shell, MCP, memory or general write access to their copy.
export function scopeWorker(tool: AgentTool): AgentTool {
  return {
    ...tool,
    async execute(args, ctx) {
      const root = ctx.workspacePath;
      const field = tool.name === "find_files" || tool.name === "search_text" ? "Root" : "Path";
      const raw = String(args[field] ?? ".");
      const relative = relativeFile(root, raw);
      const path = relative ? resolveWorkspacePath(root, relative) : root;
      if (!(await ctx.bridge.insideWorkspace?.(root, path))) throw Error("Worker path unavailable");
      return tool.execute({ ...args, [field]: path }, ctx);
    },
  };
}
