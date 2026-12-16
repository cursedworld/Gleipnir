import React, { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { McpConfigFile } from "../core/mcpConfig";
import type { AppSettings, ApprovalPolicy, UiLanguage } from "../core/settings";
import { useAppStore } from "../store/appStore";

export const SettingsModal: React.FC = () => {
  const { t } = useTranslation();
  const open = useAppStore((s) => s.settingsOpen);
  const setOpen = useAppStore((s) => s.setSettingsOpen);
  const settings = useAppStore((s) => s.settings);
  const skills = useAppStore((s) => s.skills);
  const mcpConfig = useAppStore((s) => s.mcpConfig);
  const mcpStatuses = useAppStore((s) => s.mcpStatuses);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const reloadSkills = useAppStore((s) => s.reloadSkills);
  const toggleSkill = useAppStore((s) => s.toggleSkill);
  const saveMcpConfigObj = useAppStore((s) => s.saveMcpConfigObj);
  const importPluginMcps = useAppStore((s) => s.importPluginMcps);

  const [draft, setDraft] = useState<AppSettings>(settings);
  const [argsText, setArgsText] = useState(settings.model.scriptArgs.join(" "));
  const [rootsText, setRootsText] = useState(settings.skills.roots.join("\n"));
  const [mcpJson, setMcpJson] = useState(JSON.stringify(mcpConfig, null, 2));
  const [mcpError, setMcpError] = useState<string | null>(null);
  const [mcpNotice, setMcpNotice] = useState<string | null>(null);
  const [skillQuery, setSkillQuery] = useState("");
  const [section, setSection] = useState<"model" | "skills" | "mcp" | "general">("model");

  React.useEffect(() => {
    if (open) {
      setDraft(settings);
      setArgsText(settings.model.scriptArgs.join(" "));
      setRootsText(settings.skills.roots.join("\n"));
      setMcpJson(JSON.stringify(mcpConfig, null, 2));
      setMcpError(null);
      setMcpNotice(null);
    }
  }, [open, settings, mcpConfig]);

  const filteredSkills = useMemo(() => {
    const q = skillQuery.trim().toLowerCase();
    if (!q) return skills;
    return skills.filter(
      (s) => s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q),
    );
  }, [skills, skillQuery]);

  if (!open) return null;

  const enabledSkillsCount = skills.filter((s) => s.enabled).length;

  const handleSave = async () => {
    let parsedMcp: McpConfigFile | null = null;
    try {
      const obj = JSON.parse(mcpJson) as Partial<McpConfigFile>;
      if (!obj || typeof obj !== "object" || typeof obj.mcpServers !== "object") {
        setMcpError(t("settings.invalidJson"));
        return;
      }
      parsedMcp = { mcpServers: obj.mcpServers ?? {} };
    } catch {
      setMcpError(t("settings.invalidJson"));
      return;
    }

    const nextSettings: AppSettings = {
      ...draft,
      model: {
        ...draft.model,
        scriptArgs: argsText.trim() ? argsText.trim().split(/\s+/) : [],
      },
      skills: {
        ...draft.skills,
        roots: rootsText
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean),
      },
    };

    await updateSettings(nextSettings);
    await saveMcpConfigObj(parsedMcp);
    await reloadSkills();
    setOpen(false);
  };

  const handleImportMcps = async () => {
    const count = await importPluginMcps();
    const updated = useAppStore.getState().mcpConfig;
    setMcpJson(JSON.stringify(updated, null, 2));
    setMcpError(null);
    setMcpNotice(t("settings.importedMsg", { count }));
  };

  return (
    <div className="modal-backdrop" onClick={() => setOpen(false)}>
      <div className="modal-window" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3>{t("settings.title")}</h3>
          <button className="icon-btn" onClick={() => setOpen(false)}>
            ×
          </button>
        </div>

        <div className="modal-tabs">
          <button
            className={`tab-btn ${section === "model" ? "active" : ""}`}
            onClick={() => setSection("model")}
          >
            {t("settings.sectionModel")}
          </button>
          <button
            className={`tab-btn ${section === "skills" ? "active" : ""}`}
            onClick={() => setSection("skills")}
          >
            {t("settings.sectionSkills")}
          </button>
          <button
            className={`tab-btn ${section === "mcp" ? "active" : ""}`}
            onClick={() => setSection("mcp")}
          >
            {t("settings.sectionMcp")}
          </button>
          <button
            className={`tab-btn ${section === "general" ? "active" : ""}`}
            onClick={() => setSection("general")}
          >
            {t("settings.sectionGeneral")}
          </button>
        </div>

        <div className="modal-body">
          {section === "model" && (
            <div className="form-grid">
              <label className="form-field">
                <span>{t("settings.baseUrl")}</span>
                <input
                  className="text-input"
                  value={draft.model.baseUrl}
                  onChange={(e) =>
                    setDraft({ ...draft, model: { ...draft.model, baseUrl: e.target.value } })
                  }
                />
              </label>

              <label className="form-field">
                <span>{t("settings.scriptPath")}</span>
                <input
                  className="text-input"
                  value={draft.model.scriptPath}
                  onChange={(e) =>
                    setDraft({ ...draft, model: { ...draft.model, scriptPath: e.target.value } })
                  }
                />
              </label>

              <label className="form-field">
                <span>{t("settings.scriptArgs")}</span>
                <input
                  className="text-input"
                  value={argsText}
                  onChange={(e) => setArgsText(e.target.value)}
                />
              </label>

              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={draft.model.ecoMode}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      model: {
                        ...draft.model,
                        ecoMode: e.target.checked,
                        maxContext: e.target.checked ? 32768 : 65536,
                      },
                    })
                  }
                />
                <span>{t("settings.ecoMode")}</span>
              </label>

              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={draft.model.autoStart}
                  onChange={(e) =>
                    setDraft({ ...draft, model: { ...draft.model, autoStart: e.target.checked } })
                  }
                />
                <span>{t("settings.autoStart")}</span>
              </label>

              <div className="form-row-3">
                <label className="form-field">
                  <span>{t("settings.maxContext")}</span>
                  <input
                    type="number"
                    className="text-input"
                    value={draft.model.maxContext}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        model: { ...draft.model, maxContext: Number(e.target.value) || 65536 },
                      })
                    }
                  />
                </label>

                <label className="form-field">
                  <span>{t("settings.temperature")}</span>
                  <input
                    type="number"
                    step="0.05"
                    min="0"
                    max="2"
                    className="text-input"
                    value={draft.model.temperature}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        model: { ...draft.model, temperature: Number(e.target.value) },
                      })
                    }
                  />
                </label>

                <label className="form-field">
                  <span>{t("settings.maxSteps")}</span>
                  <input
                    type="number"
                    className="text-input"
                    value={draft.model.maxSteps}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        model: { ...draft.model, maxSteps: Number(e.target.value) || 60 },
                      })
                    }
                  />
                </label>
              </div>
            </div>
          )}

          {section === "skills" && (
            <div className="skills-settings">
              <label className="form-field">
                <span>{t("settings.skillRoots")}</span>
                <textarea
                  className="text-input mono"
                  rows={3}
                  value={rootsText}
                  onChange={(e) => setRootsText(e.target.value)}
                />
              </label>
              <div className="skills-toolbar">
                <input
                  className="text-input"
                  placeholder={t("settings.searchSkills")}
                  value={skillQuery}
                  onChange={(e) => setSkillQuery(e.target.value)}
                />
                <span className="muted">
                  {t("settings.skillsCount", {
                    enabled: enabledSkillsCount,
                    total: skills.length,
                  })}
                </span>
                <button className="btn btn-secondary btn-sm" onClick={() => void reloadSkills()}>
                  {t("settings.reloadSkills")}
                </button>
              </div>
              <div className="skills-list">
                {filteredSkills.map((skill) => (
                  <label key={skill.path} className="skill-row">
                    <input
                      type="checkbox"
                      checked={skill.enabled}
                      onChange={(e) => void toggleSkill(skill, e.target.checked)}
                    />
                    <div className="skill-info">
                      <div className="skill-name-line">
                        <strong>{skill.name}</strong>
                        {skill.deprecated && (
                          <span className="deprecated-tag">{t("settings.deprecatedBadge")}</span>
                        )}
                      </div>
                      <div className="skill-desc">{skill.description}</div>
                    </div>
                  </label>
                ))}
              </div>
            </div>
          )}

          {section === "mcp" && (
            <div className="form-grid">
              {mcpStatuses.length > 0 && (
                <div className="mcp-status-list">
                  {mcpStatuses.map((st) => (
                    <div key={st.name} className="info-row">
                      <span className="mono">{st.name}</span>
                      <span
                        className={`tool-status ${
                          st.status === "ready" ? "ok" : st.status === "error" ? "err" : "run"
                        }`}
                        title={st.error ?? undefined}
                      >
                        {st.status} ({st.toolCount})
                      </span>
                    </div>
                  ))}
                </div>
              )}
              <div className="btn-row">
                <button className="btn btn-secondary btn-sm" onClick={() => void handleImportMcps()}>
                  {t("settings.importPlugins")}
                </button>
                {mcpNotice && <span className="status-pill">{mcpNotice}</span>}
                {mcpError && <span className="notice-error">{mcpError}</span>}
              </div>
              <textarea
                className="text-input mono mcp-textarea"
                rows={14}
                value={mcpJson}
                onChange={(e) => {
                  setMcpJson(e.target.value);
                  setMcpError(null);
                }}
              />
            </div>
          )}

          {section === "general" && (
            <div className="form-grid">
              <label className="form-field">
                <span>{t("settings.language")}</span>
                <select
                  className="text-input"
                  value={draft.language}
                  onChange={(e) =>
                    setDraft({ ...draft, language: e.target.value as UiLanguage })
                  }
                >
                  <option value="ru">Русский</option>
                  <option value="en">English</option>
                </select>
              </label>

              <label className="form-field">
                <span>{t("settings.commandPolicy")}</span>
                <select
                  className="text-input"
                  value={draft.approvals.commandPolicy}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      approvals: {
                        ...draft.approvals,
                        commandPolicy: e.target.value as ApprovalPolicy,
                      },
                    })
                  }
                >
                  <option value="ask">{t("settings.policyAsk")}</option>
                  <option value="auto">{t("settings.policyAuto")}</option>
                </select>
              </label>

              <label className="form-field">
                <span>{t("settings.outsideWritePolicy")}</span>
                <select
                  className="text-input"
                  value={draft.approvals.outsideWorkspaceWritePolicy}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      approvals: {
                        ...draft.approvals,
                        outsideWorkspaceWritePolicy: e.target.value as ApprovalPolicy,
                      },
                    })
                  }
                >
                  <option value="ask">{t("settings.policyAsk")}</option>
                  <option value="auto">{t("settings.policyAuto")}</option>
                </select>
              </label>

              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={draft.webSearchEnabled}
                  onChange={(e) => setDraft({ ...draft, webSearchEnabled: e.target.checked })}
                />
                <span>{t("settings.webSearch")}</span>
              </label>
            </div>
          )}
        </div>

        <div className="modal-footer">
          <button className="btn btn-secondary" onClick={() => setOpen(false)}>
            {t("app.cancel")}
          </button>
          <button className="btn btn-primary" onClick={() => void handleSave()}>
            {t("app.save")}
          </button>
        </div>
      </div>
    </div>
  );
};
