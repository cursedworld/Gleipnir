import type { AgentMode } from "../systemPrompt";
import { createAgentTools } from "./agentTools";
import { createFsTools } from "./fsTools";
import { createShellTools } from "./shellTools";
import { createSubagentTools } from "./subagentTools";
import type { AgentTool } from "./types";

export interface ToolRegistryOptions {
  mode: AgentMode;
  extraTools?: AgentTool[];
  filter?: (tool: AgentTool) => boolean;
}

export function buildToolList(opts: ToolRegistryOptions): AgentTool[] {
  const base: AgentTool[] = [
    ...createFsTools(),
    ...createShellTools(),
    ...createAgentTools(),
    ...createSubagentTools(),
    ...(opts.extraTools ?? []),
  ];

  const seen = new Set<string>();
  return base.filter((tool) => {
    if (seen.has(tool.name)) return false;
    seen.add(tool.name);
    if (opts.mode === "plan" && !tool.planAllowed) return false;
    if (tool.name === "exit_plan_mode" && opts.mode !== "plan") return false;
    if (opts.filter && !opts.filter(tool)) return false;
    return true;
  });
}

const optional: Record<string, RegExp> = {
  invoke_subagent: /agent|агент|делег|исслед|research|review|ревью|аудит/i,
  run_workflow: /workflow|параллел|parallel|агент|конвейер/i,
  search_web: /https?:|search|web|latest|online|гугл|поищи|интернет|документ|сайт|найди|новост/i,
  read_url: /https?:|url|web|документ|сайт|ссылк|интернет/i,
  write_artifact: /report|artifact|plan|document|план|отч[её]т|документ|артефакт/i,
  remove_memory: /memory|forget|памят|забуд|удали/i,
  lsp: /lsp|type|diagnos|reference|symbol|ошиб|диагност|ссылк|тип|рефактор|баг|fix|bug/i,
  inspect_symbol: /code|fix|bug|change|class|method|function|код|исправ|функц|метод|класс|рефактор|добав/i,
  edit_symbol: /code|fix|bug|change|class|method|function|код|исправ|функц|метод|класс|рефактор|добав/i,
};

// Defer only schemas. The allowlist is the already mode- and policy-filtered
// registry. Resolving a schema never invokes its tool or changes permissions.
const compactTools = new Set([
  "list_dir", "read_file", "search_text", "edit_file", "write_file", "run_command",
  "ask_question", "exit_plan_mode", "propose_patch", "save_memory",
]);

const catalogPending = new WeakMap<AgentTool[], Map<string, AgentTool>>();

function makeLoadTools(visible: AgentTool[], pending: Map<string, AgentTool>): AgentTool {
  const describe = () =>
    "Enable optional tools for later steps in this task. Comma-separated Names. Available: " +
    [...pending.keys()].join(", ");
  const loader: AgentTool = {
    name: "load_tools",
    planAllowed: true,
    readOnly: true,
    description: describe(),
    parameters: { type: "object", properties: { Names: { type: "string" } }, required: ["Names"] },
    async execute(args) {
      const names = [
        ...new Set(
          String(args.Names ?? "")
            .split(",")
            .map((n) => n.trim())
            .filter(Boolean),
        ),
      ];
      if (!names.length || names.some((n) => !pending.has(n) && !visible.some((t) => t.name === n))) {
        throw new Error("Unknown or unavailable tool. Available: " + [...pending.keys()].join(", "));
      }
      for (const name of names) {
        const tool = pending.get(name);
        if (tool) {
          visible.push(tool);
          pending.delete(name);
        }
      }
      loader.description = describe();
      return "Available next step: " + names.join(", ");
    },
  };
  return loader;
}

export function deferredToolNames(catalog: AgentTool[]): ReadonlySet<string> {
  const pending = catalogPending.get(catalog);
  return pending ? new Set(pending.keys()) : new Set();
}

export function syncDeferredTools(
  catalog: AgentTool[],
  previous: AgentTool[],
  next: AgentTool[],
  task?: string,
  compact = false,
): void {
  const pending = catalogPending.get(catalog);
  if (previous.length) {
    const prevSet = new Set(previous);
    for (let i = catalog.length - 1; i >= 0; i--) {
      if (prevSet.has(catalog[i])) catalog.splice(i, 1);
    }
    if (pending) {
      for (const t of previous) {
        if (pending.get(t.name) === t) pending.delete(t.name);
      }
    }
  }
  for (const t of next) {
    if (!compact || !pending || compactTools.has(t.name) || task?.includes(t.name)) {
      if (!catalog.some((x) => x.name === t.name)) catalog.push(t);
    } else if (!catalog.some((x) => x.name === t.name)) {
      pending.set(t.name, t);
    }
  }
  if (pending) {
    const loaderIdx = catalog.findIndex((t) => t.name === "load_tools");
    if (pending.size > 0) {
      if (loaderIdx < 0) {
        catalog.push(makeLoadTools(catalog, pending));
      } else {
        catalog[loaderIdx].description =
          "Enable optional tools for later steps in this task. Comma-separated Names. Available: " +
          [...pending.keys()].join(", ");
      }
    } else if (loaderIdx >= 0) {
      catalog.splice(loaderIdx, 1);
    }
  }
}

export function toolCatalog(tools: AgentTool[], task?: string, compact = false) {
  const pending = new Map<string, AgentTool>();
  const visible = tools.filter((t) => {
    const match = Object.prototype.hasOwnProperty.call(optional, t.name) && optional[t.name];
    if (task?.includes(t.name)) return true;
    if (compact) {
      if (compactTools.has(t.name) || (t.name === "remove_memory" && task && optional.remove_memory.test(task))) return true;
    } else if (!task || !match || match.test(task)) return true;
    pending.set(t.name, t);
    return false;
  });
  catalogPending.set(visible, pending);
  if (pending.size) visible.push(makeLoadTools(visible, pending));
  return visible;
}
