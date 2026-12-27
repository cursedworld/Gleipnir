import { parseAppData } from "./dataMigration";
import { reconcileJobs } from "./shellInbox";
import type { TurnActivity } from "./activity";
import type { ReviewReport } from "./selfReview";
import type { HostBridge } from "./bridge";
import { pruneOldImagesInMessages } from "./context";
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
      continuation?: boolean;
      activity?: TurnActivity;
      durationMs?: number;
      routes?: Record<string, import("./routing").RouteTrace>;
      tasks?: import("./background").TaskRow[];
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
      memoryUpdated?: boolean;
      action?: TurnActivity;
      callId: string;
      name: string;
      argumentsRaw: string;
      output?: string;
      images?: string[];
      imagePaths?: string[];
      isError?: boolean;
      done: boolean;
    }
  | { id: string; kind: "plan"; plan: string; path: string; approved?: boolean }
  | {
      id: string;
      kind: "subagent";
      action?: TurnActivity;
      subagentId: string;
      name?: string;
      started?: number;
      ended?: number;
      outcome?: "failed" | "cancelled" | "interrupted";
      trace?: import("./workerInfo").WorkerTrace;
      role: string;
      typeName: string;
      prompt: string;
      output?: string;
      done: boolean;
      nestedTools: Array<{ name: string; argumentsRaw: string; output?: string; isError?: boolean }>;
    }
  | { id: string; kind: "requirements"; report: import("./requirements").Checklist }
  | { id: string; kind: "review"; report: ReviewReport; checkpointId: string }
  | { id: string; kind: "notice"; text: string; isError?: boolean; action?: "continue"; checkpointId?: string };

export interface ConversationData {
  shellJobs?:import("./shellInbox").ShellJob[];
  usageDays?: import("./tokenStats").Bucket[];
  id: string;
  title: string;
  workspacePath: string;
  mode: AgentMode;
  createdAt: number;
  updatedAt: number;
  // Present only until the turn finishes, is cancelled, or is dismissed.
  recovery?: { pendingTool?: string; checkpointId?: string };
  lastCompactedAt?: number;
  lastContextTokens?: number;
  selection?: { saved: number; files: number; fragments?: { text: string; tokens: number }[] };
  pinnedMemory?: string;
  messages: ChatMessage[];
  uiItems: UiTimelineItem[];
  steps: StepItem[];
  artifacts: ArtifactInfo[];
}

export interface ConversationSummary {
  interrupted?: boolean;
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
  if (!validId(conversationId)) throw Error("Invalid conversation ID");
  return joinPath(appData, "brain", conversationId);
}

function validId(id:string) {
  return typeof id==="string" && /^[a-z0-9_-]{1,160}$/i.test(id) && !/^index$/i.test(id);
}
let pending = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const result = pending.then(fn);
  pending = result.then(() => {}, () => {});
  return result;
}
export function saveConversation(bridge:HostBridge, conv:ConversationData, updateIndex=true) {
  return serialized(() => saveUnlocked(bridge,conv,updateIndex));
}
export function listConversations(bridge:HostBridge) {
  return serialized(() => listUnlocked(bridge));
}
export function deleteConversation(bridge:HostBridge,id:string) {
  return serialized(() => deleteUnlocked(bridge,id));
}

const INDEX_FILENAME = "index.json";

export function slimConversationForDisk(conv: ConversationData): ConversationData {
  const slimMessages = pruneOldImagesInMessages(conv.messages, 2);
  const slimUiItems: UiTimelineItem[] = conv.uiItems.map((item) => {
    if (item.kind === "tool" && item.imagePaths && item.images && item.imagePaths.length === item.images.length && item.imagePaths.every(Boolean)) {
      const { images: _omit, ...rest } = item;
      return rest;
    }
    if (item.kind === "user" && item.attachments && item.attachments.length > 0) {
      const slimAtts = item.attachments.map((att) => {
        if (att.isImage && att.path && att.dataUrl) {
          const { dataUrl: _omit, ...rest } = att;
          return rest;
        }
        return att;
      });
      return { ...item, attachments: slimAtts };
    }
    return item;
  });
  return {
    ...conv,
    messages: slimMessages,
    uiItems: slimUiItems,
  };
}

function summaryFromConv(conv: ConversationData): ConversationSummary {
  return {
    id: conv.id,
    interrupted: !!conv.recovery,
    title: conv.title || conv.id,
    updatedAt: conv.updatedAt || conv.createdAt || 0,
    workspacePath: conv.workspacePath || "",
  };
}

function parseConversation(content: string, id: string, appData: string): ConversationData | null {
  const chat = parseAppData(content, appData) as ConversationData | null;
  if (!validId(id) || !chat || chat.id !== id || typeof chat.workspacePath !== "string" ||
      typeof chat.title !== "string" || !Array.isArray(chat.messages) || !Array.isArray(chat.uiItems) ||
      !Array.isArray(chat.steps) || !Array.isArray(chat.artifacts)) return null;
  if (chat.shellJobs !== undefined) {
    if (!Array.isArray(chat.shellJobs)) {
      chat.shellJobs = undefined;
    } else {
      chat.shellJobs = chat.shellJobs.filter((j) =>
        !!j && typeof j === "object" && typeof j.id === "string" && typeof j.chat === "string" &&
        typeof j.turn === "string" && typeof j.command === "string" &&
        typeof j.started === "number" && typeof j.changed === "number" &&
        ["finite", "server", "input"].includes(j.kind) &&
        ["running", "finished", "unknown"].includes(j.state),
      );
    }
  }
  return chat;
}

