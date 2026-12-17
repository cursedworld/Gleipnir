import {
  countImageParts,
  estimateTokens,
  extractTextFromContent,
  type ChatContentPart,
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

export const DEFAULT_VISION_TOKENS_PER_IMAGE = 512;

export function estimateMessageTokens(
  msg: ChatMessage,
  visionTokensPerImage = DEFAULT_VISION_TOKENS_PER_IMAGE,
): number {
  let chars = extractTextFromContent(msg.content).length + 16;
  if (msg.tool_calls) {
    chars += JSON.stringify(msg.tool_calls).length;
  }
  if (msg.tool_call_id) {
    chars += msg.tool_call_id.length;
  }
  const perImg = visionTokensPerImage > 0 ? visionTokensPerImage : DEFAULT_VISION_TOKENS_PER_IMAGE;
  const imgTokens = countImageParts(msg.content) * perImg;
  return estimateTokens("x".repeat(chars)) + imgTokens;
}

export function estimateTotalTokens(
  messages: ChatMessage[],
  visionTokensPerImage = DEFAULT_VISION_TOKENS_PER_IMAGE,
): number {
  return messages.reduce((sum, m) => sum + estimateMessageTokens(m, visionTokensPerImage), 0);
}

const PRUNED_TOOL_IMAGE_NOTE =
  "[Earlier tool image omitted from active context to save tokens; re-read from disk with read_file if needed.]";

/**
 * Keeps all `role: "user"` images intact (e.g. user reference photos) and keeps only
 * the most recent `keepLatestToolImages` inline `image_url` parts across `role: "tool"`
 * messages so long vision sessions do not re-send dozens of multi-MB PNGs every turn.
 */
export function pruneOldImagesInMessages(
  messages: ChatMessage[],
  keepLatestToolImages = 2,
): ChatMessage[] {
  const limit = Math.max(0, Math.floor(keepLatestToolImages));
  // Collect (msgIndex, partIndex) for all tool image_url parts from newest to oldest
  const keptKeys = new Set<string>();
  let kept = 0;
  for (let i = messages.length - 1; i >= 0 && kept < limit; i--) {
    const m = messages[i];
    if (m.role !== "tool" || !Array.isArray(m.content)) continue;
    for (let j = m.content.length - 1; j >= 0 && kept < limit; j--) {
      if (m.content[j].type === "image_url") {
        keptKeys.add(`${i}:${j}`);
        kept++;
      }
    }
  }

  let changed = false;
  const next = messages.map((m, i) => {
    if (m.role !== "tool" || !Array.isArray(m.content)) return m;
    if (countImageParts(m.content) === 0) return m;

    let msgChanged = false;
    const newParts: ChatContentPart[] = [];
    let hasRemainingImage = false;
    let omittedHere = 0;

    for (let j = 0; j < m.content.length; j++) {
      const part = m.content[j];
      if (part.type === "image_url") {
        if (keptKeys.has(`${i}:${j}`)) {
          newParts.push(part);
          hasRemainingImage = true;
        } else {
          msgChanged = true;
          omittedHere++;
        }
      } else {
        newParts.push(part);
      }
    }

    if (!msgChanged) return m;
    changed = true;
    const note =
      omittedHere > 1
        ? `[${omittedHere} earlier tool images omitted from active context to save tokens; re-read from disk with read_file if needed.]`
        : PRUNED_TOOL_IMAGE_NOTE;
    newParts.push({ type: "text", text: note });

    if (!hasRemainingImage) {
      const mergedText = newParts
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .filter(Boolean)
        .join("\n");
      return { ...m, content: mergedText };
    }
    return { ...m, content: newParts };
  });

  return changed ? next : messages;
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
  currentTokensOverride?: number;
  toolSchemaTokens?: number;
  visionTokensPerImage?: number;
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
  const visionTok = opts.visionTokensPerImage ?? DEFAULT_VISION_TOKENS_PER_IMAGE;
  const schemaTok = opts.toolSchemaTokens ?? 0;
  const rawEstimate = estimateTotalTokens(messages, visionTok) + schemaTok;
  const currentTokens =
    typeof opts.currentTokensOverride === "number" && opts.currentTokensOverride > 0
      ? opts.currentTokensOverride
      : rawEstimate;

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
    estimatedTokens: estimateTotalTokens(nextMessages, visionTok) + schemaTok,
  };
}
