import type { ModelConfig } from "./model";
import { vramReserve, type Resources } from "./resourceGuard";

// Server config v2, one Qwen4-35B-A3B pack. The engine verifies all proposals
// (including prompt lookups) and manages the adaptive expert tier itself.
export function basaltConfig(
  config: ModelConfig, memory: Resources | null, expertProfile: string, reduce: boolean,
) {
  const endpoint = new URL(config.baseUrl);
  if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1" ||
      !/^\/v1\/?$/.test(endpoint.pathname) || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash || !Number(endpoint.port)) {
    throw new Error("Basalt-Ada: http://127.0.0.1:<port>/v1");
  }
  const model = config.basaltModelPath?.trim() ?? "";
  if (!/^[a-z]:[\\/].+\.exe$/i.test(config.scriptPath) || !/^[a-z]:[\\/].+\.basalt$/i.test(model)) {
    throw new Error("Basalt-Ada: select basalt.exe and a Qwen4 DFlash2 .basalt pack");
  }
  const kv = config.kvFormat ?? "k8v4";
  if (!["int8", "k8v4", "fp16"].includes(kv)) throw new Error(`Basalt-Ada: unsupported KV ${kv}`);
  const context = config.maxContext ?? 65536;
  if (!Number.isSafeInteger(context) || context < 1024 || context > 1048576) {
    throw new Error("Basalt-Ada: invalid max-context");
  }
  const ramReserve = Math.max(4096, config.minRamMiB ?? 8192);
  if (!memory || memory.ramFree < ramReserve + 2048) {
    throw new Error(`Memory guard — Basalt-Ada: RAM < ${ramReserve + 2048} MiB`);
  }
  // Stream long KV on small cards only when the entire host backing plus
  // staging room fits. Otherwise leave elastic allocation to the engine.
  const hostMiB = Math.ceil(context * (kv === "k8v4" ? 8160 : 10560) / 1048576);
  const stream = !reduce && !config.ecoMode && kv !== "fp16" && context > 32768 &&
    memory.vramTotal != null && memory.vramTotal <= 16384 &&
    memory.ramFree >= ramReserve + 8192 + hostMiB;
  const spec = config.specTokens ?? 8;
  return {
    version: 2,
    server: { host: "127.0.0.1", port: Number(endpoint.port), ...(config.lazyLoad && { lazy: true }) },
    models: [{
      model,
      kv,
      "max-context": context,
      ...(stream && { "kv-resident": 32768 }),
      "ram-reserve-mib": ramReserve,
      "vram-reserve-mib": vramReserve(config, reduce),
      "expert-cache": "auto",
      "expert-profile-save": expertProfile,
      "ple-io": "direct",
      drafter: "dflash2",
      spec: spec === 0 ? 0 : Math.max(2, Math.min(8, Math.floor(spec))),
      "suffix-draft": spec === 0 ? 0 : 3,
      ...(config.fitMaxTokens && { "fit-max-tokens": true }),
      ...(config.idleUnloadS && { "idle-unload": Math.floor(config.idleUnloadS) }),
      ...(config.visionEnabled && { vision: config.visionDevice === "gpu" ? "dynamic" : "cpu" }),
    }],
  };
}
