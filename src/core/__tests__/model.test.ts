import { engineKind, engineProblem, gpuEngine, releaseName } from "../basaltEngine";
import { linux } from "../platform";
import { describe, expect, it } from "vitest";
import type { HostBridge } from "../bridge";
import { ADA_BINARY, basaltConfig } from "../basalt";
import {
  computeVramPlan,
  ModelManager,
  prepareEcoLauncher,
  prepareStrataLauncher,
} from "../model";
import {
  BASALT_RELEASE, BASALT_PACK, SWIFT_PACK, installedEngines,
  CONTEXT_PRESETS,
  formatContextPreset,
  getDefaultSettings,
  loadSettings,
  MODEL_TEMPLATES,
  qwenDraftPreset,
  taskEffort,
  syncActiveModelSettings,
} from "../settings";

const BASALT_ROOT = "C:\\Users\\Tester\\Models\\Basalt-Ada";

function makeMockBridge() {
  const files = new Map<string, string>();
  const sourceProfilePath = "D:\\test-models\\Qwen4\\Qwen4-DFlash2.json";
  const originalJson = JSON.stringify({
    cwd: "D:\\test-models\\Strata-CUDA13\\strata-control",
    host: "127.0.0.1",
    port: 8088,
    args: [
      "--expert-profile", "base.bin",
      "--expert-cache",
      "auto",
      "--vram-reserve-mib",
      "1536",
      "--kv",
      "int8",
      "--kv-grow",
      "--max-context",
      "65536",
      "--conversation-cache-mib",
      "512",
      "--spec",
      "2",
    ],
    drafting: "dflash2",
    user_args: ["--draft-conf", "0.35", "--spec", "3", "--custom", "value"],
  });
  files.set(sourceProfilePath, originalJson);

  const bridge = {
    getAppDataDir: async () => "C:\\Users\\Tester\\AppData\\Roaming\\io.github.cursedworld.gleipnir",
    fsStat: async (p: string) => ({
      exists: files.has(p),
      is_dir: false,
      is_file: files.has(p),
      size: 0,
      modified_ms: 0,
    }),
    fsReadText: async (p: string) => ({
      content: files.get(p) ?? "",
      total_lines: 1,
    }),
    fsWriteText: async (p: string, content: string) => {
      files.set(p, content);
    },
  } as unknown as HostBridge;

  return { bridge, files, sourceProfilePath, originalJson };
}

function flagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

