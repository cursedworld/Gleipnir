import type { HostBridge } from "./bridge";

export type ModelState = "stopped" | "starting" | "ready" | "error";

export interface ModelStatusSnapshot {
  state: ModelState;
  modelId: string | null;
  error: string | null;
  launchedMaxContext: number | null;
  launchedEcoMode: boolean | null;
}

export interface ModelConfig {
  baseUrl: string;
  scriptPath: string;
  scriptArgs: string[];
  ecoMode?: boolean;
  maxContext?: number;
}

export interface VramBudgetPlan {
  maxContext: number;
  kvFormat: string;
  kvMib: number;
  kvGrowthMib: number;
  osHeadroomMib: number;
  vramReserveMib: number;
  expertCacheSlots: number;
  expertCacheGib: number;
  conversationCacheMib: number;
  totalCardVramMib: number;
}

export const DEFAULT_MODEL_CONFIG: ModelConfig = {
  baseUrl: "http://127.0.0.1:8088/v1",
  scriptPath: "D:\\test-models\\Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS\\Start Qwen4.cmd",
  scriptArgs: ["--server-only"],
  ecoMode: true,
  maxContext: 65536,
};

// From Strata's qwen4_fit.py & measured strata-engine.log on RTX 4070 Super (12282 MiB)
const KV_BYTES_PER_TOKEN: Record<string, number> = {
  fp16: 20_480,
  int8: 10_560,
  fp8: 10_560,
  k8v4: 8_160,
  q4_0: 5_760,
};
const INDEXER_BYTES_PER_TOKEN = 1_280;
const GDN_STATE_BYTES = 62_914_560; // 30 * 32 * 128 * 128 * 4 (~60 MiB)
const NON_EXPERT_FIXED_MIB = 5_376; // dense trunk + projections + CUDA ctx + DFlash2 draft + buffers
const EXPERT_SLOT_MIB = 1.13;
const INITIAL_KV_GROW_MIB = 220; // elastic K/V starts around 16K cells (~0.20 GiB)

/**
 * Computes a proportional VRAM budget for Qwen4-35B-A3B on Strata:
 * as maxContext grows (32K -> 64K -> 128K -> 256K), expert cache slots scale down
 * proportionally while reserving OS/desktop headroom (>= 1.25 GiB normal / >= 1.75 GiB eco)
 * plus elastic KV growth headroom so the GPU never OOMs or stalls Windows.
 */
export function computeVramPlan(
  maxContext: number,
  opts?: { ecoMode?: boolean; totalVramMib?: number; kvFormat?: string },
): VramBudgetPlan {
  const ecoMode = opts?.ecoMode ?? true;
  const totalCardVramMib = opts?.totalVramMib ?? 12_282;
  const kvFormat = (opts?.kvFormat || "int8").toLowerCase();
  const kvBpt = KV_BYTES_PER_TOKEN[kvFormat] ?? KV_BYTES_PER_TOKEN.int8;

  const kvMib = Math.ceil((maxContext * (kvBpt + INDEXER_BYTES_PER_TOKEN) + GDN_STATE_BYTES) / (1024 * 1024));
  const osHeadroomMib = ecoMode ? 1_792 : 1_280;

  const sharedPoolMib = Math.max(2_400, totalCardVramMib - NON_EXPERT_FIXED_MIB);
  const availableForExpertsMib = Math.max(1_152, sharedPoolMib - kvMib - osHeadroomMib);
  const expertCacheSlots = Math.max(
    1_024,
    Math.min(5_600, Math.floor(availableForExpertsMib / EXPERT_SLOT_MIB)),
  );
  const expertCacheGib = Number(((expertCacheSlots * EXPERT_SLOT_MIB) / 1024).toFixed(2));

  const kvGrowthMib = Math.max(0, kvMib - INITIAL_KV_GROW_MIB);
  const vramReserveMib = osHeadroomMib + kvGrowthMib;
  const conversationCacheMib = ecoMode ? 128 : maxContext >= 131_072 ? 256 : 512;

  return {
    maxContext,
    kvFormat,
    kvMib,
    kvGrowthMib,
    osHeadroomMib,
    vramReserveMib,
    expertCacheSlots,
    expertCacheGib,
    conversationCacheMib,
    totalCardVramMib,
  };
}

function dirName(filePath: string): string {
  const idx = Math.max(filePath.lastIndexOf("\\"), filePath.lastIndexOf("/"));
  return idx > 0 ? filePath.slice(0, idx) : ".";
}

function joinWin(base: string, ...parts: string[]): string {
  const sep = base.includes("\\") ? "\\" : "/";
  return [base.replace(/[\\/]+$/, ""), ...parts.map((p) => p.replace(/^[\\/]+|[\\/]+$/g, ""))].join(
    sep,
  );
}

