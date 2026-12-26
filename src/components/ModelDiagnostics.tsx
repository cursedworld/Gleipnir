import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { inspectEndpoint } from "../core/diagnostics";
import { useAppStore } from "../store/appStore";

export function ModelDiagnostics() {
  const { i18n } = useTranslation();
  const bridge = useAppStore(s => s.bridge);
  const model = useAppStore(s => s.settings.model);
  const [result,setResult] = useState("");
  const [busy,setBusy] = useState(false);
  const l = (ru:string,en:string) => i18n.language.startsWith("ru") ? ru : en;
  useEffect(() => { setResult(""); },[model.baseUrl,model.maxContext,model.modelIdOverride,i18n.language]);
  useEffect(() => {
    if (!busy) return;
    const controller = new AbortController();
    let active = true;
    const timer = setTimeout(()=>controller.abort(),6000);
    inspectEndpoint(bridge,model.baseUrl,model.modelIdOverride,model.maxContext,controller.signal).then(r=>{
      if (!active) return;
      const support = r.tools === "unknown" ? l("нет сведений","unknown") :
        r.tools === "yes" ? l("заявлены","advertised") : l("не поддерживаются","unsupported");
      setResult([
        "API · " + (r.found ? r.id : l("ID не найден","ID not found")),
        !r.found && (r.ids.join(", ") || l("Нет моделей","No models")),
        l("Инструменты","Tools") + " · " + support,
        l("Контекст профиля","Profile context") + " · " + model.maxContext +
          (r.context ? " / " + r.context : ""),
        r.oversized && l("Уменьшите контекст до лимита модели.","Reduce context to the model limit."),
        l("Только метаданные. Генерация не проверялась.","Metadata only. Generation not tested."),
      ].filter(Boolean).join("\n"));
    }).catch(e=>{if(active)setResult(l("Проверьте адрес API и состояние сервера. ","Check API URL and server status. ") +
      (String(e).match(/HTTP \d+/)?.[0] ?? ""));})
      .finally(()=>{if(active)setBusy(false);});
    return ()=>{ active=false;clearTimeout(timer);controller.abort(); };
  },[busy,bridge,model.baseUrl,model.maxContext,model.modelIdOverride,i18n.language]);
  return <div style={{marginBlock:8}}>
    <button type="button" className="btn btn-secondary btn-xs" disabled={busy}
      onClick={()=>{setResult("");setBusy(true);}}>{busy ? "…" : l("Проверить API и модель","Check API and model")}</button>
    {result && <div role="status" className="muted" style={{whiteSpace:"pre-line",overflowWrap:"anywhere",marginTop:6}}>{result}</div>}
  </div>;
}
