import type { HostBridge } from "./bridge";
import { DEFAULT_MODEL_CONFIG } from "./model";

export type ApprovalPolicy = "ask" | "auto";
export type UiLanguage = "ru" | "en";

export interface AppSettings {
  model: {
    baseUrl: string;
    scriptPath: string;
    scriptArgs: string[];
    autoStart: boolean;
    ecoMode: boolean;
    maxContext: number;
    temperature: number;
    maxSteps: number;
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
  language: UiLanguage;
  webSearchEnabled: boolean;
  lastWorkspace: string;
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
      maxContext: 32768,
      temperature: 0.6,
      maxSteps: 60,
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
    language: "ru",
    webSearchEnabled: true,
    lastWorkspace: "D:\\sample-project",
  };
}

function joinPath(base: string, ...parts: string[]): string {
  const sep = base.includes("\\") ? "\\" : "/";
  return [base.replace(/[\\/]+$/, ""), ...parts.map((p) => p.replace(/^[\\/]+|[\\/]+$/g, ""))].join(sep);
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
    return {
      ...defaults,
      ...parsed,
      model: { ...defaults.model, ...(parsed.model ?? {}) },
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
