import type { HostBridge } from "./bridge";

export interface McpServerConfigEntry {
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
  enabled?: boolean;
}

export interface McpConfigFile {
  mcpServers: Record<string, McpServerConfigEntry>;
}

const DEFAULT_PLUGINS_DIR = "C:\\Users\\Example\\.gemini\\config\\plugins";

function joinPath(base: string, ...parts: string[]): string {
  const sep = base.includes("\\") ? "\\" : "/";
  return [base.replace(/[\\/]+$/, ""), ...parts].join(sep);
}

export async function loadMcpConfig(bridge: HostBridge): Promise<McpConfigFile> {
  const appData = await bridge.getAppDataDir();
  const file = joinPath(appData, "mcp_config.json");
  try {
    const stat = await bridge.fsStat(file);
    if (!stat.exists) return { mcpServers: {} };
    const { content } = await bridge.fsReadText(file);
    const parsed = JSON.parse(content) as Partial<McpConfigFile>;
    return { mcpServers: parsed.mcpServers ?? {} };
  } catch {
    return { mcpServers: {} };
  }
}

export async function saveMcpConfig(bridge: HostBridge, cfg: McpConfigFile): Promise<void> {
  const appData = await bridge.getAppDataDir();
  const file = joinPath(appData, "mcp_config.json");
  await bridge.fsWriteText(file, JSON.stringify(cfg, null, 2), true, false);
}

export async function importAntigravityPluginMcps(
  bridge: HostBridge,
  current: McpConfigFile,
  pluginsRoot = DEFAULT_PLUGINS_DIR,
): Promise<{ config: McpConfigFile; addedCount: number }> {
  const merged: McpConfigFile = {
    mcpServers: { ...current.mcpServers },
  };
  let addedCount = 0;

  const stat = await bridge.fsStat(pluginsRoot).catch(() => ({ exists: false, is_dir: false }));
  if (!stat.exists || !stat.is_dir) {
    return { config: merged, addedCount: 0 };
  }

  const pluginDirs = await bridge.fsListDir(pluginsRoot);
  for (const dir of pluginDirs) {
    if (!dir.is_dir) continue;
    const cfgPath = joinPath(dir.path, "mcp_config.json");
    const cfgStat = await bridge.fsStat(cfgPath).catch(() => ({ exists: false }));
    if (!cfgStat.exists) continue;
    try {
      const { content } = await bridge.fsReadText(cfgPath);
      const parsed = JSON.parse(content) as {
        mcpServers?: Record<
          string,
          { command?: string; args?: string[]; env?: Record<string, string> }
        >;
      };
      for (const [serverName, spec] of Object.entries(parsed.mcpServers ?? {})) {
        if (!spec.command) continue;
        const key = `${dir.name}_${serverName}`;
        if (merged.mcpServers[key]) continue;
        merged.mcpServers[key] = {
          command: spec.command,
          args: Array.isArray(spec.args) ? spec.args : [],
          env: spec.env,
          cwd: dir.path,
          enabled: false,
        };
        addedCount++;
      }
    } catch {
      // ignore invalid plugin mcp_config.json
    }
  }

  return { config: merged, addedCount };
}
