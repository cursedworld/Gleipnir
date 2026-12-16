import { create } from "zustand";
import { TauriBridge } from "../bridge/tauriBridge";
import { runAgent, type AgentEvent, type ApprovalState } from "../core/agent";
import type { HostBridge, ShellTaskStatus } from "../core/bridge";
import {
  createEmptyConversation,
  deleteConversation,
  getConversationArtifactsDir,
  listConversations,
  loadConversation,
  saveConversation,
  type ConversationData,
  type ConversationSummary,
  type UiTimelineItem,
} from "../core/conversations";
import { LlmClient } from "../core/llm";
import { createCallMcpTool, McpHub, type McpServerStatus } from "../core/mcp";
import {
  importAntigravityPluginMcps,
  loadMcpConfig,
  saveMcpConfig,
  type McpConfigFile,
} from "../core/mcpConfig";
import { DEFAULT_MODEL_CONFIG, ModelManager, type ModelStatusSnapshot } from "../core/model";
import {
  getDefaultSettings,
  loadSettings,
  saveSettings,
  type AppSettings,
  type UiLanguage,
} from "../core/settings";
import {
  createSkillSearchTool,
  formatSkillsForPrompt,
  getSkillRootsForWorkspace,
  loadSkills,
  type SkillEntry,
} from "../core/skills";
import type { AgentMode } from "../core/systemPrompt";
import { createWebTools } from "../core/tools/webTools";
import type { ApprovalDecision, ApprovalRequest, QuestionItem } from "../core/tools/types";
import i18n from "../i18n";

export type RightTab = "files" | "artifacts" | "model" | "tasks";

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
const modelManager = new ModelManager(bridge, DEFAULT_MODEL_CONFIG);
const mcpHub = new McpHub(bridge);

let abortController: AbortController | null = null;
const approvalStatesByChat = new Map<string, ApprovalState>();

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

interface AppStoreState {
  initialized: boolean;
  bridge: HostBridge;
  settings: AppSettings;
  skills: SkillEntry[];
  mcpConfig: McpConfigFile;
  mcpStatuses: McpServerStatus[];
  modelStatus: ModelStatusSnapshot;
  lastTps: number;
  lastContextTokens: number;

  conversations: ConversationSummary[];
  activeConversation: ConversationData;
  streamingText: string;
  isRunning: boolean;
  pendingApproval: PendingApproval | null;
  pendingQuestion: PendingQuestion | null;

  tasks: ShellTaskStatus[];
  rightTab: RightTab;
  settingsOpen: boolean;

  init: () => Promise<void>;
  setRightTab: (tab: RightTab) => void;
  setSettingsOpen: (open: boolean) => void;

  newChat: () => Promise<void>;
  selectChat: (id: string) => Promise<void>;
  renameChat: (id: string, title: string) => Promise<void>;
  deleteChat: (id: string) => Promise<void>;
  setWorkspace: (workspacePath: string) => Promise<void>;
  setMode: (mode: AgentMode) => void;

  sendMessage: (text: string) => Promise<void>;
  proceedPlan: (planItemId: string) => Promise<void>;
  stopAgent: () => void;
  resolveApproval: (decision: ApprovalDecision) => void;
  resolveQuestion: (answer: string) => void;

  startModel: () => Promise<void>;
  stopModel: () => Promise<void>;
  getModelLogTail: (lines?: number) => Promise<string>;

  reloadSkills: () => Promise<void>;
  toggleSkill: (skill: SkillEntry, enabled: boolean) => Promise<void>;
  updateSettings: (next: AppSettings) => Promise<void>;
  setLanguage: (lang: UiLanguage) => Promise<void>;
  saveMcpConfigObj: (cfg: McpConfigFile) => Promise<void>;
  importPluginMcps: () => Promise<number>;

  refreshTasks: () => Promise<void>;
  killTask: (taskId: string) => Promise<void>;
}

const initialSettings = getDefaultSettings("C:\\Users\\Example\\AppData\\Roaming\\com.denis.gleipnir");

