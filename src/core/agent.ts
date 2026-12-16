import type { HostBridge } from "./bridge";
import { compactMessagesIfNeeded, estimateTotalTokens, OUTPUT_RESERVE_TOKENS } from "./context";
import type { ChatMessage, LlmClient, LlmMetrics, LlmUsage, OpenAIToolCall } from "./llm";
import { buildSystemPrompt, type AgentMode } from "./systemPrompt";
import { parseToolArguments } from "./toolParse";
import { buildToolList } from "./tools/registry";
import {
  toToolDefinition,
  type AgentTool,
  type ApprovalDecision,
  type ApprovalRequest,
  type ArtifactInfo,
  type QuestionItem,
  type StepItem,
  type ToolContext,
} from "./tools/types";

export const TOOL_RESULT_MAX_CHARS = 12_000;

export function truncateToolResult(text: string, maxChars = TOOL_RESULT_MAX_CHARS): string {
  if (text.length <= maxChars) return text;
  const excess = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n...[truncated ${excess} chars]`;
}

export interface ApprovalState {
  allowAllCommands: boolean;
  allowOutsideWrites: boolean;
}

export type AgentEvent =
  | { type: "text-delta"; delta: string }
  | { type: "reasoning-delta"; delta: string }
  | { type: "assistant-message"; content: string; reasoning?: string }
  | { type: "tool-start"; callId: string; name: string; argumentsRaw: string }
  | { type: "tool-result"; callId: string; name: string; output: string; isError: boolean }
  | { type: "approval-request"; request: ApprovalRequest }
  | { type: "steps"; steps: StepItem[] }
  | { type: "artifact"; artifact: ArtifactInfo }
  | { type: "plan"; plan: string; path: string }
  | { type: "question"; questions: QuestionItem[] }
  | { type: "compacted"; estimatedTokens: number }
  | { type: "usage"; usage: LlmUsage; metrics: LlmMetrics; estimatedContextTokens: number }
  | { type: "subagent-start"; id: string; role: string; typeName: string; prompt: string }
  | { type: "subagent-event"; id: string; event: AgentEvent }
  | { type: "subagent-end"; id: string; role: string; output: string }
  | { type: "done"; finalText: string; stepsUsed: number; stoppedForPlan: boolean }
  | { type: "error"; message: string };

export interface RunAgentOptions {
  bridge: HostBridge;
  llm: LlmClient;
  baseUrl: string;
  model: string;
  workspacePath: string;
  artifactsDir: string;
  conversationId: string;
  mode: AgentMode;
  messages: ChatMessage[];
  systemPromptOverride?: string;
  skillsSection?: string;
  mcpSection?: string;
  extraTools?: AgentTool[];
  toolFilter?: (tool: AgentTool) => boolean;
  maxSteps?: number;
  maxContext?: number;
  temperature?: number;
  signal?: AbortSignal;
  approvalState?: ApprovalState;
  commandPolicy?: "ask" | "auto";
  outsideWorkspaceWritePolicy?: "ask" | "auto";
  onEvent?: (ev: AgentEvent) => void;
  onApprovalRequest?: (req: ApprovalRequest) => Promise<ApprovalDecision>;
  onQuestion?: (questions: QuestionItem[]) => Promise<string>;
}

export interface RunAgentResult {
  messages: ChatMessage[];
  finalText: string;
  stepsUsed: number;
  stoppedForPlan: boolean;
}

export async function runAgent(opts: RunAgentOptions): Promise<RunAgentResult> {
  const emit = opts.onEvent ?? (() => {});
  const maxSteps = opts.maxSteps ?? 60;
  const maxContext = opts.maxContext ?? 65536;
  const approvalState: ApprovalState = opts.approvalState ?? {
    allowAllCommands: false,
    allowOutsideWrites: false,
  };

  const tools = buildToolList({
    mode: opts.mode,
    extraTools: opts.extraTools,
    filter: opts.toolFilter,
  });
  const toolMap = new Map<string, AgentTool>(tools.map((t) => [t.name, t]));
  const toolDefs = tools.map(toToolDefinition);

  const systemPrompt =
    opts.systemPromptOverride ??
    buildSystemPrompt({
      workspacePath: opts.workspacePath,
      artifactsDir: opts.artifactsDir,
      mode: opts.mode,
      skillsSection: opts.skillsSection,
      mcpSection: opts.mcpSection,
    });

  let messages: ChatMessage[] = [...opts.messages];
  if (messages.length > 0 && messages[0].role === "system") {
    messages[0] = { role: "system", content: systemPrompt };
  } else {
    messages = [{ role: "system", content: systemPrompt }, ...messages];
  }

  let approvalSeq = 0;
  let stopAfterTool = false;
  let finalText = "";
  let stepsUsed = 0;

  const toolCtx: ToolContext = {
    bridge: opts.bridge,
    workspacePath: opts.workspacePath,
    artifactsDir: opts.artifactsDir,
    conversationId: opts.conversationId,
    mode: opts.mode,
    signal: opts.signal,
    requestApproval: async (req) => {
      if (req.kind === "command") {
        if (opts.commandPolicy === "auto" || approvalState.allowAllCommands) {
          return "allow";
        }
      } else if (req.kind === "write-outside") {
        if (opts.outsideWorkspaceWritePolicy === "auto" || approvalState.allowOutsideWrites) {
          return "allow";
        }
      }

      const fullReq: ApprovalRequest = {
        ...req,
        id: `appr_${++approvalSeq}`,
      };
      emit({ type: "approval-request", request: fullReq });

      if (!opts.onApprovalRequest) {
        return "deny";
      }
      const decision = await opts.onApprovalRequest(fullReq);
      if (decision === "allow-always") {
        if (req.kind === "command") approvalState.allowAllCommands = true;
        if (req.kind === "write-outside") approvalState.allowOutsideWrites = true;
        return "allow";
      }
      return decision;
    },
    askQuestion: async (questions) => {
      emit({ type: "question", questions });
      if (!opts.onQuestion) {
        return "User did not respond (non-interactive mode).";
      }
      return opts.onQuestion(questions);
    },
    onSteps: (steps) => emit({ type: "steps", steps }),
    onArtifact: (artifact) => emit({ type: "artifact", artifact }),
    onPlan: (plan, path) => emit({ type: "plan", plan, path }),
    signalStopAfterTool: () => {
      stopAfterTool = true;
    },
  };

  try {
    for (let step = 0; step < maxSteps; step++) {
      if (opts.signal?.aborted) {
        break;
      }
      stepsUsed = step + 1;

      const compacted = await compactMessagesIfNeeded(messages, {
        maxContext,
        baseUrl: opts.baseUrl,
        model: opts.model,
        llm: opts.llm,
        signal: opts.signal,
      });
      messages = compacted.messages;
      if (compacted.compacted) {
        emit({ type: "compacted", estimatedTokens: compacted.estimatedTokens });
      }

      const res = await opts.llm.chatCompletion({
        baseUrl: opts.baseUrl,
        model: opts.model,
        messages,
        tools: toolDefs.length > 0 ? toolDefs : undefined,
        toolChoice: toolDefs.length > 0 ? "auto" : undefined,
        temperature: opts.temperature ?? 0.6,
        maxTokens: OUTPUT_RESERVE_TOKENS,
        signal: opts.signal,
        onTextDelta: (delta) => emit({ type: "text-delta", delta }),
        onReasoningDelta: (delta) => emit({ type: "reasoning-delta", delta }),
      });

      const assistantMsg: ChatMessage = {
        role: "assistant",
        content: res.content || "",
      };
      if (res.toolCalls.length > 0) {
        const openaiCalls: OpenAIToolCall[] = res.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: {
            name: tc.name,
            arguments: tc.argumentsRaw,
          },
        }));
        assistantMsg.tool_calls = openaiCalls;
      }
      messages.push(assistantMsg);

      if (res.content || res.reasoningContent) {
        emit({
          type: "assistant-message",
          content: res.content,
          reasoning: res.reasoningContent || undefined,
        });
      }

      emit({
        type: "usage",
        usage: res.usage,
        metrics: res.metrics,
        estimatedContextTokens: estimateTotalTokens(messages),
      });

      finalText = res.content;

      if (res.toolCalls.length === 0) {
        break;
      }

      // Execute tool calls sequentially
      for (const tc of res.toolCalls) {
        if (opts.signal?.aborted) break;

        emit({
          type: "tool-start",
          callId: tc.id,
          name: tc.name,
          argumentsRaw: tc.argumentsRaw,
        });

        let output: string;
        let isError = false;

        const tool = toolMap.get(tc.name);
        if (!tool) {
          output = `Error: Unknown or unavailable tool '${tc.name}' in mode '${opts.mode}'.`;
          isError = true;
        } else {
          const parsedArgs = parseToolArguments(tc.argumentsRaw);
          if (!parsedArgs.ok) {
            output = `Error parsing arguments for '${tc.name}': ${parsedArgs.error}. Please retry with valid JSON.`;
            isError = true;
          } else {
            try {
              const rawResult = await tool.execute(parsedArgs.value, toolCtx);
              output = truncateToolResult(rawResult);
            } catch (err) {
              output = `Error executing '${tc.name}': ${err instanceof Error ? err.message : String(err)}`;
              isError = true;
            }
          }
        }

        emit({
          type: "tool-result",
          callId: tc.id,
          name: tc.name,
          output,
          isError,
        });

        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: output,
        });
      }

      if (stopAfterTool) {
        break;
      }
    }

    emit({
      type: "done",
      finalText,
      stepsUsed,
      stoppedForPlan: stopAfterTool,
    });

    return {
      messages,
      finalText,
      stepsUsed,
      stoppedForPlan: stopAfterTool,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    emit({ type: "error", message: msg });
    throw err;
  }
}
