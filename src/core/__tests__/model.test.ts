import { describe, expect, it } from "vitest";
import type { HostBridge } from "../bridge";
import { prepareEcoLauncher } from "../model";

describe("prepareEcoLauncher", () => {
  it("generates an eco profile and cmd wrapper in appData without modifying source files", async () => {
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

    const eco = await prepareEcoLauncher(bridge, "D:\\test-models\\Qwen4\\Start Qwen4.cmd");
    expect(eco).not.toBeNull();
    expect(eco!.scriptPath).toBe("C:\\AppData\\com.denis.gleipnir\\profiles\\start-qwen4-eco.cmd");
    expect(eco!.args).toEqual([]);

    // Original file untouched
    expect(files.get(sourceProfilePath)).toBe(originalJson);

    const ecoJson = JSON.parse(
      files.get("C:\\AppData\\com.denis.gleipnir\\profiles\\qwen4-eco.json")!,
    ) as { args: string[] };
    expect(ecoJson.args).toContain("32768");
    expect(ecoJson.args).toContain("2560");
    expect(ecoJson.args).toContain("128");
    expect(ecoJson.args).not.toContain("65536");

    const ecoCmd = files.get("C:\\AppData\\com.denis.gleipnir\\profiles\\start-qwen4-eco.cmd")!;
    expect(ecoCmd).toContain("qwen4-eco.json");
    expect(ecoCmd).toContain("strata.cmd");
  });
});
