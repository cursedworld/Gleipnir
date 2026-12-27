import { engineKind, engineName, gpuEngine, installationRoot } from "../core/basaltEngine";
import { linux } from "../core/platform";
import { basaltRoot, currentHome } from "../core/userPaths";
import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { useTranslation } from "react-i18next";
import type { DraftStatus } from "../core/bridge";
import { BASALT_PACK, SWIFT_PACK, basenameOfPath, samePack, installedEngines } from "../core/settings";
import { useAppStore } from "../store/appStore";

export function useDraftStatus(pack?: string) {
  const bridge = useAppStore(s => s.bridge);
  const running = useAppStore(s => s.setup.running);
  const [result, setResult] = useState<{ pack: string; status: DraftStatus }>();
  useEffect(() => {
    let active = true;
    setResult(undefined);
    if (!running && pack && bridge.basaltDraftStatus) {
      void bridge.basaltDraftStatus(pack).then(status => {
        if (active) setResult({ pack, status });
      }).catch(() => {});
    }
    return () => { active = false; };
  }, [bridge, pack, running]);
  return result && result.pack === pack ? result.status : "other";
}

export function BasaltSetupPanel({ locked, onEngine }: { locked: boolean; onEngine: (exe: string) => void }) {
  const sm = useAppStore(s => s.resources?.computeCapability);
  const gpu = useAppStore(s => s.resources?.gpuName);
  const detected = gpuEngine(sm);
  const engine = detected === "sm80" ? undefined : detected;
  const { t } = useTranslation();
  const setup = useAppStore(s => s.setup);
  const prepare = useAppStore(s => s.setupBasalt);
  const bridge = useAppStore(s => s.bridge);
  const selected = useAppStore(
    s => s.settings.model.basaltModelPath || s.settings.models.find(m => m.basaltModelPath)?.basaltModelPath,
  );
  const profile = useAppStore(s => s.settings.models.find(m => m.id === s.settings.activeModelId));
  const change = useAppStore(s => s.updateModelProfile);
  const [engines, setEngines] = useState<Awaited<ReturnType<typeof installedEngines>>>([]);
  const [chosenRoot, setRoot] = useState<string>();
  const [choice, setChoice] = useState<"q5" | "swift">();
  const activeSwift = samePack(basenameOfPath(selected ?? ""), SWIFT_PACK);
  const variant = choice ?? (activeSwift ? "swift" : "q5");
  const [home, setHome] = useState("");
  useEffect(() => {
    let active = true;
    void currentHome(bridge).then(dir => { if (active) setHome(dir); });
    return () => { active = false; };
  }, [bridge]);
  const profileRoot = profile?.provider === "basalt" ? installationRoot(profile.scriptPath) : undefined;
  const managed = [installationRoot(setup.exe ?? ""), profileRoot].find(dir => dir && /[\\/]Basalt-Ada$/i.test(dir));
  const root = chosenRoot ?? managed ?? basaltRoot(home, selected);
  const filename = variant === "swift" ? SWIFT_PACK : BASALT_PACK;
  const status = useDraftStatus(!linux && root ? `${root}\\models\\${filename}` : undefined);
  useEffect(() => {
    let active = true;
    setEngines([]);
    if (root && !setup.running && engine)
      void installedEngines(bridge, root).then(list => {
        if (active) setEngines(list.filter(e => engineKind(e.exe) === engine));
      });
    return () => { active = false; };
  }, [bridge, root, setup.running, engine]);
  const current = engines.find(e => samePack(profile?.scriptPath, e.exe));
  const suggested = current?.exe ?? engines[0]?.exe ?? "";
  useEffect(() => { onEngine(suggested); }, [suggested, onEngine]);
  useEffect(() => {
    setChoice(undefined);
    setRoot(undefined);
  }, [selected]);
  const changing = setup.action === "draft" || setup.action === "restore";
  const [gguf, setGguf] = useState("");
  const [donor, setDonor] = useState("");
  const disabled = setup.running || locked || !root || !engine;
  const choose = async (ext?: string) => {
    let path: string | string[] | null = null;
    try {
      path = await open(ext ? { multiple: false, filters: [{ name: ext, extensions: [ext] }] } :
        { directory: true, multiple: false });
    } catch {
      return;
    }
    if (typeof path !== "string") return;
    if (ext === "gguf") setGguf(path);
    else if (ext) setDonor(path);
    else {
      const clean = path.replace(/[\\/]+$/, "");
      setRoot(/[\\/]Basalt-Ada$/i.test(clean) ? clean : clean + (linux ? "/" : "\\") + "Basalt-Ada");
    }
  };
  return <details className="basalt-box">
    <summary>{t("basalt.setup")}{engine && " · " + engineName(engine)}{setup.running && " …"}</summary>
    <div className="basalt-actions">
      <strong>{gpu || "GPU 0"} · SM {sm ?? "?"}</strong>
      <div className="muted">{engine
        ? t(linux ? "basalt.needLinux" : "basalt.need")
        : t(detected === "sm80" ? "basalt.custom80" : "basalt.unsupported")}</div>
      {engine && <div className="muted">{t(suggested ? "basalt.found" : "basalt.missing", {engine:engineName(engine)})}</div>}
      {profile?.provider === "basalt" && engines.length > 0 && <label className="form-field">
        <span>{t("basalt.engine")}</span>
        <select className="text-input" disabled={disabled} value={current?.exe ?? ""}
          onChange={event => {
            const engine = engines.find(e => e.exe === event.target.value);
            if (engine) void change({...profile, scriptPath:engine.exe});
          }}>
          {!current && <option value="">{profile.scriptPath}</option>}
          {engines.map(e => <option key={e.exe} value={e.exe}>{e.name}</option>)}
        </select>
        <small className="muted">{t("basalt.engineInfo")}</small>
      </label>}
      <button className="btn btn-secondary btn-xs basalt-path" disabled={setup.running || locked}
        title={t("basalt.folder")} onClick={() => void choose()}>{root || t("basalt.folder")} …</button>
      {!linux && <select className="text-input" aria-label={t("basalt.variant")} value={variant}
        disabled={disabled} onChange={e => setChoice(e.target.value === "swift" ? "swift" : "q5")}>
        <option value="q5">Qwen4-35B · UD-Q5_K_XL</option>
        <option value="swift">Swift Heretic · UD-Q5_K_XL</option>
      </select>}
      <div className="mcp-preset-row">
        <button className="btn btn-secondary btn-xs" disabled={disabled}
          onClick={() => void prepare({ root, engine, action: "install" })}>
          {t("basalt.install")} {engine === "ampere" ? "Ampere 0.11" : engine ? "Ada 0.10" : ""}
        </button>
        {!linux && <button className="btn btn-primary btn-xs" disabled={disabled || status === "pending"}
          onClick={() => void prepare({ root, engine, variant, action: "pack" })}>
          {t(status !== "other" ? "basalt.verify" : variant === "swift" ? "basalt.downloadSwift" : "basalt.download")}
        </button>}
      </div>
      {status !== "other" && <div className="basalt-actions">
        <strong>Draft Vocabulary · {variant === "swift" ? "Swift Heretic Q5" : "Qwen4 Q5"}</strong>
        <div className="muted">{t(status === "pending" ? "basalt.interrupted" :
          status === "draft" ? "basalt.prepared" : "basalt.draftInfo")}</div>
        <button className="btn btn-secondary btn-xs" disabled={disabled}
          onClick={() => void prepare({ root, engine, variant, action: status === "original" ? "draft" : "restore" })}>
          {t(status === "original" ? "basalt.draft" : "basalt.restore")}
        </button>
      </div>}
      {!linux && <details>
        <summary>{t("basalt.convert")}</summary>
        <div className="basalt-actions">
          <div className="muted">{t("basalt.convertInfo")}</div>
          <button className="btn btn-secondary btn-xs basalt-path" disabled={disabled}
            onClick={() => void choose("gguf")}>{gguf || t("basalt.source")}</button>
          <button className="btn btn-secondary btn-xs basalt-path" disabled={disabled}
            onClick={() => void choose("basalt")}>{donor || t("basalt.donor")}</button>
          <button className="btn btn-primary btn-xs" disabled={disabled || !gguf || !donor}
            onClick={() => void prepare({ root, engine, action: "convert", gguf, donor })}>{t("basalt.convert")}</button>
        </div>
      </details>}
      {locked && <div className="muted">{t("basalt.stopFirst")}</div>}
      {setup.running && <><progress aria-label={t("basalt.setup")} />
        {changing ? <div className="muted">{t("basalt.updating")}</div> :
          <button className="btn btn-secondary btn-xs" onClick={() => void bridge.basaltCancel?.()}>{t("app.cancel")}</button>}
      </>}
      {setup.message && <div role="status" className={setup.error ? "notice-bar notice-error" : "muted"}>
        {setup.exe && "✓ "}{setup.message}
      </div>}
    </div>
  </details>;
}
