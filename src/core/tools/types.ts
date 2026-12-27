import { pathKey } from "../platform";
import type { HostBridge } from "../bridge";
import type { AgentEvent } from "../events";
import type { ToolDefinition } from "../llm";
import type { AgentMode } from "../systemPrompt";

export type ApprovalDecision = "allow" | "deny" | "allow-always";

export interface ApprovalRequest {
  id: string;
  kind: "command" | "write-outside" | "lsp" | "verification" | "patch" | "memory" | "mcp";
  title: string;
  detail: string;
  scopeKey?: string;
  untrusted?: boolean;
}

export interface QuestionItem {
  question: string;
  options: string[];
  is_multi_select?: boolean;
}

export interface StepItem {
  requirement?: number;
  paths?: string[];
  title: string;
  status: "pending" | "in_progress" | "done" | "skipped" | "failed";
}

export interface ArtifactInfo {
  name: string;
  path: string;
  content: string;
}

export interface ToolContext {
  shellInbox?: import("../shellInbox").ShellInbox;
  noteRevision?: (path:string)=>Promise<string>|undefined;
  observeRead?: (path: string, text: string, bom?:boolean) => void;
  bridge: HostBridge;
  workspacePath: string;
  artifactsDir: string;
  conversationId: string;
  mode: AgentMode;
  isSubagent?: boolean;
  signal?: AbortSignal;
  requestApproval: (req: Omit<ApprovalRequest, "id">) => Promise<ApprovalDecision>;
  askQuestion: (questions: QuestionItem[]) => Promise<string>;
  onSteps: (steps: StepItem[]) => void;
  onArtifact: (artifact: ArtifactInfo) => void;
  onPlan: (planMarkdown: string, artifactPath: string) => void;
  signalStopAfterTool: () => void;
  emitEvent?: (ev: AgentEvent) => void;
  runSubagent?: (opts: {
    name?: string;
    typeName: "research" | "self";
    role: string;
    prompt: string;
  }) => Promise<string>;
  runAggregate?: (instruction: string, resultsText: string) => Promise<string>;
}

export interface ToolImageAttachment {
  mimeType: string;
  dataUrl: string;
  savedPath?: string;
}

export interface ToolExecutionResult {
  /** Set by built-in status tools from live task state, never from command output. */
  pendingPoll?: boolean;
  /** Only set by a memory tool after committing a change. */
  memoryUpdated?: boolean;
  text: string;
  images?: ToolImageAttachment[];
}

export type ToolOutput = string | ToolExecutionResult;

export function normalizeToolOutput(raw: ToolOutput): {
  text: string;
  images: ToolImageAttachment[];
} {
  if (typeof raw === "string") {
    return { text: raw, images: [] };
  }
  return {
    text: typeof raw.text === "string" ? raw.text : "",
    images: Array.isArray(raw.images) ? raw.images : [],
  };
}

export interface AgentTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  readOnly: boolean;
  parallelSafe?: boolean;
  mcpTarget?: { server: string; name: string };
  planAllowed: boolean;
  execute: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolOutput>;
}

export function toToolDefinition(tool: AgentTool): ToolDefinition {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  };
}

export function resolveWorkspacePath(workspacePath: string, inputPath: string): string {
  const trimmed = inputPath.trim();
  if (!trimmed) return workspacePath;
  // Windows absolute (C:\..., C:/..., \\server\...) or POSIX absolute (/...)
  if (/^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\") || trimmed.startsWith("/")) {
    return trimmed;
  }
  const sep = workspacePath.includes("\\") ? "\\" : "/";
  const base = workspacePath.replace(/[\\/]+$/, "");
  const rel = trimmed.replace(/^[\\/]+/, "").replace(/[\\/]+/g, sep);
  return `${base}${sep}${rel}`;
}

export function normalizedPath(p: string): string {
  const s = p.replace(/\\/g, "/");
  const prefix = s.startsWith("//") ? "//" : s.startsWith("/") ? "/" : "";
  const floor = prefix === "//" ? 2 : /^[A-Za-z]:\//.test(s) ? 1 : 0;
  const stack: string[] = [];
  for (const part of s.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > floor) stack.pop();
    } else stack.push(part);
  }
  return prefix + stack.join("/");
}

export function isPathInsideWorkspace(workspacePath: string, targetPath: string): boolean {
  if (!workspacePath.trim()) return false;
  const normWs = pathKey(normalizedPath(workspacePath));
  const normTarget = pathKey(normalizedPath(resolveWorkspacePath(workspacePath, targetPath)));
  return normTarget === normWs || normTarget.startsWith(normWs.endsWith("/") ? normWs : normWs + "/");
}
