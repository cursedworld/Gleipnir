import { parseAppData } from "./dataMigration";
import { basaltRoot, currentHome, homeFromAppData, modelFolder } from "./userPaths";
import { linux, pathKey } from "./platform";
import packs from "../../src-tauri/src/basalt_packs.json";
import type { HostBridge } from "./bridge";
import { DEFAULT_MODEL_CONFIG } from "./model";
import { ADA_BINARY } from "./basalt";

export type ApprovalPolicy = "ask" | "auto";
export type ExecutionPolicy = "review" | "auto" | "turbo";
export type UiLanguage = "ru" | "en";
export type KvCacheFormat = "int8" | "k8v4" | "q4_0" | "fp16";
export type ThinkingEffort = "auto" | "off" | "low" | "high" | "xhigh";
export type UndeclaredToolCallsMode = "text" | "call";
export type LocalModelProvider = "strata" | "basalt" | "cpu" | "openai-compatible";
export type VisionDevice = "cpu" | "gpu";

export const CURRENT_SETTINGS_VERSION = 6;

export const CONTEXT_PRESETS = [4096, 8192, 16384, 32768, 65536, 131072, 262144, 524288, 1048576] as const;
export type ContextPreset = (typeof CONTEXT_PRESETS)[number];

export function formatContextPreset(tokens: number): string {
  if (tokens >= 1048576 && tokens % 1048576 === 0) {
    return `${tokens / 1048576}M`;
  }
  return `${Math.round(tokens / 1024)}K`;
}

export interface ProjectEntry {
  id: string;
  name: string;
  path: string;
}

export interface LocalModelProfile {
  id: string;
  name: string;
  provider: LocalModelProvider;
  baseUrl: string;
  scriptPath: string;
  basaltModelPath?: string;
  cpu?: import("./cpu").CpuOptions;
  fastRouting?: boolean;
  slotMode?: import("./resourceGuard").SlotMode;
  scriptArgs: string[];
  modelIdOverride?: string;
  ecoMode: boolean;
  maxContext: number;
  kvFormat: KvCacheFormat;
  customVramReserveMib: number | null;
  temperature: number;
  topP: number;
  topK: number;
  minP: number;
  thinkingEffort: ThinkingEffort;
  reasoningBudgetTokens: number;
  draftConf: number;
  specTokens: number;
  learnExperts?: boolean;
  idleUnloadS: number;
  lazyLoad: boolean;
  fitMaxTokens: boolean;
  engineSilenceS: number;
  undeclaredToolCalls: UndeclaredToolCallsMode;
  apiMonitor: boolean;
  visionEnabled: boolean;
  visionMmprojPath: string;
  smallModel?: boolean;
  visionDevice: VisionDevice;
  visionMaxTokens: number;
}

export interface ModelTemplate {
  id: string;
  label: string;
  provider: LocalModelProvider;
  defaults: Omit<LocalModelProfile, "id">;
}

const STRATA_TEMPLATE: ModelTemplate = {
  id: "strata",
  label: "Strata (.cmd)",
  provider: "strata",
  defaults: {
    name: "Strata Local Model",
    provider: "strata",
    baseUrl: "http://127.0.0.1:8088/v1",
    scriptPath: "",
    scriptArgs: ["--server-only"],
    ecoMode: false,
    maxContext: 65536,
    kvFormat: "int8",
    customVramReserveMib: 1024,
    temperature: 0.7,
    topP: 0.95,
    topK: 20,
    minP: 0,
    thinkingEffort: "high",
    reasoningBudgetTokens: 0,
    draftConf: -1,
    specTokens: 0,
    idleUnloadS: 0,
    lazyLoad: false,
    fitMaxTokens: true,
    engineSilenceS: 300,
    undeclaredToolCalls: "text",
    apiMonitor: false,
    visionEnabled: true,
    visionMmprojPath: "",
    visionDevice: "cpu",
    visionMaxTokens: 512,
  },
};

