export interface ParsedToolCall {
  id: string;
  name: string;
  argumentsRaw: string;
}

export interface FallbackParseResult {
  content: string;
  toolCalls: ParsedToolCall[];
}

export type ParseArgsResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; error: string; raw: string };

/**
 * Attempt to parse JSON tool arguments with lenient repair for common LLM quirks
 * (trailing commas, single-quoted wrappers, bare newlines inside strings).
 */
export function parseToolArguments(raw: string): ParseArgsResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: {} };
  }

  const tryParse = (s: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(s);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return null;
    } catch {
      return null;
    }
  };

  const direct = tryParse(trimmed);
  if (direct) return { ok: true, value: direct };

  // Strip markdown code fence if wrapped
  let candidate = trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();

  // Remove trailing commas before } or ]
  candidate = candidate.replace(/,\s*([}\]])/g, "$1");
  const afterComma = tryParse(candidate);
  if (afterComma) return { ok: true, value: afterComma };

  // Single-quote key/value fallback (only when standard JSON failed)
  if (candidate.startsWith("{") && candidate.includes("'")) {
    const singleQuoteFixed = candidate
      .replace(/([{,]\s*)'([^'\\]+)'\s*:/g, '$1"$2":')
      .replace(/:\s*'((?:[^'\\]|\\.)*)'(\s*[,}])/g, (_, inner: string, tail: string) => {
        const escaped = inner.replace(/\\'/g, "'").replace(/"/g, '\\"');
        return `: "${escaped}"${tail}`;
      });
    const afterQuotes = tryParse(singleQuoteFixed);
    if (afterQuotes) return { ok: true, value: afterQuotes };
  }

  // Last try: extract outermost {...} block if extra chatter surrounds JSON
  const firstBrace = candidate.indexOf("{");
  const lastBrace = candidate.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const sliced = candidate.slice(firstBrace, lastBrace + 1).replace(/,\s*([}\]])/g, "$1");
    const afterSlice = tryParse(sliced);
    if (afterSlice) return { ok: true, value: afterSlice };
  }

  return {
    ok: false,
    error: `Invalid JSON arguments: ${trimmed.slice(0, 200)}`,
    raw,
  };
}

function parseXmlValue(raw: string): unknown {
  // Trim at most one leading/trailing newline adjacent to parameter tags
  let cleaned = raw;
  if (cleaned.startsWith("\r\n")) cleaned = cleaned.slice(2);
  else if (cleaned.startsWith("\n")) cleaned = cleaned.slice(1);
  if (cleaned.endsWith("\r\n")) cleaned = cleaned.slice(0, -2);
  else if (cleaned.endsWith("\n")) cleaned = cleaned.slice(0, -1);

  const trimmed = cleaned.trim();
  if (
    trimmed === "true" ||
    trimmed === "false" ||
    trimmed === "null" ||
    /^-?\d+(?:\.\d+)?$/.test(trimmed) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // Keep as string if JSON.parse fails
    }
  }
  return cleaned;
}

function parseSingleToolCallBlock(block: string, index: number): ParsedToolCall | null {
  const inner = block.trim();
  if (!inner) return null;

  // Form 1: XML <function=NAME><parameter=K>V</parameter>...</function>
  const fnMatch = inner.match(/^<function=([^>\s]+)>([\s\S]*?)<\/function>$/);
  if (fnMatch) {
    const name = fnMatch[1].trim();
    const body = fnMatch[2];
    const params: Record<string, unknown> = {};
    const paramRe = /<parameter=([^>\s]+)>([\s\S]*?)<\/parameter>/g;
    if (body.replace(paramRe, "").trim()) return null;
    let m: RegExpExecArray | null;
    while ((m = paramRe.exec(body)) !== null) {
      const key = m[1].trim();
      if (m[2].includes("<parameter=")) return null;
      // Text fields may contain literal JSON, booleans or numbers.
      params[key] = /^(content|target|replacement)$/i.test(key)
        ? m[2].replace(/^\r?\n/, "").replace(/\r?\n$/, "")
        : parseXmlValue(m[2]);
    }
    return {
      id: `call_fallback_${index + 1}`,
      name,
      argumentsRaw: JSON.stringify(params),
    };
  }

  // Form 2: JSON {"name": "...", "arguments": {...}}
  const parsed = parseToolArguments(inner);
  if (parsed.ok && typeof parsed.value.name === "string") {
    const argsVal = parsed.value.arguments;
    const argumentsRaw =
      typeof argsVal === "string"
        ? argsVal
        : JSON.stringify(argsVal && typeof argsVal === "object" ? argsVal : {});
    return {
      id: `call_fallback_${index + 1}`,
      name: parsed.value.name,
      argumentsRaw,
    };
  }

  return null;
}

/**
 * Fallback parser for models/servers that emit raw `<tool_call>...</tool_call>` blocks in content.
 * Supports both Qwen XML format and JSON format, stripping matched blocks from content.
 */
export function extractFallbackToolCalls(content: string): FallbackParseResult {
  if (!content.includes("<tool_call>")) {
    return { content, toolCalls: [] };
  }

  const toolCalls: ParsedToolCall[] = [];
  const blockRe = /<tool_call>((?:(?!<tool_call>)[\s\S])*?)<\/tool_call>/g;
  // Never parse or execute <tool_call> examples mentioned inside inline <think> blocks.
  const segments = content.split(/(<think>[\s\S]*?<\/think>)/gi);
  const stripped = segments
    .map((seg, idx) =>
      idx % 2 === 1
        ? seg
        : seg.replace(blockRe, (full, inner: string) => {
            const parsed = parseSingleToolCallBlock(inner, toolCalls.length);
            if (parsed) {
              toolCalls.push(parsed);
              return "";
            }
            return full;
          }),
    )
    .join("");

  return {
    content: stripped.trim(),
    toolCalls,
  };
}
