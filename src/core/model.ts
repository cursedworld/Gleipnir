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
}

export const DEFAULT_MODEL_CONFIG: ModelConfig = {
  baseUrl: "http://127.0.0.1:8088/v1",
  scriptPath: "D:\\test-models\\Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS\\Start Qwen4.cmd",
  scriptArgs: ["--server-only"],
};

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
      await this.bridge.modelStart(this.config.scriptPath, this.config.scriptArgs);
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
