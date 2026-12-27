import { engineKind, resolveEngine } from "./basaltEngine";
import { cpuLaunch, cpuPort, workerUrl, type CpuBinding } from "./cpu";
import { basaltConfig, type BasaltPlan } from "./basalt";
import { launchBudget, vramReserve, type MemoryLimits } from "./resourceGuard";
import type { HostBridge } from "./bridge";
import type {
  KvCacheFormat,
  LocalModelProvider,
  ThinkingEffort,
  UndeclaredToolCallsMode,
  VisionDevice,
} from "./settings";

export type ModelState = "stopped" | "starting" | "ready" | "error";

export interface ModelStatusSnapshot {
  state: ModelState;
  modelId: string | null;
  error: string | null;
  launchedMaxContext: number | null;
  launchedEcoMode: boolean | null;
  basaltPlan?: BasaltPlan;
  basaltExecutable?: string;
  serverSlots?: number;
  cpuWorker?: { base:string; url:string; model:string };
}

export interface StrataLaunchSettings {
  maxContext: number;
  ecoMode: boolean;
  kvFormat?: KvCacheFormat;
  customVramReserveMib?: number | null;
  temperature?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  thinkingEffort?: ThinkingEffort;
  reasoningBudgetTokens?: number;
  draftConf?: number;
  specTokens?: number;
  learnExperts?: boolean;
  idleUnloadS?: number;
  lazyLoad?: boolean;
  fitMaxTokens?: boolean;
  engineSilenceS?: number;
  undeclaredToolCalls?: UndeclaredToolCallsMode;
  apiMonitor?: boolean;
  visionEnabled?: boolean;
  visionMmprojPath?: string;
  visionDevice?: VisionDevice;
  visionMaxTokens?: number;
}

// Basalt-Ada 0.9 always sets an engine.log path in model_config. Use its
// built-in DEVNULL mode for this process only, retaining the CLI preflight.
// Paths are separate argv entries, never interpolated into Python code.
const QUIET_BASALT = `
import os, runpy, subprocess, sys
from pathlib import Path
exe, config = sys.argv[1:]
root = Path(exe).resolve().parents[1]
os.chdir(root)
subprocess.run([exe, "doctor", "--config", config], check=True)
sys.path[:0] = [str(root), str(root / "tools")]
from serve.engine import modelfile
original = modelfile.model_config
def quiet_config(*args, **kwargs):
    cfg = original(*args, **kwargs)
    cfg["log"] = None
    return cfg
modelfile.model_config = quiet_config
sys.argv = ["serve.server", "--engine-bin", exe, "--config", config]
runpy.run_module("serve.server", run_name="__main__", alter_sys=True)
`;

export interface ModelConfig extends Partial<StrataLaunchSettings>, MemoryLimits {
  provider?: LocalModelProvider;
  modelIdOverride?: string;
  baseUrl: string;
  basaltModelPath?: string;
  cpu?: import("./cpu").CpuOptions;
  speedProfile?: boolean;
  fastRouting?: boolean;
  slotMode?: import("./resourceGuard").SlotMode;
  scriptPath: string;
  writeLogs?: boolean;
  basaltLogs?: boolean;
  scriptArgs: string[];
}

export interface VramBudgetPlan {
  maxContext: number;
  kvFormat: string;
  kvMib: number;
  kvGrowthMib: number;
  osHeadroomMib: number;
  vramReserveMib: number;
  startupExpertSlots: number;
  expertCacheSlots: number;
  expertCacheGib: number;
  conversationCacheMib: number;
  totalCardVramMib: number;
  peakVramMib: number;
  guaranteedFreeMib: number;
  vramOverflowWarning: boolean;
}

export const DEFAULT_MODEL_CONFIG: ModelConfig = {
  baseUrl: "http://127.0.0.1:8088/v1",
  scriptPath: "",
  scriptArgs: ["--server-only"],
  ecoMode: true,
  maxContext: 65536,
  kvFormat: "int8",
};

// Calibrated from Strata qwen4_fit.py + live RTX 4070 Super logs (01:56:02: 7.49 GiB free -> 5,340 slots @ 896 MiB reserve)
const KV_BYTES_PER_TOKEN: Record<string, number> = {
  fp16: 20_480,
  int8: 10_560,
  fp8: 10_560,
  k8v4: 8_160,
  q4_0: 5_760,
};
const INDEXER_BYTES_PER_TOKEN = 1_280;
const GDN_STATE_BYTES = 62_914_560; // 30 * 32 * 128 * 128 * 4 (~60 MiB)
const NON_EXPERT_FIXED_MIB = 5_200; // dense trunk + projections + CUDA ctx + DFlash2 draft + post-cache + WDDM
const EXPERT_SLOT_MIB = 1.13;
const INITIAL_KV_GROW_MIB = 205; // elastic K/V starts around 16K cells (~0.20 GiB)

