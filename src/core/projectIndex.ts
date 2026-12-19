import { invoke } from "@tauri-apps/api/core";
import type { AgentTool } from "./tools/types";

export interface IndexHit {
  path: string;
  symbols: Array<{ name: string; line: number; dependency: boolean }>;
}

export interface IndexReport {
  files: number;
  symbols: number;
  scanned: number;
  partial: boolean;
  hits: IndexHit[];
  environment?: string[];
}

export function projectIndex(workspace: string, query: string, rebuild = false) {
  return invoke<IndexReport>("project_index", { workspace, query, rebuild });
}

export function formatIndex(report: IndexReport, maxChars: number): string {
  const lines: string[] = [];
  let remaining = maxChars;
  for (const hit of report.hits) {
    const refs = hit.symbols.map((s) => `${s.dependency ? "import " : ""}${s.name}:${s.line}`);
    const line = JSON.stringify(hit.path) + (refs.length ? ` — ${refs.join(", ")}` : "");
    if (line.length + 1 > remaining) continue;
    lines.push(line);
    remaining -= line.length + 1;
  }
  return lines.join("\n");
}

export function createIndexTool(): AgentTool {
  return {
    name: "project_search",
    description: "Look up project files, declarations and imports by keyword before reading code. Names and line numbers are hints. Verify using read_file.",
    readOnly: true,
    planAllowed: true,
    parameters: { type: "object", properties: { Query: { type: "string" } }, required: ["Query"] },
    async execute(args, ctx) {
      const query = String(args.Query ?? "").trim();
      if (!query) return "Error: Query is required.";
      const report = await projectIndex(ctx.workspacePath, query);
      const rows = formatIndex(report, 5000);
      return `${report.files} files indexed${report.partial ? " (partial)" : ""}\n${rows || "No matching names. Try search_text."}`;
    },
  };
}
