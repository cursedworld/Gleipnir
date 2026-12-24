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
  save_memory: /memory|remember|памят|запомни|всегда|always/i,
  lsp: /lsp|type|diagnos|reference|symbol|ошиб|диагност|ссылк|тип|рефактор|баг|fix|bug/i,
  inspect_symbol: /code|fix|bug|change|class|method|function|код|исправ|функц|метод|класс|рефактор|добав/i,
  edit_symbol: /code|fix|bug|change|class|method|function|код|исправ|функц|метод|класс|рефактор|добав/i,
};

// Defer only schemas. The allowlist is the already mode- and policy-filtered
// registry. Resolving a schema never invokes its tool or changes permissions.
const compactTools = new Set([
  "list_dir", "read_file", "search_text", "edit_file", "write_file", "run_command",
  "ask_question", "exit_plan_mode", "propose_patch",
]);

export function toolCatalog(tools: AgentTool[], task?: string, compact = false) {
  const pending = new Map<string, AgentTool>();
  const visible = tools.filter((t) => {
    const match = Object.prototype.hasOwnProperty.call(optional, t.name) && optional[t.name];
    if (compact ? compactTools.has(t.name) || task?.includes(t.name)
      : !task || !match || match.test(task) || task.includes(t.name)) return true;
    pending.set(t.name, t);
    return false;
  });
  if (pending.size)
    visible.push({
      name: "load_tools",
      planAllowed: true,
      readOnly: true,
      description:
        "Enable optional tools for later steps in this task. Comma-separated Names. Available: " +
        [...pending.keys()].join(", "),
      parameters: { type: "object", properties: { Names: { type: "string" } }, required: ["Names"] },
      async execute(args) {
        const names = [
          ...new Set(
            String(args.Names ?? "")
              .split(",")
              .map((n) => n.trim()),
          ),
        ];
        if (names.some((n) => !pending.has(n) && !visible.some((t) => t.name === n))) {
          throw new Error("Unknown or unavailable tool. Available: " + [...pending.keys()].join(", "));
        }
        for (const name of names) {
          const tool = pending.get(name);
          if (tool) {
            visible.push(tool);
            pending.delete(name);
          }
        }
        return "Available next step: " + names.join(", ");
      },
    });
  return visible;
}
