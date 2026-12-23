import type { HostBridge } from "./bridge";
import { cpuPort, cpuPreset, type CpuInfo, type CpuOptions } from "./cpu";
import type { ModelConfig, ModelManager } from "./model";

export interface CpuTrial {
  label: string;
  cpu: CpuOptions;
  ms?: number;
  decodeTps?: number;
  error?: string;
}

export function cpuCandidates(cpu: CpuInfo, current: CpuOptions): CpuTrial[] {
  const fast = cpuPreset(cpu, current, true);
  const choices: CpuTrial[] = [
    { label: "Baseline", cpu: current },
    { label: "AVX2 / batch 512", cpu: fast },
    { label: "Batch 256", cpu: { ...fast, threads: Math.max(1, Math.floor(cpu.cores * 0.7)), batch: 256 } },
    { label: "Q8 KV", cpu: { ...fast, kv: "q8_0", flash: "on" } },
    { label: "N-gram", cpu: { ...fast, speculate: "ngram-mod" } },
  ];
  if (!cpu.avx2) choices[1].label = "Batch 512";
  if (cpu.numactl && cpu.nodes > 1) {
    choices.push(
      { label: "Interleave", cpu: { ...fast, numa: "interleave" } },
      {
        label: "NUMA " + (cpu.domains?.[0]?.id ?? 0),
        cpu: { ...fast, numa: "local", threads: 0, batchThreads: 0, pin: false },
      },
    );
  }
  return choices;
}

async function measure(bridge: HostBridge, base: string, model: string, signal: AbortSignal) {
  const code = Array.from(
    { length: 16 },
    (_, i) => "export function read" + i + "(input: string) { return input.trim(); }",
  ).join("\n");
  // Warm the kernel once. Measure two equally sized generations without using any chat data.
  let elapsed = 0,
    decode = 0,
    samples = 0;
  for (const n of [0, 1, 2]) {
    signal.throwIfAborted();
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(cancel, 180000);
    const tokens = n ? 32 : 4;
    const start = performance.now();
    try {
      const response = await bridge.fetch(base.replace(/\/+$/, "") + "/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          model,
          prompt: "// Example " + n + "\n" + code + "\nexport function read16(",
          temperature: 0,
          max_tokens: tokens,
          ignore_eos: true,
          stream: false,
          cache_prompt: false,
        }),
      });
      if (!response.ok) throw Error("CPU benchmark HTTP " + response.status);
      const body = await response.json();
      if (body.usage?.completion_tokens !== tokens) throw Error("Incomplete CPU benchmark");
      if (n) {
        elapsed += performance.now() - start;
        const ms = body.timings?.predicted_ms;
        if (typeof ms === "number" && Number.isFinite(ms) && ms > 0 && body.timings?.predicted_n === tokens) {
          decode += ms;
          samples++;
        }
      }
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
    }
  }
  return { ms: elapsed / 2, decodeTps: samples === 2 ? 64000 / decode : undefined };
}

// Only called from the explicit, confirmed desktop action. All candidates run sequentially.
export async function tuneCpu(
  manager: Pick<ModelManager, "getSnapshot" | "updateConfig" | "start" | "stop" | "checkNow"> & { setBusy?: (busy: boolean) => void },
  bridge: HostBridge,
  config: ModelConfig,
  signal: AbortSignal,
  progress: (trials: CpuTrial[], index: number) => void,
) {
  if (config.provider !== "cpu" || config.cpu?.numa === "dual" || manager.getSnapshot().state !== "stopped")
    throw Error("Stop the server and select a single CPU instance");
  cpuPort(config.baseUrl);
  const hardware = await bridge.cpuInfo?.();
  if (!hardware || !bridge.cpuPortAvailable) throw Error("CPU diagnostics unavailable");
  const trials = cpuCandidates(hardware, config.cpu ?? { threads: 0, numa: "auto" });
  try {
    for (const [index, trial] of trials.entries()) {
      signal.throwIfAborted();
      progress(trials, index);
      manager.updateConfig({ ...config, cpu: trial.cpu });
      try {
        let state = await manager.start();
        while (state.state === "starting") {
          signal.throwIfAborted();
          await new Promise((resolve) => setTimeout(resolve, 500));
          state = await manager.checkNow();
        }
        if (state.state !== "ready" || !state.modelId || !state.launchedMaxContext)
          throw Error(state.error || "CPU not ready");
        manager.setBusy?.(true);
        try {
          Object.assign(trial, await measure(bridge, config.baseUrl, state.modelId, signal));
        } finally {
          manager.setBusy?.(false);
        }
      } catch (error) {
        signal.throwIfAborted();
        trial.error = String(error).slice(0, 160);
        if (/port in use|select a GGUF|missing/i.test(trial.error)) throw error;
      } finally {
        await manager.stop();
      }
      if (manager.getSnapshot().state === "error") throw Error("CPU stop failed");
    }
    signal.throwIfAborted();
    const best = trials.filter((t) => t.ms !== undefined).sort((a, b) => a.ms! - b.ms!)[0];
    if (!best) throw Error("No valid CPU measurements");
    return best;
  } finally {
    manager.updateConfig(config);
    progress(trials, trials.length);
  }
}
