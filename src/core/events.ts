import type { LineStats } from "./checkpoints";
import type { LlmMetrics, LlmUsage } from "./llm";
import type { ApprovalRequest, ArtifactInfo, QuestionItem, StepItem } from "./tools/types";

export interface AssistantTurnMetrics extends Pick<LlmMetrics,
  "decodeTps" | "ttftMs" | "engineSpeed" | "cachedTokens" | "draftAcceptedPercent"
> {
  completionTokens: number;
}

export type AgentEvent =
  | { type: "requirements"; report: import("./requirements").Checklist }
  | { type: "intelligence"; phase: import("./intelligence").Phase | null }
  | { type: "quality-warning"; reason: "gap" | "unverified" | "unavailable"; detail: string }
  | { type: "verification"; state: import("./verification").VerificationState; count: number; attempts: number; command?:string }
  | { type: "command-started" }
  | { type: "mcp-used"; server: string }
  | { type: "file-written"; path: string; lines?: LineStats }
  | { type: "text-delta"; delta: string }
  | { type: "reasoning-delta"; delta: string }
  | {
      type: "stream-stats";
      liveTps: number;
      generatedTokens: number;
      ttftMs: number | null;
      liveContextTokens: number;
    }
  | { type: "context-selection"; saved: number; files: number; fragments?: { text: string; tokens: number }[] }
  | { type: "context-update"; estimatedContextTokens: number }
  | {
      type: "assistant-message";
      content: string;
      reasoning?: string;
      metrics?: AssistantTurnMetrics;
    }
  | { type: "loop-guard"; action: "warn" | "stop"; name: string }
  | { type: "tool-start"; callId: string; name: string; argumentsRaw: string }
  | {
      type: "tool-result";
      memoryUpdated?: boolean;
      callId: string;
      name: string;
      output: string;
      images?: string[];
      imagePaths?: string[];
      // Host-only result computed before trimming long command output.
      verificationResult?: { state: "ok" | "unknown" | "failed"; counts?: number[] };
      isError: boolean;
    }
  | { type: "approval-request"; request: ApprovalRequest }
  | { type: "steps"; steps: StepItem[] }
  | { type: "artifact"; artifact: ArtifactInfo }
  | { type: "plan"; plan: string; path: string }
  | { type: "question"; questions: QuestionItem[] }
  | {
      type: "compacting-start";
      beforeTokens: number;
      maxContext: number;
      reason: "auto" | "manual";
    }
  | {
      type: "compacted";
      beforeTokens: number;
      afterTokens: number;
      estimatedTokens: number;
      reason: "auto" | "manual";
    }
  | { type: "usage"; usage: LlmUsage; metrics: LlmMetrics; estimatedContextTokens: number }
  | { type: "memory-updated" }
  | { type: "subagent-start"; id: string; name?: string; role: string; typeName: string; prompt: string }
  | { type: "subagent-event"; id: string; event: AgentEvent }
  | { type: "subagent-end"; id: string; name?: string; role: string; output: string; outcome?: "failed" | "cancelled" }
  | {
      type: "done";
      finalText: string;
      stepsUsed: number;
      stoppedForPlan: boolean;
      hitMaxSteps?: boolean;
      hitLoop?: boolean;
      maxSteps?: number;
    }
  | { type: "error"; message: string };