function upsertCliFlag(args: string[], flag: string, value: string): string[] {
  const out = [...args];
  const idx = out.indexOf(flag);
  if (idx >= 0 && idx + 1 < out.length) {
    out[idx + 1] = value;
  } else if (idx >= 0) {
    out.push(value);
  } else {
    out.push(flag, value);
  }
  return out;
}

function getCliFlagValue(args: string[], flag: string): string | null {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  return null;
}

/**
 * Generates an active Strata profile + wrapper script inside Gleipnir's appData dir
 * (never modifying D:\test-models) with proportional --expert-cache, --vram-reserve-mib,
 * --conversation-cache-mib, and --max-context.
 */
export async function prepareStrataLauncher(
  bridge: HostBridge,
  originalScriptPath: string,
  opts: { maxContext: number; ecoMode: boolean },
): Promise<{ scriptPath: string; args: string[]; plan: VramBudgetPlan } | null> {
  const modelDir = dirName(originalScriptPath);
  const sourceProfilePath = joinWin(modelDir, "Qwen4-DFlash2.json");
  const stat = await bridge.fsStat(sourceProfilePath).catch(() => ({ exists: false }));
  if (!stat.exists) return null;

  const { content } = await bridge.fsReadText(sourceProfilePath);
  const profile = JSON.parse(content) as Record<string, unknown>;
  const existingArgs = Array.isArray(profile.args) ? (profile.args as string[]).map(String) : [];

  const kvFormat = getCliFlagValue(existingArgs, "--kv") ?? "int8";
  const plan = computeVramPlan(opts.maxContext, { ecoMode: opts.ecoMode, kvFormat });

  let activeArgs = upsertCliFlag(existingArgs, "--max-context", String(plan.maxContext));
  activeArgs = upsertCliFlag(activeArgs, "--expert-cache", String(plan.expertCacheSlots));
  activeArgs = upsertCliFlag(activeArgs, "--vram-reserve-mib", String(plan.vramReserveMib));
  activeArgs = upsertCliFlag(
    activeArgs,
    "--conversation-cache-mib",
    String(plan.conversationCacheMib),
  );
  if (!activeArgs.includes("--kv-grow")) {
    activeArgs.push("--kv-grow");
  }

  const activeProfile = { ...profile, args: activeArgs };
  const appDataDir = await bridge.getAppDataDir();
  const profilePath = joinWin(appDataDir, "profiles", "qwen4-active.json");
  const cmdPath = joinWin(appDataDir, "profiles", "start-qwen4-active.cmd");

  await bridge.fsWriteText(profilePath, JSON.stringify(activeProfile, null, 2), true, false);

  const strataHome = joinWin(modelDir, "strata-state");
  const strataRuntime = joinWin(strataHome, "runtime");
  const controlDir =
    typeof profile.cwd === "string" && profile.cwd.trim()
      ? profile.cwd.trim()
      : joinWin(dirName(modelDir), "Strata-CUDA13", "strata-control");
  const strataCmd = joinWin(controlDir, "bin", "strata.cmd");

  const host = typeof profile.host === "string" ? profile.host : "127.0.0.1";
  const port = typeof profile.port === "number" ? profile.port : 8088;

  const cmdScript = [
    "@echo off",
    "setlocal",
    `set "STRATA_HOME=${strataHome}"`,
    `set "STRATA_RUNTIME_DIR=${strataRuntime}"`,
    'set "PYTHONUTF8=1"',
    `call "${strataCmd}" serve --profile "${profilePath}" --host ${host} --port ${port} --offline`,
    "exit /b %errorlevel%",
    "",
  ].join("\r\n");

  await bridge.fsWriteText(cmdPath, cmdScript, true, false);
  return { scriptPath: cmdPath, args: [], plan };
}

/** Backwards-compatible helper for 32K Eco launcher */
export async function prepareEcoLauncher(
  bridge: HostBridge,
  originalScriptPath: string,
): Promise<{ scriptPath: string; args: string[] } | null> {
  const res = await prepareStrataLauncher(bridge, originalScriptPath, {
    maxContext: 32768,
    ecoMode: true,
  });
  return res ? { scriptPath: res.scriptPath, args: res.args } : null;
}

export class ModelManager {
  private readonly bridge: HostBridge;
  private config: ModelConfig;
  private snapshot: ModelStatusSnapshot = {
    state: "stopped",
    modelId: null,
    error: null,
    launchedMaxContext: null,
    launchedEcoMode: null,
  };
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private listeners = new Set<(s: ModelStatusSnapshot) => void>();
  private startingSince: number | null = null;

