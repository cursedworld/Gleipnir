import { parseAppData } from "./dataMigration";
import { currentHome } from "./userPaths";
import type { HostBridge } from "./bridge";

export type McpTransportType = "stdio" | "http";

export interface McpServerConfigEntry {
  type?: McpTransportType;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  enabled?: boolean;
}

export interface McpConfigFile {
  mcpServers: Record<string, McpServerConfigEntry>;
}

export interface McpPreset {
  id: string;
  name: string;
  label: string;
  hintRu: string;
  hintEn: string;
  entry: McpServerConfigEntry;
}

export const MCP_PRESETS: McpPreset[] = [
  {
    id: "blender",
    name: "blender",
    label: "Blender MCP",
    hintRu: "Управление сценой, объектами и Python-скриптами в Blender (нужен аддон BlenderMCP)",
    hintEn: "Control scenes, meshes, and Python scripts in Blender (requires BlenderMCP addon)",
    entry: {
      type: "stdio",
      command: "uvx",
      args: ["mcp-for-blender"],
      enabled: true,
    },
  },
  {
    id: "unityMCP",
    name: "unityMCP",
    label: "Unity MCP",
    hintRu: "Управление редактором Unity через stdio (uvx)",
    hintEn: "Control Unity Editor via stdio (uvx)",
    entry: {
      type: "stdio",
      command: "uvx",
      args: ["--from", "mcpforunityserver", "mcp-for-unity", "--transport", "stdio"],
      enabled: true,
    },
  },
  {
    id: "playwright",
    name: "playwright",
    label: "Playwright",
    hintRu: "Автоматизация браузера и скриншоты страниц",
    hintEn: "Browser automation and page inspection",
    entry: {
      type: "stdio",
      command: "npx",
      args: ["-y", "@playwright/mcp@latest"],
      enabled: true,
    },
  },
  {
    id: "filesystem",
    name: "filesystem",
    label: "Filesystem",
    hintRu: "Доступ к дополнительным каталогам через MCP",
    hintEn: "Expose extra directories via MCP",
    entry: {
      type: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem"],
      enabled: true,
    },
  },
];

function externalConfigs(home: string, appDataDir = ""): string[] {
  if (!home) return [];
  const claudeCandidates: string[] = [];
  if (home.startsWith("/")) {
    if (home.startsWith("/Users/")) {
      claudeCandidates.push(joinPath(home, "Library", "Application Support", "Claude", "claude_desktop_config.json"));
    }
    claudeCandidates.push(joinPath(home, ".config", "Claude", "claude_desktop_config.json"));
  } else {
    const cleanApp = appDataDir.replace(/[\\/]+$/, "");
    const sepIdx = Math.max(cleanApp.lastIndexOf("\\"), cleanApp.lastIndexOf("/"));
    const appParent = sepIdx > 0 ? cleanApp.slice(0, sepIdx) : "";
    const defaultClaude = joinPath(home, "AppData", "Roaming", "Claude", "claude_desktop_config.json");
    if (appParent) {
      const redirected = joinPath(appParent, "Claude", "claude_desktop_config.json");
      if (redirected.toLowerCase() !== defaultClaude.toLowerCase()) claudeCandidates.push(redirected);
    }
    claudeCandidates.push(defaultClaude);
  }
  return [
    joinPath(home, ".gemini", "config", "mcp_config.json"),
    joinPath(home, ".cursor", "mcp.json"),
    joinPath(home, ".claude.json"),
    ...claudeCandidates,
    joinPath(home, ".gemini", "antigravity-ide", "mcp_config.json"),
  ];
}

function joinPath(base: string, ...parts: string[]): string {
  const sep = base.includes("\\") ? "\\" : "/";
  return [base.replace(/[\\/]+$/, ""), ...parts].join(sep);
}

