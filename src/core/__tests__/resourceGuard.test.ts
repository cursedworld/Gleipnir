import { afterEach, describe, expect, it, vi } from "vitest";
import { launchBudget, criticalMemory, vramThreshold, vramReserve, type Resources } from "../resourceGuard";
import { useAppStore } from "../../store/appStore";
import { computeVramPlan, DEFAULT_MODEL_CONFIG, ModelManager } from "../model";
import type { HostBridge } from "../bridge";

const normal: Resources = { ramTotal: 32768, ramFree: 16000, vramTotal: 12282, vramFree: 11000 };

afterEach(() => {
  vi.restoreAllMocks();
  useAppStore.setState(useAppStore.getInitialState(), true);
});

describe("offline resource guard", () => {
  it("distinguishes startup thresholds, missing GPU telemetry and critical pressure", () => {
    expect(launchBudget(normal, {}, true)).toEqual({ blocked: "", reduce: false });
    expect(launchBudget({ ...normal, ramFree: 8400 }, {}, true).reduce).toBe(true);
    expect(launchBudget({ ...normal, vramFree: null }, {}, true).blocked).toContain("VRAM");
    expect(launchBudget({ ...normal, vramFree: null }, { minVramMiB: 0 }, true).blocked).toBe("");
    expect(launchBudget({ ...normal, vramFree: 0 }, {}, false).blocked).toBe("");
    expect(criticalMemory({ ...normal, vramFree: 255 }, true)).toBe(true);
    expect(criticalMemory({ ...normal, vramFree: 255 }, false)).toBe(false);
    expect(criticalMemory({ ...normal, ramFree: 1023 }, false)).toBe(true);
  });

  it.each([500, 768, 896, 1024])("links the guard and Strata plan at %i MiB", (reserve) => {
    const linked = { minVramMiB: null, customVramReserveMib: reserve };
    expect(vramThreshold(linked)).toBe(reserve);
    expect(computeVramPlan(65536, linked).vramReserveMib).toBe(reserve);
    expect(launchBudget({ ...normal, vramFree: reserve - 1 }, linked, true).blocked).toContain("VRAM");
    expect(launchBudget({ ...normal, vramFree: reserve }, linked, true).blocked).toBe("");
    expect(vramReserve({ ...linked, minVramMiB: 0 }, true)).toBe(reserve);
    expect(vramThreshold({ ...linked, minVramMiB: 8192 })).toBe(8192);
  });

  it("blocks launches before any profile write or process start", async () => {
    const modelStart = vi.fn();
    const fsWriteText = vi.fn();
    const bridge = {
      modelStart, fsWriteText,
      fetch: async () => { throw new Error("offline"); },
      systemResources: async () => ({ ...normal, ramFree: 512, vramFree: 100 }),
    } as unknown as HostBridge;
    const manager = new ModelManager(bridge, DEFAULT_MODEL_CONFIG);
    expect((await manager.start()).error).toContain("RAM");
    expect(modelStart).not.toHaveBeenCalled();
    expect(fsWriteText).not.toHaveBeenCalled();
  });

  it.each([[null, "2048"], [500, "500"], [768, "768"], [1024, "1024"]] as const)(
    "uses Eco while respecting reserve %s and coalescing launches", async (customVramReserveMib, expected) => {
    const writes = new Map<string, string>();
    const modelStart = vi.fn(async () => 123);
    const bridge = {
      modelStart,
      fetch: async () => { throw new Error("offline"); },
      systemResources: async () => ({ ...normal, ramFree: 9000 }),
      fsStat: async (path: string) => ({ exists: path.endsWith(".json") }),
      fsReadText: async () => ({ content: '{"args":[]}' }),
      fsWriteText: async (path: string, content: string) => { writes.set(path, content); },
      getAppDataDir: async () => "C:\\mock",
    } as unknown as HostBridge;
    const manager = new ModelManager(bridge, { ...DEFAULT_MODEL_CONFIG, ecoMode: false, customVramReserveMib });
    const [status] = await Promise.all([manager.start(), manager.start()]);
    expect(status.launchedEcoMode).toBe(true);
    expect(modelStart).toHaveBeenCalledOnce();
    const args = JSON.parse(writes.get("C:\\mock\\profiles\\qwen4-active.json")!).args;
    expect(args[args.indexOf("--vram-reserve-mib") + 1]).toBe(expected);
    expect(args[args.indexOf("--conversation-cache-mib") + 1]).toBe("128");
  });

  it("ignores external servers and single dips, then cancels a managed model on sustained pressure", async () => {
    const get = useAppStore.getState;
    const critical = { ...normal, ramFree: 512 };
    const read = vi.spyOn(get().bridge, "systemResources").mockResolvedValue(critical);
    const stopModel = vi.fn(async () => {});
    const stopAgent = vi.fn();
    const modelStatus = { ...get().modelStatus, state: "ready" as const };
    useAppStore.setState({ stopModel, stopAgent, modelStatus });
    await get().refreshResources();
    await get().refreshResources();
    expect(stopModel).not.toHaveBeenCalled();
    useAppStore.setState({ modelStatus: { ...modelStatus, launchedMaxContext: 65536 } });
    await get().refreshResources();
    read.mockResolvedValueOnce(normal);
    await get().refreshResources();
    await get().refreshResources();
    expect(stopAgent).not.toHaveBeenCalled();
    await get().refreshResources();
    expect(stopAgent).toHaveBeenCalledOnce();
    expect(stopModel).toHaveBeenCalledOnce();
    expect(get().guardAlert).toBeTruthy();
  });
});
