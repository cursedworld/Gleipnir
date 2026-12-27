import { resolveEngine } from "../core/basaltEngine";
import { cpuBudget, cpuReserve } from "../core/cpu";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { criticalMemory, launchBudget, VRAM_PRESETS, vramReserve, vramThreshold } from "../core/resourceGuard";
import { useAppStore } from "../store/appStore";

export function ResourceGuard() {
  const { t } = useTranslation();
  const resources = useAppStore((s) => s.resources);
  const refresh = useAppStore((s) => s.refreshResources);
  const model = useAppStore((s) => s.settings.model);
  const status = useAppStore((s) => s.modelStatus);
  const alert = useAppStore((s) => s.guardAlert);
  const active = status.state === "ready" || status.state === "starting";
  const managed = model.provider === "basalt" || model.provider === "strata";
  const bridge = useAppStore(s => s.bridge);
  const installing = useAppStore(s => s.setup.running);
  const sm = resources?.computeCapability;
  const [resolved, setResolved] = useState<string>();
  useEffect(() => {
    let live = true;
    setResolved(undefined);
    if (model.provider === "basalt" && !installing)
      void resolveEngine(bridge, model.scriptPath, sm, model.speedProfile).then(path => { if (live) setResolved(path); });
    return () => { live = false; };
  }, [bridge, model.provider, model.scriptPath, sm, model.speedProfile, installing]);
  const scriptPath = status.basaltExecutable ?? resolved ?? model.scriptPath;
  const budget = resources && launchBudget(resources, {...model, scriptPath}, managed);
  const cpu = model.provider==="cpu";
  const [kvBytes,setKvBytes] = useState<number|null>();
  const [size,setSize] = useState<number>();
  useEffect(()=>{
    let cancelled=false;
    setSize(undefined);
    setKvBytes(undefined);
    if(cpu && model.scriptPath) void useAppStore.getState().bridge.fsStat(model.scriptPath)
      .then(async file=>{
        if(cancelled || !file.is_file)return;
        const bytes=await useAppStore.getState().bridge.ggufKvBytes?.(model.scriptPath);
        if(!cancelled){setSize(file.size);setKvBytes(bytes)}
      })
      .catch(()=>{ /* Launch reports unavailable files. */ });
    return ()=>{cancelled=true;};
  },[cpu,model.scriptPath]);
  const minRam=cpu?cpuReserve(model):model.minRamMiB;
  const required=cpu && size ? cpuBudget(model,size,kvBytes) : undefined;
  const blocked=required && resources && resources.ramFree<required
    ? `RAM ${resources.ramFree} / ${required} MiB` : budget?.blocked;
  const reserve = vramReserve(model);
  const threshold = vramThreshold(model);
  const critical = resources && criticalMemory(resources, managed && threshold > 0,cpu?cpuReserve(model):1024);
  useEffect(() => { void refresh(); }, [refresh]);
  const cpuTuning = useAppStore((s) => !!s.cpuTune?.running);
  const change = async (patch: Partial<typeof model>) => {
    const { settings, updateSettings } = useAppStore.getState();
    await updateSettings({ ...settings, model: { ...settings.model, ...patch } });
    void refresh();
  };
  const safeChange = (patch: Partial<typeof model>) => {
    void change(patch).catch(() => {});
  };
  const label = (n: number) => n % 1024 ? `${n} MiB` : `${n / 1024} GiB`;
  const presets = [...new Set([...VRAM_PRESETS, reserve])].sort((a, b) => a - b);

  return (
    <section className="resource-guard">
      <div className="info-row">
        <strong>{t("guard.title")}</strong>
        <button className="icon-btn" title={t("app.refresh")} onClick={() => void refresh()}>↻</button>
      </div>
      {!cpu && resources?.gpuName && <div className="muted">
        {resources.gpuName}{resources.computeCapability && ` · SM ${resources.computeCapability}`}
      </div>}
      <div className="guard-stats" style={cpu?{gridTemplateColumns:"1fr"}:undefined}>
        {(["ram", "vram"] as const).map((name) => {
          const free = resources?.[`${name}Free`];
          const total = resources?.[`${name}Total`];
          const gpu = name === "vram";
          if(gpu && model.provider==="cpu") return null;

          return (
            <div key={name}>
              <div className="muted">{name.toUpperCase()} · {t("guard.free")}</div>
              <div className="guard-value mono">
                {free != null && total ? `${(free/1024).toFixed(1)} / ${(total/1024).toFixed(1)} GiB` : "—"}
              </div>
              <meter min={0} max={total || 1} value={free ?? 0} low={gpu ? threshold : minRam} optimum={total || 1} />
              {!gpu ? (
                <label className="guard-min">
                  {t(cpu?"cpu.reserve":"guard.min")}
                  <select disabled={cpuTuning} value={minRam} onChange={(e) => safeChange(cpu
                    ? {cpu:{...model.cpu??{numa:"auto",threads:0},reserveMiB:Number(e.target.value)}}
                    : {minRamMiB:Number(e.target.value)})}>
                    {[2, 4, 6, 8, 12, 16, 24, 32].map((n) =>
                      <option key={n} value={n * 1024}>{n} GiB</option>)}
                  </select>
                </label>
              ) : managed && (
                <label className="guard-min">
                  {t("guard.min")}
                  <select disabled={cpuTuning} value={model.minVramMiB ?? "linked"}
                    onChange={(e) => {
                      const choice = e.target.value;
                      if (choice === "linked") safeChange({ minVramMiB: null });
                      else if (choice.startsWith("link:")) {
                        safeChange({ minVramMiB: null, customVramReserveMib: Number(choice.slice(5)) });
                      } else safeChange({ minVramMiB: Number(choice) });
                    }}>
                    <option value="0">{t("guard.off")}</option>
                    <optgroup label={t("guard.sync")}>
                      <option value="linked">{t("guard.linked", { size: label(reserve) })}</option>
                      {presets.filter((n) => n < 2048 && n !== model.customVramReserveMib).map((n) =>
                        <option key={n} value={`link:${n}`}>{label(n)}</option>)}
                    </optgroup>
                    <optgroup label={t("guard.fixed")}>
                      {[2, 4, 6, 8, 10, 12, 16, 24].map((n) =>
                        <option key={n} value={n * 1024}>{n} GiB</option>)}
                    </optgroup>
                  </select>
                </label>
              )}
            </div>
          );
        })}
      </div>
      {managed && (
        <label className="guard-min">
          {t("guard.reserve")}
          <select disabled={cpuTuning} value={model.customVramReserveMib ?? "auto"}
            onChange={(e) => safeChange({ customVramReserveMib: e.target.value === "auto" ? null : Number(e.target.value) })}>
            <option value="auto">{t("guard.auto")}</option>
            {presets.map((n) => <option key={n} value={n}>{label(n)}</option>)}
          </select>
        </label>
      )}
      <div className="muted">{cpu ? required ? t("cpu.estimate",{size:label(required)}) : t("cpu.guard") : t("guard.explain")}</div>
      <div role="status" className="guard-warning">
        {alert || (active
          ? critical ? t("guard.critical") : status.launchedEcoMode ? t("guard.ecoActive") : ""
          : blocked ? t("guard.blocked", { reason: blocked })
          : budget?.reduce ? t("guard.eco", { size: label(vramReserve(model, true)) }) : "")}
      </div>
    </section>
  );
}
