import { InferenceLab } from "./InferenceLab";
import {FleetPanel} from "./FleetPanel";
import {cpuLabel} from "../core/cpu";
import {ask} from "@tauri-apps/plugin-dialog";
import {useEffect,useState} from "react";
import {useTranslation} from "react-i18next";
import {capacity,modelHealth,permits,rpc,trusted,type ClusterSettings,type ClusterNode,type Info,type Reply} from "../core/cluster";
import {pendingTask,type TaskRow} from "../core/background";
import {projectKey} from "../core/routing";
import {useAppStore} from "../store/appStore";
import {useTransfers} from "../store/clusterApproval";
import "./cluster.css";

function useLabel(){
  const {i18n}=useTranslation();
  return (ru:string,en:string)=>i18n.language.startsWith("ru")?ru:en;
}

export function TransferDialog(){
  const list=useTransfers(s=>s.pending);
  const label=useLabel();
  const item=list[0];
  if(!item)return null;
  const data=JSON.parse(item.text.split("\n").pop()!) as {task:string;files:Record<string,string>;proposedChanges:unknown[]};
  return <div key={item.id} className="modal-backdrop cluster-overlay">
    <section role="dialog" aria-modal="true" aria-label="Cluster" className="modal-window">
      <div className="modal-header"><h3>{label("Разрешить передачу?","Allow transfer?")} · {list.length}</h3></div>
      <div className="modal-body">
        <strong>{item.name}</strong>
        <p>{label("Проверь задание и файлы. Этот текст будет отправлен на другой компьютер.","Check the task and files. This text will be shared with another computer.")}</p>
        <pre className="cluster-preview">{data.task}</pre>
        {Object.entries(data.files).map(([file,source])=><div key={file}><strong>{file}</strong><pre className="cluster-preview">{source}</pre></div>)}
        {!!data.proposedChanges.length&&<pre className="cluster-preview">{JSON.stringify(data.proposedChanges,null,2)}</pre>}
        <details><summary>{label("Полный запрос","Full prompt")}</summary><pre className="cluster-preview">{item.text}</pre></details>
      </div>
      <div className="modal-footer">
        <button className="btn btn-secondary" onClick={()=>item.decide(false)}>{label("Отклонить","Decline")}</button>
        <button className="btn btn-primary" onClick={()=>item.decide(true)}>{label("Отправить один раз","Send once")}</button>
      </div>
    </section>
  </div>;
}

