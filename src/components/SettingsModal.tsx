import { SlotSelector } from "./SlotSelector";
import { ClusterSettingsPane } from "./Cluster";
import { linux } from "../core/platform";
import {SkillControls} from "./Routes";
import React, { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { VRAM_PRESETS, vramReserve } from "../core/resourceGuard";
import { normalizeSkillQuery } from "../core/skills";
import { computeVramPlan } from "../core/model";
import {
  CONTEXT_PRESETS,
  qwenDraftPreset,
  formatContextPreset,
  type AppSettings,
  type ApprovalPolicy,
  type ExecutionPolicy,
  type KvCacheFormat,
  type ThinkingEffort,
  type UiLanguage,
  type UndeclaredToolCallsMode,
  type VisionDevice,
} from "../core/settings";
import { useAppStore, type SettingsSection } from "../store/appStore";
import { McpSettingsPane } from "./McpSettingsPane";
import { MemorySettingsPane } from "./MemorySettingsPane";

const COMPACT_PRESETS = [60, 70, 80, 90];

export const SettingsModal: React.FC = () => {
  const { t } = useTranslation();
  const open = useAppStore((s) => s.settingsOpen);
  const initialSection = useAppStore((s) => s.settingsSection);
  const setOpen = useAppStore((s) => s.setSettingsOpen);
  const settings = useAppStore((s) => s.settings);
  const skills = useAppStore((s) => s.skills);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const reloadSkills = useAppStore((s) => s.reloadSkills);
  const toggleSkill = useAppStore((s) => s.toggleSkill);

  const [draft, setDraft] = useState<AppSettings>(settings);
  const openedCpuRef = React.useRef<AppSettings["model"]["cpu"]>(settings.model.cpu);
  const [argsText, setArgsText] = useState(settings.model.scriptArgs.join(" "));
  const [rootsText, setRootsText] = useState(settings.skills.roots.join("\n"));
  const [saving, setSaving] = useState(false);
  const [clusterBusy, setClusterBusy] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [skillQuery, setSkillQuery] = useState("");
  const [section, setSection] = useState<SettingsSection>(initialSection);

  React.useEffect(() => {
    if (open) {
      setSaveError("");
      setSection(initialSection);
      setDraft(settings);
      openedCpuRef.current = settings.model.cpu;
      setArgsText(settings.model.scriptArgs.join(" "));
      setRootsText(settings.skills.roots.join("\n"));
    }
  }, [open, initialSection]);

  React.useEffect(() => {
    if (!open || section !== "skills") return;
    void reloadSkills();
    const refresh = () => {
      if (!document.hidden) void reloadSkills(true);
    };
    const timer = window.setInterval(refresh, 3000);
    return () => window.clearInterval(timer);
  }, [open, section, reloadSkills]);

  const filteredSkills = useMemo(() => {
    const q = normalizeSkillQuery(skillQuery);
    if (!q) return skills;
    return skills.filter(
      (s) => s.name.toLowerCase().includes(q) || normalizeSkillQuery(s.description).includes(q),
    );
  }, [skills, skillQuery]);

  if (!open) return null;

  const ru=draft.language==="ru";
  const routing=draft.skills.routing;
  const cpu = draft.model.provider === "cpu";
  const basalt = draft.model.provider === "basalt";
  const enabledSkillsCount = skills.filter((s) => s.enabled).length;
  const compactThresholdTokens = Math.floor(
    draft.model.maxContext * (draft.model.autoCompactPercent / 100),
  );
  const vramPlan = computeVramPlan(draft.model.maxContext, {
    ecoMode: draft.model.ecoMode,
    kvFormat: draft.model.kvFormat,
    customVramReserveMib: draft.model.customVramReserveMib,
  });

  const handleSave = async () => {
    const live = useAppStore.getState().settings;
    const clampInt = (v: unknown, min: number, max: number, fallback: number) =>
      typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.floor(v))) : fallback;
    const nextSettings: AppSettings = {
      ...draft,
      models: live.models,
      fleet:live.fleet,
      activeModelId: live.activeModelId,
      projects: live.projects,
      lastWorkspace: live.lastWorkspace,
      memory: live.memory,
      cluster:draft.cluster && {
        ...draft.cluster,
        nodes: (live.cluster?.nodes ?? draft.cluster.nodes).map(liveNode => {
          const edited = draft.cluster?.nodes.find(n => n.id === liveNode.id) ?? liveNode;
          return {
            ...edited,
            id: liveNode.id,
            address: liveNode.address,
            name: edited.name.trim() || liveNode.address,
            model: edited.model.trim(),
            slots: clampInt(edited.slots, 1, 8, 1),
            context: clampInt(edited.context, 1024, 16384, 8192),
            tokens: clampInt(edited.tokens, 1, 4096, 2048),
            seconds: clampInt(edited.seconds, 1, 600, 160),
            projects: Object.fromEntries(Object.entries(edited.projects).map(([key, policy]) => [key, {
              ...policy,
              profiles:policy.profiles?.filter((p,i,all)=>p.model.trim()!==""&&
                all.findIndex(m=>m.role===p.role&&m.model.trim()===p.model.trim())===i).map(p=>({...p,
                model:p.model.trim(),quality:clampInt(p.quality,1,5,3),context:clampInt(p.context,1024,16384,8192),
                extraMiB:clampInt(p.extraMiB,0,1048576,0)})),
              names: policy.names.map(v => v.trim()).filter(Boolean),
              files: policy.files.map(v => v.trim()).filter(Boolean),
            }])),
          };
        }),
      },
      model: {
        ...draft.model,
        cpu:
          JSON.stringify(draft.model.cpu) === JSON.stringify(openedCpuRef.current)
            ? live.model.cpu
            : draft.model.cpu,
        basaltModelPath: draft.model.basaltModelPath?.trim(),
        subagentMaxSteps: Math.max(
          5,
          Math.min(200, Math.floor(draft.model.subagentMaxSteps || 40)),
        ),
        customVramReserveMib: draft.model.customVramReserveMib === null ? null : vramReserve(draft.model),
        autoCompactPercent: Math.max(40, Math.min(95, draft.model.autoCompactPercent)),
        scriptArgs: argsText.trim() ? argsText.trim().split(/\s+/) : [],
      },
      skills: {
        ...live.skills,
        routing:{...live.skills.routing,mode:routing?.mode??"suggest",remember:!!routing?.remember},
        roots: rootsText
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean),
      },
    };

    if (saving || clusterBusy) return;
    setSaving(true);
    setSaveError("");
    try {
      await updateSettings(nextSettings);
      setOpen(false);
      // Skill discovery can involve slow disks. It is independent of persistence.
      void reloadSkills().catch(() => { /* Retried when the Skills tab opens. */ });
    } catch (error) {
      setSaveError(String(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={() => !saving && !clusterBusy && setOpen(false)}>
      <div className="modal-window" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3>{t("settings.title")}</h3>
          <button className="icon-btn" disabled={saving || clusterBusy} onClick={() => setOpen(false)}>
            ×
          </button>
        </div>

        <div className="modal-tabs">
          <button
            className={`tab-btn ${section === "model" ? "active" : ""}`}
            disabled={clusterBusy} onClick={() => setSection("model")}
          >
            {t("settings.sectionModel")}
          </button>
          <button className={`tab-btn ${section==="cluster"?"active":""}`} onClick={()=>setSection("cluster")}>Cluster</button>
          <button
            className={`tab-btn ${section === "memory" ? "active" : ""}`}
            disabled={clusterBusy} onClick={() => setSection("memory")}
          >
            {t("settings.sectionMemory")}
          </button>
          <button
            className={`tab-btn ${section === "skills" ? "active" : ""}`}
            disabled={clusterBusy} onClick={() => setSection("skills")}
          >
            {t("settings.sectionSkills")}
          </button>
          <button
            className={`tab-btn ${section === "mcp" ? "active" : ""}`}
            disabled={clusterBusy} onClick={() => setSection("mcp")}
          >
            {t("settings.sectionMcp")}
          </button>
          <button
            className={`tab-btn ${section === "general" ? "active" : ""}`}
            disabled={clusterBusy} onClick={() => setSection("general")}
          >
            {t("settings.sectionGeneral")}
          </button>
        </div>

        <div className="modal-body">
          {section === "cluster" && <ClusterSettingsPane value={draft.cluster}
            change={cluster=>setDraft(prev=>({...prev,cluster:typeof cluster==="function"?cluster(prev.cluster??{enabled:false,nodes:[]}):cluster}))}
            onBusyChange={setClusterBusy} />}
          {section === "model" && (
            <div className="form-grid">
              <div className="compact-box" style={{ gridColumn: "1 / -1" }}>
                <label className="checkbox-row">
                  <input type="checkbox" checked={draft.model.smallModel === true}
                    onChange={e => setDraft({ ...draft, model: { ...draft.model, smallModel: e.target.checked } })} />
                  <span>{t("settings.smallModel")}</span>
                </label>
                <small className="muted">{t("settings.smallModelHint")}</small>
              </div>
              {basalt && <div className="form-field">
                <label className="checkbox-row">
                  <input type="checkbox" checked={draft.model.speedProfile === true}
                    onChange={e => setDraft({ ...draft, model: { ...draft.model, speedProfile: e.target.checked } })} />
                  <span>{t("basalt.speedProfile")}</span>
                </label>
                <small className="muted">{t("basalt.speedHint")}</small>
              </div>}
              {basalt && !draft.model.speedProfile && <SlotSelector value={draft.model.slotMode ?? "single"}
                onChange={slotMode=>setDraft(prev=>({...prev,model:{...prev.model,slotMode}}))} />}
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
                <span>{cpu ? "GGUF" : basalt ? (linux ? "bin/basalt" : "basalt.exe") : t("settings.scriptPath")}</span>
                <input
                  className="text-input"
                  value={draft.model.scriptPath}
                  onChange={(e) =>
                    setDraft({ ...draft, model: { ...draft.model, scriptPath: e.target.value } })
                  }
                />
              </label>

              {!cpu && <><label className="form-field">
                <span>{basalt ? t("models.basaltPack") : t("settings.scriptArgs")}</span>
                <input
                  className="text-input"
                  value={basalt ? draft.model.basaltModelPath ?? "" : argsText}
                  onChange={(e) => basalt
                    ? setDraft({ ...draft, model: { ...draft.model, basaltModelPath: e.target.value } })
                    : setArgsText(e.target.value)}
                />
              </label>

              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={draft.model.ecoMode}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      model: { ...draft.model, ecoMode: e.target.checked },
                    })
                  }
                />
                <span>{t("settings.ecoMode")}</span>
              </label></>}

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
              {(["writeLogs", "basaltLogs"] as const).filter(k=>k==="writeLogs" || !cpu).map(key => (
                <label key={key} className="checkbox-row">
                  <input type="checkbox" checked={draft.model[key] === true}
                    onChange={e => setDraft({ ...draft, model: { ...draft.model, [key]: e.target.checked } })} />
                  <span>{t(`settings.${key}`)}</span>
                </label>
              ))}

              <div className="form-row-3">
                <label className="form-field">
                  <span>{t("settings.maxContext")}</span>
                  <select
                    className="text-input"
                    value={draft.model.maxContext}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        model: { ...draft.model, maxContext: Number(e.target.value) || 65536 },
                      })
                    }
                  >
                    {CONTEXT_PRESETS.map((preset) => (
                      <option key={preset} value={preset}>
                        {formatContextPreset(preset)} ({preset.toLocaleString()})
                      </option>
                    ))}
                  </select>
                </label>

                {!cpu && <><label className="form-field">
                  <span>{t("settings.kvFormat")}</span>
                  <select
                    className="text-input"
                    value={draft.model.kvFormat}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        model: { ...draft.model, kvFormat: e.target.value as KvCacheFormat },
                      })
                    }
                  >
                    <option value="int8">int8 (default)</option>
                    <option value="k8v4">k8v4 (compact)</option>
                    {!basalt && <option value="q4_0">q4_0 (max context)</option>}
                    <option value="fp16">fp16 (high VRAM)</option>
                  </select>
                </label>

                <label className="form-field">
                  <span>{t("settings.customVramReserve")}</span>
                  <input
                    type="number"
                    list="vram-presets"
                    min="500"
                    max="8192"
                    step="1"
                    placeholder="auto"
                    className="text-input"
                    value={draft.model.customVramReserveMib ?? ""}
                    onChange={(e) => {
                      const raw = e.target.value.trim();
                      setDraft({
                        ...draft,
                        model: {
                          ...draft.model,
                          customVramReserveMib: raw === "" ? null : Number(raw),
                        },
                      });
                    }}
                  />
                  <datalist id="vram-presets">
                    {VRAM_PRESETS.map((n) => <option key={n} value={n} />)}
                  </datalist>
                </label></>}
              </div>

              {cpu ? null : basalt ? <div className="vram-plan-box">{t("models.basaltInfo")}</div> :
              <div className={`vram-plan-box ${vramPlan.vramOverflowWarning ? "vram-warn" : ""}`}>
                <div className="vram-plan-title">{t("model.vramBudget")}</div>
                <div className="vram-plan-text">
                  {t("model.vramSummary", {
                    kv: vramPlan.kvFormat,
                    kvMib: vramPlan.kvMib.toLocaleString(),
                    startupSlots: vramPlan.startupExpertSlots.toLocaleString(),
                    slots: vramPlan.expertCacheSlots.toLocaleString(),
                    expGib: vramPlan.expertCacheGib.toFixed(2),
                    reserveMib: vramPlan.vramReserveMib.toLocaleString(),
                    freeGib: Math.max(0, vramPlan.guaranteedFreeMib / 1024).toFixed(2),
                  })}
                </div>
                {vramPlan.vramOverflowWarning && (
                  <div className="vram-overflow-msg">{t("model.vramOverflowWarning")}</div>
                )}
              </div>}

              <div className="settings-group-title">{t("settings.groupSampling")}</div>
              <div className="form-row-4">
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
                  <span>{t("settings.topP")}</span>
                  <input
                    type="number"
                    step="0.05"
                    min="0"
                    max="1"
                    className="text-input"
                    value={draft.model.topP}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        model: { ...draft.model, topP: Number(e.target.value) },
                      })
                    }
                  />
                </label>

                <label className="form-field">
                  <span>{t("settings.topK")}</span>
                  <input
                    type="number"
                    min="1"
                    max="64"
                    className="text-input"
                    value={draft.model.topK}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        model: { ...draft.model, topK: Number(e.target.value) || 20 },
                      })
                    }
                  />
                </label>

                <label className="form-field">
                  <span>{t("settings.minP")}</span>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    max="1"
                    className="text-input"
                    value={draft.model.minP}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        model: { ...draft.model, minP: Number(e.target.value) },
                      })
                    }
                  />
                </label>
              </div>

              <div className={basalt ? "form-row-2" : "form-row-3"}>
                <label className="form-field">
                  <span>{t("settings.maxSteps")}</span>
                  <input
                    type="number"
                    min="5"
                    max="500"
                    className="text-input"
                    value={draft.model.maxSteps}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        model: { ...draft.model, maxSteps: Number(e.target.value) || 120 },
                      })
                    }
                  />
                </label>

                <label className="form-field">
                  <span>{t("settings.subagentMaxSteps")}</span>
                  <input
                    type="number"
                    min="5"
                    max="200"
                    className="text-input"
                    value={draft.model.subagentMaxSteps}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        model: {
                          ...draft.model,
                          subagentMaxSteps: Number(e.target.value) || 40,
                        },
                      })
                    }
                  />
                </label>

                {!basalt && <label className="form-field">
                  <span>{t("settings.undeclaredToolCalls")}</span>
                  <select
                    className="text-input"
                    value={draft.model.undeclaredToolCalls}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        model: {
                          ...draft.model,
                          undeclaredToolCalls: e.target.value as UndeclaredToolCallsMode,
                        },
                      })
                    }
                  >
                    <option value="text">text (strict)</option>
                    <option value="call">call (permissive)</option>
                  </select>
                </label>}
              </div>

              {basalt && !draft.model.speedProfile && <label className="checkbox-row">
                <input type="checkbox" checked={!!draft.model.fastRouting}
                  onChange={e => setDraft({ ...draft, model: { ...draft.model, fastRouting: e.target.checked } })} />
                <span>{t("basalt.fastRouting")}</span>
              </label>}
              {draft.model.provider === "strata" && (
                <div className="vram-plan-box">
                  <div className="vram-plan-title">Qwen4 · DFlash2</div>
                  <div className="vram-plan-text">{t("settings.qwenFastHint")}</div>
                  <div className="form-row-2">
                    {[true, false].map(fast => (
                      <button key={String(fast)} className="btn btn-secondary btn-sm" type="button"
                        onClick={() => setDraft({ ...draft, model: qwenDraftPreset(draft.model, fast) })}>
                        {t(fast ? "settings.qwenFast" : "settings.qwenDefault")}
                      </button>
                    ))}
                  </div>
                  <label className="checkbox-row">
                    <input type="checkbox" checked={!!draft.model.learnExperts}
                      onChange={e => setDraft({ ...draft, model: { ...draft.model, learnExperts: e.target.checked } })} />
                    <span>{t("settings.learnExperts")}</span>
                  </label>
                </div>
              )}
              {!cpu && <><div className="settings-group-title">{basalt ? "Basalt · Qwen4" : t("settings.groupStrataEngine")}</div>
              <div className="form-row-3">
                <label className="form-field">
                  <span>{t("settings.thinkingEffort")}</span>
                  <select
                    className="text-input"
                    value={draft.model.thinkingEffort}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        model: { ...draft.model, thinkingEffort: e.target.value as ThinkingEffort },
                      })
                    }
                  >
                    <option value="auto">{t("effort.auto")}</option>
                    <option value="off">{t("effort.off")}</option>
                    <option value="low">{t("effort.low")}</option>
                    <option value="high">{t("effort.high")}</option>
                    <option value="xhigh">{t("effort.max")}</option>
                  </select>
                </label>

                <label className="form-field">
                  <span>{t("settings.reasoningBudget")}</span>
                  <input
                    type="number"
                    min="0"
                    step="512"
                    className="text-input"
                    value={draft.model.reasoningBudgetTokens}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        model: {
                          ...draft.model,
                          reasoningBudgetTokens: Math.max(0, Number(e.target.value) || 0),
                        },
                      })
                    }
                  />
                </label>

                <label className="form-field">
                  <span>{t("settings.specTokens")}</span>
                  <select className="text-input" value={draft.model.specTokens}
                    onChange={(e) => setDraft({
                      ...draft, model: { ...draft.model, specTokens: Number(e.target.value) },
                    })}>
                    <option value={0}>{t(basalt ? "settings.draftOff" : "settings.draftAuto")}</option>
                    {[2, 3, 4, 5, 6, 7, 8].map(n => <option key={n} value={n}>{n}</option>)}
                  </select>
                </label>
              </div>

              <div className="form-row-3">
                {!basalt && <label className="form-field">
                  <span>{t("settings.draftConf")}</span>
                  <input
                    type="number"
                    step="0.05"
                    min="0"
                    max="1"
                    className="text-input"
                    placeholder={t("settings.draftAuto")}
                    value={draft.model.draftConf < 0 ? "" : draft.model.draftConf}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        model: { ...draft.model, draftConf: e.target.value === "" ? -1 : Number(e.target.value) },
                      })
                    }
                  />
                </label>}

                <label className="form-field">
                  <span>{t("settings.idleUnloadS")}</span>
                  <input
                    type="number"
                    min="0"
                    step="30"
                    className="text-input"
                    value={draft.model.idleUnloadS}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        model: {
                          ...draft.model,
                          idleUnloadS: Math.max(0, Number(e.target.value) || 0),
                        },
                      })
                    }
                  />
                </label>

                {!basalt && <label className="form-field">
                  <span>{t("settings.engineSilenceS")}</span>
                  <input
                    type="number"
                    min="30"
                    step="30"
                    className="text-input"
                    value={draft.model.engineSilenceS}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        model: {
                          ...draft.model,
                          engineSilenceS: Math.max(30, Number(e.target.value) || 300),
                        },
                      })
                    }
                  />
                </label>}
              </div>

              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={draft.model.lazyLoad}
                  onChange={(e) =>
                    setDraft({ ...draft, model: { ...draft.model, lazyLoad: e.target.checked } })
                  }
                />
                <span>{t("settings.lazyLoad")}</span>
              </label>

              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={draft.model.fitMaxTokens}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      model: { ...draft.model, fitMaxTokens: e.target.checked },
                    })
                  }
                />
                <span>{t("settings.fitMaxTokens")}</span>
              </label>

              {!basalt && <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={draft.model.apiMonitor}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      model: { ...draft.model, apiMonitor: e.target.checked },
                    })
                  }
                />
                <span>{t("settings.apiMonitor")}</span>
              </label>}

              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={draft.model.visionEnabled}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      model: { ...draft.model, visionEnabled: e.target.checked },
                    })
                  }
                />
                <span>{t("settings.visionEnabled")}</span>
              </label>

              {draft.model.visionEnabled && (
                <>
                  <div className="form-row-2">
                    <label className="form-field">
                      <span>{t("settings.visionDevice")}</span>
                      <select
                        className="text-input"
                        value={draft.model.visionDevice}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            model: {
                              ...draft.model,
                              visionDevice: e.target.value as VisionDevice,
                            },
                          })
                        }
                      >
                        <option value="cpu">{t("settings.visionDeviceCpu")}</option>
                        <option value="gpu">{t("settings.visionDeviceGpu")}</option>
                      </select>
                    </label>

                    <label className="form-field">
                      <span>{t("settings.visionMaxTokens")}</span>
                      <input
                        type="number"
                        min="0"
                        max="2048"
                        step="64"
                        className="text-input"
                        value={draft.model.visionMaxTokens}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            model: {
                              ...draft.model,
                              visionMaxTokens: Math.max(0, Math.min(2048, Number(e.target.value) || 0)),
                            },
                          })
                        }
                      />
                    </label>
                  </div>

                  {!basalt && <label className="form-field">
                    <span>{t("settings.visionMmprojPath")}</span>
                    <input
                      className="text-input mono"
                      placeholder="auto (mmproj-BF16.gguf)"
                      value={draft.model.visionMmprojPath}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          model: { ...draft.model, visionMmprojPath: e.target.value },
                        })
                      }
                    />
                  </label>}
                </>
              )}

              </>}
              <div className="compact-box">
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={draft.model.autoCompactEnabled}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        model: { ...draft.model, autoCompactEnabled: e.target.checked },
                      })
                    }
                  />
                  <span>{t("settings.autoCompactEnabled")}</span>
                </label>

                {draft.model.autoCompactEnabled && (
                  <div className="compact-slider-row">
                    <span className="muted">
                      {t("settings.autoCompactPercent", {
                        pct: draft.model.autoCompactPercent,
                        tokens: compactThresholdTokens.toLocaleString(),
                      })}
                    </span>
                    <div className="compact-controls">
                      <input
                        type="range"
                        min={40}
                        max={95}
                        step={1}
                        value={draft.model.autoCompactPercent}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            model: {
                              ...draft.model,
                              autoCompactPercent: Number(e.target.value),
                            },
                          })
                        }
                      />
                      <div className="ctx-preset-row">
                        {COMPACT_PRESETS.map((p) => (
                          <button
                            key={p}
                            type="button"
                            className={`preset-pill ${
                              draft.model.autoCompactPercent === p ? "active" : ""
                            }`}
                            onClick={() =>
                              setDraft({
                                ...draft,
                                model: { ...draft.model, autoCompactPercent: p },
                              })
                            }
                          >
                            {p}%
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {section === "skills" && (
            <div className="skills-settings">
              <div className="selection-mode" role="group" aria-label={ru?"Выбор скиллов и MCP":"Skill and MCP selection"}>
                {(["manual","suggest","auto"] as const).map((mode,i)=>
                  <button type="button" key={mode} aria-pressed={(routing?.mode??"suggest")===mode}
                    onClick={()=>setDraft({...draft,skills:{...draft.skills,routing:{...routing,mode}}})}>
                    {(ru?["Вручную","Подсказки","Автовыбор"]:["Manual","Suggestions","Automatic"])[i]}
                  </button>)}
              </div>
              <div className="route-note">{routing?.mode==="auto"
                ? (ru?"При уверенном совпадении загружается один доверенный SKILL.md. После правки файла отзови доверие и выдай заново.":"One trusted skill loads on a confident match. Revoke and renew trust after edits.")
                : routing?.mode==="manual"?(ru?"Назови скилл через $имя. Остальные доступны через поиск.":"Use $name to select a skill. Others remain searchable.")
                :(ru?"Подбор по задаче и роли. Полные инструкции агент запрашивает сам.":"Match by task and role. The agent can request full instructions.")}</div>
              <label className="route-note"><input type="checkbox" checked={!!routing?.remember}
                onChange={e=>setDraft({...draft,skills:{...draft.skills,routing:{...routing,remember:e.target.checked}}})}/>
                {ru?" Запоминать мои оценки для проекта на этом ПК":" Remember my ratings locally for this project"}</label>
              <label className="form-field">
                <span>{t("settings.skillRoots")}</span>
                <textarea
                  className="text-input mono"
                  rows={6}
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
                  <div key={skill.path} className="skill-row">
                    <input
                      type="checkbox"
                      aria-label={skill.name}
                      checked={skill.enabled}
                      onChange={(e) => void toggleSkill(skill, e.target.checked)}
                    />
                    <div className="skill-info" title={skill.path}>
                      <div className="skill-name-line">
                        <strong>{skill.name}</strong>
                        {skill.hostSpecific && (
                          <span className="deprecated-tag">{t("settings.hostSkill")}</span>
                        )}
                        {skill.deprecated && (
                          <span className="deprecated-tag">{t("settings.deprecatedBadge")}</span>
                        )}
                      </div>
                      <div className="skill-desc">{skill.description}</div>
                      <SkillControls skill={skill}/>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {section === "memory" && <MemorySettingsPane />}

          {section === "mcp" && <McpSettingsPane />}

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
                <span>{t("policy.title")}</span>
                <select
                  className="text-input"
                  value={draft.executionPolicy}
                  onChange={(e) => {
                    const nextPolicy = e.target.value as ExecutionPolicy;
                    setDraft({
                      ...draft,
                      executionPolicy: nextPolicy,
                      approvals:
                        nextPolicy === "turbo"
                          ? { commandPolicy: "auto", outsideWorkspaceWritePolicy: "auto" }
                          : { commandPolicy: "ask", outsideWorkspaceWritePolicy: "ask" },
                    });
                  }}
                >
                  <option value="review">{t("policy.review")}</option>
                  <option value="auto">{t("policy.auto")}</option>
                  <option value="turbo">{t("policy.turbo")}</option>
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
                  checked={draft.requirePlanApproval}
                  onChange={(e) => setDraft({ ...draft, requirePlanApproval: e.target.checked })}
                />
                <span>{t("settings.requirePlanApproval")}</span>
              </label>

              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={draft.selfReview}
                  onChange={(e) => setDraft({ ...draft, selfReview: e.target.checked })}
                />
                <span>{t("review.setting")}</span>
              </label>
              <label className="checkbox-row">
                <input type="checkbox" checked={draft.worktrees}
                  onChange={e=>setDraft({...draft,worktrees:e.target.checked})}/>
                <span>{t("trees.setting")}</span>
              </label>
              <small className="muted">{t("trees.help")}</small>
              <div className="settings-group-title">{t("hooks.title")}</div>
              {(["requireRead", "checkSyntax"] as const).map(key => (
                <label className="checkbox-row" key={key}>
                  <input type="checkbox" checked={draft.hooks[key]}
                    onChange={e => setDraft({ ...draft, hooks: { ...draft.hooks, [key]: e.target.checked } })} />
                  <span>{t(`hooks.${key}`)}</span>
                </label>
              ))}
              <label className="form-field">
                <span>{t("verification.setting")}</span>
                <select className="text-input" value={draft.verification}
                  onChange={e => setDraft({ ...draft, verification: e.target.value as typeof draft.verification })}>
                  {(["off","check","repair"] as const).map(mode =>
                    <option value={mode} key={mode}>{t(`verification.${mode}`)}</option>)}
                </select>
                <small className="muted">{t("verification.hint")}</small>
              </label>

              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={draft.smartContext}
                  onChange={(e) => setDraft({ ...draft, smartContext: e.target.checked })}
                />
                <span>{t("settings.smartContext")}</span>
              </label>

              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={draft.webSearchEnabled}
                  onChange={(e) => setDraft({ ...draft, webSearchEnabled: e.target.checked })}
                />
                <span>{t("settings.webSearch")}</span>
              </label>

              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={draft.ui.showSpeedInHeader}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      ui: { ...draft.ui, showSpeedInHeader: e.target.checked },
                    })
                  }
                />
                <span>{t("settings.showSpeedInHeader")}</span>
              </label>

              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={draft.ui.showGpuInHeader}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      ui: { ...draft.ui, showGpuInHeader: e.target.checked },
                    })
                  }
                />
                <span>{t("settings.showGpuInHeader")}</span>
              </label>
            </div>
          )}
        </div>

        <div className="modal-footer">
          {saveError && <small role="alert" className="settings-error">{saveError}</small>}
          <button className="btn btn-secondary" disabled={saving || clusterBusy} onClick={() => setOpen(false)}>
            {t("app.cancel")}
          </button>
          <button className="btn btn-primary" disabled={saving || clusterBusy} onClick={() => void handleSave()}>
            {t("app.save")}
          </button>
        </div>
      </div>
    </div>
  );
};
