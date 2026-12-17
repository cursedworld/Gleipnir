import { estimateMessageTokens } from "./context";
import { estimateTokens, type ChatMessage } from "./llm";
import { createSkillSearchTool, formatSkillsForPrompt, type SkillEntry } from "./skills";
import { buildSystemPrompt, type AgentMode } from "./systemPrompt";
import { buildToolList } from "./tools/registry";
import { toToolDefinition, type AgentTool } from "./tools/types";
import { createWebTools } from "./tools/webTools";

export interface McpToolSummary {
  server: string;
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
}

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
  mcpSection: string;
  mcpTools: McpToolSummary[];
  webSearchEnabled: boolean;
  maxContext: number;
  autoCompactEnabled: boolean;
  autoCompactPercent: number;
  liveGeneratedTokens?: number;
  liveTotalContextTokens?: number;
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

const CALL_MCP_TOOL_STUB: AgentTool = {
  name: "call_mcp_tool",
  description: "Call a tool exposed by a connected MCP server.",
  readOnly: false,
  planAllowed: true,
  parameters: {
    type: "object",
    properties: {
      ServerName: { type: "string", description: "MCP server name" },
      ToolName: { type: "string", description: "Tool name exposed by the MCP server" },
      Arguments: { type: "object", description: "JSON arguments for the tool" },
    },
    required: ["ServerName", "ToolName", "Arguments"],
  },
  execute: async () => "",
};

const SKILLS_HEADER =
  "## Available Skills\nIf a skill below matches the user's task, call `read_file` on its `SKILL.md` path first and follow its instructions.\n";

const MCP_HEADER =
  "## Connected MCP Servers\nCall MCP tools via `call_mcp_tool` with `ServerName`, `ToolName`, and `Arguments`.\n";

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

  const formattedSkills = formatSkillsForPrompt(input.skills, 6000);
  const skillsTokens = formattedSkills.text
    ? estimateTokens(`${SKILLS_HEADER}${formattedSkills.text}`)
    : 0;

  const mcpInstructionsTokens = input.mcpSection.trim()
    ? estimateTokens(`${MCP_HEADER}${input.mcpSection.trim()}`)
    : 0;

  const extraSystemTools: AgentTool[] = [createSkillSearchTool(() => input.skills)];
  if (input.webSearchEnabled) {
    extraSystemTools.push(...createWebTools());
  }
  const systemToolDefs = buildToolList({
    mode: input.mode,
    extraTools: extraSystemTools,
  }).map(toToolDefinition);
  const systemToolsTokens =
    systemToolDefs.length > 0 ? estimateTokens(JSON.stringify(systemToolDefs)) : 0;

  const mcpToolItems = input.mcpTools.map((t) => ({
    server: t.server,
    name: t.name,
    tokens: estimateTokens(
      JSON.stringify({
        name: `mcp__${t.server}__${t.name}`,
        description: t.description,
        parameters: t.inputSchema ?? { type: "object", properties: {} },
      }),
    ),
  }));
  const directMcpTokens = mcpToolItems.slice(0, 40).reduce((sum, it) => sum + it.tokens, 0);
  const mcpToolsTokens =
    input.mcpTools.length > 0
      ? estimateTokens(JSON.stringify([toToolDefinition(CALL_MCP_TOOL_STUB)])) + directMcpTokens
      : 0;

  const enabledSkills = input.skills
    .filter((s) => s.enabled)
    .map((s) => ({
      name: s.name,
      tokens: estimateTokens(`- ${s.name} (${s.path}): ${s.description}`),
    }));

  const memoryTokens = Math.max(0, input.memoryTokens ?? 0);
  const memoryFiles = input.memoryFiles ?? [];
  const staticOverheadTokens =
    mcpToolsTokens +
    systemToolsTokens +
    systemPromptTokens +
    skillsTokens +
    memoryTokens +
    mcpInstructionsTokens;

  let usedTokens: number;
  let messagesTokens: number;
  if (typeof input.liveTotalContextTokens === "number" && input.liveTotalContextTokens > 0) {
    usedTokens = Math.max(staticOverheadTokens, input.liveTotalContextTokens);
    messagesTokens = Math.max(0, usedTokens - staticOverheadTokens);
  } else {
    messagesTokens = estimatedMessagesTokens;
    usedTokens = messagesTokens + staticOverheadTokens;
  }

  const pct = Math.max(40, Math.min(95, input.autoCompactPercent));
  const autoCompactThreshold = input.autoCompactEnabled
    ? Math.floor(maxContext * (pct / 100))
    : maxContext;
  const autoCompactBufferTokens = input.autoCompactEnabled
    ? Math.max(0, maxContext - autoCompactThreshold)
    : 0;
  const freeSpaceTokens = Math.max(0, maxContext - usedTokens - autoCompactBufferTokens);
  const untilAutoCompactTokens = Math.max(0, autoCompactThreshold - usedTokens);
  const usedPct = Math.min(100, (usedTokens / maxContext) * 100);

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
    usedPct,
    autoCompactEnabled: input.autoCompactEnabled,
    autoCompactPercent: pct,
    autoCompactThreshold,
    autoCompactBufferTokens,
    freeSpaceTokens,
    untilAutoCompactTokens,
    enabledSkills,
    mcpToolItems,
    memoryFiles,
  };
}