const empty:ClusterSettings={enabled:false,nodes:[]};
export function ClusterSettingsPane({value=empty,change,onBusyChange}:{value?:ClusterSettings;change:(v:ClusterSettings|((prev:ClusterSettings)=>ClusterSettings))=>void;onBusyChange?:(busy:boolean)=>void}){
  const label=useLabel();
  const root=useAppStore(s=>s.activeConversation.workspacePath);
  const [address,addressSet]=useState("");
  const [code,codeSet]=useState("");
  const [found,show]=useState<string[]>([]);
  const [busy,setBusy]=useState(false);
  const [error,fail]=useState("");
  async function run(action:()=>Promise<void>){
    fail("");setBusy(true);onBusyChange?.(true);
    try{await action()}catch(e){fail(String(e))}finally{setBusy(false);onBusyChange?.(false)}
  }
  // Pair/revoke already changed the peer. Persist only the identity, leaving permissions in the draft.
  async function membership(transform:(nodes:ClusterNode[])=>ClusterNode[]){
    const s=useAppStore.getState();
    const saved=s.settings.cluster??empty;
    change(prev=>({...prev,nodes:transform(prev.nodes)}));
    await s.updateSettings({...s.settings,cluster:{...saved,nodes:transform(saved.nodes)}});
  }
  const pair=async()=>{
    const {node}=await rpc<{node:string}>({op:"pair",address:address.trim(),code});
    codeSet("");
    await membership(nodes=>[...nodes,{id:node,address:address.trim(),name:address.trim(),model:"",paused:false,projects:{},slots:1,context:8192,tokens:2048,seconds:300}]);
    addressSet("");
  };
  return <section className="cluster-pane">
    <div className="cluster-line">
      <h3>{label("Вычислительные узлы","Compute nodes")}</h3>
      <label><input type="checkbox" disabled={busy} checked={value.enabled} onChange={e=>change({...value,enabled:e.target.checked})}/> {label("Включить Cluster","Enable Cluster")}</label>
    </div>
    <small>{label("Доступ настраивается для текущего проекта. Перед каждой отправкой появится предпросмотр.","Permissions apply to this project. Preview every outgoing task.")}</small>
    <code>{root}</code>
    <section className="cluster-box">
      <label><input type="checkbox" disabled={busy} checked={!!value.automatic} onChange={e=>change({...value,automatic:e.target.checked})}/>
        {label("Автовыбор узла и модели","Automatic node and model selection")}</label>
      {value.automatic&&<>
        <small>{label("Имя закрепляет узел и основную модель. Для роли сравниваются разрешённые модели, RAM, контекст, загрузка, задержка, оценка качества и скорость. Инструменты проекта доступны локально.","A name pins the host and primary model. Roles compare allowed models by memory, context, load, latency, rating and throughput. Workspace tools stay local.")}</small>
        <label><input type="checkbox" disabled={busy} checked={value.fallback==="local"} onChange={e=>change({...value,fallback:e.target.checked?"local":"wait"})}/>
          {label("Если нет исполнителя для роли, выполнить локально. Иначе ждать до 90 секунд.","If no worker fits a role, run locally. Otherwise wait up to 90 seconds.")}</label>
      </>}
    </section>
    <InferenceLab draft={value} busy={busy} setBusy={v=>{setBusy(v);onBusyChange?.(v)}}/>
    <FleetPanel nodes={value.nodes} onBusyChange={v=>{setBusy(v);onBusyChange?.(v)}} select={(ip,invite)=>{addressSet(ip);codeSet(invite??"")}}/>
    <details className="cluster-box"><summary>{label("Подключение Worker","Connect a Worker")}</summary>
      <p>{label("На другом ПК с Node.js 18+ и OpenSSL 3 укажи его адрес LAN или VPN и адрес уже настроенного API. Ссылки на загрузку в REQUIREMENTS.md рядом с worker.mjs. Файл worker.mjs находится в папке cluster приложения.","Use Node.js 18+ and OpenSSL 3 on the worker. Set its LAN or VPN address and existing API URL. See REQUIREMENTS.md for downloads. Find worker.mjs in the app’s cluster directory.")}</p>
      <pre>node worker.mjs doctor{"\n"}node worker.mjs init 192.168.1.20 9842 http://127.0.0.1:8092/v1{"\n"}node worker.mjs serve</pre>
      <p>{label("Во втором терминале создай код на 5 минут. Сопряжение и отзыв действуют сразу. После добавления нажми «Сохранить».","In another terminal create a 5-minute code. Pairing and revocation take effect immediately. Save after adding.")}</p>
      <code>node worker.mjs invite</code>
    </details>
    <div className="cluster-controls">
      <input className="text-input" aria-label="IPv4" list="cluster-lan" value={address} placeholder="192.168.1.20:9842" onChange={e=>addressSet(e.target.value)}/>
      <datalist id="cluster-lan">{found.map(ip=><option key={ip}>{ip}</option>)}</datalist>
      <input className="text-input" type="password" autoComplete="off" placeholder={label("Одноразовый код","One-time code")} value={code} onChange={e=>codeSet(e.target.value)}/>
      <button disabled={busy} className="btn btn-secondary" onClick={()=>void run(async()=>{
        const result=await rpc<string[]>({op:"discover"});show(result);
        if(result.length)addressSet(result[0]);else fail(label("Нет объявлений в LAN. Введи адрес вручную.","No LAN announcements. Enter an address manually."));
      })}>{label("Поиск в LAN","Scan LAN")}</button>
      <button className="btn btn-primary" disabled={busy||!address||!code} onClick={()=>void run(pair)}>{label("Связать","Pair")}</button>
    </div>
    {error&&<small role="alert">{error}</small>}
    {value.nodes.map(n=><NodeCard automatic={!!value.automatic} key={n.id} n={n} root={root} enabled={value.enabled} busy={busy}
      update={patch=>change(prev=>({...prev,nodes:prev.nodes.map(item=>item.id===n.id?{...item,...patch}:item)}))}
      remove={forget=>void run(async()=>{
        if(!await ask(forget?label("Удалить локальный ключ? На узле выполни revoke.","Forget local key? Run revoke on the node."):label("Отозвать доступ и удалить узел?","Revoke and remove this node?")))return;
        await rpc({op:forget?"forget":"revoke",node:n.id});
        await membership(nodes=>nodes.filter(item=>item.id!==n.id));
      })}/>)}
    <small>{value.nodes.length} · {label("Без назначений задачи выполняются локально. Сначала назначь роли, затем сохрани настройки.","Unassigned tasks stay local. Assign roles and save settings.")}</small>
  </section>;
}

