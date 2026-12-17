// Keep only fingerprints, even for tools that return screenshots or large files.
const MAX_PERIOD = 6;
const REPEATS = 3;

function fingerprint(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
  return `${value.length}:${hash}`;
}

export function toolKey(name: string, args: Record<string, unknown> | string): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(args, (_, value) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
        : value,
    );
  } catch {
    // Excessively nested arguments can exceed the JSON serializer's recursion limit.
    serialized = "[unserializable]";
  }
  return `${name}:${fingerprint(serialized)}`;
}

export class ToolLoopGuard {
  private history: Array<{ key: string; result: string }> = [];
  private blocked?: string;

  shouldStop(key: string): boolean {
    return this.blocked === key;
  }

  // Warn after three identical cycles. Only stop if the next action continues
  // the same cycle, giving the model a chance to try another approach.
  record(key: string, output: string, images: string[]): boolean {
    this.blocked = undefined;
    const h = this.history;
    const result = fingerprint(output) + ":" + fingerprint(images.map(fingerprint).join(","));
    h.push({ key, result });
    if (h.length > MAX_PERIOD * REPEATS) h.shift();

    for (let period = 1; period <= MAX_PERIOD && period * REPEATS <= h.length; period++) {
      const start = h.length - period * REPEATS;
      let i = start + period;
      for (; i < h.length; i++) {
        const prev = h[i - period];
        if (h[i].key !== prev.key || h[i].result !== prev.result) break;
      }
      if (i === h.length) {
        this.blocked = h[start].key;
        return true;
      }
    }
    return false;
  }
}
