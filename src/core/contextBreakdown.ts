import { createMemoryTools } from "./tools/memoryTools";
import { createCodeTools } from "./tools/codeTools";
import { createIndexTool, createMapTool } from "./projectIndex";
import { createCallMcpTool, createMcpDirectTools, planMcp, type McpEntry } from "./mcp";
import { estimateMessageTokens } from "./context";
import { estimateTokens, type ChatMessage } from "./llm";
import { createSkillSearchTool, taskSkills, type SkillEntry } from "./skills";
import { buildSystemPrompt, type AgentMode } from "./systemPrompt";
import { buildToolList, toolCatalog } from "./tools/registry";
import { toToolDefinition, type AgentTool } from "./tools/types";
import { createWebTools } from "./tools/webTools";

export interface MemoryFileSummary {
  id: string;
  label: string;
  path: string;
  tokens: number;
}

export interface ContextBreakdownInput {
  messages: ChatMessage[];
  workspacePath: string;
  artifactsDir?: string;
  mode: AgentMode;
  skills: SkillEntry[];
  smartContext?: boolean;
  task?: string;
  mcpSection: string;
  mcpTools: McpEntry[];
  webSearchEnabled: boolean;
  maxContext: number;
  autoCompactEnabled: boolean;
  autoCompactPercent: number;
  liveGeneratedTokens?: number;
  memoryTokens?: number;
  memoryFiles?: MemoryFileSummary[];
}

export interface ContextBreakdown {
  maxContext: number;
  messagesTokens: number;
  mcpToolsTokens: number;
  systemToolsTokens: number;
  systemPromptTokens: number;
  skillsTokens: number;
  memoryTokens: number;
  mcpInstructionsTokens: number;
  usedTokens: number;
  usedPct: number;
  autoCompactEnabled: boolean;
  autoCompactPercent: number;
  autoCompactThreshold: number;
  autoCompactBufferTokens: number;
  freeSpaceTokens: number;
  untilAutoCompactTokens: number;
  enabledSkills: Array<{ name: string; tokens: number }>;
  mcpToolItems: Array<{ server: string; name: string; tokens: number }>;
  memoryFiles: MemoryFileSummary[];
}

// Metering builds definitions only and cannot send requests.
const offlineHub = { callToolRich: async () => { throw new Error("Display only"); } };

const SKILLS_HEADER =
  "## Available Skills\nIf a skill below matches the user's task, call `read_file` on its `SKILL.md` path first and follow its instructions.\n";

const MCP_HEADER =
  "## Connected MCP Servers\nPrefer direct MCP functions. For other tools use `call_mcp_tool` with `ServerName`, `ToolName`, and `Arguments`.\n";

export function computeContextBreakdown(input: ContextBreakdownInput): ContextBreakdown {
  const maxContext = Math.max(1024, input.maxContext);
  const liveGen = Math.max(0, input.liveGeneratedTokens ?? 0);

  let estimatedMessagesTokens = liveGen;
  for (const m of input.messages) {
    if (m.role === "system") continue;
    estimatedMessagesTokens += estimateMessageTokens(m);
  }

  const basePrompt = buildSystemPrompt({
    workspacePath: input.workspacePath,
    artifactsDir: input.artifactsDir || "(artifacts)",
    mode: input.mode,
  });
  const systemPromptTokens = estimateTokens(basePrompt);

  const smart = input.smartContext !== false;
  const formattedSkills = taskSkills(input.skills,input.task ?? "",maxContext,smart);
  const skillsTokens = formattedSkills.text
    ? estimateTokens(`${SKILLS_HEADER}${formattedSkills.text}`)
    : 0;

  const entries = input.mode === "plan" ? [] : input.mcpTools;
  const catalog = smart && entries.length ? planMcp(entries, input.task ?? "", maxContext, offlineHub) : undefined;
  const section = entries.length ? catalog?.section ?? input.mcpSection : "";
  const mcpInstructionsTokens = section.trim()
    ? estimateTokens(`${MCP_HEADER}${section.trim()}`)
    : 0;

  const extraSystemTools: AgentTool[] = [createSkillSearchTool(() => input.skills)];
  extraSystemTools.push(...createMemoryTools({
    getChatPinned: () => "", setChatPinned: () => {}, autoLearnEnabled: false, onMemoryChanged: async () => {},
  }));
  if (input.workspacePath) extraSystemTools.push(createIndexTool(), createMapTool(), ...createCodeTools());
  if (input.webSearchEnabled) {
    extraSystemTools.push(...createWebTools());
  }
  const systemToolDefs = toolCatalog(buildToolList({
    mode: input.mode,
    extraTools: extraSystemTools,
  }), smart ? input.task : undefined).map(toToolDefinition);
  const systemToolsTokens =
    systemToolDefs.length > 0 ? estimateTokens(JSON.stringify(systemToolDefs)) : 0;

  const mcpDefs = catalog?.tools ?? (entries.length ? [
    ...createMcpDirectTools({ ...offlineHub, listAllTools: () => entries }), createCallMcpTool(offlineHub),
  ] : []);
  const mcpToolItems = catalog?.direct ?? entries.slice(0, 40).map(({ name, server }, index) => ({
    server, name, tokens: estimateTokens(JSON.stringify(toToolDefinition(mcpDefs[index]))),
  }));
  const mcpToolsTokens = mcpDefs.length ? estimateTokens(JSON.stringify(mcpDefs.map(toToolDefinition))) : 0;

  const enabledSkills = formattedSkills.included;

  const memoryTokens = Math.max(0, input.memoryTokens ?? 0);
  const memoryFiles = input.memoryFiles ?? [];
  const staticOverheadTokens =
    mcpToolsTokens +
    systemToolsTokens +
    systemPromptTokens +
    skillsTokens +
    memoryTokens +
    mcpInstructionsTokens;

  const messagesTokens = estimatedMessagesTokens;
  const usedTokens = messagesTokens + staticOverheadTokens;
  const pct = Math.max(40, Math.min(95, input.autoCompactPercent));
  const autoCompactThreshold = input.autoCompactEnabled
    ? Math.floor(maxContext * (pct / 100))
    : maxContext;
  const autoCompactBufferTokens = input.autoCompactEnabled
    ? Math.max(0, maxContext - autoCompactThreshold)
    : 0;
  return {
    maxContext,
    messagesTokens,
    mcpToolsTokens,
    systemToolsTokens,
    systemPromptTokens,
    skillsTokens,
    memoryTokens,
    mcpInstructionsTokens,
    usedTokens,
    ...usageFields(usedTokens, maxContext, autoCompactThreshold),
    autoCompactEnabled: input.autoCompactEnabled,
    autoCompactPercent: pct,
    autoCompactThreshold,
    autoCompactBufferTokens,
    enabledSkills,
    mcpToolItems,
    memoryFiles,
  };
}

// Streaming updates change only the counters. Reusing the breakdown avoids
// serializing tool schemas and scanning the entire chat on every stats frame.
function usageFields(used: number, max: number, threshold: number) {
  return {
    usedPct: Math.min(100, used * 100 / max),
    freeSpaceTokens: Math.max(0, threshold - used),
    untilAutoCompactTokens: Math.max(0, threshold - used),
  };
}

export function liveBreakdown(base: ContextBreakdown, tokens: number): ContextBreakdown {
  if (tokens <= 0) return base;
  const overhead = base.usedTokens - base.messagesTokens;
  const usedTokens = Math.max(overhead, tokens);
  return {
    ...base, usedTokens, messagesTokens: usedTokens - overhead,
    ...usageFields(usedTokens, base.maxContext, base.autoCompactThreshold),
  };
}
