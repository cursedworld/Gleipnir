import type { ModelConfig } from "./model";
import type { Resources } from "./resourceGuard";

export interface CpuInfo {
  arch?:string; cores:number; logical:number; sockets:number; nodes:number; avx2:boolean;
  firstMask:string|null; firstCores:number; server:string;
}
export function cpuLabel(cpu:Pick<CpuInfo,"arch"|"avx2">){
  switch(cpu.arch){
    case "aarch64": case "arm64": return "ARM64";
    case "riscv64": return "RISC-V 64";
    case "x64": case "amd64": case "x86_64": return cpu.avx2?"AMD64 · AVX2":"AMD64";
    default: return cpu.arch || (cpu.avx2?"AVX2":"CPU");
  }
}

export interface CpuOptions {
  threads:number;
  reserveMiB?:number;
  numa:"auto"|"first"|"off";
}

export function cpuReserve(config:Pick<ModelConfig,"cpu">) {
  const reserve=config.cpu?.reserveMiB;
  return Number.isSafeInteger(reserve) ? Math.max(2048,reserve!) : 2048;
}

export function cpuBudget(config:Pick<ModelConfig,"cpu"|"maxContext">,size:number) {
  return Math.ceil(size/1048576)+1024+Math.ceil((config.maxContext??8192)/4)+cpuReserve(config);
}

export function cpuThreads(cpu:CpuInfo, options?:CpuOptions) {
  const cores = Math.min(cpu.logical, options?.numa==="first" ? cpu.firstCores : cpu.cores);
  const auto = Math.max(1, cores - (cores >= 10 ? 2 : 1));
  const threads = options?.threads === 0 ? auto : options?.threads ?? auto;
  if (!Number.isSafeInteger(threads) || threads < 1 || threads > (options?.numa==="first"?Math.min(cpu.logical,cpu.firstCores):cpu.logical))
    throw Error("Invalid CPU thread count");
  return threads;
}

export function cpuPort(url:string) {
  const port=/^http:\/\/127\.0\.0\.1:(\d{1,5})\/v1\/?$/.exec(url)?.[1];
  if (!port || Number(port)<1024 || Number(port)>65535)
    throw Error("CPU: http://127.0.0.1:<port>/v1");
  return String(Number(port));
}

export function cpuLaunch(config:ModelConfig, cpu:CpuInfo, memory:Resources, size:number) {
  const model=config.scriptPath.trim();
  if(!/^(?:[a-z]:[\\/]|\/).+\.gguf$/i.test(model) || !Number.isSafeInteger(size) || size<24)
    throw Error("Select a local GGUF file");
  if(/-\d{5}-of-\d{5}\.gguf$/i.test(model)) throw Error("CPU: merge split GGUF files first");
  const port = cpuPort(config.baseUrl);
  const context=config.maxContext??8192;
  if (!Number.isSafeInteger(context) || context<1024 || context>1048576) throw Error("Invalid context");
  // Estimate weights + compute buffers + KV. Runtime guard remains active for architecture-specific peaks.
  const required=cpuBudget(config,size);
  if(!Number.isFinite(memory.ramFree) || memory.ramFree<required) throw Error(`Memory guard — CPU: RAM ${memory.ramFree} / ${required} MiB`);
  const threads=String(cpuThreads(cpu,config.cpu));
  const args=["--model",model,"--host","127.0.0.1","--port",port,"--n-gpu-layers","0",
    "--parallel","1","--ctx-size",String(context),"--threads",threads,"--threads-batch",threads,
    "--jinja","--no-webui","--no-warmup"];
  const mode=config.cpu?.numa??"auto";
  if(mode==="first"){
    if(!cpu.firstMask || !/^(?!0+$)[\da-f]+$/i.test(cpu.firstMask)) throw Error("CPU socket mask unavailable");
    args.push("--cpu-mask",cpu.firstMask,"--cpu-strict","1","--cpu-mask-batch",cpu.firstMask,"--cpu-strict-batch","1");
  } else if(mode==="auto" && cpu.nodes>1 && cpu.server.startsWith("/")) {
    args.push("--numa","distribute");
  }
  return {scriptPath:cpu.server,args};
}
