import { engineProblem } from "./basaltEngine";
import { cpuReserve } from "./cpu";
export interface Resources {
  cpuPct?: number | null;
  diskReadMb?: number | null;
  diskWriteMb?: number | null;
  gpuUtil?: number | null;
  gpuTemp?: number | null;
  gpuPower?: number | null;
  gpuPowerLimit?: number | null;
  pcieGen?: number | null;
  pcieWidth?: number | null;
  gpuName?: string | null;
  computeCapability?: string | null;
  // Memory in MiB. Null means no usable GPU counter.
  ramFree: number;
  ramTotal: number;
  vramFree: number | null;
  vramTotal: number | null;
}

export interface MemoryLimits {
  scriptPath?: string;
  provider?: string;
  cpu?: import("./cpu").CpuOptions;
  minRamMiB?: number;
  // null follows the active Strata reserve. Zero disables only the GPU check.
  minVramMiB?: number | null;
  customVramReserveMib?: number | null;
  ecoMode?: boolean;
}

export const VRAM_PRESETS = [500, 768, 1024, 2048, 4096, 6144, 8192];

export function vramReserve(limits: MemoryLimits, reduced = false): number {
  const custom = limits.customVramReserveMib;
  if (custom != null && Number.isFinite(custom)) return Math.max(500, Math.floor(custom));
  if (reduced && limits.minVramMiB !== null) return 2048;
  return (limits.ecoMode ?? true) ? 1792 : 1024;
}

export function vramThreshold(limits: MemoryLimits): number {
  return limits.minVramMiB === null ? vramReserve(limits) : Math.max(0, limits.minVramMiB ?? 8192);
}

export function launchBudget(memory: Resources, limits: MemoryLimits, managed: boolean) {
  const ram = limits.provider === "cpu" ? cpuReserve(limits) : limits.provider === "basalt"
    ? Math.max(4096, limits.minRamMiB ?? 8192) + 2048
    : Math.max(2048, limits.minRamMiB ?? 8192);
  const gpu = managed && limits.provider !== "cpu" ? vramThreshold(limits) : 0;
  const missing = [];
  if (limits.provider === "basalt") {
    const problem = engineProblem(limits.scriptPath ?? "", memory.computeCapability);
    if (problem) missing.push(problem);
  }
  if (memory.ramFree < ram) missing.push(`RAM ${memory.ramFree} / ${ram} MiB`);
  if (gpu > 0 && (memory.vramFree === null || memory.vramFree < gpu)) {
    missing.push(`VRAM ${memory.vramFree ?? "?"} / ${gpu} MiB`);
  }
  const reduce = limits.provider !== "cpu" && managed && (memory.ramFree < ram + 4096 ||
    (gpu > 0 && (memory.vramFree ?? 0) < gpu + 2048));
  return { blocked: missing.join(", "), reduce };
}

export function criticalMemory(memory: Resources, checkGpu: boolean, ramFloor = 1024): boolean {
  return memory.ramFree < ramFloor ||
    (checkGpu && memory.vramFree !== null && memory.vramFree < 256);
}

export type SlotMode = "single" | "auto" | "two";

// Admission for a second request is stricter than emergency shutdown.
// Re-enable only after three healthy polls. Never change the user's reserve.
export class SlotGuard {
  private good = 0;
  private last = 0;
  private configured = false;
  private cooldown = false;
  sample(resources:Resources|null, limits:MemoryLimits, enabled:boolean, now=Date.now(), launchReserve=0){
    if(!enabled || now-this.last>11000) this.good=0;
    this.configured=enabled;
    const healthy=enabled && resources && resources.vramFree!==null &&
      resources.ramFree >= Math.max(4096,limits.minRamMiB ?? 8192)+2048 &&
      resources.vramFree >= Math.max(launchReserve,vramReserve(limits))+256;
    if(!healthy) {
      this.good=0;
      this.cooldown=enabled;
    } else {
      this.good++;
      if(this.good>=3) this.cooldown=false;
    }
    this.last=now;
  }
  slots(now=Date.now()){
    return this.configured && this.good>=3 && now-this.last<=11000 ? 2 : 1;
  }
  get constrained(){return this.cooldown;}
}
