import {McpPermissions} from "./Routes";
import React, { useMemo, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { useTranslation } from "react-i18next";
import {
  MCP_PRESETS,
  parseMcpJsonSnippet,
  type McpServerConfigEntry,
  type McpTransportType,
} from "../core/mcpConfig";
import { useAppStore } from "../store/appStore";

function parseArgsInput(raw: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    out.push(m[1] ?? m[2] ?? m[3]);
  }
  return out;
}

function formatArgsInput(args?: string[]): string {
  if (!args || args.length === 0) return "";
  return args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ");
}

function parseEnvText(raw: string): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (key) out[key] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function formatEnvText(env?: Record<string, string>): string {
  if (!env) return "";
  return Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
}

export const McpSettingsPane: React.FC = () => {
  const { t, i18n } = useTranslation();
  const mcpConfig = useAppStore((s) => s.mcpConfig);
  const mcpStatuses = useAppStore((s) => s.mcpStatuses);
  const upsertMcpServer = useAppStore((s) => s.upsertMcpServer);
  const toggleMcpServer = useAppStore((s) => s.toggleMcpServer);
  const deleteMcpServer = useAppStore((s) => s.deleteMcpServer);
  const reconnectMcpServer = useAppStore((s) => s.reconnectMcpServer);
  const importAllExternalMcps = useAppStore((s) => s.importAllExternalMcps);
  const saveMcpConfigObj = useAppStore((s) => s.saveMcpConfigObj);

  const [formOpen, setFormOpen] = useState(false);
  const [editingOriginalName, setEditingOriginalName] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [transport, setTransport] = useState<McpTransportType>("stdio");
  const [command, setCommand] = useState("uvx");
  const [argsText, setArgsText] = useState("");
  const [url, setUrl] = useState("http://127.0.0.1:8080/mcp");
  const [envText, setEnvText] = useState("");
  const [cwd, setCwd] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [busyServer, setBusyServer] = useState<string | null>(null);

  const [jsonOpen, setJsonOpen] = useState(false);
  const [jsonText, setJsonText] = useState("");
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});

  const statusMap = useMemo(() => {
    const map = new Map(mcpStatuses.map((s) => [s.name, s]));
    return map;
  }, [mcpStatuses]);

  const configuredNames = useMemo(
    () => Object.keys(mcpConfig.mcpServers ?? {}),
    [mcpConfig.mcpServers],
  );

  const openNewForm = () => {
    setEditingOriginalName(null);
    setName("");
    setTransport("stdio");
    setCommand("uvx");
    setArgsText("");
    setUrl("http://127.0.0.1:8080/mcp");
    setEnvText("");
    setCwd("");
    setFormError(null);
    setFormOpen(true);
  };

  const openEditForm = (serverName: string, entry: McpServerConfigEntry) => {
    const isHttp = entry.type === "http" || (Boolean(entry.url) && !entry.command);
    setEditingOriginalName(serverName);
    setName(serverName);
    setTransport(isHttp ? "http" : "stdio");
    setCommand(entry.command ?? "");
    setArgsText(formatArgsInput(entry.args));
    setUrl(entry.url ?? "");
    setEnvText(formatEnvText(entry.env));
    setCwd(entry.cwd ?? "");
    setFormError(null);
    setFormOpen(true);
  };

  const handleBrowseCommand = async () => {
    try {
      const selected = await open({ multiple: false, directory: false });
      if (typeof selected === "string" && selected) {
        setCommand(selected);
      }
    } catch {
      // ignore dialog errors
    }
  };

  const handleSubmitForm = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = name.trim();
    if (!cleanName) {
      setFormError(t("mcp.errorNameRequired"));
      return;
    }
    if (transport === "stdio" && !command.trim()) {
      setFormError(t("mcp.errorCommandRequired"));
      return;
    }
    if (transport === "http" && !url.trim()) {
      setFormError(t("mcp.errorUrlRequired"));
      return;
    }

    const entry: McpServerConfigEntry =
      transport === "http"
        ? {
            type: "http",
            headers: editingOriginalName ? mcpConfig.mcpServers[editingOriginalName]?.headers : undefined,
            url: url.trim(),
            enabled: editingOriginalName ? mcpConfig.mcpServers[editingOriginalName]?.enabled ?? true : true,
          }
        : {
            type: "stdio",
            command: command.trim(),
            args: parseArgsInput(argsText),
            env: parseEnvText(envText),
            cwd: cwd.trim() || undefined,
            enabled: editingOriginalName ? mcpConfig.mcpServers[editingOriginalName]?.enabled ?? true : true,
          };

    setFormError(null);
    setBusyServer(cleanName);
    setFormOpen(false);
    try {
      await upsertMcpServer(cleanName, entry, editingOriginalName ?? undefined);
      setNotice(t("mcp.savedServer", { name: cleanName }));
    } finally {
      setBusyServer(null);
    }
  };

  const handleQuickAddPreset = async (presetId: string) => {
    const preset = MCP_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    setBusyServer(preset.name);
    try {
      const entry = { ...preset.entry, enabled: true };
      if (preset.id === "filesystem") {
        let dir: string | string[] | null = null;
        try {
          dir = await open({ directory: true, multiple: false });
        } catch {
          return;
        }
        if (typeof dir !== "string" || !dir) return;
        entry.args = [...(entry.args ?? []), dir];
      }
      await upsertMcpServer(preset.name, entry);
      setNotice(t("mcp.savedServer", { name: preset.name }));
    } finally {
      setBusyServer(null);
    }
  };

  const handleAutoImport = async () => {
    setNotice(null);
    const res = await importAllExternalMcps();
    if (res.addedCount === 0) {
      setNotice(t("mcp.importNone"));
    } else {
      setNotice(
        t("mcp.importAdded", {
          count: res.addedCount,
          names: res.addedNames.slice(0, 6).join(", "),
        }),
      );
    }
  };

  const openJsonDrawer = () => {
    setJsonText(JSON.stringify(mcpConfig, null, 2));
    setJsonError(null);
    setJsonOpen((v) => !v);
  };

  const handleApplyJson = async () => {
    try {
      const parsedMap = parseMcpJsonSnippet(jsonText);
      const rawObj = JSON.parse(jsonText) as Record<string, unknown>;
      // If user pasted full `{ mcpServers: ... }`, replace config; if single/partial snippet, merge!
      const nextCfg =
        rawObj && typeof rawObj === "object" && "mcpServers" in rawObj
          ? { mcpServers: parsedMap }
          : { mcpServers: { ...mcpConfig.mcpServers, ...parsedMap } };
      await saveMcpConfigObj(nextCfg);
      setJsonError(null);
      setJsonOpen(false);
      setNotice(t("mcp.jsonApplied"));
    } catch (err) {
      setJsonError(err instanceof Error ? err.message : t("settings.invalidJson"));
    }
  };

  const isRu = i18n.language === "ru";

  return (
    <div className="mcp-manager">
      <div className="mcp-toolbar">
        <button type="button" className="btn btn-primary btn-sm" onClick={openNewForm}>
          + {t("mcp.addServer")}
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => void handleAutoImport()}
        >
          ⤓ {t("mcp.importExternal")}
        </button>
        <button type="button" className="btn btn-secondary btn-sm" onClick={openJsonDrawer}>
          {jsonOpen ? "▾" : "▸"} JSON
        </button>
        {notice && <span className="status-pill">{notice}</span>}
      </div>

      <McpPermissions/>
      <div className="mcp-presets-block">
        <div className="mcp-subhead">{t("mcp.quickPresets")}</div>
        <div className="mcp-preset-row">
          {MCP_PRESETS.map((preset) => {
            const exists = Boolean(mcpConfig.mcpServers[preset.name]);
            return (
              <button
                key={preset.id}
                type="button"
                className={`mcp-preset-chip ${exists ? "added" : ""}`}
                disabled={exists || busyServer === preset.name}
                title={isRu ? preset.hintRu : preset.hintEn}
                onClick={() => void handleQuickAddPreset(preset.id)}
              >
                <span>{exists ? "✓" : "+"}</span>
                <span>{preset.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {formOpen && (
        <form className="mcp-form-card" onSubmit={(e) => void handleSubmitForm(e)}>
          <div className="mcp-form-head">
            <strong>
              {editingOriginalName ? t("mcp.editServer") : t("mcp.newServer")}
            </strong>
            <button type="button" className="icon-btn" onClick={() => setFormOpen(false)}>
              ×
            </button>
          </div>

          <div className="form-row-2">
            <label className="form-field">
              <span>{t("mcp.serverName")}</span>
              <input
                className="text-input"
                placeholder="blender"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </label>

            <label className="form-field">
              <span>{t("mcp.transport")}</span>
              <select
                className="text-input"
                value={transport}
                onChange={(e) => setTransport(e.target.value as McpTransportType)}
              >
                <option value="stdio">Stdio (uvx / npx / exe)</option>
                <option value="http">HTTP / Streamable HTTP (URL)</option>
              </select>
            </label>
          </div>

          {transport === "stdio" ? (
            <>
              <div className="form-row-2">
                <label className="form-field">
                  <span>{t("mcp.command")}</span>
                  <div className="input-with-btn">
                    <input
                      className="text-input mono"
                      placeholder="uvx"
                      value={command}
                      onChange={(e) => setCommand(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn btn-secondary btn-xs"
                      onClick={() => void handleBrowseCommand()}
                    >
                      …
                    </button>
                  </div>
                </label>

                <label className="form-field">
                  <span>{t("mcp.args")}</span>
                  <input
                    className="text-input mono"
                    placeholder="mcp-for-blender"
                    value={argsText}
                    onChange={(e) => setArgsText(e.target.value)}
                  />
                </label>
              </div>

              <div className="form-row-2">
                <label className="form-field">
                  <span>{t("mcp.cwd")}</span>
                  <input
                    className="text-input mono"
                    placeholder=""
                    value={cwd}
                    onChange={(e) => setCwd(e.target.value)}
                  />
                </label>

                <label className="form-field">
                  <span>{t("mcp.env")}</span>
                  <textarea
                    className="text-input mono"
                    rows={2}
                    placeholder="KEY=VALUE"
                    value={envText}
                    onChange={(e) => setEnvText(e.target.value)}
                  />
                </label>
              </div>
            </>
          ) : (
            <label className="form-field">
              <span>{t("mcp.url")}</span>
              <input
                className="text-input mono"
                placeholder="http://127.0.0.1:8080/mcp"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
              />
            </label>
          )}

          {formError && <div className="notice-bar notice-error">{formError}</div>}

          <div className="btn-row">
            <button type="submit" className="btn btn-primary btn-sm">
              {t("mcp.saveAndConnect")}
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setFormOpen(false)}
            >
              {t("app.cancel")}
            </button>
          </div>
        </form>
      )}

      {jsonOpen && (
        <div className="mcp-form-card">
          <div className="mcp-subhead">{t("mcp.jsonHint")}</div>
          <textarea
            className="text-input mono mcp-textarea"
            rows={10}
            value={jsonText}
            onChange={(e) => {
              setJsonText(e.target.value);
              setJsonError(null);
            }}
          />
          {jsonError && <div className="notice-bar notice-error">{jsonError}</div>}
          <div className="btn-row">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => void handleApplyJson()}
            >
              {t("mcp.applyJson")}
            </button>
          </div>
        </div>
      )}

      <div className="mcp-cards-list">
        {configuredNames.length === 0 ? (
          <div className="hw-offline-card">
            <div className="muted">{t("mcp.empty")}</div>
          </div>
        ) : (
          configuredNames.map((serverName) => {
            const entry = mcpConfig.mcpServers[serverName];
            const runtime = statusMap.get(serverName);
            const enabled = entry.enabled !== false;
            const status = !enabled ? "stopped" : (runtime?.status ?? "stopped");
            const isHttp = entry.type === "http" || (Boolean(entry.url) && !entry.command);
            const preview = isHttp
              ? entry.url ?? ""
              : [entry.command, ...(entry.args ?? [])].filter(Boolean).join(" ");
            const toolsOpen = Boolean(expandedTools[serverName]);
            const isBusy = busyServer === serverName || status === "starting";

            return (
              <div key={serverName} className={`mcp-card ${!enabled ? "disabled" : ""}`}>
                <div className="mcp-card-head">
                  <div className="mcp-card-title-group">
                    <span className={`dot dot-${status}`} />
                    <strong className="mono">{serverName}</strong>
                    <span className="mcp-type-tag">{isHttp ? "HTTP" : "STDIO"}</span>
                    {status === "ready" && (
                      <button
                        type="button"
                        className="preset-pill active"
                        onClick={() =>
                          setExpandedTools((prev) => ({
                            ...prev,
                            [serverName]: !prev[serverName],
                          }))
                        }
                      >
                        {toolsOpen ? "▾" : "▸"} {runtime?.toolCount ?? 0} {t("mcp.toolsCount")}
                      </button>
                    )}
                    {status === "starting" && (
                      <span className="tool-status run">{t("mcp.connecting")}</span>
                    )}
                  </div>

                  <div className="mcp-card-actions">
                    <label className="mcp-toggle-label" title={enabled ? "On" : "Off"}>
                      <input
                        type="checkbox"
                        checked={enabled}
                        disabled={isBusy}
                        onChange={(e) => {
                          const nextVal = e.target.checked;
                          setBusyServer(serverName);
                          void toggleMcpServer(serverName, nextVal).finally(() =>
                            setBusyServer(null),
                          );
                        }}
                      />
                    </label>
                    <button
                      type="button"
                      className="icon-btn"
                      title={t("mcp.reconnect")}
                      disabled={isBusy}
                      onClick={() => {
                        setBusyServer(serverName);
                        void reconnectMcpServer(serverName).finally(() => setBusyServer(null));
                      }}
                    >
                      ↻
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      title={t("mcp.edit")}
                      onClick={() => openEditForm(serverName, entry)}
                    >
                      ✎
                    </button>
                    <button
                      type="button"
                      className="icon-btn danger"
                      title={t("app.delete")}
                      onClick={() => void deleteMcpServer(serverName)}
                    >
                      ×
                    </button>
                  </div>
                </div>

                <div className="mcp-card-meta mono truncate" title={preview}>
                  {preview}
                </div>

                {runtime?.error && enabled && (
                  <div className="mcp-card-error">{runtime.error}</div>
                )}

                {toolsOpen && runtime && runtime.tools.length > 0 && (
                  <div className="mcp-tools-list">
                    {runtime.tools.map((tl) => (
                      <div key={tl.name} className="mcp-tool-row">
                        <code className="mcp-tool-name">{tl.name}</code>
                        {tl.description && (
                          <span className="mcp-tool-desc truncate" title={tl.description}>
                            {tl.description}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
