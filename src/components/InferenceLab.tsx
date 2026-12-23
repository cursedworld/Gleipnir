import {useState,useRef,useEffect} from "react";
import {useTranslation} from "react-i18next";
import {ask,open} from "@tauri-apps/plugin-dialog";
import {invoke} from "@tauri-apps/api/core";
import {useAppStore} from "../store/appStore";
import {control,parallel} from "../core/fleet";
import {authorizedPeers,comparison,independent,type Result,type Plan} from "../core/experiment";
import type {ClusterSettings} from "../core/cluster";
import {probeNode} from "../core/fleet";
import {projectKey} from "../core/routing";
import {approveTransfer} from "../store/clusterApproval";

type Props={draft:ClusterSettings;busy:boolean;setBusy:(v:boolean)=>void};
export function InferenceLab({draft,busy,setBusy}:Props){
  const {i18n}=useTranslation();
  const tr=(r:string,e:string)=>i18n.language.startsWith("ru")?r:e;
  const settings=useAppStore(s=>s.settings);
  const workspace=useAppStore(s=>s.activeConversation.workspacePath);
  const running=useAppStore(s=>s.isRunning||s.setup.running||["ready","starting"].includes(s.modelStatus.state)&&s.modelStatus.launchedMaxContext!=null);
  const [selected,pick]=useState<string[]>([]);
  const [file,choose]=useState("");
  const [prompt,write]=useState("");
  const [percent,split]=useState(50);
  const [mbps,bandwidth]=useState(1000);
  const [error,fail]=useState("");
  const [status,report]=useState("");
  const [active,toggle]=useState(false);
  const controller=useRef<AbortController|null>(null);
  const rpcActive=useRef(false);
  const peersCancelled=useRef(false);
  const draftRef=useRef(draft);
  draftRef.current=draft;
  useEffect(()=>()=>{controller.current?.abort();peersCancelled.current=true;if(rpcActive.current)void invoke("distributed",{op:"stop"}).catch(()=>{})},[]);
  const [plan,preview]=useState<Plan>();
  const [history,remember]=useState<(Omit<Result,"readyMs">&{name:string;readyMs?:number})[]>([]);
  const allowed=authorizedPeers(settings.fleet??[],settings.cluster,draft,workspace);
  const group=allowed.filter(p=>selected.includes(p.host.id));
  const key=projectKey(workspace);
  const canCompare=group.length>0&&group.every(({node})=>node.model&&node.projects[key].roles.includes("analysis")&&
    draft.nodes.find(n=>n.id===node.id)?.projects[key]?.roles.includes("analysis"));
  const names=group.map(p=>p.host.name).join(", ");
  const valid=group.length===selected.length&&group.length<=8;
  const promptBytes=new TextEncoder().encode(prompt).length;
  const promptTooLarge=promptBytes+512+128>4096;
  const sensitivePrompt=/(?:-----BEGIN [A-Z ]*PRIVATE KEY|(?:password|passwd|api[_-]?key|secret|authorization|access[_-]?token)[ \t]{0,16}["']?[ \t]{0,16}[:=]|(?:gh[pousr]_|github_pat_|sk-)[\w-]{12,}|bearer[ \t]+\S+|:\/\/[^/\s:]{1,64}:[^/\s@]{1,128}@)/i;
  const estimate=plan&&comparison(plan,mbps,group.length);
  const request={file,prompt,percent,context:4096,tokens:512,peers:group.map(p=>p.host)};
  const confirm=(text:string)=>ask(text,{kind:"warning"});
  const install=tr("Скачать фиксированную ревизию llama.cpp и собрать CPU RPC в ~/.gleipnir-rpc. Нужны Git, Python 3, CMake и компилятор C++. Модель не запускается.","Fetch pinned llama.cpp and compile CPU RPC under ~/.gleipnir-rpc. Requires Git, Python 3, CMake and C++. No inference.");
  async function compareWorkers(){
    if(busy||running||!valid||!canCompare)return;
    const ctl=new AbortController();
    controller.current=ctl;
    setBusy(true);toggle(true);fail("");report(tr("Ожидание Worker…","Waiting for Workers…"));
    try{
      const app=useAppStore.getState();
      const results=await independent(app.bridge,workspace,group.map(p=>p.node),prompt,ctl.signal,{
        authorize:n=>{
          const live=useAppStore.getState();
          return live.activeConversation.workspacePath===workspace&&!live.isRunning&&
            authorizedPeers(live.settings.fleet??[],live.settings.cluster,draftRef.current,workspace)
              .some(p=>p.node.id===n.id&&p.node.model===n.model&&p.node.projects[key]?.roles.includes("analysis"));
        },
        approve:approveTransfer,inspect:probeNode
      });
      remember(h=>[...results,...h].slice(0,12));
    }catch(e){fail(String(e))}
    finally{controller.current=null;toggle(false);setBusy(false);report("")}
  }
  async function execute(op:"install"|"peers"|"plan"|"generate"){
    if(busy)return;
    fail("");report("");setBusy(true);peersCancelled.current=false;
    try{
      if(op==="install"){
        if(!await confirm(install))return;
        rpcActive.current=true;toggle(true);
        report(tr("Сборка координатора…","Building coordinator…"));
        const result=await invoke<{installed:boolean}>("distributed",{op});
        if(!result.installed)throw Error("Check ~/.gleipnir-rpc");
        report("RPC · OK");preview(undefined);return;
      }
      if(!valid)throw Error(tr("Обновите выбор узлов","Refresh node selection"));
      if(op==="peers"){
        if(!group.length||!await confirm(install+"\n"+names))return;
        toggle(true);
        report(tr("Сборка на узлах…","Building on peers…"));
        const errors:string[]=[];
        await parallel(group,2,async({host})=>{
          if(peersCancelled.current)return;
          try{await control(host,"rpcInstall","RPC")}catch(e){errors.push(host.name+" · "+e)}
        });
        if(peersCancelled.current)throw Error(tr("Отменено","Cancelled"));
        if(errors.length)throw Error(errors.join("\n"));
        report("RPC · OK");return;
      }
      const fresh=await invoke<Plan>("distributed",{op:"plan",request:{...request,prompt:""}});
      preview(fresh);
      if(op==="plan")return;
      if(promptTooLarge)throw Error(tr("Промпт превышает лимит UTF-8 байт (3456)","Prompt exceeds UTF-8 byte budget (3456)"));
      if(sensitivePrompt.test(prompt))throw Error("Possible secret blocked");
      if(!fresh.installed||fresh.freeMiB<fresh.localMiB||running)throw Error("RPC · RAM / CPU");
      const name=group.length?"RPC · "+names+" · "+fresh.remote+"/"+fresh.layers:"CPU";
      if(!await confirm([tr("Начать одну генерацию? Модель загрузится в память. Узлы получают веса и промежуточные тензоры. Только доверенные машины.","Load the model for one generation? Peers receive weights and intermediate tensors. Trusted machines only."),
        name,file,workspace,"RAM · "+fresh.localMiB+" + "+group.length+" × "+fresh.peerMiB+" MiB",prompt].join("\n")))return;
      report(tr("Проверка узлов…","Checking nodes…"));
      for(const {node,host} of group){
        const info=await probeNode(node.id);
        if(info.paused||info.active!==0||!Number.isFinite(info.free)||!Number.isFinite(info.reserve)||info.free<fresh.peerMiB+info.reserve)
          throw Error(host.name+" · Worker / RAM");
      }
      const live=useAppStore.getState(),current=authorizedPeers(live.settings.fleet??[],live.settings.cluster,draftRef.current,workspace);
      if(live.isRunning||live.setup.running||live.modelStatus.launchedMaxContext!=null||live.activeConversation.workspacePath!==workspace||
        group.some(p=>!current.some(c=>c.node.id===p.node.id&&c.host.id===p.host.id&&c.host.key===p.host.key)))
        throw Error(tr("Доступ изменился","Access changed"));
      rpcActive.current=true;toggle(true);report(tr("Загрузка и генерация…","Loading and generating…"));
      const result=await invoke<Result>("distributed",{op,request});
      remember(h=>[{...result,name},...h].slice(0,12));report("");
    }catch(e){fail(String(e).slice(-750));report("")}
    finally{rpcActive.current=false;peersCancelled.current=false;toggle(false);setBusy(false)}
  }
  return <details className="cluster-box rpc-lab">
    <summary>{tr("Одна GGUF на нескольких CPU · эксперимент RPC","One GGUF across CPUs · RPC experiment")}</summary>
    <fieldset disabled={busy}>
      <small>{tr("Разовый запрос отдельно от чата. RPC не имеет собственной аутентификации. Используй только выделенные доверенные ПК. Открой прямой SSH, свяжи Worker, разреши RPC в его карточке и сохрани настройки. Без узлов получится локальный замер.","One-off request outside chat. RPC lacks authentication. Use dedicated trusted PCs only. Connect direct SSH, pair Worker, enable project RPC and save. Select no peers for a local baseline.")}</small>
      {allowed.map(({host})=><label key={host.id}><input type="checkbox" checked={selected.includes(host.id)}
        onChange={e=>{pick(e.target.checked?[...selected,host.id]:selected.filter(x=>x!==host.id));preview(undefined)}}/> {host.name} · {host.host}</label>)}
      {!valid&&<button className="btn btn-xs" onClick={()=>{pick([]);preview(undefined)}}>{tr("Сбросить выбор","Reset peers")}</button>}
      <div className="cluster-controls">
        <button className="btn btn-secondary btn-xs" onClick={()=>void execute("install")}>{tr("Собрать RPC на этом ПК","Build RPC locally")}</button>
        <button className="btn btn-secondary btn-xs" disabled={!group.length||!valid} onClick={()=>void execute("peers")}>{tr("Собрать на узлах","Build on peers")}</button>
      </div>
      <button className="btn btn-secondary btn-xs" onClick={()=>void open({multiple:false,filters:[{name:"GGUF",extensions:["gguf"]}]}).then(f=>{if(f){choose(f);preview(undefined);remember([])}}).catch(e=>fail(String(e)))}>
        {file.split(/[\\/]/).pop()||tr("Выбрать GGUF","Select GGUF")}</button>
      <div className="cluster-fields">
        <label>{tr("Слои на узлах","Remote layers")} · {percent}%<input className="text-input" type="range" min="5" max="95" step="5" disabled={!group.length} value={percent}
          onChange={e=>{split(+e.target.value);preview(undefined)}}/></label>
        <label>{tr("Сеть, Мбит/с","Link, Mbps")}<input className="text-input" type="number" min="1" max="100000" value={mbps||""} onChange={e=>{const raw=e.target.value.trim();bandwidth(raw===""?0:Math.min(100000,Math.max(0,Math.floor(Number(raw)||0))))}}/></label>
      </div>
      <button className="btn btn-secondary btn-xs" disabled={!file||!valid||mbps<1} onClick={()=>void execute("plan")}>{tr("Оценить без запуска","Estimate without loading")}</button>
      {valid&&plan&&estimate&&<div className="rpc-readout">
        <b>{tr("Оценка RAM","RAM estimate")} · {plan.remote}/{plan.layers} {tr("слоёв удалённо","remote layers")}</b>
        <span>CPU · {plan.localMiB} / {plan.freeMiB} MiB · RPC · {group.length} × {plan.peerMiB} MiB</span>
        {group.length>0&&<small>{tr("Перенос весов, идеальный канал","Weight transfer, ideal link")} · {plan.weightsMiB} MiB · {estimate.transferSeconds} s
          {" · "+tr("Для отдельных копий той же GGUF без кэша","Separate copies of the same GGUF, cold transfer")+" · "+estimate.independentTransferSeconds+" s"}</small>}
        <small>{tr("RPC зависит от каждого узла и задержки сети. Разрыв прерывает запрос. Оценка не гарантирует, что модель поместится.","RPC depends on each peer and network latency. A disconnect ends the request. Memory estimates are approximate.")}</small>
        {!plan.installed&&<small>{tr("Сначала собери локальный RPC.","Build RPC locally first.")}</small>}
      </div>}
      <textarea className="text-input" rows={3} maxLength={3000} value={prompt} onChange={e=>{write(e.target.value);remember([])}} placeholder={tr("Тестовый запрос без секретов","Test prompt without secrets")}/>
      {promptTooLarge&&<small role="alert">{tr(`Слишком длинный промпт: ${promptBytes} / 3456 байт UTF-8`,`Prompt too long: ${promptBytes} / 3456 UTF-8 bytes`)}</small>}
      <button className="btn btn-danger btn-xs" disabled={!valid||!prompt.trim()||promptTooLarge||!plan?.installed||running||plan.localMiB>plan.freeMiB}
        onClick={()=>void execute("generate")}>{tr("Загрузить и выполнить один запрос","Load and run one request")}</button>
      <button className="btn btn-secondary btn-xs" disabled={!valid||!canCompare||running||!prompt.trim()}
        onClick={()=>void compareWorkers()}>{tr("Сравнить с независимыми Worker","Compare with independent Workers")}</button>
      <small>{tr("Для сравнения нужна роль «Анализ» и запущенный API на каждом выбранном узле. Каждый получит запрос без файлов после подтверждения. Время Worker с момента согласия, без загрузки модели. Результаты останутся здесь до закрытия вкладки.","Grant analysis and run an API on each selected worker. Each gets the prompt without files after approval. Worker timing begins on approval, without model load. Results last until you leave the tab.")}</small>
    </fieldset>
    {active&&<button className="btn btn-danger btn-xs" onClick={()=>{peersCancelled.current=true;if(controller.current)controller.current.abort();else if(rpcActive.current)void invoke("distributed",{op:"stop"}).catch(e=>fail(String(e)));}}>{tr("Прервать","Cancel")}</button>}
    {status&&<small>{status}</small>}{error&&<small role="alert">{error}</small>}
    {history.map((r,i)=><div className="rpc-readout" key={i}><b>{r.name} · {(r.totalMs/1000).toFixed(1)} s · {r.decodeRate?.toFixed(1)??"—"} t/s</b>
      <small>{r.readyMs!=null&&tr("Загрузка","Load")+" · "+r.readyMs+" ms · "}{r.completionTokens??"—"} tokens · {r.finish}</small><pre>{r.answer}</pre></div>)}
  </details>;
}
