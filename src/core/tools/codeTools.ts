import { invoke } from "@tauri-apps/api/core";
import type { LineStats } from "../checkpoints";
import { resolveWorkspacePath, type AgentTool } from "./types";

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
  return [symbol(false), symbol(true)];
}
