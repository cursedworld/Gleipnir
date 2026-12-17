import {
  countImageParts,
  estimateTokens,
  extractTextFromContent,
  type ChatMessage,
  type LlmClient,
} from "./llm";
import type { ThinkingEffort } from "./settings";

export const OUTPUT_RESERVE_TOKENS = 4096;

/**
 * Scales per-turn max_tokens with the active context window and reasoning effort
 * so long code tool calls (e.g. Blender scripts) + thinking are not truncated at 4096.
 */
export function computeMaxOutputTokens(
  maxContext: number,
  promptTokensEstimate: number,
  reasoningEffort?: ThinkingEffort,
): number {
  const thinkingOn = reasoningEffort !== undefined && reasoningEffort !== "off";
  const target =
    maxContext >= 131_072
      ? thinkingOn
        ? 32_768
        : 16_384
      : maxContext >= 65_536
        ? thinkingOn
          ? 16_384
          : 12_288
        : thinkingOn
          ? 12_288
          : 8_192;
  const remaining = Math.max(2048, maxContext - promptTokensEstimate - 512);
  return Math.min(target, remaining);
}

export function computeToolResultMaxChars(maxContext: number): number {
  if (maxContext >= 131_072) return 32_000;
  if (maxContext >= 65_536) return 20_000;
  return 12_000;
}

export function estimateMessageTokens(msg: ChatMessage): number {
  let chars = extractTextFromContent(msg.content).length + 16;
  if (msg.tool_calls) {
    chars += JSON.stringify(msg.tool_calls).length;
  }
  if (msg.tool_call_id) {
    chars += msg.tool_call_id.length;
  }
  const imgTokens = countImageParts(msg.content) * 256;
  return estimateTokens("x".repeat(chars)) + imgTokens;
}

export function estimateTotalTokens(messages: ChatMessage[]): number {
  return messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
}

/**
 * Find a safe index `cut` in `messages` (starting from index 1, after system prompt)
 * that keeps roughly `keepTail` messages while NEVER separating an assistant tool_calls
 * message from its following role:"tool" responses.
 */
export function findSafeCompactionSplit(messages: ChatMessage[], keepTail = 8): number {
  if (messages.length <= keepTail + 2) return -1;
  let cut = Math.max(1, messages.length - keepTail);

  while (cut > 1 && messages[cut].role === "tool") {
    cut--;
  }
  if (
    cut > 1 &&
    messages[cut - 1].role === "assistant" &&
    (messages[cut - 1].tool_calls?.length ?? 0) > 0
  ) {
    cut--;
  }

  if (cut <= 2) return -1;
  return cut;
}

export interface CompactionOptions {
  maxContext: number;
  baseUrl: string;
  model: string;
  llm: LlmClient;
  signal?: AbortSignal;
  keepTail?: number;
  autoCompactEnabled?: boolean;
  autoCompactPercent?: number;
  force?: boolean;
  onBeforeCompact?: (beforeTokens: number) => void;
}

export async function compactMessagesIfNeeded(
  messages: ChatMessage[],
  opts: CompactionOptions,
): Promise<{
  messages: ChatMessage[];
  compacted: boolean;
  beforeTokens: number;
  estimatedTokens: number;
}> {
  const currentTokens = estimateTotalTokens(messages);

  if (!opts.force) {
    if (opts.autoCompactEnabled === false) {
      return {
        messages,
        compacted: false,
        beforeTokens: currentTokens,
        estimatedTokens: currentTokens,
      };
    }
    const pct = Math.max(40, Math.min(95, opts.autoCompactPercent ?? 80));
    const threshold = Math.floor(opts.maxContext * (pct / 100));
    if (currentTokens <= threshold) {
      return {
        messages,
        compacted: false,
        beforeTokens: currentTokens,
        estimatedTokens: currentTokens,
      };
    }
  }

  const cut = findSafeCompactionSplit(messages, opts.keepTail ?? 8);
  if (cut === -1) {
    return {
      messages,
      compacted: false,
      beforeTokens: currentTokens,
      estimatedTokens: currentTokens,
    };
  }

  opts.onBeforeCompact?.(currentTokens);

  const systemMsg = messages[0];
  const toSummarize = messages.slice(1, cut);
  const tail = messages.slice(cut);

  const transcript = toSummarize
    .map((m) => {
      const tc = m.tool_calls?.length
        ? ` [tools: ${m.tool_calls
            .map((t) => `${t.function.name}(${t.function.arguments.slice(0, 120)})`)
            .join(", ")}]`
        : "";
      const body = extractTextFromContent(m.content).slice(0, 1500);
      return `${m.role.toUpperCase()}${tc}: ${body}`;
    })
    .join("\n\n");

  const summaryPrompt: ChatMessage[] = [
    {
      role: "system",
      content:
        "You compress an ongoing coding-agent conversation. Summarize progress, key decisions, files read/modified, command outcomes, and open TODOs concisely in bullet points.",
    },
    {
      role: "user",
      content: `Summarize the following earlier conversation turns:\n\n${transcript}`,
    },
  ];

  const summaryRes = await opts.llm.chatCompletion({
    baseUrl: opts.baseUrl,
    model: opts.model,
    messages: summaryPrompt,
    temperature: 0.2,
    reasoningEffort: "off",
    maxTokens: 2048,
    signal: opts.signal,
  });

  const summaryMessage: ChatMessage = {
    role: "user",
    content: `[Conversation summary]\n${summaryRes.content.trim()}`,
  };

  const nextMessages = [systemMsg, summaryMessage, ...tail];
  return {
    messages: nextMessages,
    compacted: true,
    beforeTokens: currentTokens,
    estimatedTokens: estimateTotalTokens(nextMessages),
  };
}