/**
 * Calibrated VRAM budget planner for Qwen4-35B-A3B on Strata (default RTX 4070 Super 12,282 MiB).
 * With Strata's `--kv-grow` + `--expert-cache auto`, elastic KV growth dynamically borrows cold
 * expert slots inside the SAME VRAM ceiling (`totalCardVramMib - vramReserveMib`), so we pass the
 * exact user/mode reserve to `--vram-reserve-mib` without double-counting KV growth.
 */
export function computeVramPlan(
  maxContext: number,
  opts?: {
    ecoMode?: boolean;
    totalVramMib?: number;
    kvFormat?: string;
    customVramReserveMib?: number | null;
  },
): VramBudgetPlan {
  const ecoMode = opts?.ecoMode ?? true;
  const totalCardVramMib = opts?.totalVramMib ?? 12_282;
  const kvFormat = (opts?.kvFormat || "int8").toLowerCase();
  const kvBpt = KV_BYTES_PER_TOKEN[kvFormat] ?? KV_BYTES_PER_TOKEN.int8;

  const kvMib = Math.ceil(
    (maxContext * (kvBpt + INDEXER_BYTES_PER_TOKEN) + GDN_STATE_BYTES) / (1024 * 1024),
  );
  const osHeadroomMib = vramReserve(opts ?? {});

  // Elastic --kv-grow trades expert slots for KV cells inside the same VRAM cap,
  // so Strata's --vram-reserve-mib must equal the exact desired free headroom.
  const vramReserveMib = osHeadroomMib;
  const kvGrowthMib = Math.max(0, kvMib - INITIAL_KV_GROW_MIB);

  const initKvMib = Math.min(kvMib, INITIAL_KV_GROW_MIB);
  const startupAvailableMib = totalCardVramMib - NON_EXPERT_FIXED_MIB - initKvMib - vramReserveMib;
  const startupExpertSlots =
    startupAvailableMib <= 0
      ? 512
      : Math.max(1_024, Math.min(6_000, Math.floor(startupAvailableMib / EXPERT_SLOT_MIB)));

  const fullCtxAvailableMib = totalCardVramMib - NON_EXPERT_FIXED_MIB - kvMib - vramReserveMib;
  const vramOverflowWarning = fullCtxAvailableMib < 1_152;

  const expertCacheSlots =
    fullCtxAvailableMib <= 0
      ? 512
      : Math.max(1_024, Math.min(startupExpertSlots, Math.floor(fullCtxAvailableMib / EXPERT_SLOT_MIB)));
  const expertCacheGib = Number(((expertCacheSlots * EXPERT_SLOT_MIB) / 1024).toFixed(2));

  const conversationCacheMib = ecoMode ? 128 : maxContext >= 131_072 ? 256 : 512;

  const peakVramMib = NON_EXPERT_FIXED_MIB + kvMib + Math.ceil(expertCacheSlots * EXPERT_SLOT_MIB);
  const guaranteedFreeMib = totalCardVramMib - peakVramMib;

  return {
    maxContext,
    kvFormat,
    kvMib,
    kvGrowthMib,
    osHeadroomMib,
    vramReserveMib,
    startupExpertSlots,
    expertCacheSlots,
    expertCacheGib,
    conversationCacheMib,
    totalCardVramMib,
    peakVramMib,
    guaranteedFreeMib,
    vramOverflowWarning,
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
 * (never modifying the source model directory) with calibrated VRAM/expert-cache settings
 * and all user-configured Strata server parameters.
 */
export async function prepareStrataLauncher(
  bridge: HostBridge,
  originalScriptPath: string,
  opts: StrataLaunchSettings,
): Promise<{ scriptPath: string; args: string[]; plan: VramBudgetPlan } | null> {
  const modelDir = dirName(originalScriptPath);
  const sourceProfilePath = joinWin(modelDir, "Qwen4-DFlash2.json");
  const stat = await bridge.fsStat(sourceProfilePath).catch(() => ({ exists: false }));
  if (!stat.exists) return null;

  const { content } = await bridge.fsReadText(sourceProfilePath);
  const profile = JSON.parse(content) as Record<string, unknown>;
  const existingArgs = Array.isArray(profile.args) ? (profile.args as string[]).map(String) : [];

  const kvFormat = (opts.kvFormat ?? getCliFlagValue(existingArgs, "--kv") ?? "int8") as KvCacheFormat;
  const plan = computeVramPlan(opts.maxContext, {
    ecoMode: opts.ecoMode,
    kvFormat,
    customVramReserveMib: opts.customVramReserveMib,
  });

  let activeArgs = upsertCliFlag(existingArgs, "--kv", plan.kvFormat);
  activeArgs = upsertCliFlag(activeArgs, "--max-context", String(plan.maxContext));
  activeArgs = upsertCliFlag(activeArgs, "--expert-cache", "auto");
  activeArgs = upsertCliFlag(activeArgs, "--vram-reserve-mib", String(plan.vramReserveMib));
  activeArgs = upsertCliFlag(
    activeArgs,
    "--conversation-cache-mib",
    String(plan.conversationCacheMib),
  );
  const dflash = String(profile.drafting).toLowerCase() === "dflash2";
  let userArgs = Array.isArray(profile.user_args) ? profile.user_args.map(String) : [];
  // Strata rebuilds its DFlash2 flags on launch. Only user_args pins the
  // window and confidence. Keep the original plain GGUF window for fallback.
  const clearFlag = (flag: string) => {
    userArgs = userArgs.filter((arg, i, args) =>
      arg !== flag && !arg.startsWith(flag + "=") && !(args[i - 1] === flag && !arg.startsWith("--")));
  };
  if (opts.specTokens !== undefined) {
    clearFlag("--spec");
    const window = Math.min(8, Math.floor(opts.specTokens));
    if (window >= (dflash ? 2 : 1)) {
      activeArgs = upsertCliFlag(activeArgs, "--spec", String(window));
      if (dflash) userArgs.push("--spec", String(window));
    }
  }
  if (!activeArgs.includes("--kv-grow")) activeArgs.push("--kv-grow");

  if (opts.draftConf !== undefined) {
    clearFlag("--draft-conf");
    if (opts.draftConf >= 0 && opts.draftConf <= 1) {
      userArgs.push("--draft-conf", String(opts.draftConf));
    }
  }
  const activeProfile: Record<string, unknown> = {
    ...profile,
    args: activeArgs,
    user_args: userArgs,
  };

  const sampling: Record<string, number> = {};
  if (typeof opts.temperature === "number") sampling.temperature = opts.temperature;
  if (typeof opts.topP === "number") sampling.top_p = opts.topP;
  if (typeof opts.topK === "number") sampling.top_k = Math.max(1, Math.min(64, Math.round(opts.topK)));
  if (typeof opts.minP === "number") sampling.min_p = opts.minP;
  if (Object.keys(sampling).length > 0) {
    activeProfile.sampling = sampling;
  }

  if (opts.thinkingEffort) {
    activeProfile.effort = opts.thinkingEffort === "auto" ? "low" : opts.thinkingEffort;
    const thinkOnOff = opts.thinkingEffort === "off" ? "off" : "on";
    activeProfile.thinking = thinkOnOff;
    activeProfile.ui_thinking_written = thinkOnOff;
  }

  if (typeof opts.reasoningBudgetTokens === "number" && opts.reasoningBudgetTokens > 0) {
    activeProfile.reasoning_budget_tokens = Math.floor(opts.reasoningBudgetTokens);
  } else {
    delete activeProfile.reasoning_budget_tokens;
  }

  if (typeof opts.idleUnloadS === "number" && opts.idleUnloadS > 0) {
    activeProfile.idle_unload_s = opts.idleUnloadS;
  } else {
    delete activeProfile.idle_unload_s;
  }

  if (typeof opts.lazyLoad === "boolean") activeProfile.lazy_load = opts.lazyLoad;
  if (typeof opts.fitMaxTokens === "boolean") activeProfile.fit_max_tokens = opts.fitMaxTokens;
  if (typeof opts.engineSilenceS === "number" && opts.engineSilenceS >= 0) {
    activeProfile.engine_silence_s = opts.engineSilenceS;
  }
  if (opts.undeclaredToolCalls) {
    activeProfile.undeclared_tool_calls = opts.undeclaredToolCalls;
  }
  if (typeof opts.apiMonitor === "boolean") activeProfile.api_monitor = opts.apiMonitor;

  // Strata Vision (strata-vision.exe + mmproj-BF16.gguf, CPU default = 0 MiB VRAM overhead)
  const wantVision = opts.visionEnabled !== false;
  if (wantVision) {
    const mmprojPath = opts.visionMmprojPath?.trim() || joinWin(modelDir, "mmproj-BF16.gguf");
    const visionExePath =
      typeof profile.exe === "string" && profile.exe.trim()
        ? joinWin(dirName(profile.exe.trim()), "strata-vision.exe")
        : joinWin(dirName(modelDir), "Strata-CUDA13", "strata-cuda13", "strata-vision.exe");
    const [mmprojStat, visionExeStat] = await Promise.all([
      bridge.fsStat(mmprojPath).catch(() => ({ exists: false })),
      bridge.fsStat(visionExePath).catch(() => ({ exists: false })),
    ]);
    if (mmprojStat.exists && visionExeStat.exists) {
      if (!activeArgs.includes("--vision")) {
        activeArgs.push("--vision");
      }
      const nativeModelPath =
        getCliFlagValue(activeArgs, "--native") ?? joinWin(modelDir, "prepared", "qwen4-trunk40.gguf");
      const maxTokens =
        typeof opts.visionMaxTokens === "number" &&
        Number.isFinite(opts.visionMaxTokens) &&
        opts.visionMaxTokens >= 0
          ? Math.floor(opts.visionMaxTokens)
          : 512;
      activeProfile.vision = {
        exe: visionExePath,
        mmproj: mmprojPath,
        model: nativeModelPath,
        gpu: opts.visionDevice === "gpu",
        max_tokens: maxTokens,
        threads: 4,
      };
    } else {
      activeArgs = activeArgs.filter((a) => a !== "--vision");
      delete activeProfile.vision;
    }
  } else {
    activeArgs = activeArgs.filter((a) => a !== "--vision");
    delete activeProfile.vision;
  }
  activeProfile.args = activeArgs;

  const appDataDir = await bridge.getAppDataDir();
  if (opts.learnExperts && activeArgs.includes("--expert-profile") && !profile.expert_profile_save) {
    // Strata checks the learned file's shape before reusing it, falling back
    // to the pack's original profile on the first start or a mismatch.
    const key = new TextEncoder().encode(modelDir.replace(/\\/g, "/").toLowerCase());
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", key));
    const id = Array.from(hash.slice(0, 8), b => b.toString(16).padStart(2, "0")).join("");
    activeProfile.expert_profile_save = joinWin(appDataDir, "profiles", `experts-${id}.bin`);
    activeProfile.expert_profile_save_every = 2;
  }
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

  if (!/^[a-zA-Z0-9.:[\]_-]+$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535 ||
      [strataCmd, profilePath, strataHome, strataRuntime].some(s => /["\r\n%&|<>^!]/.test(s)))
    throw new Error("Invalid Strata launcher path, host or port");
  const cmdScript = [
    "@echo off",
    "chcp 65001 >nul",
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
  private transitioning = false;
  private probeRevision = 0;
  private checkPromise: Promise<ModelStatusSnapshot> | null = null;
  private busy = false;
  private consecutiveFailures = 0;
  private static readonly READY_DROP_FAILURES = 4;

  constructor(bridge: HostBridge, config: ModelConfig = DEFAULT_MODEL_CONFIG) {
    this.bridge = bridge;
    this.config = { ...config };
  }

  setBusy(busy: boolean): void {
    this.busy = busy;
    if (!busy) {
      this.consecutiveFailures = 0;
    }
  }

  updateConfig(config: Partial<ModelConfig>): void {
    if ((config.baseUrl && config.baseUrl !== this.config.baseUrl) ||
        (config.provider && config.provider !== this.config.provider)) {
      this.probeRevision++;
      this.checkPromise = null;
      this.consecutiveFailures = 0;
    }
    this.config = { ...this.config, ...config };
  }

  resetForEndpointChange(): void {
    this.probeRevision++;
    this.checkPromise = null;
    this.consecutiveFailures = 0;
    this.startingSince = null;
    this.emit({
      state: "stopped",
      modelId: null,
      error: null,
      launchedMaxContext: null,
      launchedEcoMode: null,
    });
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
      next.basaltPlan !== this.snapshot.basaltPlan ||
      next.cpuWorker !== this.snapshot.cpuWorker ||
      next.serverSlots !== this.snapshot.serverSlots ||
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

  private async isEndpointReachable(): Promise<boolean> {
    const url = `${this.config.baseUrl.replace(/\/+$/, "")}/models`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 1200);
    try {
      const res = await this.bridge.fetch(url, { method: "GET", signal: controller.signal });
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timeout);
    }
  }

  async checkNow(opts?: { forceImmediate?: boolean }): Promise<ModelStatusSnapshot> {
    if (this.transitioning) {
      return this.getSnapshot();
    }
    if (this.checkPromise) {
      return this.checkPromise;
    }
    const revision = this.probeRevision;
    this.checkPromise = this.runCheckNow(opts).finally(() => {
      if (revision === this.probeRevision) this.checkPromise = null;
    });
    return this.checkPromise;
  }

  private async runCheckNow(opts?: { forceImmediate?: boolean }): Promise<ModelStatusSnapshot> {
    const revision = this.probeRevision;
    const url = `${this.config.baseUrl.replace(/\/+$/, "")}/models`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    let timedOut = false;
    const unownedCpu = this.config.provider === "cpu" && this.snapshot.launchedMaxContext === null;
    try {
      if (unownedCpu) {
        try {
          cpuPort(this.config.baseUrl);
        } catch (err) {
          this.emit({...this.snapshot, state:"error", modelId:null, error:String(err)});
          return this.getSnapshot();
        }
      }
      // On desktop leave unknown local services alone. Check the port on explicit start.
      if (unownedCpu && this.bridge.cpuPortAvailable) {
        if (this.snapshot.state !== "error" || opts?.forceImmediate) {
          this.emit({...this.snapshot, state:"stopped", modelId:null, error:null});
        }
        return this.getSnapshot();
      }
      const res = await this.bridge.fetch(url, { method: "GET", signal: controller.signal });
      if (revision !== this.probeRevision) return this.getSnapshot();
      // A busy endpoint can also return HTML, 401 or a loading status.
      if (unownedCpu) {
        this.emit({...this.snapshot,state:"error",modelId:null,error:"CPU: port in use. Choose another port or use an API profile."});
        return this.getSnapshot();
      }
      if (res.ok) {
        const json = (await res.json()) as { data?: Array<{ id?: string }> };
        if (revision !== this.probeRevision) return this.getSnapshot();
        const override = this.config.modelIdOverride?.trim();
        const ids = (json.data ?? []).map((d) => d.id).filter((x): x is string => Boolean(x));
        const id = override
          ? (ids.find((x) => x === override) ?? override)
          : (ids[0] ?? null);
        if (id) {
          const worker=this.snapshot.cpuWorker;
          if(worker){
            const check=await this.bridge.fetch(worker.url+"/models",{method:"GET",signal:controller.signal});
            const meta=check.ok ? await check.json() as {data?:{id:string}[]} : null;
            if(revision!==this.probeRevision)return this.getSnapshot();
            if(!meta?.data?.some(m=>m.id===worker.model))throw Error("CPU worker not ready");
          }
          this.startingSince = null;
          this.consecutiveFailures = 0;
          this.emit({
            state: "ready",
            modelId: id,
            error: null,
            launchedMaxContext: this.snapshot.launchedMaxContext,
            launchedEcoMode: this.snapshot.launchedEcoMode,
            basaltPlan: this.snapshot.basaltPlan, basaltExecutable: this.snapshot.basaltExecutable, serverSlots: this.snapshot.serverSlots, cpuWorker:this.snapshot.cpuWorker,
          });
          return this.getSnapshot();
        }
      }
    } catch (err) {
      if (
        controller.signal.aborted ||
        (err instanceof Error && err.name === "AbortError")
      ) {
        timedOut = true;
      }
    } finally {
      clearTimeout(timeout);
    }

    if (revision !== this.probeRevision) return this.getSnapshot();
    if (this.startingSince !== null) {
      if (Date.now() - this.startingSince > 300_000) {
        this.startingSince = null;
        this.consecutiveFailures = 0;
        if (this.snapshot.launchedMaxContext !== null) await this.bridge.modelStop();
        if (revision !== this.probeRevision) return this.getSnapshot();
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
          basaltPlan: this.snapshot.basaltPlan, basaltExecutable: this.snapshot.basaltExecutable, serverSlots: this.snapshot.serverSlots, cpuWorker:this.snapshot.cpuWorker,
        });
      }
    } else if (this.snapshot.state === "ready" && !opts?.forceImmediate) {
      if (timedOut && this.busy) {
        // Server is busy with heavy prefill or CPU vision encoding — keep ready
        return this.getSnapshot();
      }
      this.consecutiveFailures++;
      if (this.consecutiveFailures < ModelManager.READY_DROP_FAILURES) {
        return this.getSnapshot();
      }
      if (this.snapshot.launchedMaxContext !== null && !this.transitioning) await this.bridge.modelStop();
      if (revision !== this.probeRevision) return this.getSnapshot();
      this.consecutiveFailures = 0;
      this.emit({
        state: "stopped",
        modelId: null,
        error: null,
        launchedMaxContext: null,
        launchedEcoMode: null,
      });
    } else if (opts?.forceImmediate || this.snapshot.state !== "error" ||
        (unownedCpu && this.snapshot.error?.startsWith("CPU: port in use"))) {
      this.consecutiveFailures = 0;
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

  private stopPromise: Promise<void> | null = null;
  private epoch = 0;
  private launchPromise: Promise<ModelStatusSnapshot> | null = null;
  private unlistenExit: (() => void) | null = null;
  private listeningExit = false;
  private managedPid:number|null=null;

  private ensureExitListener(): void {
    if (this.listeningExit || !this.bridge.onModelExit) return;
    this.listeningExit = true;
    void this.bridge.onModelExit((ev) => {
      if (this.managedPid === -1) return;
      if (this.managedPid !== null && ev.pid !== this.managedPid) return;
      if ((this.startingSince !== null || this.snapshot.cpuWorker || (this.managedPid !== null && this.snapshot.state === "ready")) && !this.transitioning) {
        this.probeRevision++;
        this.checkPromise=null;
        this.startingSince = null;
        this.managedPid = null;
        this.consecutiveFailures = 0;
        this.emit({
          state: "error",
          modelId: null,
          error: `Model process exited (code ${ev.code ?? "unknown"})`,
          launchedMaxContext: null,
          launchedEcoMode: null,
        });
      }
    }).then((fn) => {
      if (!this.listeningExit) fn();
      else this.unlistenExit = fn;
    }).catch(() => {
      this.listeningExit = false;
    });
  }

  start(): Promise<ModelStatusSnapshot> {
    this.launchPromise ??= this.launch().finally(() => { this.launchPromise = null; });
    return this.launchPromise;
  }

  private async launch(): Promise<ModelStatusSnapshot> {
    if (this.transitioning) {
      return this.getSnapshot();
    }
    const epoch = this.epoch;
    const current = await this.checkNow();
    if (epoch !== this.epoch) return this.getSnapshot();
    if (current.state === "ready" || current.state === "starting" ||
        (this.config.provider==="cpu" && !this.bridge.cpuPortAvailable && current.error?.startsWith("CPU: port in use"))) {
      return current;
    }

    this.ensureExitListener();
    const desiredContext = this.config.maxContext ?? (this.config.provider === "cpu" ? 8192 : 65536);
    const provider = this.config.provider ?? "strata";
    const config = this.config;
    try {
      let binding:CpuBinding|undefined;
      let launchScript = config.scriptPath;
      let launchArgs = config.scriptArgs;
      if (provider === "cpu") {
        const port = Number(cpuPort(config.baseUrl));
        if (this.bridge.cpuPortAvailable && !(await this.bridge.cpuPortAvailable(port))) {
          throw Error("CPU: port in use. Choose another port or use an API profile.");
        }
      }
      const managed = provider !== "openai-compatible";
      const resources = this.bridge.systemResources && (managed || launchScript.trim())
        ? await this.bridge.systemResources() : null;
      if (provider === "basalt") {
        launchScript = await resolveEngine(this.bridge, launchScript, resources?.computeCapability, config.speedProfile);
      }
      const effective = provider === "basalt" ? { ...config, scriptPath: launchScript } : config;
      const budget = resources && launchBudget(resources, effective, managed);
      if (budget?.blocked) throw new Error(`Memory guard — ${budget.blocked}`);
      const reduce = budget?.reduce ?? false;
      if (epoch !== this.epoch || config !== this.config || this.transitioning) return this.getSnapshot();
      const desiredEco = reduce || (config.ecoMode ?? true);
      this.startingSince = Date.now();
      this.emit({
        state: "starting", modelId: null, error: null,
        launchedMaxContext: desiredContext, launchedEcoMode: desiredEco,
      });
      if (provider === "cpu") {
        if (!resources || !this.bridge.cpuInfo) throw Error("CPU: hardware information unavailable");
        const cpu = await this.bridge.cpuInfo();
        if (!(await this.bridge.fsStat(cpu.server)).is_file)
          throw Error(`CPU: llama-server missing — ${cpu.server}`);
        const file = await this.bridge.fsStat(config.scriptPath.trim());
        if (!file.is_file) throw Error("CPU: select a GGUF file");
        const kvBytes = await this.bridge.ggufKvBytes?.(config.scriptPath.trim());
        const launch = cpuLaunch(config,cpu,resources,file.size,kvBytes);
        launchScript = launch.scriptPath;
        launchArgs = launch.args;
        binding=launch.binding;
        if(launch.workerId){
          const url=workerUrl(config.baseUrl);
          if(!await this.bridge.cpuPortAvailable?.(Number(cpuPort(url))))throw Error("CPU: worker port in use");
          if(epoch!==this.epoch||this.startingSince===null||this.transitioning)return this.getSnapshot();
          this.emit({...this.snapshot,cpuWorker:{base:config.baseUrl,url,model:launch.workerId}});
        }
      } else if (provider === "strata") {
        const generated = await prepareStrataLauncher(this.bridge, this.config.scriptPath, {
          maxContext: desiredContext,
          ecoMode: desiredEco,
          kvFormat: this.config.kvFormat,
          customVramReserveMib: vramReserve(config, reduce),
          temperature: this.config.temperature,
          topP: this.config.topP,
          topK: this.config.topK,
          minP: this.config.minP,
          thinkingEffort: this.config.thinkingEffort,
          reasoningBudgetTokens: this.config.reasoningBudgetTokens,
          draftConf: this.config.draftConf,
          specTokens: this.config.specTokens,
          learnExperts: this.config.learnExperts,
          idleUnloadS: this.config.idleUnloadS,
          lazyLoad: this.config.lazyLoad,
          fitMaxTokens: this.config.fitMaxTokens,
          engineSilenceS: this.config.engineSilenceS,
          undeclaredToolCalls: this.config.undeclaredToolCalls,
          apiMonitor: this.config.apiMonitor,
          visionEnabled: this.config.visionEnabled,
          visionMmprojPath: this.config.visionMmprojPath,
          visionDevice: this.config.visionDevice,
          visionMaxTokens: this.config.visionMaxTokens,
        });
        if (reduce && !generated) throw new Error("Memory guard — Eco profile unavailable");
        if (generated) {
          launchScript = generated.scriptPath;
          launchArgs = generated.args;
        }
      } else if (provider === "basalt") {
        const profiles = joinWin(await this.bridge.getAppDataDir(), "profiles");
        const path = joinWin(profiles, "basalt-active.json");
        const rawPack = (config.basaltModelPath ?? "").trim();
        const normalizedPack = rawPack.startsWith("/") ? rawPack : rawPack.replace(/\\/g, "/").toLowerCase();
        const packKey = new TextEncoder().encode(normalizedPack);
        const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", packKey));
        const id = Array.from(hash.slice(0, 8), b => b.toString(16).padStart(2, "0")).join("");
        const kind = engineKind(launchScript);
        const prefix = kind === "ada" ? "basalt" : "basalt-" + kind;
        const cpu = config.speedProfile ? await this.bridge.cpuInfo?.().catch(() => undefined) : undefined;
        const plan = basaltConfig(effective, resources, joinWin(profiles, `${prefix}-${id}.prof`), reduce, cpu);
        for (const file of [launchScript, plan.models[0].model]) {
          if (!(await this.bridge.fsStat(file)).is_file) throw new Error(`File not found: ${file}`);
        }
        if (await this.bridge.basaltDraftStatus?.(plan.models[0].model) === "pending") {
          throw new Error("Basalt: unfinished Draft Vocabulary update. Restore Q5 in Model → Basalt.");
        }
        await this.bridge.fsWriteText(path, JSON.stringify(plan, null, 2), true, false);
        if (epoch !== this.epoch || this.startingSince === null || this.transitioning) return this.getSnapshot();
        this.emit({ ...this.snapshot, basaltPlan: plan.models[0], basaltExecutable: launchScript, serverSlots: plan.models[0]["max-running"] ?? 1 });
        if (config.basaltLogs === true) {
          launchArgs = ["serve", "--config", path];
        } else {
          const root = launchScript.replace(/[\\/]bin[\\/][^\\/]+$/i, "");
          const python = root.startsWith("/") ? joinWin(root, ".venv", "bin", "python")
            : joinWin(root, ".venv", "Scripts", "python.exe");
          if (root === launchScript || !(await this.bridge.fsStat(python)).is_file) {
            throw new Error("Basalt: logging disabled requires the bundled engine and .venv.");
          }
          launchArgs = ["-I", "-B", "-X", "utf8", "-c", QUIET_BASALT, launchScript, path];
          launchScript = python;
        }
      } else if (!launchScript.trim()) {
        throw new Error(
          `External server at ${this.config.baseUrl} is not reachable. Start it manually or set a launch script.`,
        );
      }

      if (epoch !== this.epoch || this.startingSince === null || this.transitioning) return this.getSnapshot();
      this.managedPid = -1;
      this.managedPid = binding
        ? await this.bridge.modelStart(launchScript,launchArgs,config.writeLogs===true,binding)
        : await this.bridge.modelStart(launchScript,launchArgs,config.writeLogs===true);
      if (epoch === this.epoch && this.snapshot.state === "error") await this.bridge.modelStop();
    } catch (err) {
      this.startingSince = null;
      this.managedPid = null;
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

  stop(): Promise<void> {
    return this.stopPromise ??= this.stopOwned().finally(() => { this.stopPromise = null; });
  }

  private async stopOwned(): Promise<void> {
    this.epoch++;
    this.transitioning = true;
    this.probeRevision++;
    this.checkPromise = null;
    this.startingSince = null;
    this.consecutiveFailures = 0;
    this.busy = false;
    try {
      await this.launchPromise;
      const worker=this.snapshot.cpuWorker;
      const wasOwned = this.snapshot.launchedMaxContext !== null || this.managedPid !== null;
      const owned = await this.bridge.modelStop();
      this.managedPid = null;
      // External servers remain available and are never stopped by port.
      if (!owned && !wasOwned) {
        await this.runCheckNow({ forceImmediate: true });
        return;
      }
      let stillAlive = await this.isEndpointReachable();
      for (let attempt = 0; attempt < 24 && stillAlive; attempt++) {
        await new Promise((r) => setTimeout(r, 250));
        stillAlive = await this.isEndpointReachable();
      }
      if (!stillAlive && this.config.provider === "cpu" && this.bridge.cpuPortAvailable) {
        let port = 0;
        try { port = Number(cpuPort(this.config.baseUrl)); } catch { port = 0; }
        if (port > 0) {
          for (let attempt = 0; attempt < 16 && !(await this.bridge.cpuPortAvailable(port)); attempt++) {
            await new Promise((r) => setTimeout(r, 250));
          }
          if (!(await this.bridge.cpuPortAvailable(port))) {
            this.emit({
              state: "error",
              modelId: null,
              error: "CPU: port in use",
              launchedMaxContext: null,
              launchedEcoMode: null,
            });
            return;
          }
        }
      }

      if(worker&&this.bridge.cpuPortAvailable){
        const port=Number(cpuPort(worker.url));
        for(let i=0;i<16&&!await this.bridge.cpuPortAvailable(port);i++)
          await new Promise(resolve=>setTimeout(resolve,250));
        if(!await this.bridge.cpuPortAvailable(port)){
          this.emit({state:"error",modelId:null,error:"CPU: worker port in use",
            launchedMaxContext:null,launchedEcoMode:null});
          return;
        }
      }
      if (stillAlive) {
        this.emit({
          state: "error",
          modelId: null,
          error: `Model server is still responding at ${this.config.baseUrl}`,
          launchedMaxContext: null,
          launchedEcoMode: null,
        });
      } else {
        this.emit({
          state: "stopped",
          modelId: null,
          error: null,
          launchedMaxContext: null,
          launchedEcoMode: null,
        });
      }
    } finally {
      this.transitioning = false;
    }
  }

  async restart(): Promise<ModelStatusSnapshot> {
    const restartEpoch = this.epoch + (this.stopPromise ? 0 : 1);
    await this.stop();
    if (this.snapshot.state === "error") {
      return this.getSnapshot();
    }
    await new Promise((r) => setTimeout(r, 400));
    return restartEpoch === this.epoch ? this.start() : this.getSnapshot();
  }

  async logTail(lines = 100): Promise<string> {
    return this.bridge.modelLogTail(lines);
  }

  startPolling(intervalMs = 2000): void {
    if (this.pollTimer) return;
    this.ensureExitListener();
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
    this.listeningExit = false;
    this.unlistenExit?.();
    this.unlistenExit = null;
  }
}
