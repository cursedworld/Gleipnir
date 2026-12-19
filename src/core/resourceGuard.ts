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
  provider?: string;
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
  const ram = limits.provider === "basalt"
    ? Math.max(4096, limits.minRamMiB ?? 8192) + 2048
    : Math.max(2048, limits.minRamMiB ?? 8192);
  const gpu = managed ? vramThreshold(limits) : 0;
  const missing = [];
  if (limits.provider === "basalt" && memory.computeCapability && memory.computeCapability !== "8.9") {
    missing.push(`Basalt-Ada requires SM 8.9 (GPU 0: ${memory.computeCapability})`);
  }
  if (memory.ramFree < ram) missing.push(`RAM ${memory.ramFree} / ${ram} MiB`);
  if (gpu > 0 && (memory.vramFree === null || memory.vramFree < gpu)) {
    missing.push(`VRAM ${memory.vramFree ?? "?"} / ${gpu} MiB`);
  }
  const reduce = managed && (memory.ramFree < ram + 4096 ||
    (gpu > 0 && (memory.vramFree ?? 0) < gpu + 2048));
  return { blocked: missing.join(", "), reduce };
}

export function criticalMemory(memory: Resources, checkGpu: boolean): boolean {
  return memory.ramFree < 1024 ||
    (checkGpu && memory.vramFree !== null && memory.vramFree < 256);
}
