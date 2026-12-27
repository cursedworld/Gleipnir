import { BasaltSpeed } from "./BasaltSpeed";
import { PerformancePanel } from "./PerformancePanel";
import { ModelDiagnostics } from "./ModelDiagnostics";
import { CpuFields, CpuPerformance } from "./CpuPerformance";
import { linux } from "../core/platform";
import { cpuThreadLimit, cpuLabel, cpuThreads, type CpuInfo, type CpuOptions } from "../core/cpu";
import React, { useCallback, useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { useTranslation } from "react-i18next";
import { computeVramPlan } from "../core/model";
import { engineLabel, engineProblem, gpuEngine } from "../core/basaltEngine";
import {
  CONTEXT_PRESETS,
  formatContextPreset,
  MODEL_TEMPLATES,
  type LocalModelProfile,
  type LocalModelProvider,
} from "../core/settings";
import { useAppStore } from "../store/appStore";
import { BasaltSetupPanel, useDraftStatus } from "./BasaltSetup";
import { ResourceGuard } from "./ResourceGuard";
import { HardwareMonitor } from "./HardwareMonitor";

export const ModelTab: React.FC = () => {
  const { t } = useTranslation();
  const generationSlots=useAppStore(s=>s.generationSlots??1);
  const slotWarning=useAppStore(s=>s.slotWarning);
  const modelStatus = useAppStore((s) => s.modelStatus);
  const monitorMetrics = useAppStore((s) => s.monitorMetrics);
  const modelSettings = useAppStore((s) => s.settings.model);
  const draftStatus = useDraftStatus(modelSettings.provider === "basalt" ? modelSettings.basaltModelPath : undefined);
  const draftTokens = modelStatus.basaltPlan?.spec ?? modelSettings.specTokens ?? 8;
  const models = useAppStore((s) => s.settings.models);
  const activeModelId = useAppStore((s) => s.settings.activeModelId);
  const isRunning = useAppStore((s) => s.isRunning);
  const pendingRestartForContext = useAppStore((s) => s.pendingRestartForContext);

  const setContextPreset = useAppStore((s) => s.setContextPreset);
  const switchActiveModel = useAppStore((s) => s.switchActiveModel);
  const addModelProfile = useAppStore((s) => s.addModelProfile);
  const updateModelProfile = useAppStore((s) => s.updateModelProfile);
  const deleteModelProfile = useAppStore((s) => s.deleteModelProfile);
  const startModel = useAppStore((s) => s.startModel);
  const stopModel = useAppStore((s) => s.stopModel);
  const restartModel = useAppStore((s) => s.restartModel);
  const getModelLogTail = useAppStore((s) => s.getModelLogTail);
  const refreshStrataMetrics = useAppStore((s) => s.refreshStrataMetrics);

  const [logsOpen, setLogsOpen] = useState(false);
  const [logs, setLogs] = useState("");
  const [busyAction, setBusyAction] = useState<"start" | "stop" | "restart" | "switch" | null>(
    null,
  );

  // Add / Edit local model form state
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [mName, setMName] = useState("");
  const [mProvider, setMProvider] = useState<LocalModelProvider>("strata");
  const [mBaseUrl, setMBaseUrl] = useState("http://127.0.0.1:8088/v1");
  const [mScriptPath, setMScriptPath] = useState("");
  const sm = useAppStore(s => s.resources?.computeCapability);
  const [suggestedEngine, suggestEngine] = useState("");
  useEffect(() => {
    if (formOpen && mProvider === "basalt" && !mScriptPath && suggestedEngine)
      setMScriptPath(suggestedEngine);
  }, [formOpen, mProvider, mScriptPath, suggestedEngine]);
  const [mPack, setMPack] = useState("");
  const [mArgsText, setMArgsText] = useState("--server-only");
  const [mModelIdOverride, setMModelIdOverride] = useState("");
  const [mMaxContext, setMMaxContext] = useState(65536);

  const [cpu, setCpu] = useState<CpuOptions>({threads:0,numa:"auto"});
  const [hardware,setHardware] = useState<CpuInfo>();
  useEffect(()=>{
    if(mProvider!=="cpu" && modelSettings.provider!=="cpu")return;
    let cancelled=false;
    void useAppStore.getState().bridge.cpuInfo?.()
      .then(info=>{if(!cancelled)setHardware(info);})
      .catch(()=>{if(!cancelled)setHardware(undefined);});
    return ()=>{cancelled=true;};
  },[mProvider,modelSettings.provider,modelStatus.state,formOpen]);
  const setup = useAppStore(s => s.setup);
  const switchEngine = useAppStore(s => s.switchEngine);
  const alternate = models.find(m => m.provider === (modelSettings.provider === "basalt" ? "strata" : "basalt"));
  const activeProfile = models.find((m) => m.id === activeModelId) ?? models[0];

  const runAction = async (
    kind: "start" | "stop" | "restart" | "switch",
    fn: () => Promise<void>,
  ) => {
    if (busyAction) return;
    setBusyAction(kind);
    try {
      await fn();
    } finally {
      setBusyAction(null);
    }
  };

  const logRevision = React.useRef(0);
  const refreshLogs = useCallback(async () => {
    const revision=++logRevision.current;
    try {
      const tail = await getModelLogTail(120);
      if (revision===logRevision.current) setLogs(tail);
    } catch {
      // ignore
    }
  }, [getModelLogTail]);

  useEffect(() => {
    void refreshStrataMetrics();
  }, [refreshStrataMetrics, activeModelId]);

  useEffect(() => {
    logRevision.current++;
    setLogs("");
    if (!logsOpen || !modelSettings.writeLogs) return;
    void refreshLogs();
    const timer = setInterval(() => void refreshLogs(), 3000);
    return () => clearInterval(timer);
  }, [logsOpen, refreshLogs, modelSettings.writeLogs, activeModelId]);

  const applyTemplate = (tplId: string) => {
    const tpl = MODEL_TEMPLATES.find((x) => x.id === tplId);
    if (!tpl) return;
    setMName(tpl.defaults.name);
    setMProvider(tpl.defaults.provider);
    setCpu(tpl.defaults.cpu??{threads:0,numa:"auto"});
    setMBaseUrl(tpl.defaults.baseUrl);
    setMScriptPath(tpl.provider === "basalt" ? suggestedEngine : tpl.defaults.scriptPath);
    setMPack(tpl.defaults.basaltModelPath ?? "");
    setMArgsText(tpl.defaults.scriptArgs.join(" "));
    setMModelIdOverride(tpl.defaults.modelIdOverride ?? "");
    setMMaxContext(tpl.defaults.maxContext);
  };

  const openAddForm = () => {
    setFormError("");
    setEditingId(null);
    applyTemplate("cpu");
    setFormOpen(true);
  };

  const openEditForm = () => {
    setFormError("");
    if (!activeProfile) return;
    setEditingId(activeProfile.id);
    setMName(activeProfile.name);
    setMProvider(activeProfile.provider);
    setCpu(activeProfile.cpu??{threads:0,numa:"auto"});
    setMBaseUrl(activeProfile.baseUrl);
    setMScriptPath(activeProfile.scriptPath);
    setMPack(activeProfile.basaltModelPath ?? "");
    setMArgsText(activeProfile.scriptArgs.join(" "));
    setMModelIdOverride(activeProfile.modelIdOverride ?? "");
    setMMaxContext(activeProfile.maxContext);
    setFormOpen(true);
  };

  const handleBrowseScript = async () => {
    try {
      const selected = await open({
        multiple: false,
        directory: false,
        filters: mProvider==="cpu" ? [{name:"GGUF",extensions:["gguf"]}] : linux ? undefined : [{ name: "Scripts / Executables", extensions: mProvider === "basalt" ? ["exe"] : ["cmd", "bat", "ps1", "exe"] }],
      });
      if (typeof selected === "string" && selected) {
        setMScriptPath(selected);
        if(mProvider==="cpu" && mName==="llama.cpp CPU")
          setMName(selected.split(/[\\/]/).pop()!.replace(/\.gguf$/i,""));
        if (!mName.trim() || mName === "Strata Local Model" || mName === "llama.cpp Server") {
          const parts = selected.split(/[\\/]/).filter(Boolean);
          const parent = parts.length >= 2 ? parts[parts.length - 2] : parts[0];
          if (parent) setMName(parent);
        }
      }
    } catch {
      // ignore
    }
  };

  const [formError, setFormError] = useState("");
  const handleSaveModelForm = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = mName.trim() || "Local Model";
    const parsedArgs = mArgsText.trim() ? mArgsText.trim().split(/\s+/) : [];
    const baseTemplate =
      editingId && activeProfile?.provider === mProvider
        ? activeProfile
        : (MODEL_TEMPLATES.find((x) => x.provider === mProvider) ?? MODEL_TEMPLATES[0]).defaults;

    const canFirst = !!(hardware?.firstMask && hardware.firstCores > 0);
    const canDual = !!(hardware?.domains && hardware.domains.length === 2 && hardware.sockets === 2 && hardware.logical >= 2);
    const savedCpu = mProvider === "cpu"
      ? ((cpu.numa === "first" && !canFirst) || (cpu.numa === "dual" && !canDual) ? { ...cpu, numa: "auto" as const } : cpu)
      : undefined;
    const payload: Omit<LocalModelProfile, "id"> = {
      ...baseTemplate,
      name: cleanName,
      provider: mProvider,
      cpu: savedCpu,
      baseUrl: mBaseUrl.trim(),
      scriptPath: mScriptPath.trim(),
      scriptArgs: mProvider === "basalt" ? [] : parsedArgs,
      basaltModelPath: mProvider === "basalt" ? mPack.trim() : undefined,
      modelIdOverride: mModelIdOverride.trim() || undefined,
      maxContext: mMaxContext,
    };

    try {
      if (editingId) {
        await updateModelProfile({ ...payload, id: editingId });
      } else {
        await runAction("switch", async () => {
          await addModelProfile(payload, true);
        });
      }
      setFormOpen(false);
      setFormError("");
    } catch (error) { setFormError(String(error)); }
  };

  const canFirstSocket = !!(hardware?.firstMask && hardware.firstCores > 0);
  const canDualSocket = !!(hardware?.domains && hardware.domains.length === 2 && hardware.sockets === 2 && hardware.logical >= 2);
  const effectiveCpu: CpuOptions =
    (cpu.numa === "first" && !canFirstSocket) || (cpu.numa === "dual" && !canDualSocket)
      ? { ...cpu, numa: "auto" }
      : cpu;
  const statusLabel = t(`model.${modelStatus.state}`);
  const isStrata = modelSettings.provider === "strata";
  const vramPlan = computeVramPlan(modelSettings.maxContext, {
    ecoMode: modelSettings.ecoMode,
    kvFormat: modelSettings.kvFormat,
    customVramReserveMib: modelSettings.customVramReserveMib,
  });

  return (
    <div className="model-tab">
      {modelSettings.provider==="basalt" && !modelSettings.speedProfile && modelSettings.slotMode && modelSettings.slotMode!=="single" &&
        <div className="info-card">
          {t("workers.slots")} · {generationSlots}/{modelStatus.serverSlots??1}
          <small style={{display:"block"}}>{slotWarning?t("workers.warning"):t("workers.hint")}</small>
        </div>}
      <div className="info-card">
        <div className="model-switcher-row">
          <select
            className="text-input model-switcher-select"
            value={activeModelId}
            disabled={formOpen || setup.running || busyAction !== null || isRunning}
            onChange={(e) => {
              const targetId = e.target.value;
              void runAction("switch", () => switchActiveModel(targetId));
            }}
          >
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name} ({m.provider==="cpu" ? "GGUF" : m.provider === "strata" ? "Strata" : m.provider === "basalt" ? "Basalt" : "API"})
              </option>
            ))}
          </select>
          <button
            type="button"
            className="btn btn-secondary btn-xs"
            title={t("models.add")}
            disabled={isRunning || setup.running || busyAction !== null}
            onClick={openAddForm}
          >
            +
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-xs"
            title={t("models.edit")}
            disabled={isRunning || setup.running || busyAction !== null}
            onClick={openEditForm}
          >
            ✎
          </button>
          {models.length > 1 && (
            <button
              type="button"
              className="btn btn-danger btn-xs"
              title={t("app.delete")}
              disabled={setup.running || busyAction !== null || isRunning}
              onClick={() => void runAction("switch", () => deleteModelProfile(activeModelId))}
            >
              ×
            </button>
          )}
        </div>

        {alternate && modelSettings.provider!=="cpu" && modelSettings.provider !== "openai-compatible" &&
          <button className="btn btn-secondary btn-xs basalt-path"
            disabled={!!busyAction || isRunning || setup.running || modelStatus.state === "starting" ||
              (modelStatus.state === "ready" && modelStatus.launchedMaxContext === null)}
            onClick={() => void runAction("switch", () => switchEngine(alternate.id))}>
            {t(modelStatus.state === "ready" ? "basalt.restartWith" : "basalt.switch")} → {alternate.name}
          </button>}
        {modelSettings.provider==="basalt" && <><BasaltSpeed/>{!modelSettings.speedProfile && <PerformancePanel/>}</>}
        <ModelDiagnostics key={[activeModelId, modelSettings.baseUrl, modelSettings.maxContext, modelSettings.modelIdOverride].join("|")} />
        <BasaltSetupPanel onEngine={suggestEngine} locked={!!busyAction || isRunning || ["starting", "ready"].includes(modelStatus.state)} />
        {modelSettings.provider==="cpu" && <div className="muted" style={{overflowWrap:"anywhere"}}>
          {hardware && <>{t("cpu.hardware",{...hardware})} · {cpuLabel(hardware)}<br/></>}
          {modelSettings.scriptPath || t("cpu.select")}
        </div>}

        {formOpen && (
          <form className="model-form-card" onSubmit={(e) => void handleSaveModelForm(e)}>
            {formError && <div role="alert" className="notice-bar notice-error">{formError}</div>}
            <div className="mcp-form-head">
              <strong>{editingId ? t("models.edit") : t("models.add")}</strong>
              <button type="button" className="icon-btn" onClick={() => setFormOpen(false)}>
                ×
              </button>
            </div>

            {!editingId && (
              <div className="mcp-preset-row">
                {MODEL_TEMPLATES.filter(x=>!linux || x.id!=="strata").map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    className="preset-pill"
                    onClick={() => applyTemplate(tpl.id)}
                  >
                    {tpl.label}
                  </button>
                ))}
              </div>
            )}

            <div className="form-row-2">
              <label className="form-field">
                <span>{t("models.name")}</span>
                <input
                  className="text-input"
                  value={mName}
                  onChange={(e) => setMName(e.target.value)}
                />
              </label>

              <label className="form-field">
                <span>{t("models.provider")}</span>
                <select
                  className="text-input"
                  value={mProvider}
                  onChange={(e) => {
                    const next = e.target.value as LocalModelProvider;
                    if (next !== mProvider) {
                      applyTemplate(next === "openai-compatible" ? "llamacpp" : next);
                    } else setMProvider(next);
                  }}
                >
                  <option value="basalt">Basalt · Qwen4</option>
                  <option value="cpu">CPU · llama.cpp (GGUF)</option>
                  {!linux && <option value="strata">Strata (Qwen4 / .cmd)</option>}
                  <option value="openai-compatible">OpenAI-compatible (llama.cpp / Ollama / LM Studio)</option>
                </select>
              </label>
            </div>

            <label className="form-field">
              <span>{t("settings.baseUrl")}</span>
              <input
                className="text-input mono"
                required value={mBaseUrl}
                onChange={(e) => setMBaseUrl(e.target.value)}
              />
            </label>

            <label className="form-field">
              <span>{mProvider==="cpu" ? "GGUF" : mProvider === "basalt" ? t("basalt.executable", {file: linux ? "bin/basalt" : "basalt.exe"}) : t("models.scriptOptional")}</span>
              <div className="input-with-btn">
                <input
                  className="text-input mono"
                  required={mProvider === "basalt" || mProvider==="cpu"}
                  placeholder={mProvider==="cpu" ? "…/model.gguf" : linux ? "…/bin/basalt" : mProvider === "basalt" ? "…\\bin\\basalt.exe" : "…\\Start.cmd"}
                  value={mScriptPath}
                  onChange={(e) => setMScriptPath(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  onClick={() => void handleBrowseScript()}
                >
                  …
                </button>
              </div>
            </label>

            {mProvider === "basalt" && <div className="muted">
              {mScriptPath && !engineProblem(mScriptPath, sm)
                ? engineLabel(mScriptPath) + " · " + t("basalt.choosePack")
                : gpuEngine(sm) === "sm80" ? t("basalt.custom80") : t("basalt.chooseEngine")}
              {suggestedEngine && suggestedEngine !== mScriptPath &&
                <button type="button" className="btn btn-secondary btn-xs" onClick={() => setMScriptPath(suggestedEngine)}>
                  {t("basalt.useAuto")} · {engineLabel(suggestedEngine)}
                </button>}
            </div>}
            <div className="form-row-2">
              <label className="form-field">
                {mProvider==="cpu" ? <>
                  <span>{t("cpu.threads")}</span>
                  <input className="text-input" type="number" min={0} max={hardware ? cpuThreadLimit(hardware,effectiveCpu).max : 1024}
                    value={cpu.threads||""} placeholder={hardware ? t("cpu.auto",{n:cpuThreads(hardware,{...effectiveCpu,threads:0})}) : "Auto"}
                    onChange={e=>setCpu({...cpu,threads:Number(e.target.value)})}/>
                </> : mProvider === "basalt" ? <>
                  <span>{t("models.basaltPack")}</span>
                  <div className="input-with-btn">
                    <input required className="text-input mono" value={mPack}
                      onChange={e => setMPack(e.target.value)} placeholder="Qwen4.basalt" />
                    <button type="button" className="btn btn-secondary btn-xs" onClick={async () => {
                      const file = await open({ multiple: false, filters: [{ name: "Basalt", extensions: ["basalt"] }] });
                      if (typeof file === "string") setMPack(file);
                    }}>…</button>
                  </div>
                </> : <>
                <span>{t("settings.scriptArgs")}</span>
                <input
                  className="text-input mono"
                  value={mArgsText}
                  onChange={(e) => setMArgsText(e.target.value)}
                />
                </>}
              </label>

              <label className="form-field">
                <span>{t("models.modelIdOverride")}</span>
                <input
                  className="text-input mono"
                  placeholder="auto"
                  value={mModelIdOverride}
                  onChange={(e) => setMModelIdOverride(e.target.value)}
                />
              </label>
            </div>

            {mProvider==="cpu" && <CpuFields hardware={hardware} cpu={cpu} change={setCpu}/>}
            <label className="form-field">
              <span>{t("settings.maxContext")}</span>
              <select
                className="text-input"
                value={mMaxContext}
                onChange={(e) => setMMaxContext(Number(e.target.value) || 65536)}
              >
                {CONTEXT_PRESETS.map((p) => (
                  <option key={p} value={p}>
                    {formatContextPreset(p)} ({p.toLocaleString()})
                  </option>
                ))}
              </select>
            </label>

            <div className="btn-row">
              <button type="submit" disabled={isRunning || setup.running} className="btn btn-primary btn-xs">
                {t("app.save")}
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                onClick={() => setFormOpen(false)}
              >
                {t("app.cancel")}
              </button>
            </div>
          </form>
        )}

        {!formOpen&&modelSettings.provider==="cpu"&&<CpuPerformance key={activeModelId} hardware={hardware}/>}
        <ResourceGuard />
        <div className="info-row">
          <span className={`status-badge state-${modelStatus.state}`}>
            <span className={`dot dot-${modelStatus.state}`} />
            {statusLabel}
          </span>
          <div className="btn-row">
            <button
              className="btn btn-primary btn-xs"
              disabled={
                (modelSettings.provider==="cpu" && (isRunning||!modelSettings.scriptPath)) ||
                setup.running || busyAction !== null ||
                modelStatus.state === "starting" ||
                modelStatus.state === "ready"
              }
              onClick={() => void runAction("start", startModel)}
            >
              ▶ {t("model.start")}
            </button>
            <button
              className="btn btn-danger btn-xs"
              disabled={setup.running || busyAction !== null || modelStatus.state === "stopped"}
              onClick={() => void runAction("stop", stopModel)}
            >
              ■ {t("model.stop")}
            </button>
            {(pendingRestartForContext ||
              modelStatus.state === "ready" ||
              modelStatus.state === "error") && (
              <button
                className="btn btn-secondary btn-xs"
                disabled={isRunning || setup.running || busyAction !== null}
                onClick={() => void runAction("restart", restartModel)}
              >
                ↻ {t("model.restart")}
              </button>
            )}
          </div>
        </div>

        <div className="info-row">
          <span className="muted">{t("model.contextLimit")}</span>
          <div className="ctx-preset-row">
            {CONTEXT_PRESETS.map((preset) => (
              <button
                key={preset}
                className={`preset-pill ${modelSettings.maxContext === preset ? "active" : ""}`}
                onClick={() => void setContextPreset(preset).catch(() => {})}
              >
                {formatContextPreset(preset)}
              </button>
            ))}
            {isStrata && (
              <span className="muted">
                · {modelSettings.kvFormat} ·{" "}
                {(modelStatus.launchedEcoMode ?? modelSettings.ecoMode) ? t("model.profileEco") : t("model.profileFull")}
                {monitorMetrics?.engine.images
                  ? " · Vision ✓"
                  : modelSettings.visionEnabled
                    ? " · Vision"
                    : ""}
              </span>
            )}
          </div>
        </div>

        {isStrata ? (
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
          </div>
        ) : (
          <div className="vram-plan-box">
            <div className="vram-plan-title">{t("models.endpoint")}</div>
            <div className="vram-plan-text">
              {modelSettings.provider === "basalt" && <div>
                {engineLabel(modelStatus.basaltExecutable ?? modelSettings.scriptPath)} · {modelStatus.basaltPlan?.kv ?? modelSettings.kvFormat}
                {" · "}DFlash2 ×{draftTokens}
                {draftStatus === "draft" && draftTokens >= 2 && " · Draft Vocabulary 24k"}
                {modelStatus.basaltPlan && <div>
                  KV · {modelStatus.basaltPlan["kv-resident"] ?? t("basalt.elastic")} ·
                  {" "}{t("guard.reserve")} {modelStatus.basaltPlan["vram-reserve-mib"]} MiB
                  {modelStatus.basaltPlan["route-tail-skip"] && " · Turbo"}
                  {modelStatus.basaltPlan["adapt-swaps"] && ` · MoE ×${modelStatus.basaltPlan["adapt-swaps"]}`}
                </div>}
              </div>}
              {modelSettings.baseUrl}
              {modelStatus.modelId ? ` · ${modelStatus.modelId}` : ""}
            </div>
          </div>
        )}

        {modelStatus.error && <div className="notice-bar notice-error">{modelStatus.error}</div>}
      </div>

      {modelSettings.provider !== "openai-compatible" && <HardwareMonitor metrics={monitorMetrics} />}

      {modelSettings.writeLogs && <div className="log-collapsible">
        <button className="pane-toolbar log-toggle-btn" onClick={() => setLogsOpen((v) => !v)}>
          <span>
            {logsOpen ? "▾" : "▸"} {t("model.logs")}
          </span>
          {logsOpen && (
            <span
              className="icon-btn"
              onClick={(e) => {
                e.stopPropagation();
                void refreshLogs();
              }}
              title={t("app.refresh")}
            >
              ↻
            </span>
          )}
        </button>
        {logsOpen && <pre className="log-pre log-pre-compact">{logs || t("model.noLogs")}</pre>}
      </div>}
    </div>
  );
};
