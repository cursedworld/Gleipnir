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
    ],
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

describe("computeVramPlan & prepareStrataLauncher", () => {
  it("scales expert-cache slots down and vram-reserve up proportionally as context grows", () => {
    const p32 = computeVramPlan(32768, { ecoMode: false });
    const p64 = computeVramPlan(65536, { ecoMode: false });
    const p128 = computeVramPlan(131072, { ecoMode: false });
    const p256 = computeVramPlan(262144, { ecoMode: false });

    expect(p32.expertCacheSlots).toBeGreaterThan(p64.expertCacheSlots);
    expect(p64.expertCacheSlots).toBeGreaterThan(p128.expertCacheSlots);
    expect(p128.expertCacheSlots).toBeGreaterThan(p256.expertCacheSlots);
    expect(p256.expertCacheSlots).toBeGreaterThanOrEqual(1024);

    expect(p32.osHeadroomMib).toBeGreaterThanOrEqual(1280);
    expect(p256.vramReserveMib).toBeGreaterThan(p128.vramReserveMib);
    expect(p128.vramReserveMib).toBeGreaterThan(p64.vramReserveMib);
    expect(p64.vramReserveMib).toBeGreaterThan(p32.vramReserveMib);

    const p64Eco = computeVramPlan(65536, { ecoMode: true });
    expect(p64Eco.osHeadroomMib).toBeGreaterThanOrEqual(1792);
    expect(p64Eco.expertCacheSlots).toBeLessThan(p64.expertCacheSlots);
    expect(p64Eco.vramReserveMib).toBeGreaterThan(p64.vramReserveMib);
  });

  it("writes proportional --expert-cache and --vram-reserve-mib into qwen4-active.json without touching source", async () => {
    const { bridge, files, sourceProfilePath, originalJson } = makeMockBridge();

    const eco = await prepareEcoLauncher(bridge, "D:\\test-models\\Qwen4\\Start Qwen4.cmd");
    expect(eco).not.toBeNull();
    expect(files.get(sourceProfilePath)).toBe(originalJson);

    const ecoJson = JSON.parse(
      files.get("C:\\AppData\\com.denis.gleipnir\\profiles\\qwen4-active.json")!,
    ) as { args: string[] };
    const plan32Eco = computeVramPlan(32768, { ecoMode: true });
    expect(flagValue(ecoJson.args, "--max-context")).toBe("32768");
    expect(flagValue(ecoJson.args, "--expert-cache")).toBe(String(plan32Eco.expertCacheSlots));
    expect(flagValue(ecoJson.args, "--vram-reserve-mib")).toBe(String(plan32Eco.vramReserveMib));
    expect(flagValue(ecoJson.args, "--conversation-cache-mib")).toBe("128");

    const res256 = await prepareStrataLauncher(
      bridge,
      "D:\\test-models\\Qwen4\\Start Qwen4.cmd",
      { maxContext: 262144, ecoMode: false },
    );
    expect(res256).not.toBeNull();
    const active256 = JSON.parse(
      files.get("C:\\AppData\\com.denis.gleipnir\\profiles\\qwen4-active.json")!,
    ) as { args: string[] };
    expect(flagValue(active256.args, "--max-context")).toBe("262144");
    expect(flagValue(active256.args, "--expert-cache")).toBe(
      String(res256!.plan.expertCacheSlots),
    );
    expect(flagValue(active256.args, "--vram-reserve-mib")).toBe(
      String(res256!.plan.vramReserveMib),
    );
    expect(Number(flagValue(active256.args, "--expert-cache"))).toBeLessThan(
      plan32Eco.expertCacheSlots,
    );
  });
});
