import type { ModelConfig } from "./model";
import type { Resources } from "./resourceGuard";

export type CpuDomain = { id: number; socket: number; cpus: number[]; freeMiB: number | null };
export interface CpuBinding {
  policy: string[];
  worker?: { policy: string[]; args: string[] };
}
export interface CpuInfo {
  domains?: CpuDomain[];
  numactl?: boolean;
  channels?: [number, number][];
  microarch?: string | null;
  haswellKernel?: boolean;
  arch?: string;
  cores: number;
  logical: number;
  sockets: number;
  nodes: number;
  avx2: boolean;
  firstMask: string | null;
  firstCores: number;
  server: string;
}
export function cpuLabel(cpu: Pick<CpuInfo, "arch" | "avx2">) {
  switch (cpu.arch) {
    case "aarch64":
    case "arm64":
      return "ARM64";
    case "riscv64":
      return "RISC-V 64";
    case "x64":
    case "amd64":
    case "x86_64":
      return cpu.avx2 ? "AMD64 · AVX2" : "AMD64";
    default:
      return cpu.arch || (cpu.avx2 ? "AVX2" : "CPU");
  }
}

export interface CpuOptions {
  threads: number;
  reserveMiB?: number;
  numa: "auto" | "first" | "off" | "interleave" | "local" | "dual";
  batchThreads?: number;
  batch?: 128 | 256 | 512 | 1024;
  kv?: "f16" | "q8_0";
  flash?: "auto" | "on" | "off";
  speculate?: "off" | "ngram-mod" | "ngram-simple";
  prompt?: "prefix" | "reuse" | "off";
  pin?: boolean;
  power?: "speed" | "economy";
}

export function cpuReserve(config: Pick<ModelConfig, "cpu">) {
  const reserve = config.cpu?.reserveMiB;
  return Number.isSafeInteger(reserve) ? Math.max(2048, reserve!) : 2048;
}

export function cpuBudget(config: Pick<ModelConfig, "cpu" | "maxContext">, size: number, kvBytes?:number|null) {
  // Keep the full KV estimate even for Q8. Its actual size depends on the GGUF architecture.
  const cache = config.cpu?.prompt === "reuse" ? 512 : 0;
  const perServer = Math.ceil(size / 1048576) + 1024 + Math.ceil((config.maxContext ?? 8192) * Math.max(262144,kvBytes??0) / 1048576) + cache;
  return perServer * (config.cpu?.numa === "dual" ? 2 : 1) + cpuReserve(config);
}

export function cpuThreadLimit(cpu: CpuInfo, options?: CpuOptions) {
  const bound = options?.numa === "dual" || options?.numa === "local";
  const cores = Math.min(
    cpu.logical,
    options?.numa === "first"
      ? cpu.firstCores
      : bound
        ? Math.min(
            ...(cpu.domains ?? []).slice(0, options?.numa === "dual" ? 2 : 1).map((d) => d.cpus.length),
            cpu.cores,
          )
        : cpu.cores,
  );
  const available = options?.numa === "dual" ? Math.min(cores, Math.floor(cpu.logical / 2)) : cores;
  return {physical:available, max:bound || options?.pin || options?.numa==="first" ? available : cpu.logical};
}

export function cpuThreads(cpu: CpuInfo, options?: CpuOptions) {
  const {physical:cores,max} = cpuThreadLimit(cpu, options);
  const auto = Math.max(1, cores - (cores >= 10 ? 2 : 1));
  const threads = options?.threads === 0 ? auto : (options?.threads ?? auto);
  if (
    !Number.isSafeInteger(threads) ||
    threads < 1 ||
    threads > max
  )
    throw Error("Invalid CPU thread count");
  return threads;
}

export function cpuPort(url: string) {
  const port = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/v1\/?$/.exec(url)?.[1];
  if (!port || Number(port) < 1024 || Number(port) > 65535) throw Error("CPU: http://127.0.0.1:<port>/v1");
  return String(Number(port));
}

