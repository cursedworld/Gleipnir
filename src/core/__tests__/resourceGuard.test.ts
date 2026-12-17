import { afterEach, describe, expect, it, vi } from "vitest";
import { launchBudget, criticalMemory, type Resources } from "../resourceGuard";
import { useAppStore } from "../../store/appStore";
import { DEFAULT_MODEL_CONFIG, ModelManager } from "../model";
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

  it("uses the reduced profile and coalesces concurrent launch requests", async () => {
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
    const manager = new ModelManager(bridge, { ...DEFAULT_MODEL_CONFIG, ecoMode: false });
    const [status] = await Promise.all([manager.start(), manager.start()]);
    expect(status.launchedEcoMode).toBe(true);
    expect(modelStart).toHaveBeenCalledOnce();
    const args = JSON.parse(writes.get("C:\\mock\\profiles\\qwen4-active.json")!).args;
    expect(args[args.indexOf("--vram-reserve-mib") + 1]).toBe("2048");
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