export const MODEL_TEMPLATES: ModelTemplate[] = [
  STRATA_TEMPLATE,
  {
    id:"cpu", label:"CPU · GGUF", provider:"cpu",
    defaults:{
      ...STRATA_TEMPLATE.defaults, provider:"cpu", name:"llama.cpp CPU",
      baseUrl:"http://127.0.0.1:8092/v1", scriptArgs:[], maxContext:8192,
      cpu:{threads:0,numa:"auto"}, customVramReserveMib:null,
      thinkingEffort:"off", visionEnabled:false,
    },
  },
  {
    id: "basalt",
    label: "Basalt-Ada · Qwen4 DFlash2",
    provider: "basalt",
    defaults: {
      ...STRATA_TEMPLATE.defaults,
      provider: "basalt",
      name: "Qwen4-35B-A3B · Basalt-Ada",
      baseUrl: "http://127.0.0.1:8090/v1",
      scriptArgs: [],
      basaltModelPath: "",
      specTokens: 8,
      kvFormat: "k8v4",
      visionEnabled: false,
    },
  },
  {
    id: "llamacpp",
    label: "llama.cpp / скрипт",
    provider: "openai-compatible",
    defaults: {
      name: "llama.cpp Server",
      provider: "openai-compatible",
      baseUrl: "http://127.0.0.1:8080/v1",
      scriptPath: "",
      scriptArgs: [],
      ecoMode: false,
      maxContext: 65536,
      kvFormat: "int8",
      customVramReserveMib: null,
      temperature: 0.7,
      topP: 0.95,
      topK: 40,
      minP: 0.05,
      thinkingEffort: "off",
      reasoningBudgetTokens: 0,
      draftConf: 0.35,
      specTokens: 0,
      idleUnloadS: 0,
      lazyLoad: false,
      fitMaxTokens: true,
      engineSilenceS: 300,
      undeclaredToolCalls: "text",
      apiMonitor: false,
      visionEnabled: false,
      visionMmprojPath: "",
      visionDevice: "cpu",
      visionMaxTokens: 512,
    },
  },
  {
    id: "ollama",
    label: "Ollama",
    provider: "openai-compatible",
    defaults: {
      name: "Ollama Local",
      provider: "openai-compatible",
      baseUrl: "http://127.0.0.1:11434/v1",
      scriptPath: "",
      scriptArgs: [],
      modelIdOverride: "",
      ecoMode: false,
      maxContext: 65536,
      kvFormat: "int8",
      customVramReserveMib: null,
      temperature: 0.7,
      topP: 0.95,
      topK: 40,
      minP: 0,
      thinkingEffort: "off",
      reasoningBudgetTokens: 0,
      draftConf: 0.35,
      specTokens: 0,
      idleUnloadS: 0,
      lazyLoad: false,
      fitMaxTokens: true,
      engineSilenceS: 300,
      undeclaredToolCalls: "text",
      apiMonitor: false,
      visionEnabled: false,
      visionMmprojPath: "",
      visionDevice: "cpu",
      visionMaxTokens: 512,
    },
  },
  {
    id: "lmstudio",
    label: "LM Studio",
    provider: "openai-compatible",
    defaults: {
      name: "LM Studio",
      provider: "openai-compatible",
      baseUrl: "http://127.0.0.1:1234/v1",
      scriptPath: "",
      scriptArgs: [],
      modelIdOverride: "",
      ecoMode: false,
      maxContext: 65536,
      kvFormat: "int8",
      customVramReserveMib: null,
      temperature: 0.7,
      topP: 0.95,
      topK: 40,
      minP: 0,
      thinkingEffort: "off",
      reasoningBudgetTokens: 0,
      draftConf: 0.35,
      specTokens: 0,
      idleUnloadS: 0,
      lazyLoad: false,
      fitMaxTokens: true,
      engineSilenceS: 300,
      undeclaredToolCalls: "text",
      apiMonitor: false,
      visionEnabled: false,
      visionMmprojPath: "",
      visionDevice: "cpu",
      visionMaxTokens: 512,
    },
  },
];

export interface AppSettings {
  cluster?: import("./cluster").ClusterSettings;
  fleet?: import("./fleet").FleetHost[];
  model: {
    provider: LocalModelProvider;
    modelIdOverride?: string;
    baseUrl: string;
    scriptPath: string;
    basaltModelPath?: string;
  cpu?: import("./cpu").CpuOptions;
    fastRouting?: boolean;
  slotMode?: import("./resourceGuard").SlotMode;
    scriptArgs: string[];
    writeLogs?: boolean;
    basaltLogs?: boolean;
    autoStart: boolean;
    minRamMiB: number;
    minVramMiB: number | null;
    ecoMode: boolean;
    maxContext: number;
    kvFormat: KvCacheFormat;
    customVramReserveMib: number | null;
    autoCompactEnabled: boolean;
    autoCompactPercent: number;
    temperature: number;
    topP: number;
    topK: number;
    minP: number;
    maxSteps: number;
    subagentMaxSteps: number;
    thinkingEffort: ThinkingEffort;
    reasoningBudgetTokens: number;
    draftConf: number;
    specTokens: number;
    learnExperts?: boolean;
    idleUnloadS: number;
    lazyLoad: boolean;
    fitMaxTokens: boolean;
    engineSilenceS: number;
    undeclaredToolCalls: UndeclaredToolCallsMode;
    apiMonitor: boolean;
    visionEnabled: boolean;
    visionMmprojPath: string;
    smallModel?: boolean;
    visionDevice: VisionDevice;
    visionMaxTokens: number;
  };
  models: LocalModelProfile[];
  activeModelId: string;
  ui: {
    showSpeedInHeader: boolean;
    showGpuInHeader: boolean;
  };
  skills: {
    routing?: import("./routing").RoutingOptions;
    roots: string[];
    disabled: Record<string, boolean>;
    enabledOverrides: Record<string, boolean>;
  };
  memory: {
    autoLearnEnabled: boolean;
  };
  approvals: {
    commandPolicy: ApprovalPolicy;
    outsideWorkspaceWritePolicy: ApprovalPolicy;
  };
  executionPolicy: ExecutionPolicy;
  requirePlanApproval: boolean;
  projects: ProjectEntry[];
  language: UiLanguage;
  webSearchEnabled: boolean;
  smartContext: boolean;
  hooks: import("./hooks").Hooks;
  worktrees: boolean;
  selfReview: boolean;
  verification: import("./verification").VerificationMode;
  lastWorkspace: string;
  settingsVersion?: number;
}

