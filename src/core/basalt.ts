import type { CpuInfo } from "./cpu";
import type { ModelConfig } from "./model";
import { vramReserve, type Resources } from "./resourceGuard";

import { engineKind, isTunedAda } from "./basaltEngine";
export { ADA_BINARY, isTunedAda } from "./basaltEngine";

// Server config v2, one Qwen4-35B-A3B pack. The engine verifies all proposals
// (including prompt lookups) and manages the adaptive expert tier itself.
export function basaltConfig(
  config: ModelConfig, memory: Resources | null, expertProfile: string, reduce: boolean,
  cpu?: Pick<CpuInfo, "cores" | "logical" | "sockets">,
) {
  const endpoint = new URL(config.baseUrl);
  if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1" ||
      !/^\/v1\/?$/.test(endpoint.pathname) || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash || !Number(endpoint.port)) {
    throw new Error("Basalt: http://127.0.0.1:<port>/v1");
  }
  const model = config.basaltModelPath?.trim() ?? "";
  const unix = config.scriptPath.startsWith("/") && model.startsWith("/") && model.endsWith(".basalt");
  if (!unix && (!/^[a-z]:[\\/].+\.exe$/i.test(config.scriptPath) || !/^[a-z]:[\\/].+\.basalt$/i.test(model))) {
    throw new Error("Basalt: select the Basalt executable and a Qwen4 DFlash2 .basalt pack");
  }
  const kv = config.kvFormat ?? "k8v4";
  if (!["int8", "k8v4", "fp16"].includes(kv)) throw new Error(`Basalt: unsupported KV ${kv}`);
  const context = config.maxContext ?? 65536;
  if (!Number.isSafeInteger(context) || context < 1024 || context > 1048576) {
    throw new Error("Basalt: invalid max-context");
  }
  const ramReserve = Math.max(4096, config.minRamMiB ?? 8192);
  if (!memory || memory.ramFree < ramReserve + 2048) {
    throw new Error(`Memory guard — Basalt: RAM < ${ramReserve + 2048} MiB`);
  }
  // Reserve room for the dense trunk, switching buffers and the most
  // frequently used experts before spending VRAM on a long KV cache.
  const eco = reduce || config.ecoMode;
  const reserve = vramReserve(config, reduce);
  const available = Math.max(0, (memory.vramFree ?? 0) - reserve);
  const bytesPerToken = kv === "k8v4" ? 8160 : kv === "int8" ? 10560 : 20480;
  const hostMiB = Math.ceil(context * bytesPerToken / 1048576);
  const spare = memory.ramFree - ramReserve;
  const hotTokens = available < 8192 ? 20480 : available < 12288 ? 32768 : 65536;
  // One stream, full routing and unchanged KV precision. Never cut the user's
  // context to meet a speed target. Without kv-resident Basalt can lend idle
  // KV pages to hot experts and reclaim them as the conversation grows.
  const speed = config.speedProfile === true;
  const elasticFits = speed && memory.computeCapability === "8.9" &&
    available >= 7424 + hostMiB && spare >= 6144;
  const stream = !elasticFits && !eco && kv !== "fp16" && context > hotTokens && available > 0 &&
    memory.vramTotal != null && memory.vramTotal <= 16384 && spare >= 8192 + hostMiB;
  // Basalt's native policy chooses a window per verify pass within this ceiling.
  // Leave room for expert routing on low-headroom cards, preserving Off.
  const tuned = isTunedAda(config.scriptPath);
  const requested = config.specTokens ?? 8;
  if (!Number.isSafeInteger(requested) || requested < 0) throw new Error("Basalt: invalid spec");
  const constrained = eco || available < 5120;
  const ceiling = constrained ? 4 : available < 7168 ? 6 : 8;
  const spec = requested === 0 ? 0 : Math.min(ceiling, Math.max(2, Math.floor(requested)));
  const freeHost = spare - (stream ? hostMiB : 0);
  // Resident memory is per slot. Budget for a second window plus staging.
  const secondWindow = Math.ceil((stream ? hotTokens : context) * bytesPerToken / 1048576);
  const supported = tuned || engineKind(config.scriptPath) === "ampere" || /basalt-v0\.10\.[^\\/]+[\\/]bin[\\/]basalt(?:\.exe)?$/i.test(config.scriptPath);
  const two = !speed && supported && !eco && context >= 16384 && freeHost >= 6144 + hostMiB &&
    available >= 7168 + secondWindow && (config.slotMode === "two" ||
    (config.slotMode === "auto" && freeHost>=10240 && available>=9216+secondWindow));
  const cache = !eco && freeHost >= 12288 ? 256 : 0;
  // The hot expert tier still uses the engine's measured fit. Bound host
  // staging and PCIe churn separately, including long-context KV spill.
  const workers = speed && !eco && cpu?.sockets === 1 && Number.isSafeInteger(cpu.cores) &&
    cpu.cores >= 4 && cpu.logical >= cpu.cores && cpu.cores <= 12
    ? cpu.cores - (cpu.cores >= 8 ? 2 : 1) : undefined;
  const limitedBus = memory.pcieWidth != null && memory.pcieWidth > 0 && memory.pcieWidth < 16;
  const baseSwaps = constrained || freeHost < 6144 ? 8 : freeHost < 10240 || available < 7168 ? 16 : 32;
  const swaps = speed ? Math.min(baseSwaps, limitedBus ? 12 : available < 11264 ? 24 : 32) : baseSwaps;
  return {
    version: 2,
    server: { host: "127.0.0.1", port: Number(endpoint.port), ...(config.lazyLoad && { lazy: true }) },
    models: [{
      model,
      // Basalt v2 rejects max-running in the shared server section.
      ...(two && { "max-running": 2 }),
      kv,
      "max-context": context,
      ...(stream && { "kv-resident": hotTokens }),
      ...(cache && { "conversation-cache-mib": cache }),
      "adapt-every": 1,
      ...(tuned && { "adapt-swaps": swaps }),
      ...(!speed && config.fastRouting && { "route-tail-skip": true }),
      "ram-reserve-mib": ramReserve,
      "vram-reserve-mib": reserve,
      "expert-cache": "auto",
      "expert-profile-save": expertProfile,
      "ple-io": "direct",
      ...(workers && { "pool-workers": workers }),
      ...(speed && !eco && {
        "ple-inflight": freeHost < 8192 ? 128 : 256,
        "ple-row-cache": freeHost < 6144 ? 524288 : freeHost >= 10240 ? 2097152 : 1048576,
      }),
      drafter: "dflash2",
      spec,
      "suffix-draft": spec === 0 ? 0 : 3,
      ...(config.fitMaxTokens && { "fit-max-tokens": true }),
      ...(config.idleUnloadS && { "idle-unload": Math.floor(config.idleUnloadS) }),
      ...(config.visionEnabled && { vision: config.visionDevice === "gpu" ? "dynamic" : "cpu" }),
    }],
  };
}

export type BasaltPlan = ReturnType<typeof basaltConfig>["models"][number];