describe("calibrated computeVramPlan & prepareStrataLauncher", () => {
  it("guarantees >= 1024 MiB free VRAM across 32K/64K/128K/256K for int8, k8v4, q4_0 and warns on 256K fp16", () => {
    for (const kvFormat of ["int8", "k8v4", "q4_0"] as const) {
      for (const ecoMode of [false, true]) {
        const plans = [32768, 65536, 131072, 262144].map((ctx) =>
          computeVramPlan(ctx, { ecoMode, kvFormat }),
        );
        // Expert cache strictly shrinks as context grows
        expect(plans[0].expertCacheSlots).toBeGreaterThan(plans[1].expertCacheSlots);
        expect(plans[1].expertCacheSlots).toBeGreaterThan(plans[2].expertCacheSlots);
        expect(plans[2].expertCacheSlots).toBeGreaterThan(plans[3].expertCacheSlots);

        for (const p of plans) {
          expect(p.startupExpertSlots).toBeGreaterThanOrEqual(p.expertCacheSlots);
          expect(p.guaranteedFreeMib).toBeGreaterThanOrEqual(1024);
          expect(p.vramOverflowWarning).toBe(false);
        }
      }
    }

    // 256K + fp16 overflows 12 GB safely and flags warning
    const overflow = computeVramPlan(262144, { ecoMode: false, kvFormat: "fp16" });
    expect(overflow.vramOverflowWarning).toBe(true);

    // Custom 896 MiB reserve must NOT be clamped up to 1024 or inflated by kvGrowthMib
    const custom896 = computeVramPlan(131072, {
      ecoMode: false,
      kvFormat: "int8",
      customVramReserveMib: 896,
    });
    expect(custom896.vramReserveMib).toBe(896);
    expect(custom896.peakVramMib).toBeGreaterThanOrEqual(11_000);
    expect(custom896.guaranteedFreeMib).toBeGreaterThanOrEqual(896);
  });

  it("supports 512K and 1M context presets cleanly without inflating vramReserveMib", () => {
    expect(CONTEXT_PRESETS).toContain(524288);
    expect(CONTEXT_PRESETS).toContain(1048576);
    expect(formatContextPreset(524288)).toBe("512K");
    expect(formatContextPreset(1048576)).toBe("1M");

    // 512K + q4_0 fits on 12 GB with exact 896 MiB reserve
    const plan512q4 = computeVramPlan(524288, {
      ecoMode: false,
      kvFormat: "q4_0",
      customVramReserveMib: 896,
    });
    expect(plan512q4.vramReserveMib).toBe(896);
    expect(plan512q4.vramOverflowWarning).toBe(false);
    expect(plan512q4.guaranteedFreeMib).toBeGreaterThanOrEqual(896);

    // 1M on 12 GB accurately flags overflow warning while keeping exact vramReserveMib
    const plan1m = computeVramPlan(1048576, {
      ecoMode: false,
      kvFormat: "q4_0",
      customVramReserveMib: 896,
    });
    expect(plan1m.vramReserveMib).toBe(896);
    expect(plan1m.vramOverflowWarning).toBe(true);
  });

  it("writes all Strata settings and calibrated flags into qwen4-active.json without touching source", async () => {
    const { bridge, files, sourceProfilePath, originalJson } = makeMockBridge();

    const eco = await prepareEcoLauncher(bridge, "D:\\test-models\\Qwen4\\Start Qwen4.cmd");
    expect(eco).not.toBeNull();
    expect(files.get(sourceProfilePath)).toBe(originalJson);

    const res = await prepareStrataLauncher(bridge, "D:\\test-models\\Qwen4\\Start Qwen4.cmd", {
      maxContext: 131072,
      ecoMode: false,
      kvFormat: "k8v4",
      customVramReserveMib: 896,
      temperature: 0.7,
      topP: 0.9,
      topK: 40,
      minP: 0.05,
      thinkingEffort: "low",
      reasoningBudgetTokens: 2048,
      specTokens: 4,
      draftConf: 0.45,
      idleUnloadS: 600,
      lazyLoad: true,
      fitMaxTokens: true,
      engineSilenceS: 240,
      undeclaredToolCalls: "call",
      apiMonitor: true,
    });
    expect(res).not.toBeNull();

    const active = JSON.parse(
      files.get("C:\\Users\\Tester\\AppData\\Roaming\\io.github.cursedworld.gleipnir\\profiles\\qwen4-active.json")!,
    ) as Record<string, unknown>;
    const args = active.args as string[];
    expect(flagValue(args, "--kv")).toBe("k8v4");
    expect(flagValue(args, "--max-context")).toBe("131072");
    expect(flagValue(args, "--expert-cache")).toBe("auto");
    expect(flagValue(args, "--vram-reserve-mib")).toBe("896");
    expect(flagValue(args, "--spec")).toBe("4");
    expect(active.user_args).toEqual(["--custom", "value", "--spec", "4", "--draft-conf", "0.45"]);
    expect(flagValue(active.user_args as string[], "--draft-conf")).toBe("0.45");
    expect(active.sampling).toEqual({ temperature: 0.7, top_p: 0.9, top_k: 40, min_p: 0.05 });
    expect(active.effort).toBe("low");
    expect(active.thinking).toBe("on");
    expect(active.reasoning_budget_tokens).toBe(2048);
    expect(active.idle_unload_s).toBe(600);
    expect(active.lazy_load).toBe(true);
    expect(active.fit_max_tokens).toBe(true);
    expect(active.engine_silence_s).toBe(240);
    expect(active.undeclared_tool_calls).toBe("call");
    expect(active.api_monitor).toBe(true);

    // Original file completely untouched
    expect(files.get(sourceProfilePath)).toBe(originalJson);
  });

  it("lets Strata select a window and confidence for the current GPU on legacy defaults", async () => {
    const { bridge, files, sourceProfilePath, originalJson } = makeMockBridge();
    const dir = await bridge.getAppDataDir();
    const legacy = { ...getDefaultSettings(dir).models[0], provider:"strata", scriptPath:"C:/Qwen4/Start.cmd", specTokens: 2, draftConf: 0.35 };
    files.set(dir + "\\settings.json", JSON.stringify({ settingsVersion: 3, models: [
      legacy, { ...legacy, id: "manual", specTokens: 8, draftConf: 0.6 },
    ] }));
    const settings = await loadSettings(bridge);
    expect(settings.model).toMatchObject({ specTokens: 0, draftConf: -1 });
    expect(settings.models[1]).toMatchObject({ specTokens: 8, draftConf: 0.6 });
    await prepareStrataLauncher(bridge, "D:\\test-models\\Qwen4\\Start Qwen4.cmd", settings.model);
    const active = JSON.parse(files.get(dir + "\\profiles\\qwen4-active.json")!);
    expect(active.user_args).toEqual(["--custom", "value"]);
    expect(flagValue(active.args, "--spec")).toBe("2");
    expect(files.get(sourceProfilePath)).toBe(originalJson);
  });

  it("uses a separate learned expert profile without reducing the user's memory reserve", async () => {
    const { bridge, files, originalJson, sourceProfilePath } = makeMockBridge();
    const settings = getDefaultSettings("C:\\AppData").model;
    const opts = qwenDraftPreset({ ...settings, maxContext: 131072, customVramReserveMib: 1024 }, true);
    const script = "D:\\test-models\\Qwen4\\Start Qwen4.cmd";
    const path = "C:\\Users\\Tester\\AppData\\Roaming\\io.github.cursedworld.gleipnir\\profiles\\qwen4-active.json";
    const launch = await prepareStrataLauncher(bridge, script, opts);
    const active = JSON.parse(files.get(path)!);
    expect(active.user_args).toEqual(["--custom", "value", "--spec", "8"]);
    expect(active.expert_profile_save).toMatch(/\\profiles\\experts-[0-9a-f]{16}\.bin$/);
    expect(flagValue(active.args, "--expert-profile")).toBe("base.bin");
    expect(launch?.plan).toMatchObject({ maxContext: 131072, vramReserveMib: 1024, kvFormat: "k8v4" });
    const standard = await prepareStrataLauncher(bridge, script, qwenDraftPreset(opts, false));
    expect(standard!.plan.kvMib).toBeGreaterThan(launch!.plan.kvMib);
    expect(JSON.parse(files.get(path)!)).not.toHaveProperty("expert_profile_save");
    expect(files.get(sourceProfilePath)).toBe(originalJson);
  });

  it("leaves an external endpoint running without passing its port to the OS", async () => {
    const calls: unknown[][] = [];
    const manager = new ModelManager({
      modelStop: async (...args: unknown[]) => { calls.push(args); return false; },
      fetch: async () => Response.json({ data: [{ id: "external" }] }),
    } as unknown as HostBridge, {
      baseUrl: "http://remote.invalid:9100/v1", scriptPath: "", scriptArgs: [],
    });
    await manager.checkNow();
    await manager.stop();
    expect(calls).toEqual([[]]);
    expect(manager.getSnapshot().state).toBe("ready");
  });

  it("stops only a tracked process and can restart it", async () => {
    let serverUp = true;
    let stops = 0;
    let starts = 0;

    const mockBridge = {
      getAppDataDir: async () => "C:\\Users\\Tester\\AppData\\Roaming\\io.github.cursedworld.gleipnir",
      fsStat: async () => ({ exists: false, is_dir: false, is_file: false, size: 0, modified_ms: 0 }),
      modelStop: async () => {
        stops++;
        serverUp = false;
        return true;
      },
      modelStart: async () => {
        starts++;
        serverUp = true;
        return 12345;
      },
      fetch: async () => {
        if (!serverUp) throw new Error("ECONNREFUSED");
        return new Response(JSON.stringify({ data: [{ id: "qwen4" }] }), { status: 200 });
      },
    } as unknown as HostBridge;

    const mgr = new ModelManager(mockBridge, {
      baseUrl: "http://127.0.0.1:8088/v1",
      scriptPath: "E:\\fake\\Start.cmd",
      scriptArgs: [],
    });

    const before = await mgr.checkNow();
    expect(before.state).toBe("ready");

    await mgr.stop();
    expect(stops).toBe(1);
    expect(mgr.getSnapshot().state).toBe("stopped");

    const afterRestart = await mgr.restart();
    expect(starts).toBe(1);
    expect(afterRestart.state).toBe("starting");
  });

  it("supports multi-model profiles and openai-compatible provider with modelIdOverride", async () => {
    const defaults = getDefaultSettings("C:\\Users\\Tester\\AppData\\Roaming\\io.github.cursedworld.gleipnir");
    const second = {
      ...defaults.models[0],
      id: "model_ollama",
      name: "Ollama Qwen",
      provider: "openai-compatible" as const,
      baseUrl: "http://127.0.0.1:11434/v1",
      scriptPath: "",
      modelIdOverride: "qwen2.5-coder:32b",
    };
    const synced = syncActiveModelSettings({
      ...defaults,
      models: [...defaults.models, second],
      activeModelId: "model_ollama",
    });
    expect(synced.model.provider).toBe("openai-compatible");
    expect(synced.model.baseUrl).toBe("http://127.0.0.1:11434/v1");
    expect(synced.model.modelIdOverride).toBe("qwen2.5-coder:32b");

    const mockBridge = {
      fetch: async () =>
        new Response(
          JSON.stringify({ data: [{ id: "llama3:8b" }, { id: "qwen2.5-coder:32b" }] }),
          { status: 200 },
        ),
    } as unknown as HostBridge;

    const mgr = new ModelManager(mockBridge, {
      provider: "openai-compatible",
      baseUrl: "http://127.0.0.1:11434/v1",
      scriptPath: "",
      scriptArgs: [],
      modelIdOverride: "qwen2.5-coder:32b",
    });
    const snap = await mgr.checkNow();
    expect(snap.state).toBe("ready");
    expect(snap.modelId).toBe("qwen2.5-coder:32b");
  });

  it("wires Strata Vision (--vision + vision block) when mmproj and strata-vision.exe exist, and strips when disabled", async () => {
    const { bridge, files } = makeMockBridge();
    const mmprojPath = "D:\\test-models\\Qwen4\\mmproj-BF16.gguf";
    const visionExePath = "D:\\test-models\\Strata-CUDA13\\strata-cuda13\\strata-vision.exe";
    files.set(mmprojPath, "stub");
    files.set(visionExePath, "stub");

    const enabledRes = await prepareStrataLauncher(bridge, "D:\\test-models\\Qwen4\\Start Qwen4.cmd", {
      maxContext: 65536,
      ecoMode: false,
      visionEnabled: true,
      visionDevice: "cpu",
      visionMaxTokens: 512,
    });
    expect(enabledRes).not.toBeNull();
    const activeOn = JSON.parse(
      files.get("C:\\Users\\Tester\\AppData\\Roaming\\io.github.cursedworld.gleipnir\\profiles\\qwen4-active.json")!,
    ) as Record<string, unknown>;
    expect(activeOn.args).toContain("--vision");
    expect(activeOn.vision).toEqual({
      exe: visionExePath,
      mmproj: mmprojPath,
      model: "D:\\test-models\\Qwen4\\prepared\\qwen4-trunk40.gguf",
      gpu: false,
      max_tokens: 512,
      threads: 4,
    });

    const disabledRes = await prepareStrataLauncher(bridge, "D:\\test-models\\Qwen4\\Start Qwen4.cmd", {
      maxContext: 65536,
      ecoMode: false,
      visionEnabled: false,
    });
    expect(disabledRes).not.toBeNull();
    const activeOff = JSON.parse(
      files.get("C:\\Users\\Tester\\AppData\\Roaming\\io.github.cursedworld.gleipnir\\profiles\\qwen4-active.json")!,
    ) as Record<string, unknown>;
    expect(activeOff.args).not.toContain("--vision");
    expect(activeOff.vision).toBeUndefined();
  });

  it("keeps ready state across transient poll failures and busy AbortError timeouts, dropping only after 4 failures", async () => {
    let mode: "ok" | "abort" | "fail" = "ok";
    const mockBridge = {
      fetch: async () => {
        if (mode === "ok") {
          return new Response(JSON.stringify({ data: [{ id: "qwen4" }] }), { status: 200 });
        }
        if (mode === "abort") {
          const err = new Error("Aborted");
          err.name = "AbortError";
          throw err;
        }
        throw new Error("ECONNREFUSED");
      },
    } as unknown as HostBridge;

    const mgr = new ModelManager(mockBridge, {
      baseUrl: "http://127.0.0.1:8088/v1",
      scriptPath: "",
      scriptArgs: [],
    });

    // Initial ready
    expect((await mgr.checkNow()).state).toBe("ready");

    // Busy AbortError timeouts must NEVER drop ready state
    mgr.setBusy(true);
    mode = "abort";
    for (let i = 0; i < 6; i++) {
      expect((await mgr.checkNow()).state).toBe("ready");
    }
    mgr.setBusy(false);

    // 3 transient non-busy failures keep ready state; 1 success resets counter
    mode = "fail";
    expect((await mgr.checkNow()).state).toBe("ready");
    expect((await mgr.checkNow()).state).toBe("ready");
    expect((await mgr.checkNow()).state).toBe("ready");

    mode = "ok";
    expect((await mgr.checkNow()).state).toBe("ready");

    // 4 consecutive failures drop to stopped
    mode = "fail";
    expect((await mgr.checkNow()).state).toBe("ready");
    expect((await mgr.checkNow()).state).toBe("ready");
    expect((await mgr.checkNow()).state).toBe("ready");
    expect((await mgr.checkNow()).state).toBe("stopped");

    // Re-ready then forceImmediate drops immediately
    mode = "ok";
    expect((await mgr.checkNow()).state).toBe("ready");
    mode = "fail";
    expect((await mgr.checkNow({ forceImmediate: true })).state).toBe("stopped");
  });
});

