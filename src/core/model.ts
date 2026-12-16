import type { HostBridge } from "./bridge";

export type ModelState = "stopped" | "starting" | "ready" | "error";

export interface ModelStatusSnapshot {
  state: ModelState;
  modelId: string | null;
  error: string | null;
}

export interface ModelConfig {
  baseUrl: string;
  scriptPath: string;
  scriptArgs: string[];
  ecoMode?: boolean;
}

export const DEFAULT_MODEL_CONFIG: ModelConfig = {
  baseUrl: "http://127.0.0.1:8088/v1",
  scriptPath: "D:\\test-models\\Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS\\Start Qwen4.cmd",
  scriptArgs: ["--server-only"],
  ecoMode: true,
};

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

/**
 * Generates an eco Strata profile + wrapper script inside Gleipnir's appData dir
 * (never modifying D:\test-models) with higher VRAM reserve (2560 MiB),
 * 32K context, and smaller conversation cache (128 MiB).
 */
export async function prepareEcoLauncher(
  bridge: HostBridge,
  originalScriptPath: string,
): Promise<{ scriptPath: string; args: string[] } | null> {
  const modelDir = dirName(originalScriptPath);
  const sourceProfilePath = joinWin(modelDir, "Qwen4-DFlash2.json");
  const stat = await bridge.fsStat(sourceProfilePath).catch(() => ({ exists: false }));
  if (!stat.exists) return null;

  const { content } = await bridge.fsReadText(sourceProfilePath);
  const profile = JSON.parse(content) as Record<string, unknown>;
  const existingArgs = Array.isArray(profile.args) ? (profile.args as string[]).map(String) : [];

  let ecoArgs = upsertCliFlag(existingArgs, "--max-context", "32768");
  ecoArgs = upsertCliFlag(ecoArgs, "--vram-reserve-mib", "2560");
  ecoArgs = upsertCliFlag(ecoArgs, "--conversation-cache-mib", "128");

  const ecoProfile = { ...profile, args: ecoArgs };
  const appDataDir = await bridge.getAppDataDir();
  const ecoProfilePath = joinWin(appDataDir, "profiles", "qwen4-eco.json");
  const ecoCmdPath = joinWin(appDataDir, "profiles", "start-qwen4-eco.cmd");

  await bridge.fsWriteText(ecoProfilePath, JSON.stringify(ecoProfile, null, 2), true, false);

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
    "set \"PYTHONUTF8=1\"",
    `call "${strataCmd}" serve --profile "${ecoProfilePath}" --host ${host} --port ${port} --offline`,
    "exit /b %errorlevel%",
    "",
  ].join("\r\n");

  await bridge.fsWriteText(ecoCmdPath, cmdScript, true, false);
  return { scriptPath: ecoCmdPath, args: [] };
}

export class ModelManager {
  private readonly bridge: HostBridge;
  private config: ModelConfig;
  private snapshot: ModelStatusSnapshot = {
    state: "stopped",
    modelId: null,
    error: null,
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
      next.error !== this.snapshot.error;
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
          this.emit({ state: "ready", modelId: id, error: null });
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
        });
      } else {
        this.emit({ state: "starting", modelId: null, error: null });
      }
    } else if (this.snapshot.state !== "error") {
      this.emit({ state: "stopped", modelId: null, error: null });
    }
    return this.getSnapshot();
  }

  async start(): Promise<ModelStatusSnapshot> {
    const current = await this.checkNow();
    if (current.state === "ready") {
      return current;
    }

    this.startingSince = Date.now();
    this.emit({ state: "starting", modelId: null, error: null });
    try {
      let launchScript = this.config.scriptPath;
      let launchArgs = this.config.scriptArgs;

      if (this.config.ecoMode) {
        const eco = await prepareEcoLauncher(this.bridge, this.config.scriptPath).catch(() => null);
        if (eco) {
          launchScript = eco.scriptPath;
          launchArgs = eco.args;
        }
      }

      await this.bridge.modelStart(launchScript, launchArgs);
    } catch (err) {
      this.startingSince = null;
      this.emit({
        state: "error",
        modelId: null,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return this.getSnapshot();
  }

  async stop(): Promise<void> {
    this.startingSince = null;
    await this.bridge.modelStop();
    await this.checkNow();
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