export const useAppStore = create<AppStoreState>((set, get) => ({
  initialized: false,
  bridge,
  settings: initialSettings,
  skills: [],
  mcpConfig: { mcpServers: {} },
  mcpStatuses: [],
  modelStatus: { state: "stopped", modelId: null, error: null },
  lastTps: 0,
  lastContextTokens: 0,

  conversations: [],
  activeConversation: createEmptyConversation(initialSettings.lastWorkspace),
  streamingText: "",
  isRunning: false,
  pendingApproval: null,
  pendingQuestion: null,

  tasks: [],
  rightTab: "files",
  settingsOpen: false,

  init: async () => {
    if (get().initialized) return;

    const settings = await loadSettings(bridge);
    void i18n.changeLanguage(settings.language);
    modelManager.updateConfig({
      baseUrl: settings.model.baseUrl,
      scriptPath: settings.model.scriptPath,
      scriptArgs: settings.model.scriptArgs,
      ecoMode: settings.model.ecoMode,
    });

    modelManager.subscribe((status) => {
      set({ modelStatus: status });
    });
    modelManager.startPolling(2000);

    const mcpConfig = await loadMcpConfig(bridge);
    mcpHub.subscribe((statuses) => {
      set({ mcpStatuses: statuses });
    });
    void mcpHub.startAll(mcpConfig);
    const conversations = await listConversations(bridge);
    let activeConv: ConversationData;
    if (conversations.length > 0) {
      const loaded = await loadConversation(bridge, conversations[0].id);
      activeConv = loaded ?? createEmptyConversation(settings.lastWorkspace);
    } else {
      activeConv = createEmptyConversation(settings.lastWorkspace);
    }

    const roots = getSkillRootsForWorkspace(settings.skills.roots, activeConv.workspacePath);
    const skills = await loadSkills(
      bridge,
      roots,
      settings.skills.disabled,
      settings.skills.enabledOverrides,
    );

    set({
      initialized: true,
      settings,
      mcpConfig,
      skills,
      conversations,
      activeConversation: activeConv,
    });

    // Listen to live shell task updates
    await bridge.onShellOutput((ev) => {
      set((state) => {
        const exists = state.tasks.some((t) => t.task_id === ev.task_id);
        if (!exists) return state;
        return {
          tasks: state.tasks.map((t) =>
            t.task_id === ev.task_id
              ? { ...t, output: (t.output + ev.chunk).slice(-65536) }
              : t,
          ),
        };
      });
    });
    await bridge.onShellExit((ev) => {
      set((state) => ({
        tasks: state.tasks.map((t) =>
          t.task_id === ev.task_id ? { ...t, running: false, exit_code: ev.code } : t,
        ),
      }));
    });
    await get().refreshTasks();

    if (settings.model.autoStart) {
      const snap = await modelManager.checkNow();
      if (snap.state === "stopped") {
        void modelManager.start();
      }
    }
  },

  setRightTab: (tab) => set({ rightTab: tab }),
  setSettingsOpen: (open) => set({ settingsOpen: open }),

  newChat: async () => {
    const ws = get().activeConversation.workspacePath || get().settings.lastWorkspace;
    const conv = createEmptyConversation(ws);
    set({
      activeConversation: conv,
      streamingText: "",
      lastContextTokens: 0,
      pendingApproval: null,
      pendingQuestion: null,
    });
  },

  selectChat: async (id) => {
    if (get().isRunning) return;
    const loaded = await loadConversation(bridge, id);
    if (!loaded) return;
    set({
      activeConversation: loaded,
      streamingText: "",
      pendingApproval: null,
      pendingQuestion: null,
    });
    void get().reloadSkills();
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
    await deleteConversation(bridge, id);
    const list = await listConversations(bridge);
    if (get().activeConversation.id === id) {
      if (list.length > 0) {
        const next = await loadConversation(bridge, list[0].id);
        set({
          conversations: list,
          activeConversation: next ?? createEmptyConversation(get().settings.lastWorkspace),
        });
      } else {
        set({
          conversations: list,
          activeConversation: createEmptyConversation(get().settings.lastWorkspace),
        });
      }
    } else {
      set({ conversations: list });
    }
  },

  setWorkspace: async (workspacePath) => {
    const clean = workspacePath.trim();
    if (!clean) return;
    const nextSettings: AppSettings = { ...get().settings, lastWorkspace: clean };
    await saveSettings(bridge, nextSettings);
    set((state) => ({
      settings: nextSettings,
      activeConversation: {
        ...state.activeConversation,
        workspacePath: clean,
        updatedAt: Date.now(),
      },
    }));
    await get().reloadSkills();
  },

  setMode: (mode) => {
    set((state) => ({
      activeConversation: { ...state.activeConversation, mode },
    }));
  },

  sendMessage: async (rawText) => {
    const text = rawText.trim();
    if (!text || get().isRunning) return;

    const status = await modelManager.checkNow();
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

    const state0 = get();
    const conv0 = state0.activeConversation;
    const isFirstUserMsg = conv0.messages.filter((m) => m.role === "user").length === 0;
    const nextTitle = isFirstUserMsg ? text.slice(0, 48) : conv0.title;

    const userItem: UiTimelineItem = {
      id: makeId("user"),
      kind: "user",
      content: text,
      createdAt: Date.now(),
    };

    const nextMessages = [...conv0.messages, { role: "user" as const, content: text }];
    const convUpdated: ConversationData = {
      ...conv0,
      title: nextTitle,
      updatedAt: Date.now(),
      messages: nextMessages,
      uiItems: [...conv0.uiItems, userItem],
    };

    abortController = new AbortController();
    set({
      activeConversation: convUpdated,
      isRunning: true,
      streamingText: "",
    });

    const artifactsDir = await getConversationArtifactsDir(bridge, convUpdated.id);
    const settings = get().settings;
    const skills = get().skills;
    const skillsPrompt = formatSkillsForPrompt(skills, 6000);
    const extraTools = [createSkillSearchTool(() => get().skills)];
    if (settings.webSearchEnabled) {
      extraTools.push(...createWebTools());
    }
    if (mcpHub.hasReadyServers()) {
      extraTools.push(createCallMcpTool(mcpHub));
    }
    const mcpSection = mcpHub.describeForPrompt();

    let approvalState = approvalStatesByChat.get(convUpdated.id);
    if (!approvalState) {
      approvalState = { allowAllCommands: false, allowOutsideWrites: false };
      approvalStatesByChat.set(convUpdated.id, approvalState);
    }

    const handleEvent = (ev: AgentEvent) => {
      switch (ev.type) {
        case "text-delta":
          set((s) => ({ streamingText: s.streamingText + ev.delta }));
          break;
        case "assistant-message":
          set((s) => ({
            streamingText: "",
            activeConversation: {
              ...s.activeConversation,
              uiItems: [
                ...s.activeConversation.uiItems,
                {
                  id: makeId("asst"),
                  kind: "assistant",
                  content: ev.content,
                  reasoning: ev.reasoning,
                  createdAt: Date.now(),
                },
              ],
            },
          }));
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
                item.kind === "tool" && item.callId === ev.callId
                  ? { ...item, output: ev.output, isError: ev.isError, done: true }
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
                  ? { ...item, output: ev.output, done: true }
                  : item,
              ),
            },
          }));
          break;
        case "compacted":
          set((s) => ({
            lastContextTokens: ev.estimatedTokens,
            activeConversation: {
              ...s.activeConversation,
              uiItems: [
                ...s.activeConversation.uiItems,
                { id: makeId("cmp"), kind: "notice", text: i18n.t("chat.compacted") },
              ],
            },
          }));
          break;
        case "usage":
          set({
            lastTps: ev.metrics.decodeTps,
            lastContextTokens: ev.estimatedContextTokens,
          });
          break;
        case "error":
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

    try {
      const result = await runAgent({
        bridge,
        llm,
        baseUrl: settings.model.baseUrl,
        model: status.modelId,
        workspacePath: convUpdated.workspacePath,
        artifactsDir,
        conversationId: convUpdated.id,
        mode: convUpdated.mode,
        messages: nextMessages,
        skillsSection: skillsPrompt.text,
        mcpSection: mcpSection || undefined,
        extraTools,
        maxSteps: settings.model.maxSteps,
        maxContext: settings.model.maxContext,
        temperature: settings.model.temperature,
        signal: abortController.signal,
        approvalState,
        commandPolicy: settings.approvals.commandPolicy,
        outsideWorkspaceWritePolicy: settings.approvals.outsideWorkspaceWritePolicy,
        onEvent: handleEvent,
        onApprovalRequest: (request) =>
          new Promise<ApprovalDecision>((resolve) => {
            set({ pendingApproval: { request, resolve } });
          }),
        onQuestion: (questions) =>
          new Promise<string>((resolve) => {
            set({ pendingQuestion: { questions, resolve } });
          }),
      });

      const finalConv: ConversationData = {
        ...get().activeConversation,
        messages: result.messages,
        updatedAt: Date.now(),
      };
      set({
        activeConversation: finalConv,
        isRunning: false,
        streamingText: "",
        pendingApproval: null,
        pendingQuestion: null,
      });
      await saveConversation(bridge, finalConv);
      const list = await listConversations(bridge);
      set({ conversations: list });
    } catch {
      const curConv: ConversationData = {
        ...get().activeConversation,
        updatedAt: Date.now(),
      };
      set({
        isRunning: false,
        streamingText: "",
        pendingApproval: null,
        pendingQuestion: null,
      });
      await saveConversation(bridge, curConv);
      const list = await listConversations(bridge);
      set({ conversations: list });
    } finally {
      abortController = null;
    }
  },

  proceedPlan: async (planItemId) => {
    set((state) => ({
      activeConversation: {
        ...state.activeConversation,
        mode: "execute",
        uiItems: state.activeConversation.uiItems.map((item) =>
          item.kind === "plan" && item.id === planItemId ? { ...item, approved: true } : item,
        ),
      },
    }));
    await get().sendMessage("Proceed: execute the approved plan.");
  },

  stopAgent: () => {
    if (abortController) {
      abortController.abort();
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

  startModel: async () => {
    const s = get().settings.model;
    modelManager.updateConfig({
      baseUrl: s.baseUrl,
      scriptPath: s.scriptPath,
      scriptArgs: s.scriptArgs,
      ecoMode: s.ecoMode,
    });
    await modelManager.start();
  },

  stopModel: async () => {
    await modelManager.stop();
  },

  getModelLogTail: (lines = 120) => modelManager.logTail(lines),

  reloadSkills: async () => {
    const settings = get().settings;
    const ws = get().activeConversation.workspacePath;
    const roots = getSkillRootsForWorkspace(settings.skills.roots, ws);
    const skills = await loadSkills(
      bridge,
      roots,
      settings.skills.disabled,
      settings.skills.enabledOverrides,
    );
    set({ skills });
  },

  toggleSkill: async (skill, enabled) => {
    const cur = get().settings;
    const disabled = { ...cur.skills.disabled };
    const enabledOverrides = { ...cur.skills.enabledOverrides };

    if (skill.deprecated) {
      if (enabled) {
        enabledOverrides[skill.name] = true;
        delete disabled[skill.name];
      } else {
        delete enabledOverrides[skill.name];
      }
    } else {
      if (enabled) {
        delete disabled[skill.name];
      } else {
        disabled[skill.name] = true;
      }
    }

    const next: AppSettings = {
      ...cur,
      skills: { ...cur.skills, disabled, enabledOverrides },
    };
    await get().updateSettings(next);
    await get().reloadSkills();
  },

  updateSettings: async (next) => {
    await saveSettings(bridge, next);
    void i18n.changeLanguage(next.language);
    modelManager.updateConfig({
      baseUrl: next.model.baseUrl,
      scriptPath: next.model.scriptPath,
      scriptArgs: next.model.scriptArgs,
      ecoMode: next.model.ecoMode,
    });
    set({ settings: next });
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

  importPluginMcps: async () => {
    const { config, addedCount } = await importAntigravityPluginMcps(bridge, get().mcpConfig);
    await saveMcpConfig(bridge, config);
    set({ mcpConfig: config });
    return addedCount;
  },

  refreshTasks: async () => {
    try {
      const list = await bridge.shellList();
      set({ tasks: list });
    } catch {
      // ignore
    }
  },

  killTask: async (taskId) => {
    await bridge.shellKill(taskId);
    await get().refreshTasks();
  },
}));