async function readIndexFile(bridge: HostBridge, dir: string, appData: string): Promise<ConversationSummary[] | null> {
  const indexPath = joinPath(dir, INDEX_FILENAME);
  try {
    const stat = await bridge.fsStat(indexPath);
    if (!stat.exists || stat.is_dir) return null;
    const { content } = await bridge.fsReadText(indexPath);
    const parsed = parseAppData(content, appData);
    if (!Array.isArray(parsed) || !parsed.every((s) =>
      s && validId(s.id) && typeof s.title === "string" &&
      typeof s.workspacePath === "string" && typeof s.updatedAt === "number"
    )) return null;
    return parsed as ConversationSummary[];
  } catch {
    return null;
  }
}

async function writeIndexFile(
  bridge: HostBridge,
  dir: string,
  summaries: ConversationSummary[],
): Promise<void> {
  const sorted = [...summaries].sort((a, b) => b.updatedAt - a.updatedAt);
  const indexPath = joinPath(dir, INDEX_FILENAME);
  try {
    await bridge.fsWriteText(indexPath, JSON.stringify(sorted), true, false, true);
  } catch {
    // best-effort index write
  }
}

async function saveUnlocked(
  bridge: HostBridge,
  conv: ConversationData,
  updateIndex = true,
): Promise<void> {
  if (!validId(conv.id)) throw Error("Invalid conversation ID");
  const appData = await bridge.getAppDataDir();
  const dir = joinPath(appData, "conversations");
  const file = joinPath(dir, `${conv.id}.json`);
  const slim = slimConversationForDisk(conv);
  const json = JSON.stringify(slim);
  if (new TextEncoder().encode(json).length > 32*1024*1024) throw Error("Conversation exceeds 32 MiB");
  await bridge.fsWriteText(file, json, true, false, true);

  // During a turn only the chat changes. listConversations detects newer files.
  if (!updateIndex) return;
  const existing = await readIndexFile(bridge, dir, appData);
  if (existing) {
    const next = existing.filter((s) => s.id !== conv.id);
    next.push(summaryFromConv(conv));
    await writeIndexFile(bridge, dir, next);
  }
}

async function loadUnlocked(
  bridge: HostBridge,
  id: string,
): Promise<ConversationData | null> {
  if (!validId(id)) return null;
  const appData = await bridge.getAppDataDir();
  const file = joinPath(appData, "conversations", `${id}.json`);
  try {
    const { content } = await bridge.fsReadText(file);
    return parseConversation(content, id, appData);
  } catch {
    return null;
  }
}

export function loadConversation(
  bridge: HostBridge,
  id: string,
): Promise<ConversationData | null> {
  return serialized(() => loadUnlocked(bridge, id));
}

async function listUnlocked(bridge: HostBridge): Promise<ConversationSummary[]> {
  const appData = await bridge.getAppDataDir();
  const dir = joinPath(appData, "conversations");
  try {
    const stat = await bridge.fsStat(dir);
    if (!stat.exists) return [];
    const entries = await bridge.fsListDir(dir);
    const chatFiles = entries.filter(
      (ent) => !ent.is_dir && ent.name.endsWith(".json") && ent.name !== INDEX_FILENAME,
    );

    // A crash can occur between committing the chat and refreshing its index.
    const index = entries.find((entry) => entry.name === INDEX_FILENAME);
    const cached = index && !chatFiles.some((f) => f.modified_ms > index.modified_ms)
      ? await readIndexFile(bridge, dir, appData) : null;
    if (cached && cached.length === chatFiles.length) {
      const fileIds = new Set(chatFiles.map((f) => f.name.slice(0, -5)));
      if (cached.every((s) => fileIds.has(s.id))) {
        return [...cached].sort((a, b) => b.updatedAt - a.updatedAt);
      }
    }

    const out: ConversationSummary[] = [];
    for (const ent of chatFiles) {
      try {
        const { content } = await bridge.fsReadText(ent.path);
        const parsed = parseConversation(content, ent.name.slice(0, -5), appData);
        if (parsed) out.push(summaryFromConv(parsed));
      } catch {
        // skip corrupted file
      }
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt);
    await writeIndexFile(bridge, dir, out);
    return out;
  } catch {
    return [];
  }
}

async function deleteUnlocked(bridge: HostBridge, id: string): Promise<void> {
  if (!validId(id)) throw Error("Invalid conversation ID");
  const appData = await bridge.getAppDataDir();
  const dir = joinPath(appData, "conversations");
  const file = joinPath(dir, `${id}.json`);
  try {
    await bridge.fsRemoveFile(file);
  } catch (error) {
    if ((await bridge.fsStat(file)).exists) throw error;
  }
  const existing = await readIndexFile(bridge, dir, appData);
  if (existing) {
    await writeIndexFile(
      bridge,
      dir,
      existing.filter((s) => s.id !== id),
    );
  }
}

export function recordShellExit(bridge:HostBridge,chat:string,row:import("./bridge").ShellTaskStatus) {
  return serialized(async()=>{
    const conv=await loadUnlocked(bridge,chat);
    if(!conv?.shellJobs?.some(j=>j.id===row.task_id && j.state==="running"))return;
    const shellJobs=conv.shellJobs.map(j=>j.id===row.task_id ? reconcileJobs([j],[row])[0] : j);
    await saveUnlocked(bridge,{...conv,shellJobs},false);
  });
}