  constructor(bridge: HostBridge, config: ModelConfig = DEFAULT_MODEL_CONFIG) {
    this.bridge = bridge;
    this.config = { ...config };
  }

  updateConfig(config: Partial<ModelConfig>): void {
    this.config = { ...this.config, ...config };
  }

  getSnapshot(): ModelStatusSnapshot {
    return { ...this.snapshot };
  }

  subscribe(cb: (s: ModelStatusSnapshot) => void): () => void {
    this.listeners.add(cb);
    cb(this.getSnapshot());
    return () => this.listeners.delete(cb);
  }

  private emit(next: ModelStatusSnapshot): void {
    const changed =
      next.state !== this.snapshot.state ||
      next.modelId !== this.snapshot.modelId ||
      next.error !== this.snapshot.error ||
      next.launchedMaxContext !== this.snapshot.launchedMaxContext ||
      next.launchedEcoMode !== this.snapshot.launchedEcoMode;
    this.snapshot = next;
    if (changed) {
      for (const cb of this.listeners) cb(this.getSnapshot());
    }
  }

  async checkNow(): Promise<ModelStatusSnapshot> {
    const url = `${this.config.baseUrl.replace(/\/+$/, "")}/models`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2000);
    try {
      const res = await this.bridge.fetch(url, { method: "GET", signal: controller.signal });
      if (res.ok) {
        const json = (await res.json()) as { data?: Array<{ id?: string }> };
        const id = json.data?.[0]?.id ?? null;
        if (id) {
          this.startingSince = null;
          this.emit({
            state: "ready",
            modelId: id,
            error: null,
            launchedMaxContext: this.snapshot.launchedMaxContext,
            launchedEcoMode: this.snapshot.launchedEcoMode,
          });
          return this.getSnapshot();
        }
      }
    } catch {
      // Server not reachable yet
    } finally {
      clearTimeout(timeout);
    }

    if (this.startingSince !== null) {
      if (Date.now() - this.startingSince > 300_000) {
        this.startingSince = null;
        this.emit({
          state: "error",
          modelId: null,
          error: "Timed out waiting for model server (>300s)",
          launchedMaxContext: null,
          launchedEcoMode: null,
        });
      } else {
        this.emit({
          state: "starting",
          modelId: null,
          error: null,
          launchedMaxContext: this.snapshot.launchedMaxContext,
          launchedEcoMode: this.snapshot.launchedEcoMode,
        });
      }
    } else if (this.snapshot.state !== "error") {
      this.emit({
        state: "stopped",
        modelId: null,
        error: null,
        launchedMaxContext: null,
        launchedEcoMode: null,
      });
    }
    return this.getSnapshot();
  }

  async start(): Promise<ModelStatusSnapshot> {
    const current = await this.checkNow();
    if (current.state === "ready") {
      return current;
    }

    const desiredContext = this.config.maxContext ?? 65536;
    const desiredEco = this.config.ecoMode ?? true;

    this.startingSince = Date.now();
    this.emit({
      state: "starting",
      modelId: null,
      error: null,
      launchedMaxContext: desiredContext,
      launchedEcoMode: desiredEco,
    });
    try {
      let launchScript = this.config.scriptPath;
      let launchArgs = this.config.scriptArgs;

      const generated = await prepareStrataLauncher(this.bridge, this.config.scriptPath, {
        maxContext: desiredContext,
        ecoMode: desiredEco,
      }).catch(() => null);
      if (generated) {
        launchScript = generated.scriptPath;
        launchArgs = generated.args;
      }

      await this.bridge.modelStart(launchScript, launchArgs);
    } catch (err) {
      this.startingSince = null;
      this.emit({
        state: "error",
        modelId: null,
        error: err instanceof Error ? err.message : String(err),
        launchedMaxContext: null,
        launchedEcoMode: null,
      });
    }
    return this.getSnapshot();
  }

  async stop(): Promise<void> {
    this.startingSince = null;
    await this.bridge.modelStop();
    this.emit({
      state: "stopped",
      modelId: null,
      error: null,
      launchedMaxContext: null,
      launchedEcoMode: null,
    });
    await this.checkNow();
  }

  async restart(): Promise<ModelStatusSnapshot> {
    await this.stop();
    await new Promise((r) => setTimeout(r, 500));
    return this.start();
  }

  async logTail(lines = 100): Promise<string> {
    return this.bridge.modelLogTail(lines);
  }

  startPolling(intervalMs = 2000): void {
    if (this.pollTimer) return;
    void this.checkNow();
    this.pollTimer = setInterval(() => {
      void this.checkNow();
    }, intervalMs);
  }

  stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }
}
