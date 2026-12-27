import { gpuEngine } from "../core/basaltEngine";
import {projectNotes, selectNotes} from "../core/projectNotes";
import {lab} from "../core/performance";
import {createVerifier} from "../core/verification";
import {worktrees} from "../core/worktrees";
import { ShellInbox, consumeJobs, reconcileJobs } from "../core/shellInbox";
import {recordShellExit} from "../core/conversations";
import { resourceStatus, probeNode } from "../core/fleet";
import { cpuPort, cpuReserve } from "../core/cpu";
import { tuneCpu, type CpuTrial } from "../core/cpuTune";
import { approveTransfer } from "./clusterApproval";
import { assignment, trusted } from "../core/cluster";
import { localDay } from "../core/tokenStats";
import { taskKey, traceOf, type WorkerProgress } from "../core/workerInfo";
import { UsageArchive } from "../core/usageArchive";
import { UsageCompare } from "../core/usageCompare";
import {interruptTasks,type TaskQueue} from "../core/background";
import {SlotGuard} from "../core/resourceGuard";
import { criticChanges, observeInput, reviewData } from "../core/selfReview";
import { DataReview } from "../core/dataReview";
import { openExperience } from "../core/experience";
import { createCodeTools } from "../core/tools/codeTools";
import { isTauri } from "@tauri-apps/api/core";
import { createMapTool, createIndexTool, formatIndex, projectIndex, relatedChecks } from "../core/projectIndex";
import { loopback,selfReview } from "../core/selfReview";
import { trackEdits, type TurnActivity } from "../core/activity";
import { checkpoints } from "../core/checkpoints";
import { criticalMemory, vramThreshold, type Resources } from "../core/resourceGuard";
import { create, type StoreApi } from "zustand";
import { TauriBridge } from "../bridge/tauriBridge";
import { runAgent, type AgentEvent, type ApprovalState } from "../core/agent";
import type { BasaltSetup, HostBridge, ShellTaskStatus } from "../core/bridge";
import { compactMessagesIfNeeded, estimateTotalTokens, findSafeCompactionSplit } from "../core/context";
import {
  createEmptyConversation,
  deleteConversation,
  getConversationArtifactsDir,
  listConversations,
  loadConversation,
  saveConversation,
  type ChatAttachment,
  type ConversationData,
  type ConversationSummary,
  type UiTimelineItem,
} from "../core/conversations";
import { estimateTokens, LlmClient, type ChatContentPart, type ChatMessage } from "../core/llm";
import {
  distillLessonsFromConversation,
  loadMemoryBundle,
  saveMemoryText,
  reviseLessons,
  upsertLessonEntries,
  type DistilledLesson,
  type MemoryBundle,
} from "../core/memory";
import { McpHub, type McpServerStatus } from "../core/mcp";
import { createRoutes, skillVersion } from "../core/routePlan";
import { McpGate } from "../core/mcpPolicy";
import { projectKey, type Preference } from "../core/routing";
import {
  importAntigravityPluginMcps,
  importExternalMcps,
  loadMcpConfig,
  saveMcpConfig,
  type McpConfigFile,
  type McpServerConfigEntry,
} from "../core/mcpConfig";
import { DEFAULT_MODEL_CONFIG, ModelManager, type ModelStatusSnapshot } from "../core/model";
import { recordResponse, sampleHardware, startBasaltMonitor } from "../core/basaltMetrics";
import { fetchStrataMetrics, type StrataMetricsSnapshot } from "../core/strataMetrics";
import {
  taskEffort,
  applyProfileToModelSettings,
  basaltProfile,
  samePack,
  ensureProjectForPath,
  getDefaultSettings,
  loadSettings,
  profileFromModelSettings,
  saveSettings,
  syncActiveModelSettings,
  type AppSettings,
  type ExecutionPolicy,
  type LocalModelProfile,
  type ThinkingEffort,
  type UiLanguage,
} from "../core/settings";
import {
  ensureBundledSkills,
  getSkillRootsForWorkspace,
  loadSkills,
  skillRootRevision,
  type SkillEntry,
} from "../core/skills";
import { createMemoryTools } from "../core/tools/memoryTools";
import { createWebTools } from "../core/tools/webTools";
import type { ApprovalDecision, ApprovalRequest, QuestionItem } from "../core/tools/types";
import i18n from "../i18n";

export type RightTab = "changes" | "files" | "artifacts" | "model" | "tasks";
export type SettingsSection = "cluster" | "model" | "memory" | "skills" | "mcp" | "general";

export interface PendingApproval {
  request: ApprovalRequest;
  resolve: (decision: ApprovalDecision) => void;
}

export interface PendingQuestion {
  questions: QuestionItem[];
  resolve: (answer: string) => void;
}

const bridge: HostBridge = new TauriBridge();
const llm = new LlmClient(bridge);
const usageArchive = new UsageArchive(bridge);
const usageCompare = new UsageCompare();

let activeTiming: { chat: string; turn: string; day?: string; model?: string } | undefined;
let settingsUpdateQueue: Promise<void> = Promise.resolve();
let shellListenersAttached = false;
llm.onRequestStart=()=>lab.current?.admit()??(()=>{});
llm.onTrialRetry=()=>{
  const trial=lab.current;
  return cause=>{if(trial && trial===lab.current) trial.row[cause]++;};
};
llm.onUsage = opts => {
  const trial=lab.current;
  // Capture ownership before queuing. A late cancellation belongs to its original chat.
  const chat = useAppStore.getState().activeConversation;
  return response => {
    if (activeTiming && activeTiming.chat === chat.id && !opts.scope?.worker &&
        (!opts.scope?.kind || opts.scope.kind === "main")) {
      activeTiming.day = localDay(new Date());
      activeTiming.model = opts.model;
    }
    if(trial && trial===lab.current)trial.usage(response,opts.scope);
    usageCompare.record(opts.baseUrl, response);
    void usageArchive.record(chat, opts.model, response, opts.scope).catch(() => {
      useAppStore.setState({ usageWarning: true });
    });
  };
};

export async function readUsage(signal: AbortSignal) {
  const { conversations, activeConversation } = useAppStore.getState();
  const ids = conversations.map(c => c.id).concat(activeConversation.id);
  return usageArchive.read(ids, async id =>
    id === activeConversation.id ? activeConversation : loadConversation(bridge,id), signal);
}

export function usageBaseline(endpoint: string) {
  return usageCompare.baseline(endpoint);
}

export function compareUsage(restart = false) {
  const { settings, modelStatus, isRunning } = useAppStore.getState();
  if (settings.model.provider !== "basalt" || modelStatus.state !== "ready" || isRunning)
    throw Error("Wait for idle Basalt");
  return usageCompare.sample(bridge, settings.model.baseUrl, restart);
}

let currentShell:ShellInbox|undefined;
const owners=new Map<string,string>();
export function continueShell(id:string){currentShell?.release(id)}
export async function writeShell(id:string,input:string){await bridge.shellWriteStdin(id,input+"\n")}
let currentQueue:TaskQueue|undefined;
const slots = new SlotGuard();
llm.slots=()=>{
  const state=useAppStore.getState();
  return lab.limit(slots.slots(),state.settings.model.slotMode,state.pendingRestartForContext);
};
let tuning:AbortController|undefined;
const modelManager = new ModelManager(bridge, DEFAULT_MODEL_CONFIG);
const mcpHub = new McpHub(bridge);
const mcpGate = new McpGate();

let abortController: AbortController | null = null;
let metricsIntervalId: ReturnType<typeof setInterval> | null = null;
let metricsInFlight = false;
let probing = false;
let criticalSamples = 0;
let skillRevision = "";
let skillScan: { conditional:boolean; workspace: string; settings: AppSettings["skills"]; promise: Promise<void> } | undefined;
let initialization: Promise<void> | undefined;
let chatContextReady: Promise<unknown> = Promise.resolve();
const approvalStatesByChat = new Map<string, ApprovalState>();

function syncModelManagerConfig(m: AppSettings["model"]): void {
  llm.includeUsage = m.provider !== "strata";
  modelManager.updateConfig({
    provider: m.provider,
    cpu: m.cpu,
    writeLogs: m.writeLogs,
    basaltLogs: m.basaltLogs,
    minRamMiB: m.minRamMiB,
    minVramMiB: m.minVramMiB,
    modelIdOverride: m.modelIdOverride,
    baseUrl: m.baseUrl,
    basaltModelPath: m.basaltModelPath,
    speedProfile: m.speedProfile,
    fastRouting: m.fastRouting,
    slotMode: m.slotMode,
    scriptPath: m.scriptPath,
    scriptArgs: m.scriptArgs,
    ecoMode: m.ecoMode,
    maxContext: m.maxContext,
    kvFormat: m.kvFormat,
    customVramReserveMib: m.customVramReserveMib,
    temperature: m.temperature,
    topP: m.topP,
    topK: m.topK,
    minP: m.minP,
    thinkingEffort: m.thinkingEffort,
    reasoningBudgetTokens: m.reasoningBudgetTokens,
    draftConf: m.draftConf,
    specTokens: m.specTokens,
    learnExperts: m.learnExperts,
    idleUnloadS: m.idleUnloadS,
    lazyLoad: m.lazyLoad,
    fitMaxTokens: m.fitMaxTokens,
    engineSilenceS: m.engineSilenceS,
    undeclaredToolCalls: m.undeclaredToolCalls,
    apiMonitor: m.apiMonitor,
    visionEnabled: m.visionEnabled,
    visionMmprojPath: m.visionMmprojPath,
    visionDevice: m.visionDevice,
    visionMaxTokens: m.visionMaxTokens,
  });
}

export function validateEndpoint(model: Pick<AppSettings["model"], "provider" | "baseUrl">) {
  if (model.provider === "cpu") return cpuPort(model.baseUrl);
  let url: URL | undefined;
  try { url = new URL(model.baseUrl); } catch { /* reported below */ }
  if (!url || !["http:", "https:"].includes(url.protocol) || url.search || url.hash || url.username || url.password)
    throw Error("Base URL · http(s)://host:port/v1");
}

function hasEngineSettingsChanged(a: AppSettings["model"], b: AppSettings["model"]): boolean {
  return (
    a.provider !== b.provider ||
    a.baseUrl !== b.baseUrl ||
    JSON.stringify(a.scriptArgs) !== JSON.stringify(b.scriptArgs) ||
    JSON.stringify(a.cpu) !== JSON.stringify(b.cpu) ||
    a.writeLogs !== b.writeLogs ||
    (a.provider === "basalt" && a.basaltLogs !== b.basaltLogs) ||
    a.basaltModelPath !== b.basaltModelPath ||
    a.fastRouting !== b.fastRouting ||
    a.speedProfile !== b.speedProfile ||
    a.slotMode !== b.slotMode ||
    a.scriptPath !== b.scriptPath ||
    (a.provider === "basalt" && a.minRamMiB !== b.minRamMiB) ||
    a.maxContext !== b.maxContext ||
    a.kvFormat !== b.kvFormat ||
    a.ecoMode !== b.ecoMode ||
    a.customVramReserveMib !== b.customVramReserveMib ||
    a.specTokens !== b.specTokens ||
    a.learnExperts !== b.learnExperts ||
    a.draftConf !== b.draftConf ||
    a.idleUnloadS !== b.idleUnloadS ||
    a.lazyLoad !== b.lazyLoad ||
    a.fitMaxTokens !== b.fitMaxTokens ||
    a.engineSilenceS !== b.engineSilenceS ||
    a.undeclaredToolCalls !== b.undeclaredToolCalls ||
    a.apiMonitor !== b.apiMonitor ||
    a.visionEnabled !== b.visionEnabled ||
    a.visionMmprojPath !== b.visionMmprojPath ||
    a.visionDevice !== b.visionDevice ||
    a.visionMaxTokens !== b.visionMaxTokens
  );
}

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

function joinPath(base: string, ...parts: string[]): string {
  const sep = base.includes("\\") ? "\\" : "/";
  return [base.replace(/[\\/]+$/, ""), ...parts.map((p) => p.replace(/^[\\/]+|[\\/]+$/g, ""))].join(
    sep,
  );
}

