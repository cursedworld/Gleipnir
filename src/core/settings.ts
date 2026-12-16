import type { HostBridge } from "./bridge";
import { DEFAULT_MODEL_CONFIG } from "./model";

export type ApprovalPolicy = "ask" | "auto";
export type ExecutionPolicy = "review" | "auto" | "turbo";
export type UiLanguage = "ru" | "en";
export type KvCacheFormat = "int8" | "k8v4" | "q4_0" | "fp16";
export type ThinkingEffort = "off" | "low" | "high" | "xhigh";
export type UndeclaredToolCallsMode = "text" | "call";

export const CONTEXT_PRESETS = [32768, 65536, 131072, 262144] as const;
export type ContextPreset = (typeof CONTEXT_PRESETS)[number];

export interface ProjectEntry {
  id: string;
  name: string;
  path: string;
}

export interface AppSettings {
  model: {
    baseUrl: string;
    scriptPath: string;
    scriptArgs: string[];
    autoStart: boolean;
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
    thinkingEffort: ThinkingEffort;
    reasoningBudgetTokens: number;
    draftConf: number;
    specTokens: number;
    idleUnloadS: number;
    lazyLoad: boolean;
    fitMaxTokens: boolean;
    engineSilenceS: number;
    undeclaredToolCalls: UndeclaredToolCallsMode;
    apiMonitor: boolean;
  };
  ui: {
    showSpeedInHeader: boolean;
    showGpuInHeader: boolean;
  };
  skills: {
    roots: string[];
    disabled: Record<string, boolean>;
    enabledOverrides: Record<string, boolean>;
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
  lastWorkspace: string;
}

export function basenameOfPath(p: string): string {
  const cleaned = p.replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || p;
}

export function ensureProjectForPath(projects: ProjectEntry[], targetPath: string): ProjectEntry[] {
  const clean = targetPath.trim();
  if (!clean) return projects;
  const norm = clean.replace(/[\\/]+$/, "").toLowerCase();
  if (projects.some((pr) => pr.path.replace(/[\\/]+$/, "").toLowerCase() === norm)) {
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

export function getDefaultSettings(appDataDir: string): AppSettings {
  const sep = appDataDir.includes("\\") ? "\\" : "/";
  const appSkillsDir = `${appDataDir.replace(/[\\/]+$/, "")}${sep}skills`;
  return {
    model: {
      baseUrl: DEFAULT_MODEL_CONFIG.baseUrl,
      scriptPath: DEFAULT_MODEL_CONFIG.scriptPath,
      scriptArgs: [...DEFAULT_MODEL_CONFIG.scriptArgs],
      autoStart: false,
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
      maxSteps: 60,
      thinkingEffort: "off",
      reasoningBudgetTokens: 0,
      draftConf: 0.35,
      specTokens: 2,
      idleUnloadS: 0,
      lazyLoad: false,
      fitMaxTokens: true,
      engineSilenceS: 300,
      undeclaredToolCalls: "text",
      apiMonitor: false,
    },
    ui: {
      showSpeedInHeader: true,
      showGpuInHeader: true,
    },
    skills: {
      roots: [
        "C:\\Users\\Example\\.agents\\skills",
        "C:\\Users\\Example\\.gemini\\config\\plugins",
        appSkillsDir,
      ],
      disabled: {},
      enabledOverrides: {},
    },
    approvals: {
      commandPolicy: "ask",
      outsideWorkspaceWritePolicy: "ask",
    },
    executionPolicy: "review",
    requirePlanApproval: false,
    projects: [{ id: "proj_gleipnir", name: "Gleipnir", path: "D:\\sample-project" }],
    language: "ru",
    webSearchEnabled: true,
    lastWorkspace: "D:\\sample-project",
  };
}

function joinPath(base: string, ...parts: string[]): string {
  const sep = base.includes("\\") ? "\\" : "/";
  return [base.replace(/[\\/]+$/, ""), ...parts.map((p) => p.replace(/^[\\/]+|[\\/]+$/g, ""))].join(
    sep,
  );
}

export async function loadSettings(bridge: HostBridge): Promise<AppSettings> {
  const appDataDir = await bridge.getAppDataDir();
  const defaults = getDefaultSettings(appDataDir);
  const filePath = joinPath(appDataDir, "settings.json");
  try {
    const stat = await bridge.fsStat(filePath);
    if (!stat.exists) return defaults;
    const { content } = await bridge.fsReadText(filePath);
    const parsed = JSON.parse(content) as Partial<AppSettings>;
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
    return {
      ...defaults,
      ...parsed,
      lastWorkspace: lastWs,
      projects,
      executionPolicy: inferredPolicy,
      requirePlanApproval: parsed.requirePlanApproval ?? defaults.requirePlanApproval,
      model: {
        ...defaults.model,
        ...(parsed.model ?? {}),
        thinkingEffort:
          (parsed.model?.thinkingEffort as string | undefined) === "medium"
            ? "high"
            : (parsed.model?.thinkingEffort ?? defaults.model.thinkingEffort),
        autoCompactEnabled: parsed.model?.autoCompactEnabled ?? defaults.model.autoCompactEnabled,
        autoCompactPercent: Math.max(
          40,
          Math.min(95, parsed.model?.autoCompactPercent ?? defaults.model.autoCompactPercent),
        ),
      },
      ui: {
        ...defaults.ui,
        ...(parsed.ui ?? {}),
      },
      skills: {
        ...defaults.skills,
        ...(parsed.skills ?? {}),
        roots: parsed.skills?.roots?.length ? parsed.skills.roots : defaults.skills.roots,
        disabled: parsed.skills?.disabled ?? {},
        enabledOverrides: parsed.skills?.enabledOverrides ?? {},
      },
      approvals: { ...defaults.approvals, ...(parsed.approvals ?? {}) },
    };
  } catch {
    return defaults;
  }
}

export async function saveSettings(bridge: HostBridge, settings: AppSettings): Promise<void> {
  const appDataDir = await bridge.getAppDataDir();
  const filePath = joinPath(appDataDir, "settings.json");
  await bridge.fsWriteText(filePath, JSON.stringify(settings, null, 2), true, false);
}
