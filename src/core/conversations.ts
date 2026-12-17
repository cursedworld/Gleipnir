import type { HostBridge } from "./bridge";
import type { AssistantTurnMetrics } from "./events";
import type { ChatMessage } from "./llm";
import type { AgentMode } from "./systemPrompt";
import type { ArtifactInfo, StepItem } from "./tools/types";

export interface ChatAttachment {
  id: string;
  name: string;
  path: string;
  mimeType: string;
  isImage: boolean;
  size: number;
  dataUrl?: string;
}

export type UiTimelineItem =
  | {
      id: string;
      kind: "user";
      content: string;
      attachments?: ChatAttachment[];
      createdAt: number;
    }
  | {
      id: string;
      kind: "assistant";
      content: string;
      reasoning?: string;
      metrics?: AssistantTurnMetrics;
      createdAt: number;
    }
  | {
      id: string;
      kind: "tool";
      callId: string;
      name: string;
      argumentsRaw: string;
      output?: string;
      images?: string[];
      isError?: boolean;
      done: boolean;
    }
  | { id: string; kind: "plan"; plan: string; path: string; approved?: boolean }
  | {
      id: string;
      kind: "subagent";
      subagentId: string;
      role: string;
      typeName: string;
      prompt: string;
      output?: string;
      done: boolean;
      nestedTools: Array<{ name: string; argumentsRaw: string; output?: string; isError?: boolean }>;
    }
  | { id: string; kind: "notice"; text: string; isError?: boolean; action?: "continue" };

export interface ConversationData {
  id: string;
  title: string;
  workspacePath: string;
  mode: AgentMode;
  createdAt: number;
  updatedAt: number;
  lastCompactedAt?: number;
  messages: ChatMessage[];
  uiItems: UiTimelineItem[];
  steps: StepItem[];
  artifacts: ArtifactInfo[];
}

export interface ConversationSummary {
  id: string;
  title: string;
  updatedAt: number;
  workspacePath: string;
}

function joinPath(base: string, ...parts: string[]): string {
  const sep = base.includes("\\") ? "\\" : "/";
  return [base.replace(/[\\/]+$/, ""), ...parts].join(sep);
}

export function createEmptyConversation(
  workspacePath: string,
  mode: AgentMode = "auto",
): ConversationData {
  const now = Date.now();
  const id = `chat_${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  return {
    id,
    title: "Новый чат",
    workspacePath,
    mode,
    createdAt: now,
    updatedAt: now,
    messages: [],
    uiItems: [],
    steps: [],
    artifacts: [],
  };
}

export async function getConversationArtifactsDir(
  bridge: HostBridge,
  conversationId: string,
): Promise<string> {
  const appData = await bridge.getAppDataDir();
  return joinPath(appData, "brain", conversationId);
}

export async function saveConversation(bridge: HostBridge, conv: ConversationData): Promise<void> {
  const appData = await bridge.getAppDataDir();
  const file = joinPath(appData, "conversations", `${conv.id}.json`);
  await bridge.fsWriteText(file, JSON.stringify(conv, null, 2), true, false);
}

export async function loadConversation(
  bridge: HostBridge,
  id: string,
): Promise<ConversationData | null> {
  const appData = await bridge.getAppDataDir();
  const file = joinPath(appData, "conversations", `${id}.json`);
  try {
    const { content } = await bridge.fsReadText(file);
    return JSON.parse(content) as ConversationData;
  } catch {
    return null;
  }
}

export async function listConversations(bridge: HostBridge): Promise<ConversationSummary[]> {
  const appData = await bridge.getAppDataDir();
  const dir = joinPath(appData, "conversations");
  try {
    const stat = await bridge.fsStat(dir);
    if (!stat.exists) return [];
    const entries = await bridge.fsListDir(dir);
    const out: ConversationSummary[] = [];
    for (const ent of entries) {
      if (ent.is_dir || !ent.name.endsWith(".json")) continue;
      try {
        const { content } = await bridge.fsReadText(ent.path);
        const parsed = JSON.parse(content) as ConversationData;
        out.push({
          id: parsed.id,
          title: parsed.title || parsed.id,
          updatedAt: parsed.updatedAt || parsed.createdAt || 0,
          workspacePath: parsed.workspacePath || "",
        });
      } catch {
        // skip corrupted file
      }
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt);
    return out;
  } catch {
    return [];
  }
}

export async function deleteConversation(bridge: HostBridge, id: string): Promise<void> {
  const appData = await bridge.getAppDataDir();
  const file = joinPath(appData, "conversations", `${id}.json`);
  try {
    await bridge.fsRemoveFile(file);
  } catch {
    // ignore missing file
  }
}
