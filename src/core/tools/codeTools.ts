import { invoke } from "@tauri-apps/api/core";
import type { LineStats } from "../checkpoints";
import { resolveWorkspacePath, type AgentTool } from "./types";

export const operations = ["diagnostics", "definition", "references", "implementation", "hover"] as const;
type Operation = typeof operations[number];

interface Location {
  uri?: string; targetUri?: string;
  range?: { start: { line: number; character: number } };
  targetSelectionRange?: Location["range"];
  message?: string;
  severity?: number;
}

// Positions at the agent and Monaco boundary are one-based UTF-16.
export function describeLsp(operation: Operation, value: unknown): string {
  if (!value) return "No result.";
  if (operation === "hover") return JSON.stringify((value as { contents?: unknown }).contents ?? value).slice(0, 6000);
  const items = (value as { items?: Location[] }).items ?? value;
  const list: Location[] = Array.isArray(items) ? items : [items];
  const lines = list.slice(0, 60).map(item => {
    const pos = (item.targetSelectionRange ?? item.range)?.start;
    const point = pos ? `${pos.line + 1}:${pos.character + 1}` : "?";
    if (operation === "diagnostics") return `${point} [${item.severity === 1 ? "error" : "diagnostic"}] ${item.message}`;
    const uri = item.targetUri ?? item.uri ?? "";
    try { return `${decodeURIComponent(uri).replace(/^file:\/\/\//, "")}:${point}`; }
    catch { return `${uri}:${point}`; }
  });
  return `${operation} (${list.length})\n${lines.join("\n")}`.slice(0, 8000);
}

export async function lsp(workspace: string, path: string, operation: Operation, line?: number,
  character?: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const id = crypto.randomUUID();
  const cancel = () => void invoke("lsp_cancel", { id }).catch(() => {});
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const result = await invoke("lsp_query", { id, request: { workspace, path, operation, line, character } });
    signal?.throwIfAborted();
    return describeLsp(operation, result);
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

const path = { type: "string", description: "Workspace-relative source file" };
const locator = {
  Path: path,
  Name: { type: "string", description: "Exact function, method, class or declaration name" },
  Line: { type: "integer", description: "1-based declaration line for ambiguous names" },
};

export function createCodeTools(): AgentTool[] {
  const symbol = (edit: boolean): AgentTool => ({
    name: edit ? "edit_symbol" : "inspect_symbol",
    description: edit
      ? "Replace one complete AST node from inspect_symbol with the same kind and name. Preserve internal indentation. Use its Revision."
      : "Read one AST declaration with its Revision before edit_symbol. TS/JS, TSX/JSX, Python, C#, Rust, C++.",
    readOnly: !edit, planAllowed: !edit,
    parameters: { type: "object", properties: edit ? {
      ...locator, Revision: { type: "string" }, Replacement: { type: "string" },
    } : locator, required: edit ? ["Path", "Name", "Revision", "Replacement"] : ["Path", "Name"] },
    async execute(args, ctx) {
      const relative = String(args.Path);
      const result = await invoke<{ lines?: LineStats; revision: string; code?: string; kind?: string; line: number; end?: number }>("code_symbol", {
        workspace: ctx.workspacePath, path: relative, name: args.Name, line: args.Line,
        expected: edit ? args.Revision : undefined, replacement: edit ? args.Replacement : undefined,
      });
      if (!edit) return `${result.kind} lines ${result.line}-${result.end}\nRevision: ${result.revision}\n${result.code}`;
      ctx.emitEvent?.({ type: "file-written", path: resolveWorkspacePath(ctx.workspacePath, relative), lines: result.lines });
      return `Updated ${args.Name} at ${relative}:${result.line}`;
    },
  });
  const language: AgentTool = {
    name: "lsp", readOnly: true, planAllowed: true,
    description: "Ask a local language server for definitions, references, types or diagnostics. Provide 1-based Line and Character (UTF-16) except for diagnostics. Use project_search if unavailable.",
    parameters: { type: "object", properties: {
      Path: path, Operation: { type: "string", enum: operations },
      Line: { type: "integer" }, Character: { type: "integer" },
    }, required: ["Path", "Operation"] },
    async execute(args, ctx) {
      const relative = String(args.Path);
      const decision = await ctx.requestApproval({ kind: "lsp", title: "LSP",
        detail: `LSP · ${args.Operation} · ${relative} (${ctx.workspacePath})` });
      if (decision === "deny") throw new Error("LSP request denied");
      return lsp(ctx.workspacePath, relative, args.Operation as Operation, args.Line as number | undefined,
        args.Character as number | undefined, ctx.signal);
    },
  };
  return [symbol(false), symbol(true), language];
}