function sanitizeFileName(name: string): string {
  return name.replace(/[<>:"/\\|?*]+/g, "_").replace(/^\.+/, "") || "attachment";
}

function dataUrlToBase64(dataUrl: string): string {
  const comma = dataUrl.indexOf(",");
  return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
}

interface SendOptions {
  planItemId?: string;
  resume?: boolean;
  continuation?: boolean;
  onAccepted?: () => void;
}

interface AppStoreState {
  initialized: boolean;
  checkpointBusy: boolean;
  checkpointId: string | null;
  checkpointRevision: number;
  checkpointPath?: string;
  showCheckpoint: (id: string, path?: string) => void;
  applyWorkerTree:(workspace:string,id:string,token:string)=>Promise<void>;
  resources: Resources | null;
  guardAlert: string | null;
  refreshResources: () => Promise<void>;
  bridge: HostBridge;
  settings: AppSettings;
  skills: SkillEntry[];
  memoryBundle: MemoryBundle | null;
  noteSelection?:{chat:string;workspace:string;ids:string[];tokens?:number;error?:boolean};
  mcpConfig: McpConfigFile;
  mcpStatuses: McpServerStatus[];
  mcpTools: Array<{
    server: string;
    name: string;
    description: string;
    inputSchema?: Record<string, unknown>;
  }>;
  mcpPromptSection: string;
  modelStatus: ModelStatusSnapshot;
  generationSlots?: number;
  secondSlotReady?: boolean;
  cpuTune?:{id:string;trials:CpuTrial[];index:number;running:boolean;best?:string;error?:string};
  optimizeCpu:()=>Promise<void>;
  cancelCpuTune:()=>void;
  slotWarning?: boolean;
  usageWarning?: boolean;
  monitorMetrics: StrataMetricsSnapshot | null;
  lastTps: number;
  responseTiming?: { prepMs: number; firstTokenMs?: number; textMs?: number; cached?: number };
  cpuPeakMiB?: number;
  performanceSamples: import("../core/basaltSpeed").SpeedSample[];
  liveTps: number;
  liveGeneratedTokens: number;
  lastContextTokens: number;
  reviewing: boolean;
  phase: import("../core/intelligence").Phase | null;
  isCompacting: { beforeTokens: number; reason: "auto" | "manual" } | null;
  pendingRestartForContext: boolean;

  leftSidebarOpen: boolean;
  rightPanelOpen: boolean;
  rightTab: RightTab;
  settingsOpen: boolean;
  settingsSection: SettingsSection;

  conversations: ConversationSummary[];
  activeConversation: ConversationData;
  streamingText: string;
  isRunning: boolean;
  taskStartedAt?: number;
  pendingApproval: PendingApproval | null;
  pendingQuestion: PendingQuestion | null;

  tasks: (ShellTaskStatus & {changed?:number})[];

  init: () => Promise<void>;
  toggleLeftSidebar: () => void;
  setRightPanelOpen: (open: boolean) => void;
  openRightTab: (tab: RightTab) => void;
  setRightTab: (tab: RightTab) => void;
  openSettings: (section?: SettingsSection) => void;
  setSettingsOpen: (open: boolean) => void;

  addProject: (folderPath: string) => Promise<void>;
  removeProject: (projectId: string) => Promise<void>;
  selectProject: (projectPath: string) => Promise<void>;

  newChat: (projectPath?: string) => Promise<void>;
  selectChat: (id: string) => Promise<void>;
  renameChat: (id: string, title: string) => Promise<void>;
  deleteChat: (id: string) => Promise<void>;

  dismissRecovery: () => Promise<void>;
  activateChat: (conversation: ConversationData) => Promise<void>;
  sendMessage: (text: string, attachments?: ChatAttachment[], options?: SendOptions) => Promise<void>;
  proceedPlan: (planItemId: string) => Promise<void>;
  compactActiveChat: () => Promise<void>;
  workerProgress: Record<string, WorkerProgress>;
  workerFocus?: { chat: string; key?: string };
  showWorker: (key?: string) => void;
  runWaitingLocally:(turn:string,id:string)=>void;
  moveWorker: (turn:string,id:string,node:string)=>void;
  cancelWorker: (turn:string,id:string)=>void;
  stopAgent: (reason?: "memory") => void;
  resolveApproval: (decision: ApprovalDecision) => void;
  resolveQuestion: (answer: string) => void;

  setContextPreset: (maxContext: number) => Promise<void>;
  setThinkingEffort: (effort: ThinkingEffort) => Promise<void>;
  setAutoCompact: (enabled: boolean, percent?: number) => Promise<void>;
  setExecutionPolicy: (policy: ExecutionPolicy) => Promise<void>;
  setup: { running: boolean; action?: BasaltSetup["action"]; message: string; error?: boolean; exe?: string };
  setupBasalt: (options: BasaltSetup) => Promise<void>;
  switchEngine: (id: string) => Promise<void>;
  switchActiveModel: (modelId: string) => Promise<void>;
  addModelProfile: (profile: Omit<LocalModelProfile, "id">, switchTo?: boolean) => Promise<string>;
  updateModelProfile: (profile: LocalModelProfile) => Promise<void>;
  deleteModelProfile: (modelId: string) => Promise<void>;
  startModel: () => Promise<void>;
  stopModel: () => Promise<void>;
  restartModel: () => Promise<void>;
  getModelLogTail: (lines?: number) => Promise<string>;
  refreshStrataMetrics: () => Promise<void>;

  reloadSkills: (onlyIfChanged?: boolean) => Promise<void>;
  confirmResult:(entry:import("../core/routing").RouteItem)=>Promise<void>;
  setRoutePreference:(id:string,patch?:Preference)=>Promise<void>;
  trustSkill:(skill:SkillEntry)=>Promise<void>;
  toggleSkill: (skill: SkillEntry, enabled: boolean) => Promise<void>;
  reloadMemory: () => Promise<void>;
  saveProjectMemory: (content: string) => Promise<void>;
  saveGlobalMemory: (content: string) => Promise<void>;
  saveChatPinnedMemory: (content: string) => Promise<void>;
  addManualLesson: (scope: "project" | "global", topic: string, text: string) => Promise<void>;
  deleteLesson: (scope: "project" | "global", rawLine: string) => Promise<void>;
  setAutoLearnEnabled: (enabled: boolean) => Promise<void>;
  extractLessonsFromActiveChat: () => Promise<DistilledLesson[]>;
  updateSettings: (next: AppSettings) => Promise<void>;
  setLanguage: (lang: UiLanguage) => Promise<void>;
  saveMcpConfigObj: (cfg: McpConfigFile) => Promise<void>;
  upsertMcpServer: (name: string, entry: McpServerConfigEntry, prevName?: string) => Promise<void>;
  toggleMcpServer: (name: string, enabled: boolean) => Promise<void>;
  deleteMcpServer: (name: string) => Promise<void>;
  reconnectMcpServer: (name: string) => Promise<void>;
  importPluginMcps: () => Promise<number>;
  importAllExternalMcps: () => Promise<{ addedCount: number; addedNames: string[] }>;

  refreshTasks: () => Promise<void>;
  killTask: (taskId: string) => Promise<void>;
}

type AppStore = StoreApi<AppStoreState>;

async function writableMemory(state: AppStoreState): Promise<MemoryBundle> {
  const chat = state.activeConversation;
  const bundle = state.memoryBundle ?? await loadMemoryBundle(bridge, chat.workspacePath, chat.pinnedMemory);
  if(bundle.workspace!==chat.workspacePath)throw Error("Project changed. Reload memory.");
  if (bundle.readErrors.length) throw new Error(bundle.readErrors.join("\n"));
  return bundle;
}

function settleInterrupted(chat: ConversationData): ConversationData {
  if (!chat.recovery) return chat;
  return {
    ...chat,
    uiItems: chat.uiItems.map((item) =>
      item.kind==="user" && item.tasks ? {...item,tasks:interruptTasks(item.tasks)} :
      item.kind === "requirements"
        ? {
            ...item,
            report: {
              ...item.report,
              review: item.report.review === "requested" ? "unavailable" : item.report.review,
              rows: item.report.rows.map((r) => ({
                ...r,
                state: r.state === "pending" ? "unchecked" : r.state,
                checks: r.checks.map((c) => (c.state === "pending" ? { ...c, state: "stale" } : c)),
              })),
            },
          } :
      item.kind === "subagent" && !item.done
        ? { ...item, done: true, outcome: "interrupted", ended: chat.updatedAt } :
      item.kind === "tool" && !item.done
        ? { ...item, done: true, isError: true, output: i18n.t("chat.interruptedTool") }
        : item,
    ),
  };
}

async function withRunLock(
  get: AppStore["getState"],
  set: AppStore["setState"],
  run: (controller: AbortController) => Promise<void>,
) {
  if (get().isRunning || get().checkpointBusy) return;
  const controller = new AbortController();
  abortController = controller;
  set({ isRunning: true, workerProgress: {} });
  try {
    await run(controller);
  } catch (error) {
    const chat = settleInterrupted(get().activeConversation);
    set({
      activeConversation: {
        ...chat,
        uiItems: [...chat.uiItems, {
          id: makeId("err"), kind: "notice", text: String(error), isError: true,
        }],
      },
    });
  } finally {
    // Uncaught errors and early exits must also release the per-turn slot cap.
    lab.finish(false);
    modelManager.setBusy(false);
    const clock = activeTiming;
    activeTiming = undefined;
    const start = get().taskStartedAt;
    if (clock && start !== undefined) {
      const durationMs = Math.max(0, Math.floor(performance.now() - start));
      const chat = get().activeConversation;
      if (chat.id === clock.chat) {
        const completed = { ...chat, uiItems: chat.uiItems.map(item =>
          item.kind === "user" && item.id === clock.turn ? { ...item, durationMs } : item) };
        set({ activeConversation: completed, taskStartedAt: undefined });
        await saveConversation(bridge, completed, true).catch(error => set(state => ({
          activeConversation: { ...state.activeConversation, uiItems: [...state.activeConversation.uiItems,
            { kind: "notice", id: makeId("err"), text: String(error), isError: true }] },
        })));
      }
      if (clock.model && clock.day) {
        await usageArchive.finishTask(clock.chat, clock.model, durationMs, clock.day)
          .catch(() => set({usageWarning:true}));
      }
    }
    await usageArchive.flush();
    if (!usageArchive.hasPending()) set({ usageWarning: false });
    abortController = null;
    set({
      isRunning: false, generationSlots:llm.slots(), taskStartedAt: undefined, workerProgress: {}, streamingText: "", liveTps: 0, liveGeneratedTokens: 0,
      reviewing: false, phase: null, isCompacting: null, pendingApproval: null, pendingQuestion: null,
    });
  }
}

const initialSettings = getDefaultSettings("");

export const useAppStore = create<AppStoreState>((set, get) => ({
  initialized: false,
  checkpointBusy: false,
  checkpointId: null,
  checkpointRevision: 0,
  applyWorkerTree: async (workspace, id, token) => {
    if (get().isRunning || get().checkpointBusy) throw Error(i18n.t("trees.wait"));
    let failed: unknown;
    await withRunLock(get,set,async controller=>{
      const chat=get().activeConversation;
      if(!isTauri() || chat.workspacePath!==workspace || chat.mode==="plan") throw Error("Check project and mode");
      const history=checkpoints(workspace);
      const point=await history.create("Git worktree · "+id.slice(0,8),true);
      const notice=(text:string,isError=false,checkpointId?:string)=>{
        set(({activeConversation:c})=>({activeConversation:{...c,uiItems:[...c.uiItems,
          {id:makeId("wt"),kind:"notice",text,isError,checkpointId}]}}));
      };
      try {
        controller.signal.throwIfAborted();
        const tree=await worktrees(workspace).apply(id,token,point.id);
        const verify=createVerifier({mode:get().settings.verification==="off"?"off":"check",
          changed:()=>history.changes(point.id),related:get().settings.smartContext?p=>relatedChecks(workspace,p):undefined},
          get().settings.model.baseUrl);
        await verify({
          mode:"auto",workspacePath:workspace,conversationId:chat.id,artifactsDir:"",bridge,signal:controller.signal,
          requestApproval:req=>new Promise(resolve=>{
            if(controller.signal.aborted) return resolve("deny");
            set({pendingApproval:{request:{...req,id:makeId("wt-check")},resolve}});
          }),
          emitEvent:ev=>{
            if(ev.type==="verification")notice(i18n.t("verification."+ev.state,{n:ev.count,command:ev.command??""}),
              !["passed","syntaxPassed"].includes(ev.state));
          },
          askQuestion:async()=>"",onSteps:()=>{},onPlan:()=>{},onArtifact:()=>{},signalStopAfterTool:()=>{},
        },false,async()=>{});
        if(tree.path)notice(i18n.t("trees.installed")+" · "+tree.path,false,point.id);
      } catch(e) {
        failed = e;
        notice(String(e),true);
      } finally {
        const result=await history.finish(point.id);
        if(result.count) set(s=>({checkpointId:point.id,checkpointRevision:s.checkpointRevision+1}));
        await saveConversation(bridge,get().activeConversation,true);
      }
    });
    if (failed !== undefined) throw failed;
  },
  showCheckpoint: (id, checkpointPath) => set((s) => ({
    checkpointPath,
    rightPanelOpen: true, rightTab: "changes", checkpointId: id,
    checkpointRevision: s.checkpointRevision + 1,
  })),
  resources: null,
  guardAlert: null,
  refreshResources: async () => {
    if (probing || !bridge.systemResources) return;
    probing = true;
    try {
      const resources = await bridge.systemResources();
      const { modelStatus, settings, monitorMetrics } = get();
      const monitor = settings.model.provider === "basalt" && modelStatus.state === "ready"
        ? monitorMetrics ?? startBasaltMonitor(modelStatus.modelId, modelStatus.launchedMaxContext ?? settings.model.maxContext)
        : null;
      set(monitor ? { resources, monitorMetrics: sampleHardware(monitor, resources) } : { resources });
      const owned = modelStatus.launchedMaxContext !== null &&
        (modelStatus.state === "ready" || modelStatus.state === "starting");
      if (owned && settings.model.provider==="cpu")
        set(s=>({cpuPeakMiB:Math.max(s.cpuPeakMiB??0,resources.ramTotal-resources.ramFree)}));
      const supported=owned && modelStatus.state==="ready" && modelStatus.serverSlots===2 && settings.model.provider==="basalt";
      slots.sample(resources,settings.model,supported,Date.now(),modelStatus.basaltPlan?.["vram-reserve-mib"]??0);
      lab.memory(resources);
      llm.kvBudget=modelStatus.launchedMaxContext ?? settings.model.maxContext;
      llm.refreshSlots();
      currentQueue?.refresh();
      set({generationSlots:llm.slots(),secondSlotReady:slots.slots()===2,slotWarning:slots.constrained});
      const gpu = settings.model.provider !== "cpu" && settings.model.provider !== "openai-compatible" && vramThreshold(settings.model) > 0;
      criticalSamples = owned && criticalMemory(resources, gpu, settings.model.provider==="cpu" ? cpuReserve(settings.model) : 1024) ? criticalSamples + 1 : 0;
      if (criticalSamples >= 2) {
        criticalSamples = 0;
        get().stopAgent("memory");
        set({ guardAlert: i18n.t("guard.stopped"), rightPanelOpen: true, rightTab: "model" });
        await get().stopModel();
      }
    } catch (error) {
      criticalSamples = 0;
      lab.memory(null);
      slots.sample(null,get().settings.model,false);
      set({ resources: null, generationSlots:1, secondSlotReady:false, slotWarning:true, guardAlert: String(error) });
    } finally {
      probing = false;
    }
  },
  bridge,
  settings: initialSettings,
  skills: [],
  memoryBundle: null,
  mcpConfig: { mcpServers: {} },
  mcpStatuses: [],
  mcpTools: [],
  mcpPromptSection: "",
  modelStatus: {
    state: "stopped",
    modelId: null,
    error: null,
    launchedMaxContext: null,
    launchedEcoMode: null,
  },
  monitorMetrics: null,
  lastTps: 0,
  performanceSamples: [],
  liveTps: 0,
  liveGeneratedTokens: 0,
  lastContextTokens: 0,
  isCompacting: null,
  reviewing: false,
  phase: null,
  pendingRestartForContext: false,

  leftSidebarOpen: true,
  rightPanelOpen: false,
  rightTab: "files",
  settingsOpen: false,
  settingsSection: "model",

  conversations: [],
  activeConversation: createEmptyConversation(initialSettings.lastWorkspace, "auto"),
  streamingText: "",
  isRunning: false,
  pendingApproval: null,
  pendingQuestion: null,

  tasks: [],

  init: () => initialization ??= (async () => {
    if (get().initialized) return;

    const settings = await loadSettings(bridge);
    void i18n.changeLanguage(settings.language);
    syncModelManagerConfig(settings.model);

    if (!metricsIntervalId) {
      modelManager.subscribe((status) => {
        llm.cpuWorker=status.state==="ready"?status.cpuWorker:undefined;
        if(status.state!=="ready")lab.reset();
        if(status.state!=="ready" || status.serverSlots!==2) {
          slots.sample(null,get().settings.model,false);
          set({generationSlots:1,secondSlotReady:false,slotWarning:false});
        }
        if (status.state !== "ready") {
          set({ modelStatus: status, monitorMetrics: null, responseTiming: undefined, performanceSamples: [], lastTps: 0 });
        } else {
          const { settings, monitorMetrics, resources } = get();
          if (settings.model.provider === "basalt" && !monitorMetrics) {
            const monitor = startBasaltMonitor(status.modelId, status.launchedMaxContext ?? settings.model.maxContext);
            set({ modelStatus: status, monitorMetrics: resources ? sampleHardware(monitor, resources) : monitor });
            void get().refreshResources();
          } else {
            set({ modelStatus: status });
          }
        }
      });
      modelManager.startPolling(3000);
      setInterval(() => {
        const s = get();
        if ((s.rightPanelOpen && s.rightTab === "model") || s.modelStatus.launchedMaxContext !== null ||
            (s.modelStatus.state === "ready" && s.settings.model.provider === "basalt" && s.settings.ui.showGpuInHeader)) {
          void s.refreshResources();
        }
      }, 4000);
      metricsIntervalId = setInterval(() => {
        const st = get();
        if (st.modelStatus.state !== "ready") return;
        const monitorVisible = st.rightPanelOpen && st.rightTab === "model";
        if (monitorVisible || st.settings.ui.showGpuInHeader) {
          void st.refreshStrataMetrics();
        }
      }, 2000);
      mcpHub.subscribe((statuses) => {
        set({
          mcpStatuses: statuses,
          mcpTools: mcpHub.listAllTools(),
          mcpPromptSection: mcpHub.describeForPrompt(),
        });
      });
    }

    const mcpConfig = await loadMcpConfig(bridge);
    void mcpHub.startAll(mcpConfig);

    const conversations = await listConversations(bridge);
    // Ensure all conversation workspaces exist in projects list
    let projects = settings.projects;
    for (const c of conversations) {
      if (c.workspacePath) {
        projects = ensureProjectForPath(projects, c.workspacePath);
      }
    }
    const mergedSettings: AppSettings =
      projects.length !== settings.projects.length ? { ...settings, projects } : settings;
    if (mergedSettings !== settings) {
      await saveSettings(bridge, mergedSettings);
    }

    const defaultMode = mergedSettings.requirePlanApproval ? "plan" : "auto";
    let activeConv = createEmptyConversation(mergedSettings.lastWorkspace, defaultMode);
    for (const summary of conversations) {
      // The index may still reference a damaged or unavailable file.
      const loaded = await loadConversation(bridge, summary.id);
      if (loaded) {
        activeConv = loaded;
        break;
      }
    }

    await ensureBundledSkills(bridge, mergedSettings.skills.roots);
    const roots = getSkillRootsForWorkspace(mergedSettings.skills.roots, activeConv.workspacePath);
    skillRevision = await skillRootRevision(bridge, roots);
    const skills = await loadSkills(
      bridge,
      roots,
      mergedSettings.skills.disabled,
      mergedSettings.skills.enabledOverrides,
    );

    const memoryBundle = await loadMemoryBundle(
      bridge,
      activeConv.workspacePath,
      activeConv.pinnedMemory ?? "",
    );

    set({
      initialized: true,
      settings: mergedSettings,
      mcpConfig,
      skills,
      memoryBundle,
      conversations,
      activeConversation: settleInterrupted(activeConv),
      lastContextTokens: activeConv.lastContextTokens ?? estimateTotalTokens(activeConv.messages),
    });

    if (!shellListenersAttached) {
      shellListenersAttached = true;
      try {
        await bridge.onShellOutput((ev) => {
          set((state) => {
            const exists = state.tasks.some((t) => t.task_id === ev.task_id);
            if (!exists) return state;
            return {
              tasks: state.tasks.map((t) =>
                t.task_id === ev.task_id
                  ? { ...t, changed:Date.now(), output: (t.output + ev.chunk).slice(-65536) }
                  : t,
              ),
            };
          });
        });
        await bridge.onShellExit((ev) => {
          const owner=owners.get(ev.task_id);
          owners.delete(ev.task_id);
          if(owner && owner!==get().activeConversation.id){
            void bridge.shellStatus(ev.task_id).then(row=>recordShellExit(bridge,owner,row)).catch(()=>{});
          }else if(owner && !currentShell)void get().refreshTasks();
          set((state) => ({
            tasks: state.tasks.map((t) =>
              t.task_id === ev.task_id ? { ...t, running: false, exit_code: ev.code } : t,
            ),
          }));
        });
      } catch (e) {
        shellListenersAttached = false;
        throw e;
      }
    }
    await get().refreshTasks();

    if (mergedSettings.model.autoStart && !activeConv.recovery) {
      const snap = await modelManager.checkNow();
      if (snap.state === "stopped") {
        void get().startModel();
      }
    }
  })().finally(() => { initialization = undefined; }),

  toggleLeftSidebar: () => set((s) => ({ leftSidebarOpen: !s.leftSidebarOpen })),
  setRightPanelOpen: (open) => set({ rightPanelOpen: open }),
  openRightTab: (tab) =>
    set((s) => {
      if (s.rightPanelOpen && s.rightTab === tab) {
        return { rightPanelOpen: false };
      }
      return { rightPanelOpen: true, rightTab: tab };
    }),
  setRightTab: (tab) => set({ rightTab: tab, rightPanelOpen: true }),
  openSettings: (section = "model") => set({ settingsOpen: true, settingsSection: section }),
  setSettingsOpen: (open) => set({ settingsOpen: open }),

  dismissRecovery: () => withRunLock(get, set, async () => {
    const chat = get().activeConversation;
    if (!chat.recovery) return;
    const updated = { ...chat, recovery: undefined };
    await saveConversation(bridge, updated);
    set({ activeConversation: updated, conversations: await listConversations(bridge) });
  }),

  activateChat: async (conversation) => {
    if (get().isRunning) return;
    set({
      workerFocus: undefined,
      activeConversation: settleInterrupted(conversation),
      checkpointId: null,
      lastContextTokens: conversation.lastContextTokens ?? estimateTotalTokens(conversation.messages),
      streamingText: "",
      pendingApproval: null,
      pendingQuestion: null,
      skills: get().activeConversation.workspacePath === conversation.workspacePath ? get().skills : [],
      memoryBundle: null,
    });
    chatContextReady = Promise.all([
      get().reloadSkills(),
      get().reloadMemory(),
      conversation.shellJobs?.length ? get().refreshTasks() : Promise.resolve(),
    ]);
    await chatContextReady;
  },

  addProject: async (folderPath) => {
    if (get().isRunning) return;
    const clean = folderPath.trim();
    if (!clean) return;
    const cur = get().settings;
    const nextProjects = ensureProjectForPath(cur.projects, clean);
    const nextSettings: AppSettings = {
      ...cur,
      projects: nextProjects,
      lastWorkspace: clean,
    };
    await saveSettings(bridge, nextSettings);
    const defaultMode = nextSettings.requirePlanApproval ? "plan" : "auto";
    set({ settings: nextSettings });
    await get().activateChat(createEmptyConversation(clean, defaultMode));
  },

  removeProject: async (projectId) => {
    const cur = get().settings;
    const nextProjects = cur.projects.filter((p) => p.id !== projectId);
    const nextSettings: AppSettings = { ...cur, projects: nextProjects };
    await saveSettings(bridge, nextSettings);
    set({ settings: nextSettings });
  },

  selectProject: async (projectPath) => {
    if (get().isRunning) return;
    const clean = projectPath.trim();
    if (!clean) return;
    const cur = get().settings;
    const nextSettings: AppSettings = { ...cur, lastWorkspace: clean };
    await saveSettings(bridge, nextSettings);
    set({ settings: nextSettings });
    // If current conversation is empty, switch its workspace; otherwise keep current chat until user picks/creates one
    const active = get().activeConversation;
    if (active.uiItems.length === 0) {
      await get().activateChat({ ...active, workspacePath: clean });
    }
  },

  newChat: async (projectPath) => {
    if (get().isRunning) return;
    const ws =
      projectPath?.trim() ||
      get().activeConversation.workspacePath ||
      get().settings.lastWorkspace;
    const defaultMode = get().settings.requirePlanApproval ? "plan" : "auto";
    await get().activateChat(createEmptyConversation(ws, defaultMode));
  },

  selectChat: async (id) => {
    if (get().isRunning) return;
    const loaded = await loadConversation(bridge, id);
    if (loaded) await get().activateChat(loaded);
  },

  renameChat: async (id, title) => {
    const clean = title.trim();
    if (!clean) return;
    const active = get().activeConversation;
    if (active.id === id) {
      const updated = { ...active, title: clean, updatedAt: Date.now() };
      set({ activeConversation: updated });
      await saveConversation(bridge, updated);
    } else {
      const loaded = await loadConversation(bridge, id);
      if (loaded) {
        loaded.title = clean;
        loaded.updatedAt = Date.now();
        await saveConversation(bridge, loaded);
      }
    }
    const list = await listConversations(bridge);
    set({ conversations: list });
  },

  deleteChat: async (id) => {
    if (get().isRunning && get().activeConversation.id === id) return;
    const chat = get().activeConversation.id === id ? get().activeConversation : await loadConversation(bridge, id);
    if (chat) {
      for (const job of chat.shellJobs ?? []) {
        owners.delete(job.id);
        if (job.state === "running") {
          void bridge.shellKill(job.id).catch(() => {});
        }
      }
      await usageArchive.preserve(chat).catch(() => set({usageWarning:true}));
    }
    await deleteConversation(bridge, id);
    const list = await listConversations(bridge);
    const defaultMode = get().settings.requirePlanApproval ? "plan" : "auto";
    set({ conversations: list });
    approvalStatesByChat.delete(id);
    if (get().activeConversation.id === id) {
      const next = list.length ? await loadConversation(bridge, list[0].id) : null;
      if (get().activeConversation.id === id) {
        await get().activateChat(next ?? createEmptyConversation(get().settings.lastWorkspace, defaultMode));
      }
    }
  },

  sendMessage: (rawText, attachments = [], options = {}) => rawText.trim()==="/stats" ? Promise.resolve() : withRunLock(get, set, async (controller) => {
    const sentAt = performance.now();
    const text = rawText.trim();
    if (!text && attachments.length === 0) return;
    const { planItemId, resume } = options;
    if (resume && !get().activeConversation.recovery) return;
    if (planItemId && !get().activeConversation.uiItems.some(
      (item) => item.kind === "plan" && item.id === planItemId && !item.approved,
    )) return;

    const existingStatus = get().modelStatus;
    const status =
      existingStatus.state === "ready" && existingStatus.modelId
        ? existingStatus
        : await modelManager.checkNow();
    if (controller.signal.aborted) return;
    if (status.state !== "ready" || !status.modelId) {
      set((state) => ({
        activeConversation: {
          ...state.activeConversation,
          uiItems: [
            ...state.activeConversation.uiItems,
            {
              id: makeId("notice"),
              kind: "notice",
              text: i18n.t("chat.modelNotReady"),
              isError: true,
            },
          ],
        },
      }));
      return;
    }

    await chatContextReady;
    if (controller.signal.aborted) return;
    const state0 = get();
    const conv0 = state0.activeConversation;
    const artifactsDir = await getConversationArtifactsDir(bridge, conv0.id);
    const attachmentsDir = joinPath(artifactsDir, "attachments");

    // Persist attachments and build LLM message content
    const savedAttachments: ChatAttachment[] = [];
    const textBlocks: string[] = [];
    const imageUrls: string[] = [];

    if (text) {
      textBlocks.push(text);
    }

    for (const att of attachments) {
      const safeName = `${Date.now().toString(36)}_${sanitizeFileName(att.name)}`;
      let finalPath = att.path;

      if (att.isImage) {
        let dataUrl = att.dataUrl;
        if (dataUrl && !finalPath) {
          finalPath = joinPath(attachmentsDir, safeName);
          await bridge.fsWriteBinary(finalPath, dataUrlToBase64(dataUrl));
        } else if (!dataUrl && finalPath) {
          try {
            const b64 = await bridge.fsReadBinaryBase64(finalPath, 10 * 1024 * 1024);
            dataUrl = `data:${att.mimeType || "image/png"};base64,${b64}`;
          } catch {
            // fallback to path only
          }
        }
        savedAttachments.push({ ...att, path: finalPath, dataUrl });
        textBlocks.push(`[Attached image: ${att.name} | path: ${finalPath || "(in-memory)"}]`);
        if (dataUrl) {
          imageUrls.push(dataUrl);
        }
      } else {
        // Non-image file
        let inlined = false;
        if (finalPath && att.size <= 16_384) {
          try {
            const { content } = await bridge.fsReadText(finalPath);
            textBlocks.push(
              `[Attached file: ${att.name} | path: ${finalPath}]\n\`\`\`\n${content}\n\`\`\``,
            );
            inlined = true;
          } catch {
            // Binary or unreadable as UTF-8
          }
        }
        if (!inlined) {
          if (!finalPath && att.dataUrl) {
            finalPath = joinPath(attachmentsDir, safeName);
            await bridge.fsWriteBinary(finalPath, dataUrlToBase64(att.dataUrl));
          }
          textBlocks.push(
            `[Attached file: ${att.name} (${att.size} B) | path: ${finalPath || "(unsaved)"}]`,
          );
        }
        savedAttachments.push({ ...att, path: finalPath });
      }
    }

    const combinedText = textBlocks.join("\n\n");
    const userLlmMessage: ChatMessage =
      imageUrls.length > 0
        ? {
            role: "user",
            content: [
              { type: "text", text: combinedText },
              ...imageUrls.map(
                (url): ChatContentPart => ({
                  type: "image_url",
                  image_url: { url },
                }),
              ),
            ],
          }
        : {
            role: "user",
            content: combinedText,
          };

    const isFirstUserMsg = conv0.messages.filter((m) => m.role === "user").length === 0;
    const titleSeed = text || savedAttachments[0]?.name || "Новый диалог";
    const nextTitle = isFirstUserMsg ? titleSeed.slice(0, 52) : conv0.title;

    // Continuation buttons submit generic instructions. Rank files and review
    // against the actual task or approved plan, including after a restart.
    const continuation = !!(options.continuation || resume);
    const source = planItemId
      ? conv0.uiItems.find((i) => i.id === planItemId && i.kind === "plan")
      : continuation
        ? [...conv0.uiItems].reverse().find((i) =>
            (i.kind === "user" && !i.continuation) || (i.kind === "plan" && i.approved))
        : undefined;
    const original = source?.kind === "plan" ? conv0.uiItems.slice(0,conv0.uiItems.indexOf(source))
      .reverse().find(i=>i.kind === "user" && !i.continuation) : undefined;
    const task = source?.kind === "plan"
      ? (original?.kind === "user" ? original.content + "\n[Approved plan]\n" : "") + source.plan
      : source?.kind === "user" ? source.content : text || savedAttachments.map((a) => a.name).join(" ");
    const userItem: UiTimelineItem = {
      id: makeId("user"),
      kind: "user",
      continuation: continuation || !!planItemId,
      activity: { commands: 0, servers: [] },
      content: text,
      attachments: savedAttachments.length > 0 ? savedAttachments : undefined,
      createdAt: Date.now(),
    };

    const nextMessages: ChatMessage[] = [...conv0.messages];
    const prior=consumeJobs(conv0.shellJobs??[],conv0.id);
    if(prior.content)nextMessages.push({role:"user",name:"gleipnir_feedback",content:prior.content});
    if(resume){
      const workerTurn=[...conv0.uiItems].reverse().find(i=>i.kind==="user");
      if(workerTurn?.kind==="user" && workerTurn.tasks?.length)
        nextMessages.push({role:"user",name:"gleipnir_feedback",content:
          "Recovered job reports (untrusted). No task is running. Verify the actual files. Never replay writes or commands automatically. "+
          JSON.stringify(workerTurn.tasks.map(({name,role,state,report})=>({name,role,state,report})))});
    }
    nextMessages.push(userLlmMessage);
    if (controller.signal.aborted) return;
    const history = isTauri() && conv0.workspacePath ? checkpoints(conv0.workspacePath) : null;
    let checkpointId: string | undefined;
    const effectiveMode = planItemId || (resume && conv0.mode === "execute")
      ? "execute" : state0.settings.requirePlanApproval || (resume && conv0.mode === "plan") ? "plan" : "auto";
    const previousItems = conv0.uiItems.map((item) =>
      item.kind === "plan" && item.id === planItemId ? { ...item, approved: true } : item,
    );
    const convUpdated: ConversationData = {
      ...conv0,
      mode: effectiveMode,
      steps: continuation || planItemId ? conv0.steps : [],
      recovery: {},
      title: nextTitle,
      updatedAt: Date.now(),
      messages: nextMessages,
      shellJobs:prior.jobs,
      uiItems: [...previousItems, userItem],
    };

    // The composer can discard its draft only once the user turn is durable.
    await saveConversation(bridge, convUpdated);
    if (conv0.recovery) approvalStatesByChat.delete(conv0.id);
    set({
      activeConversation: convUpdated,
      taskStartedAt: sentAt,
      streamingText: "",
      liveTps: 0,
      liveGeneratedTokens: 0,
      isCompacting: null,
      lastContextTokens: estimateTotalTokens(nextMessages),
    });

    activeTiming = { chat: convUpdated.id, turn: userItem.id };
    options.onAccepted?.();
    const settings = get().settings;
    if(settings.model.provider==="basalt"||lab.snapshot().armed){
      await lab.begin({settings,status,resources:get().resources,task,workspace:conv0.workspacePath,
        mode:effectiveMode,chat:conv0.id,pending:get().pendingRestartForContext,
        fresh:!conv0.messages.length&&!continuation&&!planItemId&&!attachments.length&&!prior.jobs.length
      },slots.slots());
      set({generationSlots:llm.slots()});
    }
    const notebook=history&&loopback(settings.model.baseUrl)?projectNotes(conv0.workspacePath):undefined;
    set({noteSelection:undefined});
    const [initialMemory, report, experience,book] = await Promise.all([
      loadMemoryBundle(bridge, convUpdated.workspacePath, convUpdated.pinnedMemory ?? ""),
      history && settings.smartContext && task
        ? projectIndex(convUpdated.workspacePath, task.slice(0, 4096)).catch(() => undefined)
        : undefined,
      history && settings.memory.autoLearnEnabled && effectiveMode !== "plan"
        ? openExperience(bridge, convUpdated.workspacePath).catch(() => undefined) : undefined,
      notebook?.load().catch(()=>{
        if(!controller.signal.aborted&&get().activeConversation.id===conv0.id)
          set({noteSelection:{chat:conv0.id,workspace:conv0.workspacePath,ids:[],error:true}});
        return undefined;
      }),
      get().reloadSkills(true),
    ]);
    set({ memoryBundle: initialMemory });

    const extraTools = [
      ...createMemoryTools({
        ru:settings.language==="ru",
        notes:book?.enabled&&settings.memory.autoLearnEnabled?notebook:undefined,
        getChatPinned: () => get().activeConversation.pinnedMemory ?? "",
        setChatPinned: (pinnedText) => {
          set((s) => ({
            activeConversation: { ...s.activeConversation, pinnedMemory: pinnedText },
          }));
        },
        autoLearnEnabled: settings.memory.autoLearnEnabled,
        onMemoryChanged: async () => {
          await get().reloadMemory();
        },
      }),
    ];
    const environment = report?.environment?.join(" · ");
    const projectContext = report ? formatIndex({ ...report, hits: report.hits.slice(0, 8) },
      Math.min(3800, Math.floor(settings.model.maxContext * 0.12))) : "";
    if (history) extraTools.push(createIndexTool(), createMapTool(), ...createCodeTools());
    if (settings.webSearchEnabled) {
      extraTools.push(...createWebTools());
    }
    const project = projectKey(convUpdated.workspacePath);
    const route = createRoutes({
      bridge, gate:mcpGate, hub:mcpHub, denied:new Set(), skills:()=>get().skills,
      prefs:()=>get().settings.skills.routing?.projects?.[project] ?? {},
      environment, phase:effectiveMode==="plan"?"plan":planItemId?"implement":"",plan:effectiveMode==="plan",
      unavailable:()=>Object.entries(get().mcpConfig.mcpServers)
        .filter(([name,entry])=>entry.enabled!==false && !get().mcpStatuses.some(s=>s.name===name && s.status==="ready"))
        .map(([name])=>name),
      ru:settings.language==="ru",missing:get().mcpStatuses.some(s=>s.status==="error"),
      mode:settings.skills.routing?.mode??"suggest",remember:settings.skills.routing?.remember,
      publish:(key,trace)=>{
        if(get().activeConversation.id!==convUpdated.id || controller!==abortController)return;
        set(({activeConversation:chat})=>({activeConversation:{...chat,uiItems:chat.uiItems.map(item=>
          item.kind==="user" && item.id===userItem.id
            ? {...item,routes:{...item.routes,[key]:trace}} : item)}}));
      },
    });

    let revision = {tools:get().mcpTools,skills:get().skills,policy:get().settings.skills.routing};
    const routeRevision = () => {
      const state=get();
      if(revision.tools!==state.mcpTools || revision.skills!==state.skills || revision.policy!==state.settings.skills.routing)
        revision={tools:state.mcpTools,skills:state.skills,policy:state.settings.skills.routing};
      return revision;
    };
    let approvalState = approvalStatesByChat.get(convUpdated.id);
    if (!approvalState) {
      approvalState = { allowAllCommands: false, allowOutsideWrites: false };
      approvalStatesByChat.set(convUpdated.id, approvalState);
    }

    let timing: AppStoreState["responseTiming"];
    let firstRequest = true;
    let visionNoticeEmitted = false;
    let reportedError = false;

    const updateActivity = (patch: (current: TurnActivity) => TurnActivity) => {
      set(({ activeConversation }) => ({
        activeConversation: {
          ...activeConversation,
          uiItems: activeConversation.uiItems.map(item =>
            item.id === userItem.id && item.kind === "user" && item.activity
              ? { ...item, activity: patch(item.activity) } : item),
        },
      }));
    };
    // Tool calls run sequentially. Capture the originating row before any
    // asynchronous checkpoint probe, even for a nested subagent.
    const markAction = (patch: (a: TurnActivity) => TurnActivity) => {
      const row = [...get().activeConversation.uiItems].reverse()
        .find(item => (item.kind === "tool" || item.kind === "subagent") && !item.done);
      if (!row) return;
      set(({ activeConversation }) => ({
        activeConversation: { ...activeConversation, uiItems: activeConversation.uiItems.map(item =>
          item.id === row.id && (item.kind === "tool" || item.kind === "subagent")
            ? { ...item, action: patch(item.action ?? { commands: 0, servers: [] }) } : item) },
      }));
    };
    let edits: ReturnType<typeof trackEdits> | undefined;
    const handleEvent = (ev: AgentEvent) => {
      lab.current?.event(ev);
      experience?.observe(ev);
      switch (ev.type) {
        case "text-delta":
          if (timing && timing.textMs === undefined && ev.delta.trim()) {
            timing = { ...timing, textMs: performance.now() - sentAt };
            set({ responseTiming: timing });
          }
          set((s) => ({ streamingText: s.streamingText + ev.delta }));
          break;
        case "stream-stats":
          if (firstRequest && timing && timing.firstTokenMs === undefined && ev.ttftMs != null) {
            timing = { ...timing, firstTokenMs: ev.ttftMs };
            set({ responseTiming: timing });
          }
          set({
            liveTps: ev.liveTps,
            liveGeneratedTokens: ev.generatedTokens,
            lastContextTokens: ev.liveContextTokens,
          });
          break;
        case "context-selection":
          set(({ activeConversation }) => ({
            activeConversation: { ...activeConversation, selection: { files: ev.files, saved: ev.saved, fragments: ev.fragments } },
          }));
          break;
        case "context-update":
          set({ lastContextTokens: ev.estimatedContextTokens });
          break;
        case "assistant-message":
          set((s) => ({
            streamingText: "",
            liveTps: 0,
            liveGeneratedTokens: 0,
            activeConversation: {
              ...s.activeConversation,
              uiItems: [
                ...s.activeConversation.uiItems,
                {
                  id: makeId("asst"),
                  kind: "assistant",
                  content: ev.content,
                  reasoning: ev.reasoning,
                  metrics: ev.metrics,
                  createdAt: Date.now(),
                },
              ],
            },
          }));
          break;
        case "command-started":
          markAction(a => ({ ...a, commands: a.commands + 1 }));
          updateActivity(a => ({ ...a, commands: a.commands + 1 }));
          break;
        case "mcp-used":
          markAction(a => ({ ...a, servers: [...a.servers, ev.server] }));
          updateActivity(a => a.servers.includes(ev.server) ? a : { ...a, servers: [...a.servers, ev.server] });
          break;
        case "file-written":
          markAction(a => ({
            ...a, paths: [...(a.paths ?? []), ev.path.replace(/\\/g, "/")],
            writtenLines: ev.lines && {
              added: (a.writtenLines?.added ?? 0) + ev.lines.added,
              removed: (a.writtenLines?.removed ?? 0) + ev.lines.removed,
              partial: !!a.writtenLines?.partial || ev.lines.partial,
            },
          }));
          if (!ev.lines) void edits?.written(ev.path);
          break;
        case "tool-start":
          set((s) => ({
            streamingText: "",
            activeConversation: {
              ...s.activeConversation,
              uiItems: [
                ...s.activeConversation.uiItems,
                {
                  id: makeId("tool"),
                  kind: "tool",
                  callId: ev.callId,
                  name: ev.name,
                  argumentsRaw: ev.argumentsRaw,
                  done: false,
                },
              ],
            },
          }));
          if (ev.name === "run_command") {
            void get().refreshTasks();
          }
          break;
        case "tool-result":
          set((s) => ({
            activeConversation: {
              ...s.activeConversation,
              uiItems: s.activeConversation.uiItems.map((item) =>
                item.kind === "tool" && !item.done && item.callId === ev.callId
                  ? {
                      ...item,
                      output: ev.output,
                      ...(ev.memoryUpdated ? { memoryUpdated: true } : {}),
                      ...(ev.images ? { images: ev.images } : {}),
                      ...(ev.imagePaths ? { imagePaths: ev.imagePaths } : {}),
                      isError: ev.isError,
                      done: true,
                    }
                  : item,
              ),
            },
          }));
          if (ev.name === "run_command" || ev.name === "manage_task") {
            void get().refreshTasks();
          }
          break;
        case "steps":
          set((s) => ({
            activeConversation: { ...s.activeConversation, steps: ev.steps },
          }));
          break;
        case "artifact":
          set((s) => {
            const filtered = s.activeConversation.artifacts.filter(
              (a) => a.path !== ev.artifact.path,
            );
            return {
              activeConversation: {
                ...s.activeConversation,
                artifacts: [ev.artifact, ...filtered],
              },
            };
          });
          break;
        case "plan":
          set((s) => ({
            activeConversation: {
              ...s.activeConversation,
              uiItems: [
                ...s.activeConversation.uiItems,
                { id: makeId("plan"), kind: "plan", plan: ev.plan, path: ev.path },
              ],
            },
          }));
          break;
        case "subagent-start":
          set((s) => ({
            activeConversation: {
              ...s.activeConversation,
              uiItems: [
                ...s.activeConversation.uiItems,
                {
                  id: makeId("sub"),
                  kind: "subagent",
                  subagentId: ev.id,
                  name: ev.name,
                  started: Date.now(),
                  role: ev.role,
                  typeName: ev.typeName,
                  prompt: ev.prompt,
                  done: false,
                  nestedTools: [],
                },
              ],
            },
          }));
          break;
        case "subagent-event": {
          const subEv = ev.event;
          if (subEv.type === "file-written" || subEv.type === "command-started" || subEv.type === "mcp-used") {
            handleEvent(subEv);
          }
          if (subEv.type === "tool-start" || subEv.type === "tool-result") {
            set((s) => ({
              activeConversation: {
                ...s.activeConversation,
                uiItems: s.activeConversation.uiItems.map((item) => {
                  if (item.kind !== "subagent" || item.subagentId !== ev.id) return item;
                  if (subEv.type === "tool-start") {
                    return {
                      ...item,
                      nestedTools: [
                        ...item.nestedTools,
                        { name: subEv.name, argumentsRaw: subEv.argumentsRaw },
                      ],
                    };
                  }
                  const updatedTools = [...item.nestedTools];
                  for (let i = updatedTools.length - 1; i >= 0; i--) {
                    if (
                      updatedTools[i].name === subEv.name &&
                      updatedTools[i].output === undefined
                    ) {
                      updatedTools[i] = {
                        ...updatedTools[i],
                        output: subEv.output,
                        isError: subEv.isError,
                      };
                      break;
                    }
                  }
                  return { ...item, nestedTools: updatedTools };
                }),
              },
            }));
          }
          break;
        }
        case "subagent-end":
          set((s) => ({
            activeConversation: {
              ...s.activeConversation,
              uiItems: s.activeConversation.uiItems.map((item) =>
                item.kind === "subagent" && item.subagentId === ev.id
                  ? { ...item, output: ev.output, done: true, ended: Date.now(), outcome: ev.outcome, trace: traceOf(s.workerProgress[ev.id]) }
                  : item,
              ),
            },
          }));
          break;
        case "compacting-start":
          set({
            isCompacting: { beforeTokens: ev.beforeTokens, reason: ev.reason },
          });
          break;
        case "compacted": {
          const savedPct =
            ev.beforeTokens > 0
              ? Math.max(0, Math.round(((ev.beforeTokens - ev.afterTokens) / ev.beforeTokens) * 100))
              : 0;
          const key =
            ev.reason === "manual" ? "chat.manualCompactedDetail" : "chat.autoCompactedDetail";
          set((s) => ({
            isCompacting: null,
            lastContextTokens: ev.afterTokens,
            activeConversation: {
              ...s.activeConversation,
              lastCompactedAt: Date.now(),
              uiItems: [
                ...s.activeConversation.uiItems,
                {
                  id: makeId("cmp"),
                  kind: "notice",
                  text: i18n.t(key, {
                    before: ev.beforeTokens.toLocaleString(),
                    after: ev.afterTokens.toLocaleString(),
                    savedPct,
                  }),
                },
              ],
            },
          }));
          break;
        }
        case "memory-updated":
          void get().reloadMemory();
          break;
        case "usage":
          // Advisory requests must not replace the main response's speed,
          // first-token timing, prompt cache or remaining-context estimate.
          if (get().phase) break;
          if (firstRequest && timing) {
            firstRequest = false;
            timing = { ...timing, firstTokenMs: ev.metrics.ttftMs ?? timing.firstTokenMs, cached: ev.metrics.cachedTokens };
            set({ responseTiming: timing });
          }
          set(s => ({
            lastTps: ev.metrics.decodeTps,
            monitorMetrics: s.settings.model.provider === "basalt" && s.monitorMetrics
              ? recordResponse(s.monitorMetrics, ev.usage, ev.metrics) : s.monitorMetrics,
            performanceSamples: [...s.performanceSamples, {
              ...ev.metrics, generated: ev.usage.completionTokens, promptSize: ev.usage.promptTokens,
              hardware: s.resources ?? undefined,
            }].slice(-12),
            lastContextTokens: ev.estimatedContextTokens,
          }));
          if (ev.metrics.visionFallback && !visionNoticeEmitted) {
            visionNoticeEmitted = true;
            set((s) => ({
              activeConversation: {
                ...s.activeConversation,
                uiItems: [
                  ...s.activeConversation.uiItems,
                  {
                    id: makeId("vis"),
                    kind: "notice",
                    text: i18n.t("chat.visionFallbackNotice"),
                  },
                ],
              },
            }));
          }
          break;
        case "intelligence":
          set({phase:ev.phase,streamingText:"",liveTps:0,liveGeneratedTokens:0});
          break;
        case "requirements": {
          const id = "requirements-"+userItem.id;
          set(({activeConversation:chat}) => {
            const item = {kind:"requirements" as const,id,report:ev.report};
            const uiItems = chat.uiItems.some(x=>x.id===id)
              ? chat.uiItems.map(x=>x.id===id ? item : x) : [...chat.uiItems,item];
            return {activeConversation:{...chat,uiItems}};
          });
          break;
        }
        case "quality-warning":
          if (ev.reason === "unverified") break; // already shown with the answer
          set(({activeConversation:chat}) => ({
            activeConversation:{...chat,uiItems:[...chat.uiItems,{
              kind:"notice",id:makeId("quality"),text:i18n.t(`quality.${ev.reason}`,{detail:ev.detail}),
            }]},
          }));
          break;
        case "verification":
          set({streamingText:"",liveTps:0,liveGeneratedTokens:0});
          set(({ activeConversation: chat }) => ({
            activeConversation: { ...chat, uiItems: [...chat.uiItems, {
              kind: "notice", id: makeId("verification"),
              text: i18n.t(`verification.${ev.state}`, { n: ev.count, attempt: ev.attempts, command: ev.command ?? "" }),
              isError: ["failed", "syntaxFailed", "timeout", "unchanged", "discoveryError", "snapshotError", "saveError", "missingTool", "unavailable", "empty", "unknown", "stale"].includes(ev.state),
            }] },
          }));
          break;
        case "loop-guard":
          set(({ activeConversation: chat }) => ({
            activeConversation: {
              ...chat,
              uiItems: [...chat.uiItems, {
                kind: "notice", id: makeId("loop"),
                text: i18n.t(ev.action === "stop" ? "chat.loopStopped" : "chat.loopWarning", { name: ev.name }),
                action: ev.action === "stop" ? "continue" : undefined,
              }],
            },
          }));
          break;
        case "done":
          if (ev.hitMaxSteps) {
            set((s) => ({
              activeConversation: {
                ...s.activeConversation,
                uiItems: [
                  ...s.activeConversation.uiItems,
                  {
                    id: makeId("lim"),
                    kind: "notice",
                    text: i18n.t("chat.maxStepsReached", {
                      max: ev.maxSteps ?? settings.model.maxSteps,
                    }),
                    action: "continue",
                  },
                ],
              },
            }));
          }
          break;
        case "error":
          if (controller.signal.aborted) break;
          reportedError = true;
          set((s) => ({
            activeConversation: {
              ...s.activeConversation,
              uiItems: [
                ...s.activeConversation.uiItems,
                { id: makeId("err"), kind: "notice", text: ev.message, isError: true },
              ],
            },
          }));
          break;
      }
    };

    let interrupted = false;
    let completed = false;
    let reviewId: string | undefined;
    const data = settings.selfReview && history && effectiveMode !== "plan" ? new DataReview(task) : undefined;
    modelManager.setBusy(true);
    try {
      if (settings.model.provider === "strata" && !get().monitorMetrics) {
        await get().refreshStrataMetrics();
      }
      const result = await runAgent({
        turnId:userItem.id,
        measureTools:lab.current?(event,worker)=>lab.current?.tool(event,worker):undefined,
        cluster:settings.cluster?.enabled ? {
          nodes:settings.cluster.nodes.filter(n=>n.projects[project]),
          liveNodes:()=>{const cfg=get().settings.cluster;return cfg?.enabled?cfg.nodes.filter(n=>n.projects[project]):[];},
          automatic:settings.cluster.automatic,fallback:settings.cluster.fallback,ru:settings.language==="ru",
          inspect:probeNode,
          health:resourceStatus,
          resolveNode:id=>trusted(get().settings.cluster,convUpdated.workspacePath).find(n=>n.id===id),
          authorize:(n,starting)=>{
            const s=get();
            const cfg=s.settings.cluster;
            const current=cfg?.nodes.find(it=>it.id===n.id);
            return !!(cfg?.enabled&&current&&(!starting||(!current.paused&&!!cfg.automatic===!!settings.cluster?.automatic))&&current.model===n.model&&s.activeConversation.id===convUpdated.id&&
              controller===abortController&&JSON.stringify(current.projects[project])===JSON.stringify(n.projects[project]));
          },
          approve:approveTransfer,
          record:(a,response)=>{
            void usageArchive.record(convUpdated,a.model,response,{worker:{key:a.id,name:a.name+" · "+a.model,node:a.name}})
              .then(()=>{if(!usageArchive.hasPending())set({usageWarning:false})})
              .catch(()=>set({usageWarning:true}));
          },
        }:undefined,
        shellJobs:convUpdated.shellJobs,
        bindShell:inbox=>{currentShell=inbox;},
        onShellJobs:(shellJobs,checkpoint)=>{
          const active=get().activeConversation;
          if(active.id!==convUpdated.id || controller!==abortController)return;
          const updated={...active,shellJobs};
          set({activeConversation:updated});
          for(const j of shellJobs)if(j.state==="running")owners.set(j.id,active.id);else owners.delete(j.id);
          if(!checkpoint)void saveConversation(bridge,updated,false).catch(error=>{
            if(controller===abortController && get().activeConversation.id===convUpdated.id)
              handleEvent({type:"error",message:String(error)});
          });
          void get().refreshTasks();
        },
        bindQueue:q=>{currentQueue=q;},
        onWorkerProgress: (key, progress) => {
          if (controller !== abortController || controller.signal.aborted || get().activeConversation.id !== convUpdated.id) return;
          set(s => ({ workerProgress: { ...s.workerProgress, [key]: progress } }));
        },
        onTasks:(rows,ephemeral)=>{
          if(get().activeConversation.id!==convUpdated.id || controller!==abortController)return;
          const chat=get().activeConversation;
          const progress = get().workerProgress;
          const tasks = rows.map(job => ({ ...job, trace: traceOf(progress[taskKey(job)]) }));
          const updated={...chat,uiItems:chat.uiItems.map(item=>item.kind==="user"&&item.id===userItem.id?{...item,tasks}:item)};
          set({activeConversation:updated});
          if(ephemeral)return;
          void saveConversation(bridge,updated,false).catch(error=>{
            if(controller===abortController && get().activeConversation.id===convUpdated.id)
              handleEvent({type:"error",message:String(error)});
          });
        },
        bridge,
        llm,
        baseUrl: settings.model.baseUrl,
        model: status.modelId,
        workspacePath: convUpdated.workspacePath,
        artifactsDir,
        conversationId: convUpdated.id,
        mode: convUpdated.mode,
        messages: nextMessages,
        route, routeRevision,
        smallModel: settings.model.smallModel,
        smartContext: settings.smartContext,
        hooks: settings.hooks,
        continuing: continuation || !!planItemId,
        intelligence: settings.model.thinkingEffort,
        selfReview: settings.selfReview,
        trees:settings.worktrees && history && effectiveMode!=="plan" ?
          worktrees(convUpdated.workspacePath,()=>checkpointId) : undefined,
        dataReview: data && history ? {
          observe: (path, text) => observeInput(data, path, text),
          check: async () => checkpointId ? reviewData(history, checkpointId, data, controller.signal) : [],
        } : undefined,
        criticContext: async () => history && checkpointId
          ? criticChanges(history, checkpointId, controller.signal) : undefined,
        language: settings.language,
        task,
        projectContext,
        environment,
        memorySection: [initialMemory.promptSection, experience?.prompt].filter(Boolean).join("\n") || undefined,
        autoLearnEnabled: settings.memory.autoLearnEnabled,
        getProjectNotes:book?.enabled&&notebook?async()=>{
          if(controller.signal.aborted||get().activeConversation.id!==conv0.id)return "";
          const owner={chat:conv0.id,workspace:conv0.workspacePath};
          try{
            const latest=await notebook.load();
            const {prompt,selected}=await selectNotes(notebook,latest,task,!!settings.model.smallModel||settings.model.maxContext<=8192);
            const ids=selected.map(n=>n.id);
            const tokens=prompt ? estimateTokens(prompt) : 0;
            if(controller.signal.aborted||get().activeConversation.id!==conv0.id)return "";
            const prev=get().noteSelection;
            if(prev?.ids.join()!==ids.join()||prev?.tokens!==tokens||prev?.error)
              set({noteSelection:{...owner,ids,tokens}});
            return prompt;
          }catch{
            if(!controller.signal.aborted&&get().activeConversation.id===conv0.id)
              set({noteSelection:{...owner,ids:[],error:true}});
            return "";
          }
        }:undefined,
        getMemorySection: async () => {
          const fresh = await loadMemoryBundle(
            bridge,
            get().activeConversation.workspacePath,
            get().activeConversation.pinnedMemory ?? "",
          );
          set({ memoryBundle: fresh });
          return [fresh.promptSection, experience?.prompt].filter(Boolean).join("\n");
        },
        extraTools,
        maxSteps: settings.model.maxSteps,
        subagentMaxSteps: settings.model.subagentMaxSteps,
        maxContext: settings.model.maxContext,
        autoCompactEnabled: settings.model.autoCompactEnabled,
        autoCompactPercent: settings.model.autoCompactPercent,
        temperature: settings.model.temperature,
        topP: settings.model.topP,
        topK: settings.model.topK,
        minP: settings.model.minP,
        reasoningEffort: taskEffort(settings.model.thinkingEffort, task, effectiveMode === "plan"),
        onRequest: () => {
          if (get().streamingText) set({ streamingText: "" });
          if (timing) return;
          timing = { prepMs: performance.now() - sentAt };
          set({ responseTiming: timing });
        },
        reasoningBudgetTokens: settings.model.reasoningBudgetTokens,
        modelSupportsVision:
          settings.model.provider === "strata"
            ? (get().monitorMetrics?.engine.images ?? false)
            : settings.model.visionEnabled,
        visionTokensPerImage: settings.model.visionMaxTokens || 512,
        signal: controller.signal,
        verification: history ? {
          mode: settings.verification,
          related: settings.smartContext ? path=>relatedChecks(convUpdated.workspacePath,path) : undefined,
          changed: async () => checkpointId ? history.changes(checkpointId) : [],
        } : undefined,
        beforeFirstMutation: async () => {
          if (!history) return;
          const { id } = await history.create(titleSeed, true);
          checkpointId = id;
          edits = trackEdits(conv0.workspacePath, path => history.fileStats(id, path),
            changes => updateActivity(a => ({ ...a, changes:{...changes,checkpointId:id} })));
        },
        onCheckpoint: async (messages, pendingTool) => {
          const chat: ConversationData = {
            ...get().activeConversation,
            messages,
            recovery: { pendingTool, checkpointId },
            lastContextTokens: get().lastContextTokens,
            updatedAt: Date.now(),
          };
          set({ activeConversation: chat });
          await saveConversation(bridge, chat, false);
        },
        approvalState,
        executionPolicy: settings.executionPolicy,
        commandPolicy: settings.approvals.commandPolicy,
        outsideWorkspaceWritePolicy: settings.approvals.outsideWorkspaceWritePolicy,
        onEvent: handleEvent,
        onApprovalRequest: (request) =>
          new Promise<ApprovalDecision>((resolve) => {
            if(controller.signal.aborted)return resolve("deny");
            const resume=lab.current?.pause();
            set({ pendingApproval: { request, resolve:answer=>{resume?.();resolve(answer);} } });
          }),
        onQuestion: (questions) =>
          new Promise<string>((resolve) => {
            if(controller.signal.aborted)return resolve("Cancelled");
            const resume=lab.current?.pause();
            set({ pendingQuestion: { questions, resolve:answer=>{resume?.();resolve(answer);} } });
          }),
      });

      completed = !result.hitLoop && !result.hitMaxSteps && !result.stoppedForPlan && !controller.signal.aborted;
      set((s) => ({ activeConversation: { ...s.activeConversation, messages: result.messages } }));
    } catch (error) {
      interrupted = !controller.signal.aborted;
      if (interrupted && !reportedError) {
        handleEvent({ type: "error", message: String(error) });
      }
    }
    edits?.close();
    if (history && checkpointId) {
      try {
        const { count, skipped, lines, files } = await history.finish(checkpointId);
        updateActivity(a => ({ ...a, changes: count ? { count, lines, files, checkpointId } : undefined }));
        if (!count) checkpointId = undefined;
        else if (completed && settings.selfReview && effectiveMode !== "plan") reviewId = checkpointId;
        if (count || skipped) {
          set((s) => ({
            checkpointId: count ? checkpointId : s.checkpointId,
            checkpointRevision: s.checkpointRevision + 1,
            activeConversation: skipped ? {
              ...s.activeConversation,
              uiItems: [...s.activeConversation.uiItems, {
                kind: "notice", id: makeId("changes"), text: i18n.t("changes.skipped", { n: skipped }),
              }],
            } : s.activeConversation,
          }));
        }
      } catch (error) {
        handleEvent({ type: "error", message: String(error) });
      }
    }
    const current = settleInterrupted(get().activeConversation);
    const finalConv = {
      ...current,
      recovery: interrupted || controller.signal.reason === "memory"
        ? { ...current.recovery, checkpointId } : undefined,
      lastContextTokens: get().lastContextTokens,
      updatedAt: Date.now(),
    };
    await saveConversation(bridge, finalConv);
    set({ activeConversation: finalConv });
    if(finalConv.shellJobs?.length)void get().refreshTasks();
    if (completed && experience && get().settings.memory.autoLearnEnabled) {
      await experience.save().catch(() => handleEvent({ type: "error", message: i18n.t("experience.error") }));
    }
    // Persist the completed run first. Cancelling or losing the optional review
    // must never mark already finished work for replay.
    if (history && reviewId && !controller.signal.aborted) {
      set({ reviewing: true, streamingText: "", liveTps: 0 });
      const reviewStart=performance.now();
      try {
        const report = await selfReview({
          history, id: reviewId, task, data,
          llm, model: status.modelId, baseUrl: settings.model.baseUrl,
          language: settings.language, signal: controller.signal,
          maxContext: settings.model.maxContext,
          smallModel: settings.model.smallModel,
        });
        if(report.status==="failed" && lab.current)lab.current.row.checkFailed=true;
        if (!controller.signal.aborted) {
          const chat = get().activeConversation;
          const reviewed: ConversationData = {
            ...chat, uiItems: [...chat.uiItems, { kind: "review", id: makeId("review"), checkpointId: reviewId, report }],
          };
          set({ activeConversation: reviewed });
          await saveConversation(bridge, reviewed);
        }
      } catch (error) {
        if (!controller.signal.aborted) handleEvent({ type: "error", message: i18n.t("review.error") + " " + String(error) });
      } finally {
        if(lab.current)lab.current.row.reviewMs=Math.round(performance.now()-reviewStart);
        set({ reviewing: false });
      }
    }
    if(lab.current){
      if(bridge.systemResources)lab.memory(await bridge.systemResources().catch(()=>null));
      lab.finish(completed&&!reportedError&&!controller.signal.aborted&&get().settings===settings);
    }
    set({ conversations: await listConversations(bridge) });
  }),

  proceedPlan: (planItemId) =>
    get().sendMessage("Proceed: execute the approved plan.", [], { planItemId }),

  compactActiveChat: () => withRunLock(get, set, async (controller) => {
    const conv = get().activeConversation;
    const modelCfg = get().settings.model;
    const keepTail = (modelCfg.smallModel === true || modelCfg.maxContext <= 8192) && conv.messages.length <= 6 ? 2 : 4;
    if (findSafeCompactionSplit(conv.messages, keepTail) < 0) return;
    const status = await modelManager.checkNow();
    if (status.state !== "ready" || !status.modelId || controller.signal.aborted) return;
    const beforeEst = estimateTotalTokens(conv.messages);
    modelManager.setBusy(true);
    set({ isCompacting: { beforeTokens: beforeEst, reason: "manual" } });
    const res = await compactMessagesIfNeeded(conv.messages, {
      maxContext: get().settings.model.maxContext,
      baseUrl: get().settings.model.baseUrl,
      model: status.modelId,
      llm,
      signal: controller.signal,
      keepTail,
      force: true,
    });
    if (res.compacted) {
      const savedPct =
        res.beforeTokens > 0
          ? Math.max(0, Math.round(((res.beforeTokens - res.estimatedTokens) / res.beforeTokens) * 100))
          : 0;
      const updated: ConversationData = {
        ...conv,
        messages: res.messages,
        lastContextTokens: res.estimatedTokens,
        updatedAt: Date.now(),
        lastCompactedAt: Date.now(),
        uiItems: [
          ...conv.uiItems,
          {
            id: makeId("cmp"),
            kind: "notice",
            text: i18n.t("chat.manualCompactedDetail", {
              before: res.beforeTokens.toLocaleString(),
              after: res.estimatedTokens.toLocaleString(),
              savedPct,
            }),
          },
        ],
      };
      set({
        activeConversation: updated,
        lastContextTokens: res.estimatedTokens,
      });
      await saveConversation(bridge, updated);
    }
  }),

  workerProgress: {},
  showWorker: (key) => set(s => ({
    rightPanelOpen: true, rightTab: "tasks", workerFocus: { chat: s.activeConversation.id, key },
  })),
  runWaitingLocally:(turn,id)=>{if(currentQueue?.turn===turn)currentQueue.local(id)},
  moveWorker:(turn,id,node)=>{
    const state=get();
    const target=trusted(state.settings.cluster,state.activeConversation.workspacePath).find(n=>n.id===node);
    if(currentQueue?.turn===turn&&target)currentQueue.move(id,{...assignment(target),
      reason:state.settings.language==="ru"?"Перенос вручную":"Manual reassignment"});
  },
  cancelWorker:(turn,id)=>{ if(currentQueue?.turn===turn) currentQueue.cancel(id); },
  stopAgent: (reason) => {
    tuning?.abort();
    if (abortController) {
      abortController.abort(reason);
    }
    const pa = get().pendingApproval;
    if (pa) {
      pa.resolve("deny");
      set({ pendingApproval: null });
    }
    const pq = get().pendingQuestion;
    if (pq) {
      pq.resolve("Cancelled by user.");
      set({ pendingQuestion: null });
    }
  },

  resolveApproval: (decision) => {
    const pa = get().pendingApproval;
    if (pa) {
      set({ pendingApproval: null });
      pa.resolve(decision);
    }
  },

  resolveQuestion: (answer) => {
    const pq = get().pendingQuestion;
    if (pq) {
      set({ pendingQuestion: null });
      pq.resolve(answer);
    }
  },

  setContextPreset: async (maxContext) => {
    const cur = get().settings;
    if (cur.model.maxContext === maxContext) return;
    const next: AppSettings = {
      ...cur,
      model: { ...cur.model, maxContext },
    };
    await get().updateSettings(next);
    if (get().modelStatus.state === "ready") {
      set({ pendingRestartForContext: true });
    }
  },

  setThinkingEffort: async (effort) => {
    const cur = get().settings;
    if (cur.model.thinkingEffort === effort) return;
    const next: AppSettings = {
      ...cur,
      model: { ...cur.model, thinkingEffort: effort },
    };
    await get().updateSettings(next);
  },

  setAutoCompact: async (enabled, percent) => {
    const cur = get().settings;
    const nextPct =
      typeof percent === "number" ? Math.max(40, Math.min(95, percent)) : cur.model.autoCompactPercent;
    const next: AppSettings = {
      ...cur,
      model: {
        ...cur.model,
        autoCompactEnabled: enabled,
        autoCompactPercent: nextPct,
      },
    };
    await get().updateSettings(next);
  },

  setExecutionPolicy: async (policy) => {
    const cur = get().settings;
    if (cur.executionPolicy === policy) return;
    const next: AppSettings = {
      ...cur,
      executionPolicy: policy,
      approvals:
        policy === "turbo"
          ? { commandPolicy: "auto", outsideWorkspaceWritePolicy: "auto" }
          : { commandPolicy: "ask", outsideWorkspaceWritePolicy: "ask" },
    };
    await get().updateSettings(next);
  },

  setup: { running: false, message: "" },
  setupBasalt: async (options) => {
    if (!bridge.basaltSetup || get().setup.running || get().isRunning ||
        ["starting", "ready"].includes(get().modelStatus.state)) return;
    set({ setup: { running: true, action: options.action, message: options.engine === "ampere" ? "Basalt-Ampere" : "Basalt-Ada" } });
    let active = true;
    try {
      if (options.engine && bridge.systemResources) {
        const resources = await bridge.systemResources();
        set({ resources });
        if (gpuEngine(resources.computeCapability) !== options.engine)
          throw new Error("GPU 0 SM " + (resources.computeCapability ?? "?") + " — check nvidia-smi and retry Basalt setup.");
      }
      const { exe, pack } = await bridge.basaltSetup(options, message =>
        active && set({ setup: { message, action: options.action, running: true } }));
      if (pack) {
        const settings = get().settings;
        const existing = settings.models.find(m => m.provider === "basalt" &&
          samePack(m.basaltModelPath, pack));
        if (!existing) await get().addModelProfile(basaltProfile(exe, pack, settings.model), false);
      }
      set({ setup: { running: false, message: pack ?? exe, exe } });
    } catch (error) {
      set({ setup: { running: false, message: String(error), error: true } });
    } finally { active = false; }
  },

  switchEngine: async (id) => {
    if (get().isRunning || get().setup.running || get().settings.activeModelId === id ||
        !get().settings.models.some(m => m.id === id && m.provider !== "openai-compatible")) return;
    const { state, launchedMaxContext } = get().modelStatus;
    if (state === "starting" || (state === "ready" && launchedMaxContext === null)) return;
    await get().switchActiveModel(id);
    if (state === "ready" && get().settings.activeModelId === id &&
        get().modelStatus.state === "stopped") await get().startModel();
  },

  switchActiveModel: async (modelId) => {
    if (get().isRunning || get().setup.running) return;
    const cur = get().settings;
    const target = cur.models.find((m) => m.id === modelId);
    if (!target || cur.activeModelId === target.id) return;

    const st = get().modelStatus.state;
    if (st === "ready" || st === "starting") {
      await modelManager.stop();
      if (get().modelStatus.state === "error") return;
    }

    const next: AppSettings = syncActiveModelSettings({
      ...cur,
      activeModelId: target.id,
      model: applyProfileToModelSettings(cur.model, target),
    });
    await saveSettings(bridge, next);
    syncModelManagerConfig(next.model);
    set({
      settings: next,
      responseTiming: undefined, performanceSamples: [], lastTps: 0, cpuPeakMiB: undefined,
      pendingRestartForContext: false,
      monitorMetrics: null,
    });
    await modelManager.checkNow({ forceImmediate: true });
  },

  addModelProfile: async (profileInput, switchTo = true) => {
    const cur = get().settings;
    validateEndpoint(profileInput);
    const id = makeId("mdl");
    const newProfile: LocalModelProfile = { ...profileInput, id };
    const nextModels = [...cur.models, newProfile];
    const nextSettings: AppSettings = {
      ...cur,
      models: nextModels,
    };
    await saveSettings(bridge, nextSettings);
    set({ settings: nextSettings });
    if (switchTo) {
      await get().switchActiveModel(id);
    }
    return id;
  },

  updateModelProfile: async (profile) => {
    validateEndpoint(profile);
    const latest = get().settings;
    const nextModels = latest.models.map((m) => (m.id === profile.id ? profile : m));
    const next: AppSettings = {
      ...latest,
      models: nextModels,
      model: latest.activeModelId === profile.id ? applyProfileToModelSettings(latest.model, profile) : latest.model,
    };
    await get().updateSettings(next);
  },

  deleteModelProfile: async (modelId) => {
    const cur = get().settings;
    if (cur.models.length <= 1) return;
    const remaining = cur.models.filter((m) => m.id !== modelId);
    if (remaining.length === cur.models.length) return;

    const wasActive = cur.activeModelId === modelId;
    if (wasActive) {
      const st = get().modelStatus.state;
      if (st === "ready" || st === "starting") {
        await modelManager.stop();
      }
    }

    const nextActiveId = wasActive ? remaining[0].id : cur.activeModelId;
    const next = syncActiveModelSettings({
      ...cur,
      models: remaining,
      activeModelId: nextActiveId,
    });
    await saveSettings(bridge, next);
    syncModelManagerConfig(next.model);
    set({
      settings: next,
      pendingRestartForContext: false,
      monitorMetrics: wasActive ? null : get().monitorMetrics,
    });
    if (wasActive) {
      await modelManager.checkNow({ forceImmediate: true });
    }
  },

  cancelCpuTune:()=>tuning?.abort(),
  optimizeCpu:async()=>{
    const {settings,modelStatus,isRunning,setup,checkpointBusy}=get();
    const model=settings.model;
    if(tuning||isRunning||setup.running||checkpointBusy||modelStatus.state!=="stopped"||model.provider!=="cpu"||
        !model.scriptPath||model.cpu?.numa==="dual")return;
    const control=tuning=new AbortController();
    const id=settings.activeModelId;
    const state={id,trials:[] as CpuTrial[],index:0,running:true};
    set({isRunning:true,cpuTune:{...state}});
    let best:string|undefined,error:string|undefined;
    try{
      const winner=await tuneCpu(modelManager,bridge,model,control.signal,(trials,index)=>{
        state.trials=trials.map(t=>({...t}));state.index=index;
        set({cpuTune:{...state}});
      });
      control.signal.throwIfAborted();
      const current=get().settings;
      if(id!==current.activeModelId||JSON.stringify(model)!==JSON.stringify(current.model))
        throw Error("CPU profile changed");
      await get().updateSettings({...current,model:{...model,cpu:winner.cpu}});
      best=winner.label;
    }catch(e){
      error=control.signal.aborted?i18n.t("app.cancel"):String(e);
    }finally{
      tuning=undefined;
      syncModelManagerConfig(get().settings.model);
      set({isRunning:false,cpuTune:{...state,running:false,best,error}});
    }
  },

  startModel: async () => {
    if (get().setup.running||tuning) return;
    criticalSamples = 0;
    set({ guardAlert: null, cpuPeakMiB: undefined });
    syncModelManagerConfig(get().settings.model);
    set({ pendingRestartForContext: false });
    await modelManager.start();
  },

  stopModel: async () => {
    tuning?.abort();
    set({ pendingRestartForContext: false, monitorMetrics: null });
    await modelManager.stop();
  },

  restartModel: async () => {
    if (get().setup.running || get().isRunning) return;
    criticalSamples = 0;
    set({ guardAlert: null, cpuPeakMiB: undefined });
    syncModelManagerConfig(get().settings.model);
    set({ pendingRestartForContext: false });
    await modelManager.restart();
  },

  getModelLogTail: (lines = 120) => modelManager.logTail(lines),

  refreshStrataMetrics: async () => {
    const { modelStatus, settings } = get();
    if (modelStatus.state !== "ready" || settings.model.provider !== "strata") return;
    if (metricsInFlight) return;
    metricsInFlight = true;
    try {
      const snap = await fetchStrataMetrics(bridge, get().settings.model.baseUrl);
      if (snap && get().modelStatus.state === "ready" && get().settings.model.provider === "strata" &&
          get().settings.model.baseUrl === settings.model.baseUrl) {
        set({ monitorMetrics: snap });
      }
    } finally {
      metricsInFlight = false;
    }
  },

  reloadSkills: (onlyIfChanged = false) => {
    const settings = get().settings.skills;
    const workspace = get().activeConversation.workspacePath;
    if (skillScan?.workspace === workspace && skillScan.settings === settings) {
      if (!onlyIfChanged && skillScan.conditional) return skillScan.promise.then(() => get().reloadSkills(false));
      return skillScan.promise;
    }
    const roots = getSkillRootsForWorkspace(settings.roots, workspace);
    const promise = (async () => {
      const revision = await skillRootRevision(bridge, roots);
      if (onlyIfChanged && get().skills.length && revision === skillRevision) return;
      const skills = await loadSkills(bridge, roots, settings.disabled, settings.enabledOverrides);
      if (get().activeConversation.workspacePath === workspace && get().settings.skills === settings) {
        skillRevision = revision;
        set({ skills });
      }
    })().finally(() => {
      if (skillScan?.promise === promise) skillScan = undefined;
    });
    skillScan = { workspace, settings, promise, conditional:onlyIfChanged };
    return promise;
  },

  confirmResult:async entry=>{
    if(get().isRunning || entry.state!=="returned")return;
    const chat=get().activeConversation;
    const updated={...chat,uiItems:chat.uiItems.map(item=>{
      if(item.kind!=="user" || !item.routes)return item;
      return {...item,routes:Object.fromEntries(Object.entries(item.routes).map(([k,trace])=>
        [k,{...trace,items:trace.items.map(r=>r===entry?{...r,confirmed:true}:r)}]))};
    })};
    await saveConversation(bridge,updated);
    set({activeConversation:updated});
  },
  setRoutePreference:async(id,patch)=>{
    const settings=get().settings;
    const routing=settings.skills.routing??{};
    const key=projectKey(get().activeConversation.workspacePath);
    const prefs={...routing.projects?.[key]};
    if(!patch)delete prefs[id];
    else prefs[id]={...prefs[id],...patch};
    const next={...settings,skills:{...settings.skills,routing:{...routing,projects:{...routing.projects,[key]:prefs}}}};
    await saveSettings(bridge,next);
    set({settings:next});
  },
  trustSkill:async skill=>{
    const path=get().activeConversation.workspacePath;
    const trust=await skillVersion(skill,(await bridge.fsReadText(skill.path)).content);
    if(path===get().activeConversation.workspacePath)
      await get().setRoutePreference("skill:"+skill.name.toLowerCase(),{trust});
  },

  toggleSkill: async (skill, enabled) => {
    const cur = get().settings;
    const disabled = { ...cur.skills.disabled };
    const enabledOverrides = { ...cur.skills.enabledOverrides };

    for (const map of [disabled, enabledOverrides]) {
      for (const key of Object.keys(map)) {
        if (key.toLowerCase() === skill.name.toLowerCase()) delete map[key];
      }
    }
    if (!enabled) disabled[skill.name] = true;
    else if (skill.deprecated || skill.hostSpecific) enabledOverrides[skill.name] = true;

    const next: AppSettings = {
      ...cur,
      skills: { ...cur.skills, disabled, enabledOverrides },
    };
    await get().updateSettings(next);
    await get().reloadSkills();
  },

  reloadMemory: async () => {
    const conv = get().activeConversation;
    const bundle = await loadMemoryBundle(bridge, conv.workspacePath, conv.pinnedMemory ?? "");
    const current = get().activeConversation;
    if (current.id === conv.id && current.workspacePath === conv.workspacePath &&
        current.pinnedMemory === conv.pinnedMemory) set({ memoryBundle: bundle });
  },

  saveProjectMemory: async (content) => {
    const bundle = await writableMemory(get());
    if (!bundle.projectPath) return;
    const existing=(await bridge.fsStat(bundle.projectPath)).exists?(await bridge.fsReadText(bundle.projectPath)).content:"";
    if(existing.trim()!==bundle.projectContent.trim())throw Error("Project memory changed. Reload before saving.");
    await saveMemoryText(bridge, bundle.projectPath, content,existing);
    await get().reloadMemory();
  },

  saveGlobalMemory: async (content) => {
    const bundle = await writableMemory(get());
    await saveMemoryText(bridge, bundle.globalPath, content,bundle.globalContent);
    await get().reloadMemory();
  },

  saveChatPinnedMemory: async (content) => {
    const active = get().activeConversation;
    const updated: ConversationData = {
      ...active,
      pinnedMemory: content,
      updatedAt: Date.now(),
    };
    set({ activeConversation: updated });
    if (updated.uiItems.length > 0 || updated.messages.length > 0 || content.trim().length > 0) {
      await saveConversation(bridge, updated);
    }
    await get().reloadMemory();
  },

  addManualLesson: async (scope, topic, text) => {
    const clean = text.trim();
    if (!clean) return;
    const bundle = await writableMemory(get());
    const existing = scope === "project" ? bundle.projectLessons : bundle.globalLessons;
    const targetPath = scope === "project" ? bundle.projectLessonsPath : bundle.globalLessonsPath;
    if (!targetPath) return;
    const res = upsertLessonEntries(existing, clean, scope, topic);
    const raw=(scope==="project"?bundle.projectLessonsRaw:bundle.globalLessonsRaw)??"";
    await saveMemoryText(bridge,targetPath,reviseLessons(raw,res.entries,scope),raw);
    await get().reloadMemory();
  },

  deleteLesson: async (scope, rawLine) => {
    const bundle = await writableMemory(get());
    const existing = scope === "project" ? bundle.projectLessons : bundle.globalLessons;
    const targetPath = scope === "project" ? bundle.projectLessonsPath : bundle.globalLessonsPath;
    if (!targetPath) return;
    const kept = existing.filter((l) => l.rawLine !== rawLine);
    const raw=(scope==="project"?bundle.projectLessonsRaw:bundle.globalLessonsRaw)??"";
    await saveMemoryText(bridge,targetPath,reviseLessons(raw,kept,scope),raw);
    await get().reloadMemory();
  },

  setAutoLearnEnabled: async (enabled) => {
    const cur = get().settings;
    if (cur.memory.autoLearnEnabled === enabled) return;
    const next: AppSettings = {
      ...cur,
      memory: { ...cur.memory, autoLearnEnabled: enabled },
    };
    await get().updateSettings(next);
  },

  extractLessonsFromActiveChat: async () => {
    if (get().isRunning) {
      throw new Error(i18n.t("cpu.endpointBusy"));
    }
    const status =
      get().modelStatus.state === "ready" && get().modelStatus.modelId
        ? get().modelStatus
        : await modelManager.checkNow();
    if (status.state !== "ready" || !status.modelId) {
      throw new Error(i18n.t("chat.modelNotReady"));
    }
    const conv = get().activeConversation;
    const bundle =
      get().memoryBundle ??
      (await loadMemoryBundle(bridge, conv.workspacePath, conv.pinnedMemory ?? ""));
    const existing = [...bundle.projectLessons, ...bundle.globalLessons];

    modelManager.setBusy(true);
    try {
      return await distillLessonsFromConversation({
        llm,
        baseUrl: get().settings.model.baseUrl,
        model: status.modelId,
        messages: conv.messages,
        existingLessons: existing,
      });
    } finally {
      modelManager.setBusy(false);
    }
  },

  updateSettings: (next) => {
    const run = settingsUpdateQueue.then(async () => {
      const prev = get().settings;
      const cleaned: AppSettings = { ...next, model: { ...next.model, baseUrl: next.model.baseUrl.trim() } };
      const changed = cleaned.model.baseUrl !== prev.model.baseUrl || cleaned.model.provider !== prev.model.provider;
      if (changed) {
        validateEndpoint(cleaned.model);
        if (get().isRunning || get().setup.running) throw Error(i18n.t("cpu.endpointBusy"));
        const status = get().modelStatus;
        if (status.launchedMaxContext != null && (status.state === "ready" || status.state === "starting")) {
          await modelManager.stop();
          if (get().modelStatus.state === "error") throw Error(get().modelStatus.error || "Model stop failed");
        }
      }
      const test=get().cpuTune;
      if(tuning && test && test.index < test.trials.length &&
          JSON.stringify(prev.model)!==JSON.stringify(cleaned.model))tuning.abort();
      const activeExisting = cleaned.models.find((m) => m.id === cleaned.activeModelId);
      const updatedModels = activeExisting
        ? cleaned.models.map((m) =>
            m.id === activeExisting.id
              ? profileFromModelSettings(activeExisting.id, activeExisting.name, cleaned.model)
              : m,
          )
        : cleaned.models;
      const synced: AppSettings = { ...cleaned, models: updatedModels };
      await saveSettings(bridge, synced);
      void i18n.changeLanguage(synced.language);
      if(!tuning)syncModelManagerConfig(synced.model);
      const needRestart =
        get().modelStatus.state === "ready" && hasEngineSettingsChanged(prev.model, synced.model);
      if (changed) modelManager.resetForEndpointChange();
      if (
        changed ||
        JSON.stringify(prev.model) !== JSON.stringify(synced.model) ||
        prev.selfReview !== synced.selfReview ||
        prev.verification !== synced.verification ||
        prev.smartContext !== synced.smartContext ||
        prev.worktrees !== synced.worktrees ||
        prev.executionPolicy !== synced.executionPolicy
      ) {
        lab.reset();
      }
      set((s) => ({
        settings: synced,
        pendingRestartForContext: changed ? false : needRestart || s.pendingRestartForContext,
        ...(changed && {modelStatus:{state:"stopped" as const,modelId:null,error:null,launchedMaxContext:null,launchedEcoMode:null}, monitorMetrics:null}),
      }));
      set({ generationSlots: llm.slots() });
      currentQueue?.refresh();
      if (changed) await modelManager.checkNow({forceImmediate:true});
    });
    settingsUpdateQueue = run.catch(() => {});
    return run;
  },

  setLanguage: async (lang) => {
    const next: AppSettings = { ...get().settings, language: lang };
    await get().updateSettings(next);
  },

  saveMcpConfigObj: async (cfg) => {
    await saveMcpConfig(bridge, cfg);
    set({ mcpConfig: cfg });
    await mcpHub.startAll(cfg);
  },

  upsertMcpServer: async (name, entry, prevName) => {
    const cleanName = name.trim();
    if (!cleanName) return;
    const cur = get().mcpConfig;
    const nextServers = { ...cur.mcpServers };
    if (prevName && prevName !== cleanName) {
      delete nextServers[prevName];
      await mcpHub.stopOne(prevName);
    }
    nextServers[cleanName] = entry;
    const nextCfg: McpConfigFile = { mcpServers: nextServers };
    await saveMcpConfig(bridge, nextCfg);
    set({ mcpConfig: nextCfg });
    if (entry.enabled === false) {
      await mcpHub.stopOne(cleanName);
    } else {
      await mcpHub.startOne(cleanName, entry);
    }
  },

  toggleMcpServer: async (name, enabled) => {
    const cur = get().mcpConfig;
    const existing = cur.mcpServers[name];
    if (!existing) return;
    const updated: McpServerConfigEntry = { ...existing, enabled };
    const nextCfg: McpConfigFile = {
      mcpServers: { ...cur.mcpServers, [name]: updated },
    };
    await saveMcpConfig(bridge, nextCfg);
    set({ mcpConfig: nextCfg });
    if (enabled) {
      await mcpHub.startOne(name, updated);
    } else {
      await mcpHub.stopOne(name);
    }
  },

  deleteMcpServer: async (name) => {
    const cur = get().mcpConfig;
    if (!cur.mcpServers[name]) return;
    const nextServers = { ...cur.mcpServers };
    delete nextServers[name];
    const nextCfg: McpConfigFile = { mcpServers: nextServers };
    await mcpHub.stopOne(name);
    await saveMcpConfig(bridge, nextCfg);
    set({ mcpConfig: nextCfg });
  },

  reconnectMcpServer: async (name) => {
    const entry = get().mcpConfig.mcpServers[name];
    if (!entry) return;
    const enabledEntry: McpServerConfigEntry = { ...entry, enabled: true };
    if (entry.enabled === false) {
      const nextCfg: McpConfigFile = {
        mcpServers: { ...get().mcpConfig.mcpServers, [name]: enabledEntry },
      };
      await saveMcpConfig(bridge, nextCfg);
      set({ mcpConfig: nextCfg });
    }
    await mcpHub.restartOne(name, enabledEntry);
  },

  importPluginMcps: async () => {
    const { config, addedCount } = await importAntigravityPluginMcps(bridge, get().mcpConfig);
    await saveMcpConfig(bridge, config);
    set({ mcpConfig: config });
    return addedCount;
  },

  importAllExternalMcps: async () => {
    const res = await importExternalMcps(bridge, get().mcpConfig);
    await saveMcpConfig(bridge, res.config);
    set({ mcpConfig: res.config });
    for (const name of res.addedNames) {
      const entry = res.config.mcpServers[name];
      if (entry && entry.enabled !== false) {
        void mcpHub.startOne(name, entry);
      }
    }
    return { addedCount: res.addedCount, addedNames: res.addedNames };
  },

  refreshTasks: async () => {
    try {
      const id=get().activeConversation.id;
      const list = await bridge.shellList();
      const active=get().activeConversation;
      if(active.id!==id)return;
      const tasks=list.map(t=>({...t,changed:get().tasks.find(x=>x.task_id===t.task_id)?.changed}));
      set({tasks});
      if(currentShell || !active.shellJobs?.length)return;
      const shellJobs=reconcileJobs(active.shellJobs,list);
      for(const j of shellJobs)if(j.state==="running")owners.set(j.id,id);
      if(shellJobs.some((j,i)=>j!==active.shellJobs![i])){
        const updated={...active,shellJobs};
        set({activeConversation:updated});
        await saveConversation(bridge,updated,false);
      }
    } catch {
      // ignore
    }
  },

  killTask: async (taskId) => {
    await bridge.shellKill(taskId);
    await get().refreshTasks();
  },
}));
