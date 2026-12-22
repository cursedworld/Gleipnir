import { workspaceFileKey } from "./platform";
import { invoke } from "@tauri-apps/api/core";
import type { AgentTool } from "./tools/types";

export interface IndexHit {
  path: string;
  links?: { imports: string[]; importedBy: string[] };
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
    const links = hit.links;
    const edges = links ? [
      links.imports.length ? " imports " + JSON.stringify(links.imports.slice(0, 3)) : "",
      links.importedBy.length ? " used by " + JSON.stringify(links.importedBy.slice(0, 3)) : "",
    ].join("") : "";
    const line = JSON.stringify(hit.path) + (refs.length ? ` — ${refs.join(", ")}` : "") + edges;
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

export function createMapTool(): AgentTool {
  return {
    name: "repository_map",
    description: "Show project hubs or search by relative Path. Local imports and reverse dependencies are bounded hints, not exhaustive references.",
    parameters: { type: "object", properties: { Path: { type: "string" } } },
    readOnly: true, planAllowed: true,
    async execute(args, ctx) {
      const path = String(args.Path ?? "").replace(/\\/g, "/");
      const report = await projectIndex(ctx.workspacePath, path);
      const exact = report.hits.filter(h => workspaceFileKey(ctx.workspacePath,h.path) === workspaceFileKey(ctx.workspacePath,path));
      return JSON.stringify({ partial: report.partial, files: (exact.length ? exact : report.hits).map(h =>
        ({ path: h.path, ...h.links })) });
    },
  };
}
