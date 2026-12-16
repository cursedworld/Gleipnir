import type { LlmMetrics, LlmUsage } from "./llm";
import type { ApprovalRequest, ArtifactInfo, QuestionItem, StepItem } from "./tools/types";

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