describe("Basalt-Ada Qwen4", () => {
  it("keeps logging opt-in and respects manual thinking choices", () => {
    expect(getDefaultSettings("C:/mock").model).toMatchObject({ writeLogs: false, basaltLogs: false });
    expect(taskEffort("auto", "привет")).toBe("off");
    expect(taskEffort("auto", "исправь ошибку")).toBe("low");
    expect(taskEffort("auto", "найди причину зависания")).toBe("high");
    expect(taskEffort("auto", "plan", true)).toBe("high");
    expect(taskEffort("off", "debug", true)).toBe("off");
    expect(taskEffort("xhigh", "hi")).toBe("xhigh");
  });

  function fixture() {
    const { bridge, files } = makeMockBridge();
    const calls: unknown[][] = [];
    const config = {
      ...MODEL_TEMPLATES.find(t => t.provider === "basalt")!.defaults,
      scriptPath: "E:/Basalt Ada/bin/basalt.exe",
      basaltModelPath: "D:/Models/Qwen4 Q5.basalt",
      minVramMiB: null, minRamMiB: 2048, customVramReserveMib: 768,
    };
    const memory = { ramFree: 20000, ramTotal: 32768, vramFree: 10100, vramTotal: 12282 };
    files.set("E:/Basalt Ada/.venv/Scripts/python.exe", "");
    files.set(config.scriptPath, "");
    files.set(config.basaltModelPath, "");
    Object.assign(bridge, {
      fetch: async () => { throw new Error("offline"); },
      systemResources: async () => memory,
      modelStart: async (...args: unknown[]) => { calls.push(args); return 42; },
    });
    return { bridge, config, memory, calls, files };
  }

  it.each(["single", "auto", "two"] as const)("writes Basalt v2 slot settings for %s", async slotMode => {
    for (const name of [ADA_BINARY, "basalt.exe"]) {
      const { bridge, config, calls, files, memory } = fixture();
      const scriptPath = "E:/" + BASALT_RELEASE + "/bin/" + name;
      files.set(scriptPath, "");
      memory.vramFree = 11500;
      memory.ramFree = 24000;
      const result = await new ModelManager(bridge, {
        ...config, scriptPath, slotMode, ecoMode:false, maxContext:131072, basaltLogs:true
      }).start();
      expect(result.state).toBe("starting");
      expect(calls).toHaveLength(1);
      const path = (calls[0][1] as string[])[2];
      const plan = JSON.parse(files.get(path)!);
      expect(plan.server).not.toHaveProperty("max-running");
      expect(plan.models[0]["max-running"]).toBe(slotMode === "single" ? undefined : 2);
      expect(result.serverSlots).toBe(slotMode === "single" ? 1 : 2);
      expect(plan.models[0]["vram-reserve-mib"]).toBe(768);
    }
  });

  it("ignores stale server status when switching engines while polling", async () => {
    let resolve!: (res: Response) => void;
    const pending = new Promise<Response>(done => { resolve = done; });
    const manager = new ModelManager({
      fetch: async (url: string) => url.includes("8088") ? pending : Response.json({ data: [{ id: "ada" }] }),
    } as unknown as HostBridge);
    const old = manager.checkNow();
    manager.updateConfig({ provider: "basalt", baseUrl: "http://127.0.0.1:8090/v1" });
    expect((await manager.checkNow()).modelId).toBe("ada");
    resolve(Response.json({ data: [{ id: "strata" }] }));
    await old;
    expect(manager.getSnapshot().modelId).toBe("ada");
  });

  it("persists compact mode per profile and resets it when switching to a legacy profile", async () => {
    const { bridge, files } = makeMockBridge();
    const dir = await bridge.getAppDataDir();
    const saved = getDefaultSettings(dir);
    saved.models.push({ ...saved.models[0], id: "tiny", smallModel: true });
    saved.activeModelId = "tiny";
    files.set(dir + "\\settings.json", JSON.stringify(saved));
    const loaded = await loadSettings(bridge);
    expect(loaded.model.smallModel).toBe(true);
    expect(syncActiveModelSettings({ ...loaded, activeModelId: "model_default" }).model.smallModel).toBe(false);
  });

  it.each(["original", "draft"] as const)("discovers %s Q5 once and keeps Strata without starting either", async status => {
    const { bridge, files } = makeMockBridge();
    const dir = await bridge.getAppDataDir();
    const prev = getDefaultSettings(dir);
    prev.settingsVersion = 4;
    prev.models.push({ ...prev.models[0], id: "q5", maxContext: 131072 });
    prev.activeModelId = "q5";
    prev.models[0].scriptPath = prev.models[0].scriptPath.replace("UD-Q5_K_XL", "GSQ-RCO-IQ3_XXS");
    files.set(dir + "\\settings.json", JSON.stringify(prev));
    const base = BASALT_ROOT + "\\" + BASALT_RELEASE;
    const pack = BASALT_ROOT + "\\models\\" + BASALT_PACK;
    for (const file of [base + "\\bin\\basalt.exe", base + "\\.gleipnir-installed", base + "\\.venv\\Scripts\\python.exe"]) files.set(file, "");
    const stat = bridge.fsStat;
    bridge.fsStat = async p => p === pack ? { ...await stat(p), size: 45166188244, is_file: true, exists: true } : stat(p);
    if (status === "draft") bridge.basaltDraftStatus = async path => path === pack ? "draft" : "other";
    const settings = await loadSettings(bridge);
    if (linux) {
      expect(settings.models.map(m=>m.id)).toEqual(["model_default","q5"]);
      expect(settings.model.provider).toBe("cpu");
      return;
    }
    expect(settings.models.map(m => m.id)).toEqual(["q5", "basalt_qwen4_q5"]);
    expect(settings.model).toMatchObject({ provider: "basalt", maxContext: 131072, autoStart: false, basaltModelPath: pack });
    expect((await loadSettings(bridge)).models).toHaveLength(2);
  });

  it.each(["draft", "pending"] as const)("migrates Swift %s without switching the existing Q5", async status => {
    const { bridge, files } = makeMockBridge();
    const dir = await bridge.getAppDataDir();
    const base = BASALT_ROOT + "\\" + BASALT_RELEASE;
    const pack = BASALT_ROOT + "\\models\\" + BASALT_PACK;
    const swift = BASALT_ROOT + "\\models\\" + SWIFT_PACK;
    const exe = base + "\\bin\\basalt.exe";
    for (const path of [exe, base + "\\.gleipnir-installed", base + "\\.venv\\Scripts\\python.exe"]) files.set(path, "");
    const saved = getDefaultSettings(dir);
    const original = {
      ...MODEL_TEMPLATES.find(t => t.provider === "basalt")!.defaults,
      id: "mine", name: "My Q5", scriptPath: exe, basaltModelPath: pack, maxContext: 131072,
      customVramReserveMib: 1024, fastRouting: true,
    };
    saved.settingsVersion = 5;
    saved.models.push(original);
    saved.activeModelId = original.id;
    files.set(dir + "\\settings.json", JSON.stringify(saved));
    bridge.basaltDraftStatus = async path => path === swift ? status : "draft";
    const upgraded = await loadSettings(bridge);
    expect(upgraded.activeModelId).toBe(original.id);
    expect(upgraded.model).toMatchObject({ basaltModelPath: pack, autoStart: false });
    expect(upgraded.models.filter(m => m.basaltModelPath === pack)).toHaveLength(1);
    const added = upgraded.models.filter(m => m.basaltModelPath === swift);
    expect(added).toHaveLength(!linux && status === "draft" ? 1 : 0);
    if (!linux && status === "draft") {
      expect(added[0]).toMatchObject({
        id: "basalt_swift_q5", name: "Swift Heretic Q5 · Basalt-Ada", scriptPath: exe,
        specTokens: 8, customVramReserveMib: 1024, maxContext: 131072, fastRouting: true,
      });
    }
    expect((await loadSettings(bridge)).models).toHaveLength(upgraded.models.length);
  });

  it("blocks an interrupted draft upgrade before spawning Basalt", async () => {
    const { bridge, config, calls } = fixture();
    bridge.basaltDraftStatus = async () => "pending";
    expect((await new ModelManager(bridge, config).start()).error).toContain("Restore Q5");
    expect(calls).toEqual([]);
  });

  it("does not silently enable engine logging when the bundled runtime is missing", async () => {
    const { bridge, config, calls, files } = fixture();
    files.delete("E:/Basalt Ada/.venv/Scripts/python.exe");
    const result = await new ModelManager(bridge, config).start();
    expect(result.state).toBe("error");
    expect(calls).toEqual([]);
  });

  it.each([true, false])("controls Gleipnir output independently from engine logging (%s)", async writeLogs => {
    const { bridge, config, calls } = fixture();
    await new ModelManager(bridge, { ...config, writeLogs, basaltLogs: !writeLogs }).start();
    expect(calls[0][2]).toBe(writeLogs);
    expect(calls[0][0]).toBe(writeLogs ? "E:/Basalt Ada/.venv/Scripts/python.exe" : config.scriptPath);
  });

  it("allows logging through the standard launcher only when enabled", async () => {
    const { bridge, config, calls } = fixture();
    await new ModelManager(bridge, { ...config, writeLogs: true, basaltLogs: true }).start();
    expect(calls).toEqual([[config.scriptPath, ["serve", "--config", expect.any(String)], true]]);
  });

  it("passes a validated v2 config as one argument, using RAM for long KV only with headroom", async () => {
    const { bridge, config, calls, files, memory } = fixture();
    const path = "C:\\Users\\Tester\\AppData\\Roaming\\io.github.cursedworld.gleipnir\\profiles\\basalt-active.json";
    const manager = new ModelManager(bridge, config);
    expect((await manager.start()).state).toBe("starting");
    expect(calls).toEqual([["E:/Basalt Ada/.venv/Scripts/python.exe",
      ["-I", "-B", "-X", "utf8", "-c", expect.stringContaining('cfg["log"] = None'), config.scriptPath, path], false]]);
    expect(JSON.parse(files.get(path)!)).toMatchObject({
      version: 2, server: { host: "127.0.0.1", port: 8090 },
      models: [{
        model: config.basaltModelPath, spec: 8, drafter: "dflash2", "suffix-draft": 3,
        kv: "k8v4", "kv-resident": 32768, "ram-reserve-mib": 4096, "vram-reserve-mib": 768,
      }],
    });
    memory.ramFree = 8200;
    expect((await new ModelManager(bridge, { ...config, specTokens: 0 }).start()).state).toBe("starting");
    const model = JSON.parse(files.get(path)!).models[0];
    expect(model).not.toHaveProperty("kv-resident");
    expect(model).toMatchObject({ spec: 0, "suffix-draft": 0 });
  });

  it("scales the verification ceiling under pressure, leaves risky flags off and respects explicit Turbo", async () => {
    const { bridge, config, memory } = fixture();
    const run = async (fastRouting = false) =>
      (await new ModelManager(bridge, { ...config, fastRouting }).start()).basaltPlan;
    const spacious = await run();
    expect(spacious).toMatchObject({ spec: 8, "kv-resident": 32768, "adapt-every": 1, "conversation-cache-mib": 256 });
    expect(spacious).not.toHaveProperty("route-tail-skip");
    expect(spacious).not.toHaveProperty("release-vram-commit");
    memory.vramFree = 7600;
    expect(await run(true)).toMatchObject({ spec: 6, "kv-resident": 20480, "route-tail-skip": true });
    memory.ramFree = 8500;
    const eco = await run();
    expect(eco).toMatchObject({ spec: 4, "vram-reserve-mib": 768 });
    expect(eco).not.toHaveProperty("kv-resident");
    expect(eco).not.toHaveProperty("conversation-cache-mib");
    Object.assign(memory, { computeCapability: "8.6" });
    expect((await new ModelManager(bridge, config).start()).error).toContain("SM 8.9");
  });

  it.each([true, false])("switches an Ada profile to an installed SM86 engine without changing the pack (Linux %s)", async unix => {
    const { bridge, config, memory, files, calls } = fixture();
    const root = unix ? "/home/user/Models/Basalt-Ada" : "D:/Basalt-Ada";
    const dir = root + "/" + releaseName("ampere", unix);
    const exe = dir + "/bin/" + (unix ? "basalt" : "basalt.exe");
    const py = dir + (unix ? "/.venv/bin/python" : "/.venv/Scripts/python.exe");
    const saved = root + "/" + releaseName("ada", unix) + "/bin/" + (unix ? "basalt" : ADA_BINARY);
    const pack = unix ? "/data/models/Qwen4.basalt" : config.basaltModelPath;
    for (const path of [exe, py, saved, pack]) files.set(path, "");
    Object.assign(memory, { computeCapability: "8.6" });
    const options = { ...config, scriptPath: saved, basaltModelPath: pack, slotMode: "two" as const };
    expect((await new ModelManager(bridge, options).start()).state).toBe("error");
    expect(calls).toHaveLength(0);
    files.set(dir + "/.gleipnir-installed", "");
    const status = await new ModelManager(bridge, options).start();
    expect(status.state).toBe("starting");
    expect(status.basaltExecutable).toBe(exe);
    expect(status.basaltPlan).toMatchObject({ model: pack, drafter: "dflash2", "max-running": 2 });
    expect(status.basaltPlan?.["expert-profile-save"]).toContain("basalt-ampere-");
    expect(status.basaltPlan).not.toHaveProperty("adapt-swaps");
    expect(calls[0][0]).toBe(py);
    expect(calls[0][1]).toContain(exe);
    expect(options.scriptPath).toBe(saved);
  });

  it("uses an installed Ada release for an Ampere profile on GPU 0 SM89", async () => {
    const { bridge, config, memory, files, calls } = fixture();
    const dir = "D:\\Models\\Basalt-Ada\\" + BASALT_RELEASE;
    const exe = dir + "\\bin\\basalt.exe";
    for (const file of [exe, dir + "\\.gleipnir-installed", dir + "\\.venv\\Scripts\\python.exe"])
      files.set(file, "");
    const saved = "D:\\Models\\Basalt-Ada\\" + releaseName("ampere",false) + "\\bin\\basalt.exe";
    Object.assign(memory, { computeCapability: "8.9" });
    const status = await new ModelManager(bridge, {...config, scriptPath:saved, basaltLogs:true}).start();
    expect(status.basaltExecutable).toBe(exe);
    expect(calls[0][0]).toBe(exe);
  });

  it("protects Ampere launches with the same VRAM guard, including when engine logs are enabled", async () => {
    const { bridge, config, memory, files, calls } = fixture();
    const exe = "E:/" + releaseName("ampere", false) + "/bin/basalt.exe";
    files.set(exe, "");
    Object.assign(memory, { computeCapability:"8.6", vramFree: 256 });
    const options = {...config, scriptPath:exe, basaltLogs:true};
    expect((await new ModelManager(bridge, options).start()).error).toContain("VRAM");
    expect(calls).toHaveLength(0);
    memory.vramFree=9200;
    expect((await new ModelManager(bridge, options).start()).state).toBe("starting");
    expect(calls[0]).toEqual([exe, ["serve", "--config", expect.any(String)], false]);
  });

  it("keeps tuned Ada on SM89 and does not treat SM80 as SM86", async () => {
    const { bridge, config, memory, files, calls } = fixture();
    const dir = BASALT_ROOT + "\\" + BASALT_RELEASE;
    const exe = dir + "\\bin\\" + ADA_BINARY;
    files.set(exe,"");
    Object.assign(memory, { computeCapability: "8.9" });
    const status = await new ModelManager(bridge,{...config, scriptPath:exe, basaltLogs:true}).start();
    expect(status.basaltExecutable).toBe(exe);
    expect(calls[0][0]).toBe(exe);
    const sm86 = "D:\\" + releaseName("ampere",false) + "\\bin\\basalt.exe";
    expect(engineKind(sm86)).toBe("ampere");
    expect(engineProblem(sm86, "8.0")).toContain("SM80");
    expect(engineProblem(sm86, "8.9")).toContain("Install Basalt-Ada");
    expect(engineProblem("/srv/basalt-ampere-sm80/bin/basalt","8.0")).toBe("");
    expect(engineProblem(sm86,null)).toContain("nvidia-smi");
    expect(gpuEngine("12.0")).toBeUndefined();
    expect(engineProblem(exe,"12.0")).toContain("CPU");
  });

  it("keeps official and previous engines available alongside the tuned Ada build", async () => {
    const {bridge,files,calls} = fixture();
    for (const release of [BASALT_RELEASE,"basalt-v0.9.0-ada.1-windows-x64"]) {
      const root = BASALT_ROOT + "\\" + release;
      for (const part of [".gleipnir-installed","bin\\basalt.exe",".venv\\Scripts\\python.exe"])
        files.set(root + "\\" + part, "");
    }
    const tuned = BASALT_ROOT + "\\" + BASALT_RELEASE + "\\bin\\" + ADA_BINARY;
    files.set(tuned,"");
    const engines = await installedEngines(bridge,BASALT_ROOT);
    expect(engines.map(e => e.exe)).toEqual([expect.stringContaining(BASALT_RELEASE),tuned,expect.stringContaining("0.9.0")]);
    expect(calls).toEqual([]);
  });

  it("selects CUDA 0.26 for speed without rewriting the 0.14 profile or bypassing the guard", async () => {
    const {bridge, config, memory, files, calls} = fixture();
    const dir = "D:/Basalt-Ada/" + BASALT_RELEASE;
    const saved = dir + "/bin/basalt-gleipnir-sm89-014.exe";
    const latest = dir + "/bin/" + ADA_BINARY;
    for (const path of [dir+"/bin/basalt.exe", dir+"/.gleipnir-installed", dir+"/.venv/Scripts/python.exe",saved,latest])
      files.set(path, "");
    Object.assign(memory,{computeCapability:"8.9"});
    Object.assign(bridge,{cpuInfo:async()=>({cores:6,logical:12,sockets:1})});
    const m = {...config,scriptPath:saved,speedProfile:true,slotMode:"two" as const,fastRouting:true,ecoMode:false};
    const snap = await new ModelManager(bridge,m).start();
    expect(snap.basaltExecutable).toBe(latest);
    expect(snap.basaltPlan?.["pool-workers"]).toBe(5);
    expect(snap.serverSlots).toBe(1);
    expect(snap.basaltPlan).not.toHaveProperty("route-tail-skip");
    expect(m.scriptPath).toBe(saved);
    expect((await new ModelManager(bridge,{...m,speedProfile:false}).start()).basaltExecutable).toBe(saved);
    memory.vramFree=300;
    expect((await new ModelManager(bridge,m).start()).error).toContain("VRAM");
    expect(calls).toHaveLength(2);
  });

  it("keeps the previous Linux CUDA directory usable and detects the new one beside it", async () => {
    const {bridge,config,memory,files}=fixture();
    const root="/home/guest/Models/Basalt-Ada/";
    const old=root+"basalt-v0.10.0-gleipnir-sm89-linux-x64/bin/basalt";
    const dir=root+releaseName("ada",true);
    const pack="/data/q5.basalt";
    const m={...config,scriptPath:old,basaltModelPath:pack,speedProfile:true,basaltLogs:true};
    Object.assign(memory,{computeCapability:"8.9"});
    for (const p of [pack,old,dir+"/.venv/bin/python",dir+"/bin/basalt"]) files.set(p,"");
    expect((await new ModelManager(bridge,m).start()).basaltExecutable).toBe(old);
    files.set(dir+"/.gleipnir-installed","");
    expect((await new ModelManager(bridge,m).start()).basaltExecutable).toBe(dir+"/bin/basalt");
  });

  it("budgets elastic KV for an i5 and switches to streaming before consuming the expert budget", () => {
    const {config,memory}=fixture();
    const hardware = {...memory,computeCapability:"8.9",vramFree:10401,ramFree:15050};
    const m = {...config,scriptPath:"E:/bin/"+ADA_BINARY,speedProfile:true,slotMode:"auto" as const,
      maxContext:262144,kvFormat:"k8v4" as const,customVramReserveMib:500,ecoMode:false,fastRouting:true};
    const cpu = {cores:6,logical:12,sockets:1};
    const plan = basaltConfig(m,hardware,"profile",false,cpu).models[0];
    expect(plan).toMatchObject({"max-context":262144,kv:"k8v4","adapt-swaps":24,
      "vram-reserve-mib":500,"ram-reserve-mib":4096,"pool-workers":5,"ple-row-cache":2097152});
    expect(plan).not.toHaveProperty("kv-resident");
    expect(plan).not.toHaveProperty("route-tail-skip");
    const busy = basaltConfig(m,{...hardware,vramFree:8900,pcieWidth:8},"profile",false).models[0];
    expect(busy).toMatchObject({"kv-resident":32768,"adapt-swaps":12,"max-context":262144});
    expect(busy).not.toHaveProperty("pool-workers");
    const eco = basaltConfig({...m,specTokens:0},hardware,"profile",true,cpu).models[0];
    expect(eco).toMatchObject({spec:0,"suffix-draft":0,"adapt-swaps":8});
    expect(eco).not.toHaveProperty("pool-workers");
    expect(eco).not.toHaveProperty("ple-inflight");
  });

  it("limits expert transfers independently from the KV reserve and keeps speculation off when requested", () => {
    const {config,memory} = fixture();
    const run = (free: number, specTokens = 8) => basaltConfig({...config,scriptPath:"E:/bin/"+ADA_BINARY,specTokens},
      {...memory,vramFree:free},"profile",false).models[0];
    expect(run(10100)).toMatchObject({"adapt-swaps":32,spec:8,"vram-reserve-mib":768});
    expect(run(7600)).toMatchObject({"adapt-swaps":16,spec:6});
    expect(run(4900,0)).toMatchObject({"adapt-swaps":8,spec:0,"suffix-draft":0});
    expect(run(4900,2).spec).toBe(2);
    expect(() => run(10100,NaN)).toThrow("spec");
    expect(basaltConfig(config,memory,"profile",false).models[0]).not.toHaveProperty("adapt-swaps");
  });

  it("refuses unsafe or incompatible launches before spawning anything", async () => {
    const { bridge, config, calls, memory } = fixture();
    for (const patch of [
      { baseUrl: "http://0.0.0.0:8090/v1" }, { basaltModelPath: "D:/raw.gguf" },
      { basaltModelPath: "D:/missing.basalt" }, { scriptPath: "E:/run.cmd" },
    ]) {
      expect((await new ModelManager(bridge, { ...config, ...patch }).start()).state).toBe("error");
    }
    memory.vramFree = 640;
    expect((await new ModelManager(bridge, config).start()).error).toContain("VRAM");
    memory.vramFree = 9000;
    memory.ramFree = 5400;
    expect((await new ModelManager(bridge, config).start()).error).toContain("RAM");
    expect(calls).toEqual([]);
  });
});