function NodeCard({n,root,enabled,busy,update,remove,automatic}:{automatic:boolean;n:ClusterNode;root:string;enabled:boolean;busy:boolean;update:(p:Partial<ClusterNode>)=>void;remove:(forget:boolean)=>void}){
  const label=useLabel(),{t}=useTranslation();
  const [info,set]=useState<Info>();
  const [status,report]=useState("");
  const [online,mark]=useState(false);
  const key=projectKey(root),access=n.projects[key];
  const direct=useAppStore(s=>s.settings.fleet?.find(h=>!h.reverse&&!h.compute&&n.address==="127.0.0.1:"+h.local));
  const limits=capacity(info);
  const issue=info && modelHealth(n,info);
  useEffect(()=>{
    if(!info)return;
    const clampedCtx=Math.min(n.context,limits.context);
    const profilesOver=Object.values(n.projects).some(p=>p.profiles?.some(m=>m.context>clampedCtx));
    if(n.slots>limits.slots || n.context>limits.context || profilesOver){
      const nextProjects=profilesOver
        ? Object.fromEntries(Object.entries(n.projects).map(([k,p])=>[k,{...p,profiles:p.profiles?.map(m=>({...m,context:Math.min(m.context,clampedCtx)}))}]))
        : n.projects;
      update({slots:Math.min(n.slots,limits.slots),context:clampedCtx,projects:nextProjects});
    }
  },[info,n.slots,n.context,limits.slots,limits.context]);
  useEffect(()=>{
    if(!enabled){report("");mark(false);set(undefined);return}
    let stop=false,timer:ReturnType<typeof setTimeout>;
    async function refresh(){
      const start=Date.now();
      try{
        const data=await rpc<Info>({op:"info",node:n.id});
        if(stop)return;
        const list=Array.isArray(data?.models)?data.models.filter((m):m is string=>typeof m==="string"):[];
        set({...data,models:list,cpu:typeof data?.cpu==="string"?data.cpu:"",gpu:typeof data?.gpu==="string"?data.gpu:undefined,lastRate:typeof data?.lastRate==="number"?data.lastRate:undefined});mark(true);report(new Date().toLocaleTimeString()+" · "+(Date.now()-start)+" ms");
      }catch(e){if(!stop){report(String(e));mark(false);set(undefined)}}
      if(!stop)timer=setTimeout(refresh,12000);
    }
    void refresh();
    return ()=>{stop=true;clearTimeout(timer)};
  },[n.id,enabled]);
  const permission=(p:Partial<typeof access>)=>update({projects:{...n.projects,[key]:{...access,...p}}});
  const list=(s:string)=>s.split("\n");
  return <details open className="cluster-box">
    <summary>{n.name} · {n.address} <span data-online={online&&!issue}>{n.paused||info?.paused?label("Пауза","Paused"):!enabled?"—":online?issue?label("Узел доступен · ","Connected · ")+issue:"Online":status?"Offline":"…"}</span></summary>
    <small>Worker · {online?"Online":enabled?status?"Offline":"…":"—"} · API · {info?.apiError??(info?info.models.length?"Online":label("Нет моделей","No models"):"—")} · {status}</small>
    {info&&<div className="cluster-info">{info.arch&&cpuLabel({arch:info.arch,avx2:false})} · {info.cpu} · {info.threads} CPU<br/>
      RAM {info.free} / {info.total} MiB · {label("резерв","reserve")} {info.reserve} MiB · {info.active}/{info.slots} {label("слотов","slots")} · {info.context} ctx · tools {info.tools?"✓":"—"}
      {typeof info.load==="number" && <div>Load {info.load} {info.temperature!=null&&" · "+info.temperature+" °C"}</div>}
      {info.lastRate!=null&&<div>{info.lastRate} t/s · {label("последний запрос целиком","last request including prefill")}</div>}
      {info.gpu&&<div>GPU · {info.gpu} (MiB, °C)</div>}
      {!info.models.length&&<div>{label("API не сообщил о доступных моделях","No models advertised by the API")}</div>}
    </div>}
    <div className="cluster-fields">
      <label>{label("Узел","Node")}<input className="text-input" maxLength={48} value={n.name} onChange={e=>update({name:e.target.value})}/></label>
      <label>{label("Модель","Model")}<input className="text-input" list={n.id} value={n.model} placeholder="Model ID" onChange={e=>update({model:e.target.value})}/></label>
      <datalist id={n.id}>{info?.models.map(model=><option key={model}>{model}</option>)}</datalist>
      {([["slots",label("Слоты","Slots"),1,limits.slots],["context",label("Контекст","Context"),1024,limits.context],["tokens",label("Ответ","Output"),1,4096],["seconds",label("Секунды","Seconds"),1,600]] as const).map(([field,title,min,max])=>
        <label key={field}>{title}<input className="text-input" type="number" min={min} max={max} value={Number.isFinite(n[field])&&n[field]>0?n[field]:""} onChange={e=>{const raw=e.target.value.trim();const v=raw===""?0:Number(raw);if(Number.isFinite(v))update({[field]:Math.min(max,Math.max(0,Math.floor(v)))});}} onBlur={()=>update({[field]:Math.max(Number.isFinite(n[field])?Math.floor(n[field]):min,min)})}/></label>)}
    </div>
    <div className="cluster-line">
      <label><input type="checkbox" disabled={busy||!root} checked={!!access} onChange={e=>{
        const projects={...n.projects};
        if(e.target.checked)projects[key]={files:[],roles:[],names:[]};else delete projects[key];
        update({projects});
      }}/> {label("Доверять для этого проекта","Trust for this project")}</label>
      <label><input type="checkbox" disabled={busy} checked={n.paused} onChange={e=>update({paused:e.target.checked})}/> {label("Пауза","Pause")}</label>
    </div>
    {access&&<>
      <label><input type="checkbox" disabled={busy||!direct} checked={!!direct&&access.rpcHost===direct.id}
        onChange={e=>permission({rpcHost:e.target.checked?direct?.id:undefined})}/> {label("Разрешить эксперимент RPC для проекта · только доверенный ПК","Allow RPC experiment for this project · trusted PC only")}</label>
      <div className="cluster-controls">{(["search","analysis","patch","review"] as const).map(role=><label key={role}><input type="checkbox" disabled={busy} checked={access.roles.includes(role)}
        onChange={e=>permission({roles:e.target.checked?[...access.roles,role]:access.roles.filter(r=>r!==role)})}/> {t("workers."+role)}</label>)}</div>
      {automatic&&<details className="cluster-profiles">
        <summary>{label("Модели для ролей","Role models")} · {access.profiles?.length??0}</summary>
        <small>{label("Основная модель участвует с оценкой 3 из 5. Добавь её ID для изменения оценки или выбери другие модели из API. Дополнительная RAM сверх резерва указана в МиБ.","Primary defaults to 3/5. Add its ID to override that rating or select other API models. Extra RAM is in MiB above the reserve.")}</small>
        {(access.profiles??[]).map((p,i)=>{
          const patch=(changes:Partial<typeof p>)=>permission({profiles:access.profiles!.map((x,j)=>i===j?{...x,...changes}:x)});
          return <div key={i} className="cluster-fields">
            <label>{label("Роль","Role")}<select className="text-input" value={p.role} onChange={e=>patch({role:e.target.value as typeof p.role})}>
              {(["search","analysis","review","patch"] as const).map(r=><option key={r} value={r}>{t("workers."+r)}</option>)}</select></label>
            <label>Model ID<input className="text-input" list={n.id} maxLength={128} value={p.model} onChange={e=>patch({model:e.target.value})}/></label>
            {([["quality",label("Качество","Quality"),1,5],["context",label("Контекст","Context"),1024,n.context],["extraMiB","+ RAM · MiB",0,1048576]] as const).map(([k,title,min,max])=>
              <label key={k}>{title}<input type="number" className="text-input" min={min} max={max} value={Number.isFinite(p[k])&&(min===0||p[k]>0)?p[k]:""}
                onChange={e=>{const raw=e.target.value.trim();const v=raw===""?0:Number(raw);if(Number.isFinite(v))patch({[k]:Math.min(max,Math.max(0,Math.floor(v)))});}}
                onBlur={()=>patch({[k]:Math.max(min,Math.min(max,Math.floor(Number.isFinite(p[k])?p[k]:min)))})}/></label>)}
            <button className="btn btn-xs" onClick={()=>permission({profiles:access.profiles!.filter((_,j)=>i!==j)})}>{label("Удалить","Remove")}</button>
          </div>
        })}
        <button className="btn btn-secondary btn-xs" onClick={()=>permission({profiles:[...access.profiles??[],{role:access.roles[0]??"analysis",model:n.model,context:n.context,quality:3,extraMiB:0}]})}>{label("Добавить модель","Add model")}</button>
      </details>}
      <label>{label("Имена субагентов, по одному в строке. Имя важнее роли.","Worker names, one per line. Names override roles.")}
        <textarea className="text-input" rows={2} value={access.names.join("\n")} onChange={e=>permission({names:list(e.target.value)})}/></label>
      <label>{label("До 8 файлов или диапазонов строк. По одному пути на строку, например src/main.ts#L10-L24","Up to 8 files or ranges, one per line, e.g. src/main.ts#L10-L24")}
        <textarea className="text-input" rows={3} placeholder="src/main.ts" value={access.files.join("\n")} onChange={e=>permission({files:list(e.target.value)})}/></label>
    </>}
    <div className="cluster-controls">
      <button disabled={busy} className="btn btn-danger btn-xs" onClick={()=>remove(false)}>{label("Отозвать доступ","Revoke access")}</button>
      {!online&&<button disabled={busy} className="btn btn-secondary btn-xs" onClick={()=>remove(true)}>{label("Забыть локально","Forget locally")}</button>}
    </div>
  </details>;
}

