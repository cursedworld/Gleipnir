import { describe, expect, it } from "vitest";
import type { HostBridge } from "../bridge";
import { prepareEcoLauncher, prepareStrataLauncher } from "../model";

function makeMockBridge() {
  const files = new Map<string, string>();
  const sourceProfilePath = "D:\\test-models\\Qwen4\\Qwen4-DFlash2.json";
  const originalJson = JSON.stringify({
    cwd: "D:\\test-models\\Strata-CUDA13\\strata-control",
    host: "127.0.0.1",
    port: 8088,
    args: [
      "--vram-reserve-mib",
      "1536",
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

describe("prepareStrataLauncher & prepareEcoLauncher", () => {
  it("generates active profile with 32K/64K/128K/256K context and respects ecoMode without touching source", async () => {
    const { bridge, files, sourceProfilePath, originalJson } = makeMockBridge();

    // Eco mode 32K via prepareEcoLauncher
    const eco = await prepareEcoLauncher(bridge, "D:\\test-models\\Qwen4\\Start Qwen4.cmd");
    expect(eco).not.toBeNull();
    expect(eco!.scriptPath).toBe("C:\\AppData\\com.denis.gleipnir\\profiles\\start-qwen4-active.cmd");
    expect(files.get(sourceProfilePath)).toBe(originalJson);

    const ecoJson = JSON.parse(
      files.get("C:\\AppData\\com.denis.gleipnir\\profiles\\qwen4-active.json")!,
    ) as { args: string[] };
    expect(ecoJson.args).toContain("32768");
    expect(ecoJson.args).toContain("2560");
    expect(ecoJson.args).toContain("128");

    // Full mode 128K keeps original VRAM reserve (1536) and conv cache (512)
    await prepareStrataLauncher(bridge, "D:\\test-models\\Qwen4\\Start Qwen4.cmd", {
      maxContext: 131072,
      ecoMode: false,
    });
    const full128 = JSON.parse(
      files.get("C:\\AppData\\com.denis.gleipnir\\profiles\\qwen4-active.json")!,
    ) as { args: string[] };
    expect(full128.args).toContain("131072");
    expect(full128.args).toContain("1536");
    expect(full128.args).toContain("512");

    // 256K with ecoMode true
    await prepareStrataLauncher(bridge, "D:\\test-models\\Qwen4\\Start Qwen4.cmd", {
      maxContext: 262144,
      ecoMode: true,
    });
    const eco256 = JSON.parse(
      files.get("C:\\AppData\\com.denis.gleipnir\\profiles\\qwen4-active.json")!,
    ) as { args: string[] };
    expect(eco256.args).toContain("262144");
    expect(eco256.args).toContain("2560");
  });
});
