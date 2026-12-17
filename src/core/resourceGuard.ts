export interface Resources {
  // All values are in MiB. Null means no usable GPU counter.
  ramFree: number;
  ramTotal: number;
  vramFree: number | null;
  vramTotal: number | null;
}

export interface MemoryLimits {
  minRamMiB?: number;
  minVramMiB?: number;
}

export function launchBudget(memory: Resources, limits: MemoryLimits, strata: boolean) {
  const ram = Math.max(2048, limits.minRamMiB ?? 8192);
  const gpu = strata ? Math.max(0, limits.minVramMiB ?? 8192) : 0;
  const missing = [];
  if (memory.ramFree < ram) missing.push(`RAM ${memory.ramFree} / ${ram} MiB`);
  if (gpu > 0 && (memory.vramFree === null || memory.vramFree < gpu)) {
    missing.push(`VRAM ${memory.vramFree ?? "?"} / ${gpu} MiB`);
  }
  const reduce = strata && (memory.ramFree < ram + 4096 ||
    (gpu > 0 && (memory.vramFree ?? 0) < gpu + 2048));
  return { blocked: missing.join(", "), reduce };
}

export function criticalMemory(memory: Resources, checkGpu: boolean): boolean {
  return memory.ramFree < 1024 ||
    (checkGpu && memory.vramFree !== null && memory.vramFree < 256);
}
