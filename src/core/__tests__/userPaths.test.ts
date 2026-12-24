import { describe, expect, it } from "vitest";
import type { HostBridge } from "../bridge";
import { importExternalMcps, MCP_PRESETS } from "../mcpConfig";
import { loadSettings } from "../settings";
import { basaltRoot, currentHome } from "../userPaths";

function mock(home: string, data: string) {
  const paths: string[] = [];
  const bridge = {
    getHomeDir: async () => home,
    getAppDataDir: async () => data,
    fsStat: async (path: string) => {
      paths.push(path);
      return { exists: false, is_dir: false, is_file: false };
    },
  } as unknown as HostBridge;
  return { bridge, paths };
}

describe("user-specific paths", () => {
  it("uses the OS home even with redirected app data", async () => {
    const { bridge, paths } = mock("D:\\Profiles\\Test User\\", "C:\\Other\\AppData\\Roaming\\app");
    await importExternalMcps(bridge, { mcpServers: {} });
    expect(paths).toContain("D:\\Profiles\\Test User\\.claude.json");
    expect(paths).toContain("D:\\Profiles\\Test User\\.gemini\\config\\plugins");
    expect(paths.every(p => p.startsWith("D:\\Profiles\\Test User\\"))).toBe(true);
    expect(MCP_PRESETS.find(p => p.id === "filesystem")?.entry.args)
      .toEqual(["-y", "@modelcontextprotocol/server-filesystem"]);
  });

  it("uses POSIX paths on Linux", async () => {
    const { bridge, paths } = mock("/home/test/", "/data/app");
    await importExternalMcps(bridge, { mcpServers: {} });
    expect(paths).toContain("/home/test/.config/Claude/claude_desktop_config.json");
    expect(paths).toContain("/home/test/.cursor/mcp.json");
    expect(paths.every(p => p.startsWith("/home/test/") && !p.includes("\\"))).toBe(true);
  });

  it("skips discovery without a known home", async () => {
    const { bridge, paths } = mock("", "/data/app");
    await importExternalMcps(bridge, { mcpServers: {} });
    expect(paths).toEqual([]);
    expect(basaltRoot("")).toBe("");
  });

  it("uses roaming as a fallback and keeps an existing installation on another drive", async () => {
    const { bridge } = mock("", "D:\\Profiles\\User\\AppData\\Roaming\\app");
    const home = await currentHome(bridge);
    expect(basaltRoot(home)).toBe("D:\\Profiles\\User\\Models\\Basalt-Ada");
    expect(basaltRoot(home, "F:/local/Basalt-Ada/models/q5.basalt")).toBe("F:\\local\\Basalt-Ada");
  });

  it("opens a private workspace on first run without a preinstalled engine", async () => {
    const { bridge } = mock("D:\\Profiles\\User", "D:\\Data\\app");
    const settings = await loadSettings(bridge);
    expect(settings.projects.map(p => p.path)).toEqual(["D:\\Data\\app\\workspace"]);
    expect(settings.lastWorkspace).toBe(settings.projects[0].path);
    expect(settings.model.provider).toBe("cpu");
    expect(settings.model.autoStart).toBe(false);
  });
});
