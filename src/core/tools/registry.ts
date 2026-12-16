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

  return base.filter((tool) => {
    if (opts.mode === "plan" && !tool.planAllowed) return false;
    if (tool.name === "exit_plan_mode" && opts.mode !== "plan") return false;
    if (opts.filter && !opts.filter(tool)) return false;
    return true;
  });
}
