import { useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { useTranslation } from "react-i18next";
import { BASALT_ROOT } from "../core/settings";
import { useAppStore } from "../store/appStore";

export function BasaltSetupPanel({ locked }: { locked: boolean }) {
  const { t } = useTranslation();
  const setup = useAppStore(s => s.setup);
  const prepare = useAppStore(s => s.setupBasalt);
  const bridge = useAppStore(s => s.bridge);
  const [root, setRoot] = useState(BASALT_ROOT);
  const [gguf, setGguf] = useState("");
  const [donor, setDonor] = useState("");
  const disabled = setup.running || locked;
  const choose = async (ext?: string) => {
    const path = await open(ext ? { multiple: false, filters: [{ name: ext, extensions: [ext] }] } :
      { directory: true, multiple: false });
    if (typeof path !== "string") return;
    if (ext === "gguf") setGguf(path);
    else if (ext) setDonor(path);
    else setRoot(/\\Basalt-Ada$/i.test(path) ? path : path.replace(/[\\/]$/, "") + "\\Basalt-Ada");
  };
  return <details className="basalt-box">
    <summary>{t("basalt.setup")}{setup.running && " …"}</summary>
    <div className="basalt-actions">
      <div className="muted">{t("basalt.need")}</div>
      <button className="btn btn-secondary btn-xs basalt-path" disabled={disabled}
        title={t("basalt.folder")} onClick={() => void choose()}>{root} …</button>
      <div className="mcp-preset-row">
        <button className="btn btn-secondary btn-xs" disabled={disabled}
          onClick={() => void prepare({ root, action: "install" })}>{t("basalt.install")}</button>
        <button className="btn btn-primary btn-xs" disabled={disabled}
          onClick={() => void prepare({ root, action: "pack" })}>{t("basalt.download")}</button>
      </div>
      <details>
        <summary>{t("basalt.convert")}</summary>
        <div className="basalt-actions">
          <div className="muted">{t("basalt.convertInfo")}</div>
          <button className="btn btn-secondary btn-xs basalt-path" disabled={disabled}
            onClick={() => void choose("gguf")}>{gguf || t("basalt.source")}</button>
          <button className="btn btn-secondary btn-xs basalt-path" disabled={disabled}
            onClick={() => void choose("basalt")}>{donor || t("basalt.donor")}</button>
          <button className="btn btn-primary btn-xs" disabled={disabled || !gguf || !donor}
            onClick={() => void prepare({ root, action: "convert", gguf, donor })}>{t("basalt.convert")}</button>
        </div>
      </details>
      {locked && <div className="muted">{t("basalt.stopFirst")}</div>}
      {setup.running && <><progress aria-label={t("basalt.setup")} />
        <button className="btn btn-secondary btn-xs" onClick={() => void bridge.basaltCancel?.()}>{t("app.cancel")}</button></>}
      {setup.message && <div role="status" className={setup.error ? "notice-bar notice-error" : "muted"}>
        {setup.exe && "✓ "}{setup.message}
      </div>}
    </div>
  </details>;
}