export function RemoteDetails({job}:{job:TaskRow}){
  const label=useLabel();
  const settings=useAppStore(s=>s.settings.cluster);
  const root=useAppStore(s=>s.activeConversation.workspacePath);
  const move=useAppStore(s=>s.moveWorker);
  const [recovered,set]=useState("");
  const a=job.remote!;
  const nodes=trusted(settings,root);
  const phases:Record<string,string>={approval:label("Подтверждение","Approval"),preparing:label("Подготовка","Preparing"),running:label("Генерация","Generating"),offline:label("Связь потеряна","Disconnected"),sending:label("Передача","Sending"),queued:label("В очереди","Queued")};
  return <section className="cluster-box">
    <b>{a.name} · {a.model}</b>
    {a.reason&&<small>{a.reason}</small>}
    <small>#{a.attempt} · {pendingTask(job)?phases[a.phase]:a.tokens!=null?a.tokens+" tokens":job.state}</small>
    {pendingTask(job)&&typeof a.generated==="number"&&a.generated>0&&<small>{label("Ответ","Output")} · {a.generated} {label("токенов по оценке","estimated tokens")}</small>}
    {pendingTask(job)&&nodes.filter(n=>n.id!==a.node&&permits(n,root,job.role,job.name)).map(n=><button key={n.id} className="btn btn-secondary btn-xs" onClick={()=>move(job.turn,job.id,n.id)}>{label("Переназначить","Move")} → {n.name}</button>)}
    {["interrupted","failed"].includes(job.state)&&nodes.some(n=>n.id===a.node)&&
      <button className="btn btn-secondary btn-xs" onClick={()=>void rpc<Reply>({op:"status",id:a.id,node:a.node})
        .then(r=>{const raw=r?.result?.text??r?.reason??r?.state;set(typeof raw==="string"?raw:JSON.stringify(raw))}).catch(e=>set(String(e)))}>{label("Проверить попытку без повтора","Recover without retry")}</button>}
    {recovered&&<pre className="cluster-preview">{recovered}</pre>}
  </section>;
}
