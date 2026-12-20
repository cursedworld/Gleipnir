import { toolKey } from "./loopGuard";
import { parseToolArguments, type ParsedToolCall } from "./toolParse";
import type { AgentTool, ToolContext, ToolOutput } from "./tools/types";

export function normalizeToolArgs(
  rawArgs: Record<string, unknown>,
  parametersSchema: Record<string, unknown>,
): Record<string, unknown> {
  const props = parametersSchema.properties as Record<string, unknown> | undefined;
  if (!props || typeof props !== "object") return rawArgs;

  const canonicalNames = Object.keys(props);
  if (canonicalNames.length === 0) return rawArgs;

  const exactSet = new Set(canonicalNames);
  const lowerMap = new Map<string, string>();
  const flatMap = new Map<string, string>();
  for (const name of canonicalNames) {
    lowerMap.set(name.toLowerCase(), name);
    flatMap.set(name.toLowerCase().replace(/_/g, ""), name);
  }

  const out: Record<string, unknown> = { ...rawArgs };
  for (const [key, val] of Object.entries(rawArgs)) {
    if (exactSet.has(key)) continue;
    const mapped =
      lowerMap.get(key.toLowerCase()) ?? flatMap.get(key.toLowerCase().replace(/_/g, ""));
    if (mapped) {
      if (!(mapped in out)) out[mapped] = val;
      // Do not send both aliases to strict schemas or count them as distinct calls.
      delete out[key];
    }
  }
  return out;
}

const aliases: Record<string, Record<string, string>> = {
  read_file: { filepath: "Path", start: "StartLine", end: "EndLine" },
  list_dir: { directory: "Path" },
  find_files: { directory: "Root", pattern: "Glob" },
  search_text: { directory: "Root", query: "Pattern", regex: "IsRegex" },
  edit_file: { filepath: "Path", oldstring: "Target", newstring: "Replacement", oldtext: "Target", newtext: "Replacement" },
  write_file: { filepath: "Path" },
  run_command: { command: "CommandLine", workingdirectory: "Cwd" },
  project_search: { pattern: "Query" },
  inspect_symbol: { filepath: "Path" },
  edit_symbol: { filepath: "Path" },
  lsp: { filepath: "Path", column: "Character" },
};

function recover(raw: Record<string, unknown>, schema: Record<string, unknown>, names: Record<string, string>) {
  const properties = schema.properties as Record<string, Record<string, unknown>>;
  const args: Record<string, unknown> = Object.create(null);
  for (const [key, value] of Object.entries(raw)) {
    const flat = key.toLowerCase().replace(/[_-]/g, "");
    const name = Object.keys(properties).find(k => k.toLowerCase() === flat) ??
      (Object.prototype.hasOwnProperty.call(names, flat) ? names[flat] : key);
    if (!Object.prototype.hasOwnProperty.call(properties, name)) throw new Error(`Unknown field ${key}. Expected ${Object.keys(properties).join(", ")}`);
    if (Object.prototype.hasOwnProperty.call(args, name) && args[name] !== value) throw new Error(`Conflicting values for ${name}`);
    const spec = properties[name];
    if (value === null && !((schema.required ?? []) as string[]).includes(name)) continue;
    let v = value;
    if (typeof v === "string" && spec.type === "number" && /^-?\d+(?:\.\d+)?$/.test(v)) v = Number(v);
    if (spec.type === "number" && !Number.isFinite(v)) throw Error("Invalid number");
    if (typeof v === "string" && spec.type === "boolean" && /^(true|false)$/i.test(v)) v = v.toLowerCase() === "true";
    if (typeof v === "string" && spec.type === "integer" && /^-?\d+$/.test(v)) v = Number(v);
    if (spec.type === "array" && Array.isArray(v) && spec.items) {
      v = v.map(item => {
        if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`Invalid ${name} entry`);
        return recover(item, spec.items as Record<string, unknown>, names);
      });
    }
    if (spec.type === "integer" ? !Number.isSafeInteger(v) :
        spec.type === "array" ? !Array.isArray(v) : typeof v !== spec.type) {
      throw new Error(`${name} must be ${spec.type}`);
    }
    if (Array.isArray(spec.enum) && !spec.enum.includes(v)) throw new Error(`${name} must be one of ${spec.enum.join(", ")}`);
    args[name] = v;
  }
  for (const key of (schema.required ?? []) as string[]) {
    if (!Object.prototype.hasOwnProperty.call(args, key)) throw new Error(`Missing required field ${key}`);
  }
  return args;
}

export function prepareCall(call: ParsedToolCall, tools: Map<string, AgentTool>) {
  const tool = tools.get(call.name);
  const parsed = parseToolArguments(call.argumentsRaw);
  let error = parsed.ok ? undefined : parsed.error;
  let args: Record<string, unknown> = {};
  let argumentsRaw = call.argumentsRaw;
  if (tool && parsed.ok) {
    try {
      if (Object.prototype.hasOwnProperty.call(aliases, call.name)) {
        const raw = { ...parsed.value };
        const keys = Object.keys(raw).map(k => k.toLowerCase());
        if (["find_files", "search_text"].includes(call.name) && !keys.some(k => k === "root" || k === "directory")) raw.Root = ".";
        if (call.name === "list_dir" && !keys.length) raw.Path = ".";
        args = recover(raw, tool.parameters, aliases[call.name]);
        argumentsRaw = JSON.stringify(args);
      } else {
        args = normalizeToolArgs(parsed.value, tool.parameters);
        if (call.name === "manage_task") argumentsRaw = JSON.stringify(args);
      }
    } catch (e) { error = String(e); }
  }
  return { ...call, tool, argumentsRaw, args, error, key: toolKey(call.name, error ? argumentsRaw.trim() : args) };
}

type Call = ReturnType<typeof prepareCall>;

// Stop at the first barrier. Repeated calls stay serial for the loop guard.
export async function readBatch(calls: Call[], index: number, seen: Set<string>, ctx: ToolContext,
  start: (call: Call) => void) {
  const ready: Call[] = [];
  const results = new Map<string, PromiseSettledResult<ToolOutput>>();
  for (const call of calls.slice(index, index + 3)) {
    if (call.error || !call.tool?.parallelSafe || !call.tool.readOnly || seen.has(call.key) ||
        ready.some(other => other.key === call.key)) break;
    ready.push(call);
  }
  if (ready.length < 2 || ctx.signal?.aborted) return results;
  const settled = await Promise.allSettled(ready.map(async call => {
    start(call);
    if (ctx.signal?.aborted) throw new Error("Cancelled before execution.");
    return call.tool!.execute(call.args, ctx);
  }));
  settled.forEach((result, i) => results.set(ready[i].id, result));
  return results;
}
