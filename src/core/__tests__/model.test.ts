import { describe, expect, it } from "vitest";
import type { HostBridge } from "../bridge";
import { computeVramPlan, prepareEcoLauncher, prepareStrataLauncher } from "../model";

function makeMockBridge() {
  const files = new Map<string, string>();
  const sourceProfilePath = "D:\\test-models\\Qwen4\\Qwen4-DFlash2.json";
  const originalJson = JSON.stringify({
    cwd: "D:\\test-models\\Strata-CUDA13\\strata-control",
    host: "127.0.0.1",
    port: 8088,
    args: [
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
    user_args: ["--draft-conf", "0.35"],
  });
  files.set(sourceProfilePath, originalJson);

  const bridge = {
    getAppDataDir: async () => "C:\\AppData\\com.denis.gleipnir",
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
      files.get("C:\\AppData\\com.denis.gleipnir\\profiles\\qwen4-active.json")!,
    ) as Record<string, unknown>;
    const args = active.args as string[];
    expect(flagValue(args, "--kv")).toBe("k8v4");
    expect(flagValue(args, "--max-context")).toBe("131072");
    expect(flagValue(args, "--expert-cache")).toBe("auto");
    expect(flagValue(args, "--vram-reserve-mib")).toBe("896");
    expect(flagValue(args, "--spec")).toBe("4");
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
});