export function cpuPreset(cpu: CpuInfo, previous: CpuOptions, speed: boolean): CpuOptions {
  const physical = Math.min(cpu.logical, cpu.cores);
  const xeon = !!cpu.microarch && cpu.haswellKernel;
  // Keep one physical core per Xeon socket for the desktop and I/O during decode.
  const decode = xeon ? Math.max(1, physical - cpu.sockets) : 0;
  return {
    power: speed ? "speed" : "economy",
    threads: speed ? decode : Math.max(1, Math.floor(physical / 2)),
    numa: "auto",
    batchThreads: speed ? physical : 0,
    batch: speed ? 512 : 128,
    pin: !!(speed && cpu.avx2 && cpu.domains?.length),
    kv: speed ? "f16" : "q8_0",
    flash: speed ? "auto" : "on",
    prompt: speed ? "reuse" : "prefix",
    speculate: "off",
    reserveMiB: previous.reserveMiB,
  };
}

export function workerUrl(base: string) {
  const port = Number(cpuPort(base));
  if (port >= 65535) throw Error("CPU: second port unavailable");
  return `http://127.0.0.1:${port + 1}/v1`;
}

export function cpuLaunch(config: ModelConfig, cpu: CpuInfo, memory: Resources, size: number, kvBytes?:number|null) {
  const model = config.scriptPath.trim();
  if (!/^(?:[a-z]:[\\/]|\/).+\.gguf$/i.test(model) || !Number.isSafeInteger(size) || size < 24)
    throw Error("Select a local GGUF file");
  if (/-\d{5}-of-\d{5}\.gguf$/i.test(model)) throw Error("CPU: merge split GGUF files first");
  const port = cpuPort(config.baseUrl);
  const context = config.maxContext ?? 8192;
  if (!Number.isSafeInteger(context) || context < 1024 || context > 1048576) throw Error("Invalid context");
  // Estimate weights + compute buffers + KV. Runtime guard remains active for architecture-specific peaks.
  const required = cpuBudget(config, size, kvBytes);
  if (!Number.isFinite(memory.ramFree) || memory.ramFree < required)
    throw Error(`Memory guard — CPU: RAM ${memory.ramFree} / ${required} MiB`);
  const o = config.cpu ?? { threads: 0, numa: "auto" };
  const threads = cpuThreads(cpu, o);
  const prefill =
    o.batchThreads === undefined || o.batchThreads === 0
      ? threads
      : cpuThreads(cpu, { ...o, threads: o.batchThreads });
  const batch = o.batch ?? 512;
  const mode = o.numa;
  const domains = cpu.domains ?? [];
  const bound = mode === "local" || mode === "dual";
  const dual = mode === "dual";
  if (
    !["auto", "off", "first", "local", "interleave", "dual"].includes(mode) ||
    ![128, 256, 512, 1024].includes(batch) ||
    !["auto", "on", "off"].includes(o.flash ?? "auto") ||
    !["f16", "q8_0"].includes(o.kv ?? "f16") ||
    !["off", "ngram-mod", "ngram-simple"].includes(o.speculate ?? "off") ||
    !["off", "prefix", "reuse"].includes(o.prompt ?? "prefix")
  )
    throw Error("Invalid CPU profile");
  if (o.kv === "q8_0" && o.flash === "off") throw Error("CPU: Q8 KV requires Flash Attention");
  const args = [
    "--model",
    model,
    "--host",
    "127.0.0.1",
    "--port",
    port,
    "--n-gpu-layers",
    "0",
    "--parallel",
    "1",
    "--ctx-size",
    String(context),
    "--threads",
    String(threads),
    "--threads-batch",
    String(prefill),
    "--batch-size",
    String(batch),
    "--ubatch-size",
    String(Math.min(batch, 512)),
    "--flash-attn",
    o.kv === "q8_0" ? "on" : (o.flash ?? "auto"),
    "--jinja",
    "--no-webui",
    "--no-warmup",
    "--cache-ram",
    o.prompt === "reuse" ? "512" : "0",
    o.prompt === "off" ? "--no-cache-prompt" : "--cache-prompt",
  ];
  if (o.power === "economy") args.push("--poll", "0", "--poll-batch", "0");
  if (o.power === "speed" && cpu.microarch && cpu.haswellKernel) {
    args.push("--repack", "--poll", "75");
  }
  if (o.kv === "q8_0") args.push("--cache-type-k", "q8_0", "--cache-type-v", "q8_0");
  if (o.prompt === "reuse") args.push("--cache-reuse", "256");
  if (o.speculate && o.speculate !== "off") args.push("--spec-type", o.speculate);
  const launch: { scriptPath: string; args: string[]; binding?: CpuBinding; workerId?: string } = {
    scriptPath: cpu.server,
    args,
  };
  if (bound || mode === "interleave") {
    if (!cpu.server.startsWith("/") || !cpu.numactl || !domains.length)
      throw Error("CPU: Linux numactl and NUMA topology required");
    if (
      dual &&
      (cpu.sockets !== 2 ||
        domains.length !== 2 ||
        domains[0].socket === domains[1].socket ||
        domains[0].id === domains[1].id ||
        cpu.logical < 2 * Math.max(threads, prefill))
    )
      throw Error("CPU: two independent NUMA sockets and sufficient CPU quota required");
    if (mode === "interleave" && (cpu.nodes < 2 || domains.length !== cpu.nodes))
      throw Error("CPU: multiple NUMA nodes required");
    const nodes = domains.slice(0, dual ? 2 : bound ? 1 : domains.length);
    if (dual && nodes[0].cpus.some((id) => nodes[1].cpus.includes(id)))
      throw Error("CPU: overlapping NUMA cores");
    const perNode = Math.ceil(required / (bound ? nodes.length : cpu.nodes));
    for (const d of nodes) {
      if (!d.cpus.length || d.freeMiB === null || !Number.isFinite(d.freeMiB) || d.freeMiB < perNode)
        throw Error(`CPU: NUMA ${d.id} RAM ${d.freeMiB ?? "?"} / ${perNode} MiB`);
    }
    // File-backed pages may already be resident on the other socket.
    args.push("--load-mode", "none");
    const local = (d: CpuDomain) => ["--physcpubind=" + d.cpus.join(","), "--membind=" + d.id];
    launch.binding = { policy: bound ? local(nodes[0]) : ["--interleave=" + nodes.map((d) => d.id).join(",")] };
    if (dual) {
      const workerArgs = [...args];
      workerArgs[workerArgs.indexOf("--port") + 1] = cpuPort(workerUrl(config.baseUrl));
      launch.workerId = "gleipnir-worker-" + crypto.randomUUID();
      workerArgs.push("--alias", launch.workerId);
      launch.binding.worker = { policy: local(nodes[1]), args: workerArgs };
    }
  }
  if (mode === "first") {
    if (!cpu.firstMask || !/^(?!0+$)[\da-f]+$/i.test(cpu.firstMask)) throw Error("CPU socket mask unavailable");
    args.push(
      "--cpu-mask",
      cpu.firstMask,
      "--cpu-strict",
      "1",
      "--cpu-mask-batch",
      cpu.firstMask,
      "--cpu-strict-batch",
      "1",
    );
  } else if (!bound && o.pin && domains.length) {
    // Round robin keeps both memory controllers busy even below the full core count.
    const ids = domains
      .flatMap((d) => d.cpus.map((id, i) => ({ id, i })))
      .sort((a, b) => a.i - b.i)
      .map((v) => v.id);
    const mask = (count: number) => {
      const selected = new Set(ids.slice(0, count));
      if (selected.size !== count || [...selected].some((id) => !Number.isInteger(id) || id < 0 || id > 1023))
        throw Error("CPU: incomplete affinity");
      return [...selected].reduce((bits, id) => bits | (1n << BigInt(id)), 0n).toString(16);
    };
    args.push(
      "--cpu-mask",
      mask(threads),
      "--cpu-strict",
      "1",
      "--cpu-mask-batch",
      mask(prefill),
      "--cpu-strict-batch",
      "1",
    );
  } else if (mode === "auto" && cpu.nodes > 1 && cpu.server.startsWith("/")) {
    args.push("--numa", "distribute");
  }
  return launch;
}