export function normalizeRawMcpEntry(
  raw: Record<string, unknown>,
  defaultEnabled = true,
): McpServerConfigEntry | null {
  const urlCandidate =
    typeof raw.url === "string"
      ? raw.url.trim()
      : typeof raw.serverUrl === "string"
        ? raw.serverUrl.trim()
        : "";
  const commandCandidate = typeof raw.command === "string" ? raw.command.trim() : "";

  if (!urlCandidate && !commandCandidate) return null;

  const isDisabled = raw.disabled === true || raw.enabled === false;
  const enabled = isDisabled ? false : raw.enabled === true ? true : defaultEnabled;

  if (urlCandidate && (!commandCandidate || raw.type === "http")) {
    const headers =
      raw.headers && typeof raw.headers === "object" && !Array.isArray(raw.headers)
        ? Object.fromEntries(
            Object.entries(raw.headers as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
          )
        : undefined;
    return {
      type: "http",
      url: urlCandidate,
      ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
      enabled,
    };
  }

  const args = Array.isArray(raw.args) ? raw.args.map((a) => String(a)) : [];
  const env =
    raw.env && typeof raw.env === "object" && !Array.isArray(raw.env)
      ? Object.fromEntries(
          Object.entries(raw.env as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
        )
      : undefined;
  const cwd = typeof raw.cwd === "string" && raw.cwd.trim() ? raw.cwd.trim() : undefined;

  return {
    type: "stdio",
    command: commandCandidate,
    args,
    ...(env && Object.keys(env).length > 0 ? { env } : {}),
    ...(cwd ? { cwd } : {}),
    enabled,
  };
}

/**
 * Parses a pasted MCP JSON snippet in any common format:
 * - `{ "mcpServers": { "blender": { ... } } }`
 * - `{ "blender": { "command": "uvx", "args": ["mcp-for-blender"] } }`
 * - `{ "command": "uvx", "args": ["mcp-for-blender"] }` (named via `fallbackName`)
 */
export function parseMcpJsonSnippet(
  rawText: string,
  fallbackName = "custom_mcp",
): Record<string, McpServerConfigEntry> {
  const parsed = JSON.parse(rawText) as Record<string, unknown>;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected a JSON object");
  }

  const result: Record<string, McpServerConfigEntry> = {};

  if (parsed.mcpServers && typeof parsed.mcpServers === "object" && !Array.isArray(parsed.mcpServers)) {
    for (const [name, spec] of Object.entries(parsed.mcpServers as Record<string, unknown>)) {
      if (!spec || typeof spec !== "object" || Array.isArray(spec)) continue;
      const entry = normalizeRawMcpEntry(spec as Record<string, unknown>, true);
      if (entry) result[name] = entry;
    }
    return result;
  }

  // Single server object directly
  if (typeof parsed.command === "string" || typeof parsed.url === "string" || typeof parsed.serverUrl === "string") {
    const entry = normalizeRawMcpEntry(parsed, true);
    if (entry) {
      result[fallbackName] = entry;
    }
    return result;
  }

  // Named map `{ "blender": { ... } }`
  for (const [name, spec] of Object.entries(parsed)) {
    if (!spec || typeof spec !== "object" || Array.isArray(spec)) continue;
    const entry = normalizeRawMcpEntry(spec as Record<string, unknown>, true);
    if (entry) result[name] = entry;
  }
  return result;
}

export async function loadMcpConfig(bridge: HostBridge): Promise<McpConfigFile> {
  const appData = await bridge.getAppDataDir();
  const file = joinPath(appData, "mcp_config.json");
  try {
    const stat = await bridge.fsStat(file);
    if (!stat.exists) return { mcpServers: {} };
    const { content } = await bridge.fsReadText(file);
    const parsed = parseAppData(content, appData) as Partial<McpConfigFile>;
    const normalized: Record<string, McpServerConfigEntry> = {};
    for (const [name, raw] of Object.entries(parsed.mcpServers ?? {})) {
      if (!raw || typeof raw !== "object") continue;
      const entry = normalizeRawMcpEntry(raw as unknown as Record<string, unknown>, true);
      if (entry) normalized[name] = entry;
    }
    return { mcpServers: normalized };
  } catch {
    return { mcpServers: {} };
  }
}

export async function saveMcpConfig(bridge: HostBridge, cfg: McpConfigFile): Promise<void> {
  const appData = await bridge.getAppDataDir();
  const file = joinPath(appData, "mcp_config.json");
  await bridge.fsWriteText(file, JSON.stringify(cfg, null, 2), true, false, true);
}

export async function importExternalMcps(
  bridge: HostBridge,
  current: McpConfigFile,
  opts?: {
    configFiles?: string[];
    pluginsRoot?: string;
  },
): Promise<{ config: McpConfigFile; addedCount: number; addedNames: string[] }> {
  const merged: McpConfigFile = {
    mcpServers: { ...current.mcpServers },
  };
  const addedNames: string[] = [];

  const home = opts?.configFiles && opts.pluginsRoot !== undefined ? "" : await currentHome(bridge);
  const appDataDir = !opts?.configFiles && home && !home.startsWith("/")
    ? await bridge.getAppDataDir().catch(() => "")
    : "";
  const configFiles = opts?.configFiles ?? externalConfigs(home, appDataDir);
  for (const cfgPath of configFiles) {
    const st = await bridge.fsStat(cfgPath).catch(() => ({ exists: false, is_dir: false }));
    if (!st.exists || st.is_dir) continue;
    try {
      const { content } = await bridge.fsReadText(cfgPath);
      const parsed = JSON.parse(content) as { mcpServers?: Record<string, unknown> };
      const servers = parsed?.mcpServers;
      if (!servers || typeof servers !== "object") continue;
      for (const [name, spec] of Object.entries(servers)) {
        if (merged.mcpServers[name]) continue;
        if (!spec || typeof spec !== "object" || Array.isArray(spec)) continue;
        const entry = normalizeRawMcpEntry(spec as Record<string, unknown>, false);
        if (!entry) continue;
        // Import external servers disabled until the user reviews commands, args and credentials.
        merged.mcpServers[name] = { ...entry, enabled: false };
        addedNames.push(name);
      }
    } catch {
      // skip unreadable/invalid config
    }
  }

  const pluginsRoot = opts?.pluginsRoot ?? (home && joinPath(home, ".gemini", "config", "plugins"));
  if (!pluginsRoot) return { config: merged, addedCount: addedNames.length, addedNames };
  const stat = await bridge.fsStat(pluginsRoot).catch(() => ({ exists: false, is_dir: false }));
  if (stat.exists && stat.is_dir) {
    const pluginDirs = await bridge.fsListDir(pluginsRoot).catch(() => []);
    for (const dir of pluginDirs) {
      if (!dir.is_dir) continue;
      const cfgPath = joinPath(dir.path, "mcp_config.json");
      const cfgStat = await bridge.fsStat(cfgPath).catch(() => ({ exists: false }));
      if (!cfgStat.exists) continue;
      try {
        const { content } = await bridge.fsReadText(cfgPath);
        const parsed = JSON.parse(content) as { mcpServers?: Record<string, unknown> };
        for (const [serverName, spec] of Object.entries(parsed.mcpServers ?? {})) {
          if (!spec || typeof spec !== "object" || Array.isArray(spec)) continue;
          const key = `${dir.name}_${serverName}`;
          if (merged.mcpServers[key]) continue;
          const entry = normalizeRawMcpEntry(spec as Record<string, unknown>, false);
          if (!entry) continue;
          merged.mcpServers[key] = { ...entry, cwd: entry.cwd ?? dir.path, enabled: false };
          addedNames.push(key);
        }
      } catch {
        // ignore invalid plugin mcp_config.json
      }
    }
  }

  return { config: merged, addedCount: addedNames.length, addedNames };
}

export async function importAntigravityPluginMcps(
  bridge: HostBridge,
  current: McpConfigFile,
  pluginsRoot?: string,
): Promise<{ config: McpConfigFile; addedCount: number }> {
  const res = await importExternalMcps(bridge, current, { configFiles: [], pluginsRoot });
  return { config: res.config, addedCount: res.addedCount };
}