it("shares stop requests and cancels a launch waiting for memory stats",async()=>{
  let release!:()=>void;
  let signal!:()=>void;
  const entered=new Promise<void>(resolve=>{signal=resolve});
  const wait=new Promise<void>(resolve=>{release=resolve});
  let starts=0,stops=0;
  const manager=new ModelManager({
    fetch:async()=>new Response("",{status:503}),
    systemResources:async()=>{signal();await wait;return null;},
    modelStart:async()=>{starts++;return 123;},
    modelStop:async()=>{stops++;return true;}
  } as unknown as HostBridge,{provider:"openai-compatible",baseUrl:"http://invalid",scriptPath:"mock",scriptArgs:[]});
  const start=manager.start();
  await entered;
  const first=manager.stop();
  expect(manager.stop()).toBe(first);
  release();
  await Promise.all([first,start]);
  expect([starts,stops]).toEqual([0,1]);
});

it("notifies subscribers after endpoint reset even when the new unmanaged server reports the same modelId",async()=>{
  const manager=new ModelManager({
    fetch:async()=>Response.json({data:[{id:"same-model"}]}),
  } as unknown as HostBridge,{provider:"openai-compatible",baseUrl:"http://127.0.0.1:8080/v1",scriptPath:"",scriptArgs:[]});
  await manager.checkNow({forceImmediate:true});
  expect(manager.getSnapshot().state).toBe("ready");
  const seen:string[]=[];
  const off=manager.subscribe(s=>seen.push(s.state));
  manager.updateConfig({baseUrl:"http://localhost:8080/v1"});
  manager.resetForEndpointChange();
  await manager.checkNow({forceImmediate:true});
  off();
  expect(seen).toEqual(["ready","stopped","ready"]);
});
