import { workspaceFileKey } from "./platform";
import { invoke } from "@tauri-apps/api/core";
import type { AgentTool } from "./tools/types";

export interface IndexHit {
  path: string;
  reason?: string;
  links?: { imports: string[]; importedBy: string[]; calls?: string[]; callers?: string[]; tests?: string[] };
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

// Reuse the same bounded path lookup as the Files tab. Never accept a
// command from the index, only workspace-relative hints for check discovery.
export async function relatedChecks(workspace:string, path:string) {
  const report=await projectIndex(workspace,path);
  const hit=report.hits.find(row=>workspaceFileKey(workspace,row.path)===workspaceFileKey(workspace,path));
  const links=hit?.links;
  if (!links) return [];
  return [...new Set([...links.importedBy,...links.callers??[],...links.tests??[]])]
    .filter(p=>p.length<=512 && !/(?:^\/|:|\\|(?:^|\/)\.\.?(?:\/|$))/.test(p)).slice(0,24);
}

export function formatIndex(report: IndexReport, maxChars: number): string {
  const lines: string[] = [];
  let remaining = maxChars;
  for (const hit of report.hits) {
    const refs = hit.symbols.map((s) => `${s.dependency ? "import " : ""}${s.name}:${s.line}`);
    const links = hit.links;
    const edges = links ? [
      links.tests?.length ? " tests " + JSON.stringify(links.tests.slice(0, 2)) : "",
      links.callers?.length ? " callers " + JSON.stringify(links.callers.slice(0, 3)) : "",
      links.calls?.length ? " calls " + JSON.stringify(links.calls.slice(0, 2)) : "",
      links.imports.length ? " imports " + JSON.stringify(links.imports.slice(0, 3)) : "",
      links.importedBy.length ? " used by " + JSON.stringify(links.importedBy.slice(0, 3)) : "",
    ].join("") : "";
    let line = JSON.stringify(hit.path) + " [" + (hit.reason ?? "name") + "]" + (refs.length ? ` — ${refs.join(", ")}` : "") + edges;
    if (line.length + 1 > remaining) line = JSON.stringify(hit.path) + " [" + (hit.reason ?? "name") + "] " + (refs[0] ?? "");
    if (line.length + 1 > remaining) continue;
    lines.push(line);
    remaining -= line.length + 1;
  }
  return lines.join("\n");
}

export function createIndexTool(): AgentTool {
  return {
    name: "project_search",
    description: "Find declarations, callers and tests before an API edit. Verify related files and checks. Names and line numbers are hints. Verify using read_file.",
    readOnly: true,
    planAllowed: true,
    parameters: { type: "object", properties: { Query: { type: "string" } }, required: ["Query"] },
    async execute(args, ctx) {
      const query = String(args.Query ?? "").trim();
      if (!query) return "Error: Query is required.";
      const report = await projectIndex(ctx.workspacePath, query)
        .catch((): IndexReport => ({ files: 0, symbols: 0, scanned: 0, partial: true, hits: [] }));
      const rows = formatIndex(report, 5000);
      if (report.partial || !rows) {
        const token = query.match(/[\p{L}_][\p{L}\d_]{2,}/u)?.[0];
        if (token) {
          const matches = await ctx.bridge.searchText(ctx.workspacePath, token, false, undefined, 8).catch(() => []);
          return rows + "\nIncomplete index. Literal search for " + JSON.stringify(token) + ": " +
            (matches.length ? JSON.stringify(matches.map(m => [m.path, m.line])) : "no results available. Try search_text.");
        }
      }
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
      const path = String(args.Path ?? "").replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
      const report = await projectIndex(ctx.workspacePath, path);
      const exact = report.hits.filter(h => workspaceFileKey(ctx.workspacePath,h.path) === workspaceFileKey(ctx.workspacePath,path));
      return JSON.stringify({ partial: report.partial, files: (exact.length ? exact : report.hits).map(h =>
        ({ path: h.path, ...h.links })) });
    },
  };
}
