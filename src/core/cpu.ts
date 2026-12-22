import type { ModelConfig } from "./model";
import type { Resources } from "./resourceGuard";

export interface CpuInfo {
  cores:number; logical:number; sockets:number; nodes:number; avx2:boolean;
  firstMask:string|null; firstCores:number; server:string;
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
  const cores = options?.numa==="first" ? cpu.firstCores : cpu.cores;
  const auto = Math.max(1, cores - (cores >= 10 ? 2 : 1));
  const threads = options?.threads || auto;
  if (!Number.isSafeInteger(threads) || threads < 1 || threads > (options?.numa==="first"?Math.min(cpu.logical,cpu.firstCores):cpu.logical))
    throw Error("Invalid CPU thread count");
  return threads;
}

export function cpuLaunch(config:ModelConfig, cpu:CpuInfo, memory:Resources, size:number) {
  const model=config.scriptPath.trim();
  if(!/^(?:[a-z]:[\\/]|\/).+\.gguf$/i.test(model) || !Number.isSafeInteger(size) || size<24)
    throw Error("Select a local GGUF file");
  if(/-\d{5}-of-\d{5}\.gguf$/i.test(model)) throw Error("CPU: merge split GGUF files first");
  const port=/^http:\/\/127\.0\.0\.1:(\d{1,5})\/v1\/?$/.exec(config.baseUrl)?.[1];
  if (!port || Number(port)<1024 || Number(port)>65535)
    throw Error("CPU: http://127.0.0.1:<port>/v1");
  const context=config.maxContext??8192;
  if (!Number.isSafeInteger(context) || context<1024 || context>1048576) throw Error("Invalid context");
  // Estimate weights + compute buffers + KV. Runtime guard remains active for architecture-specific peaks.
  const required=cpuBudget(config,size);
  if(memory.ramFree<required) throw Error(`Memory guard — CPU: RAM ${memory.ramFree} / ${required} MiB`);
  const threads=String(cpuThreads(cpu,config.cpu));
  const args=["--model",model,"--host","127.0.0.1","--port",port,"--n-gpu-layers","0",
    "--parallel","1","--ctx-size",String(context),"--threads",threads,"--threads-batch",threads,
    "--jinja","--no-webui","--no-warmup"];
  const mode=config.cpu?.numa??"auto";
  if(mode==="first"){
    if(!cpu.firstMask || !/^[\da-f]+$/i.test(cpu.firstMask)) throw Error("CPU socket mask unavailable");
    args.push("--cpu-mask",cpu.firstMask,"--cpu-strict","1","--cpu-mask-batch",cpu.firstMask,"--cpu-strict-batch","1");
  } else if(mode==="auto" && cpu.nodes>1 && cpu.server.startsWith("/")) {
    args.push("--numa","distribute");
  }
  return {scriptPath:cpu.server,args};
}