export function basenameOfPath(p: string): string {
  const cleaned = p.replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || p;
}

export function ensureProjectForPath(projects: ProjectEntry[], targetPath: string): ProjectEntry[] {
  const clean = targetPath.trim();
  if (!clean) return projects;
  const norm = pathKey(clean.replace(/[\\/]+$/, ""));
  if (projects.some((pr) => pathKey(pr.path.replace(/[\\/]+$/, "")) === norm)) {
    return projects;
  }
  return [
    ...projects,
    {
      id: `proj_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      name: basenameOfPath(clean),
      path: clean,
    },
  ];
}

export function profileFromModelSettings(
  id: string,
  name: string,
  m: AppSettings["model"],
): LocalModelProfile {
  return {
    id,
    name,
    provider: m.provider ?? "strata",
    baseUrl: m.baseUrl,
    basaltModelPath: m.basaltModelPath,
    cpu: m.cpu,
    fastRouting: m.fastRouting,
    slotMode: m.slotMode ?? "single",
    scriptPath: m.scriptPath,
    scriptArgs: [...m.scriptArgs],
    modelIdOverride: m.modelIdOverride,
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
    visionEnabled: m.visionEnabled ?? true,
    smallModel: m.smallModel === true,
    visionMmprojPath: m.visionMmprojPath ?? "",
    visionDevice: m.visionDevice ?? "cpu",
    visionMaxTokens: m.visionMaxTokens ?? 512,
  };
}

export function applyProfileToModelSettings(
  current: AppSettings["model"],
  profile: LocalModelProfile,
): AppSettings["model"] {
  return {
    ...current,
    provider: profile.provider,
    modelIdOverride: profile.modelIdOverride,
    baseUrl: profile.baseUrl,
    basaltModelPath: profile.basaltModelPath,
    cpu: profile.cpu,
    fastRouting: profile.fastRouting,
    slotMode: profile.slotMode ?? "single",
    scriptPath: profile.scriptPath,
    scriptArgs: [...profile.scriptArgs],
    ecoMode: profile.ecoMode,
    maxContext: profile.maxContext,
    kvFormat: profile.kvFormat,
    customVramReserveMib: profile.customVramReserveMib,
    temperature: profile.temperature,
    topP: profile.topP,
    topK: profile.topK,
    minP: profile.minP,
    thinkingEffort: profile.thinkingEffort,
    reasoningBudgetTokens: profile.reasoningBudgetTokens,
    draftConf: profile.draftConf,
    specTokens: profile.specTokens,
    learnExperts: profile.learnExperts,
    idleUnloadS: profile.idleUnloadS,
    lazyLoad: profile.lazyLoad,
    fitMaxTokens: profile.fitMaxTokens,
    engineSilenceS: profile.engineSilenceS,
    undeclaredToolCalls: profile.undeclaredToolCalls,
    apiMonitor: profile.apiMonitor,
    visionEnabled: profile.visionEnabled ?? true,
    smallModel: profile.smallModel === true,
    visionMmprojPath: profile.visionMmprojPath ?? "",
    visionDevice: profile.visionDevice ?? "cpu",
    visionMaxTokens: profile.visionMaxTokens ?? 512,
  };
}

export function qwenDraftPreset(model: AppSettings["model"], fast: boolean): AppSettings["model"] {
  return {
    ...model,
    kvFormat: fast ? "k8v4" : "int8",
    specTokens: fast ? 8 : 0,
    draftConf: -1,
    learnExperts: fast,
  };
}

export function syncActiveModelSettings(settings: AppSettings): AppSettings {
  const models =
    settings.models && settings.models.length > 0
      ? settings.models
      : [profileFromModelSettings("model_default", "Qwen4-35B-A3B (Strata)", settings.model)];
  const active = models.find((p) => p.id === settings.activeModelId) ?? models[0];
  return {
    ...settings,
    models,
    activeModelId: active.id,
    model: applyProfileToModelSettings(settings.model, active),
  };
}

function importedSkillRoots(home: string): string[] {
  if (!home) return [];
  return [
    joinPath(home, ".claude", "skills"),
    joinPath(home, ".codex", "skills"),
    joinPath(home, ".gemini", "antigravity", "skills"),
  ];
}

function mergeSkillRoots(existing: string[], additions: string[]): string[] {
  const key = (root: string) => pathKey(root.replace(/\\/g, "/").replace(/\/+$/, ""));
  const seen = new Set(existing.map(key));
  // Existing roots come last and keep priority over newly discovered copies.
  return [...additions.filter((root) => !seen.has(key(root))), ...existing];
}

export function getDefaultSettings(appDataDir: string, home = homeFromAppData(appDataDir)): AppSettings {
  const workspace = appDataDir ? joinPath(appDataDir, "workspace") : "";
  const defaultModel: AppSettings["model"] = {
    provider: "strata",
    baseUrl: DEFAULT_MODEL_CONFIG.baseUrl,
    scriptPath: home ? joinPath(modelFolder(home, "Qwen4-35B-A3B-UD-Q5_K_XL"), "Start Qwen4.cmd") : "",
    scriptArgs: [...DEFAULT_MODEL_CONFIG.scriptArgs],
    writeLogs: false,
    basaltLogs: false,
    autoStart: false,
    minRamMiB: 8192,
    minVramMiB: 8192,
    ecoMode: true,
    maxContext: 65536,
    kvFormat: "int8",
    customVramReserveMib: null,
    autoCompactEnabled: true,
    autoCompactPercent: 80,
    temperature: 0.6,
    topP: 0.95,
    topK: 20,
    minP: 0.0,
    maxSteps: 120,
    subagentMaxSteps: 40,
    thinkingEffort: "auto",
    reasoningBudgetTokens: 0,
    draftConf: -1,
    specTokens: 0,
    idleUnloadS: 0,
    lazyLoad: false,
    fitMaxTokens: true,
    engineSilenceS: 300,
    undeclaredToolCalls: "text",
    apiMonitor: false,
    visionEnabled: true,
    visionMmprojPath: "",
    visionDevice: "cpu",
    visionMaxTokens: 512,
  };
  if (linux) Object.assign(defaultModel, MODEL_TEMPLATES.find(t=>t.id==="cpu")!.defaults);
  const defaultProfile = profileFromModelSettings(
    "model_default",
    linux ? "llama.cpp CPU" : "Qwen4-35B-A3B (Strata)",
    defaultModel,
  );
  return {
    model: defaultModel,
    models: [defaultProfile],
    activeModelId: defaultProfile.id,
    ui: {
      showSpeedInHeader: true,
      showGpuInHeader: true,
    },
    skills: {
      roots: [
        ...importedSkillRoots(home),
        ...(home ? [joinPath(home, ".agents", "skills"), joinPath(home, ".gemini", "config", "plugins")] : []),
        ...(appDataDir ? [joinPath(appDataDir, "skills")] : []),
      ],
      disabled: {},
      enabledOverrides: {},
    },
    memory: {
      autoLearnEnabled: true,
    },
    approvals: {
      commandPolicy: "ask",
      outsideWorkspaceWritePolicy: "ask",
    },
    executionPolicy: "review",
    requirePlanApproval: false,
    projects: ensureProjectForPath([], workspace),
    language: "ru",
    webSearchEnabled: true,
    smartContext: true,
    hooks: { requireRead: true, checkSyntax: true },
    worktrees: false,
    selfReview: true,
    verification: "repair",
    lastWorkspace: workspace,
    settingsVersion: CURRENT_SETTINGS_VERSION,
  };
}

function joinPath(base: string, ...parts: string[]): string {
  const sep = base.includes("\\") ? "\\" : "/";
  return [base.replace(/[\\/]+$/, ""), ...parts.map((p) => p.replace(/^[\\/]+|[\\/]+$/g, ""))].join(
    sep,
  );
}

// Initial depth. The agent may increase it after failures in Smart and Auto.
export function taskEffort(choice: ThinkingEffort, task: string, planning = false): Exclude<ThinkingEffort, "auto"> {
  if (choice !== "auto") return choice;
  const text = task.trim().toLowerCase();
  if (planning || text.length > 800 ||
    /архитект|миграц|рефактор|оптимиз|безопасн|отлад|исследуй|проанализ|взаимоблок|причин|регресси|debug|architect|refactor|migrat|deadlock|race condition|security|optim[ia]z|root cause/.test(text)) {
    return "high";
  }
  if (text.length <= 100 && !/исправ|баг|ошиб|реализ|добав|напиши|создай|почини|fix|bug|implement|build|create|write|error|\b(?:edit|update|remove|change|add|test|run)\b|измени|удали|обнови|проверь|собери|запусти/.test(text)) return "off";
  return "low";
}

function normalizeThinkingEffort(raw: unknown, fallback: ThinkingEffort): ThinkingEffort {
  if (raw === "medium") return "high";
  if (raw === "auto" || raw === "off" || raw === "low" || raw === "high" || raw === "xhigh") return raw;
  return fallback;
}

export const BASALT_RELEASE = "basalt-v0.10.0-ada.1-windows-x64";
const LEGACY_RELEASE = "basalt-v0.9.0-ada.1-windows-x64";

export async function installedEngines(bridge: HostBridge, root: string) {
  const exists = async (p: string) => (await bridge.fsStat(p).catch(() => null))?.is_file;
  const engines: { name: string; exe: string }[] = [];
  for (const release of [BASALT_RELEASE, LEGACY_RELEASE]) {
    const dir = joinPath(root, release);
    if (!await exists(joinPath(dir, ".gleipnir-installed")) ||
        !await exists(joinPath(dir, ".venv", "Scripts", "python.exe"))) continue;
    const exe = joinPath(dir, "bin", "basalt.exe");
    if (!await exists(exe)) continue;
    engines.push({ name: release === BASALT_RELEASE ? "Basalt-Ada 0.10.0" : "Basalt-Ada 0.9.0", exe });
    const ada = joinPath(dir, "bin", ADA_BINARY);
    if (release === BASALT_RELEASE && await exists(ada))
      engines.push({name: "Gleipnir CUDA · 4070 SUPER · SM 8.9", exe: ada});
  }
  return engines;
}
export const BASALT_PACK = packs.q5.file;
export const SWIFT_PACK = packs.swift.file;

export function samePack(left: string | undefined, right: string) {
  const normalize = (s: string) => s.replace(/\//g, "\\").toLowerCase();
  if (right.startsWith("/")) return left===right;
  return !!left && normalize(left) === normalize(right);
}

export function basaltProfile(exe: string, pack: string, current: AppSettings["model"]) {
  const template = MODEL_TEMPLATES.find(t => t.id === "basalt")!.defaults;
  const swift = samePack(basenameOfPath(pack), SWIFT_PACK);
  return {
    ...template,
    ...(swift && current.provider === "basalt" && {
      ecoMode: current.ecoMode,
      fastRouting: current.fastRouting,
      specTokens: current.specTokens,
      kvFormat: current.kvFormat,
      idleUnloadS: current.idleUnloadS,
      lazyLoad: current.lazyLoad,
    }),
    name: swift ? "Swift Heretic Q5 · Basalt-Ada" : `${basenameOfPath(pack).replace(/\.basalt$/i, "")} · Basalt-Ada`,
    scriptPath: exe,
    basaltModelPath: pack,
    maxContext: current.maxContext,
    customVramReserveMib: current.customVramReserveMib,
    thinkingEffort: current.thinkingEffort,
    reasoningBudgetTokens: current.reasoningBudgetTokens,
    temperature: current.temperature,
    topP: current.topP,
    topK: current.topK,
    minP: current.minP,
    visionEnabled: current.visionEnabled,
    visionDevice: "gpu" as const,
  };
}

// Discover this PC's prepared pack once. Never start a newly discovered model
// automatically or keep re-adding a profile after the user deletes it.
async function discoverBasalt(bridge: HostBridge, settings: AppSettings, home: string, discoverStock = true): Promise<AppSettings> {
  if (linux) return settings;
  const packPath = settings.model.basaltModelPath || settings.models.find(m => m.basaltModelPath)?.basaltModelPath;
  const root = basaltRoot(home, packPath);
  if (!root) return settings;
  const exe = (await installedEngines(bridge, root))[0]?.exe;
  const pack = joinPath(root, "models", BASALT_PACK);
  const exists = async (p: string) => (await bridge.fsStat(p).catch(() => null))?.is_file;
  if (!exe) return settings;
  const models = settings.models.slice();
  const installed = async (path: string) => {
    if (!bridge.basaltDraftStatus) {
      return path === pack && (await bridge.fsStat(path).catch(() => null))?.size === packs.q5.size;
    }
    const status = await bridge.basaltDraftStatus(path).catch(() => "other");
    return status === "original" || status === "draft";
  };
  const stock = discoverStock && !models.some(m => m.provider === "basalt") && await installed(pack);
  const swift = joinPath(root, "models", SWIFT_PACK);
  if (!models.some(m => m.id === "basalt_swift_q5" || samePack(m.basaltModelPath, swift)) &&
      await installed(swift)) {
    models.push({ ...basaltProfile(exe, swift, settings.model), id: "basalt_swift_q5" });
  }
  // A new Swift profile must never switch engines or resurrect a deleted stock profile.
  if (!stock) return { ...settings, models };
  const model = { ...basaltProfile(exe, pack, settings.model), id: "basalt_qwen4_q5" };
  const old = models.find(m => m.id === "model_default" && m.provider === "strata" &&
    /\\Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS\\Start Qwen4\.cmd$/i.test(m.scriptPath));
  if (old && !await exists(old.scriptPath.replace(/Start Qwen4\.cmd$/i, "prepared\\qwen4-trunk40.gguf"))) {
    models.splice(models.indexOf(old), 1);
  }
  const select = settings.model.provider === "strata" && !settings.model.autoStart &&
    /\\Qwen4-35B-A3B-(UD-Q5_K_XL|GSQ-RCO-IQ3_XXS)\\/i.test(settings.model.scriptPath);
  return syncActiveModelSettings({
    ...settings, models: [...models, model],
    activeModelId: select ? model.id : settings.activeModelId,
    model: settings.activeModelId === old?.id ? { ...settings.model, autoStart: false } : settings.model,
  });
}

export async function loadSettings(bridge: HostBridge): Promise<AppSettings> {
  const appDataDir = await bridge.getAppDataDir();
  const userHome = await currentHome(bridge, appDataDir);
  const defaults = getDefaultSettings(appDataDir, userHome);
  const filePath = joinPath(appDataDir, "settings.json");
  const fallbackMissingStrata = async (cfg: AppSettings): Promise<AppSettings> => {
    if (!linux && cfg.model.provider === "strata" &&
        (!cfg.model.scriptPath || !(await bridge.fsStat(cfg.model.scriptPath).catch(() => null))?.is_file)) {
      const cpu = MODEL_TEMPLATES.find((t) => t.id === "cpu")!.defaults;
      cfg.models = [{ ...cpu, id: "model_default" }, ...cfg.models.filter((m) => m.id !== "model_default")];
      cfg.model = applyProfileToModelSettings(cfg.model, cfg.models[0]);
    }
    return cfg;
  };
  try {
    const stat = await bridge.fsStat(filePath);
    if (!stat.exists) {
      const fresh = await discoverBasalt(bridge, defaults, userHome);
      return await fallbackMissingStrata(fresh);
    }
    const { content } = await bridge.fsReadText(filePath);
    const parsed = parseAppData(content, appDataDir) as Partial<AppSettings>;
    const lastWs = parsed.lastWorkspace || defaults.lastWorkspace;
    const rawProjects =
      Array.isArray(parsed.projects) && parsed.projects.length > 0
        ? parsed.projects
        : defaults.projects;
    const projects = ensureProjectForPath(rawProjects, lastWs);
    const mergedApprovals = { ...defaults.approvals, ...(parsed.approvals ?? {}) };
    const inferredPolicy: ExecutionPolicy =
      parsed.executionPolicy ??
      (mergedApprovals.commandPolicy === "auto" &&
      mergedApprovals.outsideWorkspaceWritePolicy === "auto"
        ? "turbo"
        : mergedApprovals.commandPolicy === "auto"
          ? "auto"
          : "review");

    const prevVersion = typeof parsed.settingsVersion === "number" ? parsed.settingsVersion : 1;

    const mergedModel: AppSettings["model"] = {
      ...defaults.model,
      ...(parsed.model ?? {}),
      // Migrate legacy v0.1–v0.5.2 configs that persisted the old default autoStart: true
      autoStart: prevVersion < 2 ? false : (parsed.model?.autoStart ?? defaults.model.autoStart),
      provider: parsed.model?.provider ?? "strata",
      thinkingEffort: normalizeThinkingEffort(
        parsed.model?.thinkingEffort,
        defaults.model.thinkingEffort,
      ),
      autoCompactEnabled: parsed.model?.autoCompactEnabled ?? defaults.model.autoCompactEnabled,
      subagentMaxSteps:
        typeof parsed.model?.subagentMaxSteps === "number" &&
        Number.isFinite(parsed.model.subagentMaxSteps)
          ? Math.max(5, Math.min(200, Math.floor(parsed.model.subagentMaxSteps)))
          : defaults.model.subagentMaxSteps,
      autoCompactPercent: Math.max(
        40,
        Math.min(95, parsed.model?.autoCompactPercent ?? defaults.model.autoCompactPercent),
      ),
      visionEnabled: parsed.model?.visionEnabled ?? defaults.model.visionEnabled,
      visionMmprojPath: parsed.model?.visionMmprojPath ?? defaults.model.visionMmprojPath,
      visionDevice: parsed.model?.visionDevice === "gpu" ? "gpu" : "cpu",
      visionMaxTokens:
        typeof parsed.model?.visionMaxTokens === "number" &&
        Number.isFinite(parsed.model.visionMaxTokens)
          ? Math.max(0, Math.min(4096, Math.floor(parsed.model.visionMaxTokens)))
          : defaults.model.visionMaxTokens,
    };

    const validSlotMode = (v: unknown): "single" | "auto" | "two" =>
      v === "auto" || v === "two" ? v : "single";
    const clampInt = (v: unknown, min: number, max: number, fallback: number) =>
      typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.floor(v))) : fallback;
    const sanitizeCpu = (raw: unknown): AppSettings["model"]["cpu"] => {
      if (!raw || typeof raw !== "object") return undefined;
      const c = raw as Record<string, unknown>;
      const numa =
        c.numa === "auto" || c.numa === "first" || c.numa === "off" ||
        c.numa === "interleave" || c.numa === "local" || c.numa === "dual"
          ? c.numa
          : "auto";
      const out: NonNullable<AppSettings["model"]["cpu"]> = {
        threads: typeof c.threads === "number" && Number.isFinite(c.threads) ? clampInt(c.threads, 0, 1024, 0) : 0,
        numa,
      };
      if (typeof c.reserveMiB === "number" && Number.isFinite(c.reserveMiB)) out.reserveMiB = clampInt(c.reserveMiB, 2048, 131072, 2048);
      if (typeof c.batchThreads === "number" && Number.isFinite(c.batchThreads)) out.batchThreads = clampInt(c.batchThreads, 0, 1024, 0);
      if (c.batch === 128 || c.batch === 256 || c.batch === 512 || c.batch === 1024) out.batch = c.batch;
      if (c.kv === "f16" || c.kv === "q8_0") out.kv = c.kv;
      if (c.flash === "auto" || c.flash === "on" || c.flash === "off") out.flash = c.flash;
      if (c.speculate === "off" || c.speculate === "ngram-mod" || c.speculate === "ngram-simple") out.speculate = c.speculate;
      if (c.prompt === "prefix" || c.prompt === "reuse" || c.prompt === "off") out.prompt = c.prompt;
      if (typeof c.pin === "boolean") out.pin = c.pin;
      if (c.power === "speed" || c.power === "economy") out.power = c.power;
      return out;
    };
    mergedModel.cpu = sanitizeCpu(parsed.model?.cpu);
    const validModels = Array.isArray(parsed.models)
      ? parsed.models.filter((p): p is NonNullable<typeof p> => !!p && typeof p === "object")
      : [];
    const rawModels =
      validModels.length > 0
        ? validModels.map((p) => ({
            ...profileFromModelSettings(
              typeof p.id === "string" && p.id ? p.id : "model_default",
              typeof p.name === "string" && p.name ? p.name : "Local Model",
              defaults.model,
            ),
            ...p,
            id: typeof p.id === "string" && p.id ? p.id : "model_default",
            name: typeof p.name === "string" && p.name ? p.name : "Local Model",
            scriptArgs: Array.isArray(p.scriptArgs) ? p.scriptArgs.filter((a): a is string => typeof a === "string") : [],
            provider: p.provider ?? "strata",
            slotMode: validSlotMode(p.slotMode),
            fastRouting: p.fastRouting === true,
            thinkingEffort: normalizeThinkingEffort(p.thinkingEffort, defaults.model.thinkingEffort),
            cpu: sanitizeCpu(p.cpu),
          }))
        : [profileFromModelSettings("model_default", "Qwen4-35B-A3B (Strata)", mergedModel)];

    // Prior default 2 was a plain GGUF placeholder ignored by DFlash2.
    // Leave manually tuned windows and confidence values intact.
    if (prevVersion < 4) {
      for (const profile of rawModels) {
        if (profile.provider === "strata" && /qwen4/i.test(profile.scriptPath)) {
          if (profile.specTokens === 2) profile.specTokens = 0;
          if (profile.draftConf === 0.35) profile.draftConf = -1;
        }
      }
    }

    const activeModelId =
      parsed.activeModelId && rawModels.some((m) => m.id === parsed.activeModelId)
        ? parsed.activeModelId
        : rawModels[0].id;

    const configuredRoots = parsed.skills?.roots ?? defaults.skills.roots;
    const roots = prevVersion < 3
      ? mergeSkillRoots(configuredRoots, importedSkillRoots(userHome))
      : configuredRoots;

    const rawCluster = parsed.cluster && typeof parsed.cluster === "object"
      ? {
          enabled: parsed.cluster.enabled === true,
          automatic: parsed.cluster.automatic === true,
          fallback: parsed.cluster.fallback==="local"?"local" as const:"wait" as const,
          nodes: Array.isArray(parsed.cluster.nodes)
            ? parsed.cluster.nodes
                .filter((n): n is NonNullable<typeof n> => !!n && typeof n === "object" && typeof n.id === "string")
                .map((n) => {
                  const ctxMax = clampInt(n.context, 1024, 16384, 8192);
                  return {
                    ...n,
                    name: typeof n.name === "string" ? n.name : n.id,
                    address: typeof n.address === "string" ? n.address : "",
                    model: typeof n.model === "string" ? n.model : "",
                    slots: clampInt(n.slots, 1, 8, 1),
                    context: ctxMax,
                    tokens: clampInt(n.tokens, 1, 4096, 2048),
                    seconds: clampInt(n.seconds, 1, 600, 160),
                    paused: n.paused === true,
                    projects: Object.fromEntries(Object.entries(n.projects??{}).filter(([,p])=>p&&typeof p==="object"&&
                      Array.isArray(p.names)&&Array.isArray(p.roles)&&Array.isArray(p.files)).map(([k,p])=>{
                        const seen=new Set<string>();
                        const profiles=Array.isArray(p.profiles)
                          ? p.profiles.flatMap(m=>{
                              if(!m||typeof m!=="object"||typeof m.model!=="string")return [];
                              const model=m.model.trim();
                              if(!model||model.length>128||!["analysis","patch","search","review"].includes(m.role))return [];
                              const pk=m.role+"\0"+model;
                              if(seen.has(pk))return [];
                              seen.add(pk);
                              return [{
                                role:m.role,
                                model,
                                quality:clampInt(m.quality,1,5,3),
                                context:clampInt(m.context,1024,ctxMax,Math.min(8192,ctxMax)),
                                extraMiB:clampInt(m.extraMiB,0,1048576,0),
                              }];
                            })
                          : [];
                        return [k,{
                          ...p,
                          names:p.names.filter((x): x is string => typeof x==="string"),
                          roles:p.roles.filter((x): x is "search"|"analysis"|"review"|"patch" => ["search","analysis","review","patch"].includes(x)),
                          files:p.files.filter((x): x is string => typeof x==="string"),
                          rpcHost:typeof p.rpcHost==="string"?p.rpcHost:undefined,
                          profiles,
                        }];
                      })),
                  };
                })
            : [],
        }
      : undefined;

    const seenFleetPorts = new Set<number>();
    const rawFleet = Array.isArray(parsed.fleet)
      ? parsed.fleet.flatMap((h) => {
          if (!h || typeof h !== "object" || typeof h.id !== "string" || !h.id ||
              typeof h.host !== "string" || typeof h.user !== "string" || typeof h.name !== "string" ||
              !Number.isInteger(h.port) || h.port < 1 || h.port > 65535 ||
              !Number.isInteger(h.worker) || h.worker < 1024 || h.worker > 65535 || h.worker === 8092 ||
              !Number.isInteger(h.local) || h.local < 1024 || h.local > 65535 ||
              seenFleetPorts.has(h.local) ||
              (h.reverse !== true && typeof h.key !== "string")) return [];
          seenFleetPorts.add(h.local);
          return [{
            id: h.id,
            name: h.name,
            host: h.host,
            user: h.user,
            port: h.port,
            local: h.local,
            worker: h.worker,
            mac: typeof h.mac === "string" ? h.mac : "",
            key: typeof h.key === "string" ? h.key : "",
            fingerprint: typeof h.fingerprint === "string" ? h.fingerprint : "",
            reverse: h.reverse === true,
            compute: h.compute === true,
          }];
        })
      : [];

    const migrated = syncActiveModelSettings({
      ...defaults,
      ...parsed,
      settingsVersion: CURRENT_SETTINGS_VERSION,
      lastWorkspace: lastWs,
      projects,
      executionPolicy: inferredPolicy,
      hooks: {
        requireRead: parsed.hooks?.requireRead !== false,
        checkSyntax: parsed.hooks?.checkSyntax !== false,
      },
      worktrees: parsed.worktrees === true,
      verification: parsed.verification === "off" || parsed.verification === "check" ? parsed.verification : defaults.verification,
      requirePlanApproval: parsed.requirePlanApproval ?? defaults.requirePlanApproval,
      model: { ...mergedModel, slotMode: validSlotMode(mergedModel.slotMode) },
      models: rawModels,
      activeModelId,
      cluster: rawCluster,
      fleet: rawFleet,
      ui: {
        ...defaults.ui,
        ...(parsed.ui ?? {}),
      },
      skills: {
        ...defaults.skills,
        ...(parsed.skills ?? {}),
        roots,
        disabled: parsed.skills?.disabled ?? {},
        enabledOverrides: parsed.skills?.enabledOverrides ?? {},
      },
      memory: {
        autoLearnEnabled: parsed.memory?.autoLearnEnabled ?? defaults.memory.autoLearnEnabled,
      },
      approvals: mergedApprovals,
    });

    if (prevVersion < CURRENT_SETTINGS_VERSION) {
      const upgraded = await discoverBasalt(bridge, migrated, userHome, prevVersion < 5);
      await saveSettings(bridge, upgraded).catch(() => {});
      return upgraded;
    }

    return migrated;
  } catch {
    return await fallbackMissingStrata(defaults);
  }
}

let settingsWriteQueue: Promise<void> = Promise.resolve();

export async function saveSettings(bridge: HostBridge, settings: AppSettings): Promise<void> {
  const job = settingsWriteQueue.then(async () => {
    const appDataDir = await bridge.getAppDataDir();
    const filePath = joinPath(appDataDir, "settings.json");
    await bridge.fsWriteText(filePath, JSON.stringify(settings, null, 2), true, false, true);
  });
  settingsWriteQueue = job.then(() => {}, () => {});
  return job;
}
