import {useState,useSyncExternalStore} from "react";
import {useTranslation} from "react-i18next";
import {ask,open} from "@tauri-apps/plugin-dialog";
import {useAppStore} from "../store/appStore";
import {address,callFleet,control,fleetState,parallel,subscribeFleet,validateHost,type FleetHost,type Operation} from "../core/fleet";
import type {ClusterNode} from "../core/cluster";

function defaults(list:FleetHost[]):FleetHost {
  let local=19842;
  while(list.some(h=>h.local===local))local++;
  return {id:crypto.randomUUID(),host:"",user:"",name:"",port:22,local,worker:9842,mac:"",reverse:false,compute:false,key:"",fingerprint:""};
}

export function FleetPanel({nodes,select,onBusyChange}:{nodes:ClusterNode[];select:(ip:string,invite?:string)=>void;onBusyChange?:(busy:boolean)=>void}){
  const {i18n}=useTranslation();
  const l=(ru:string,en:string)=>i18n.language.startsWith("ru")?ru:en;
  const hosts=useAppStore(s=>s.settings.fleet)??[];
  const state=useSyncExternalStore(subscribeFleet,fleetState);
  const [draft,set]=useState(()=>defaults(hosts));
  const [picked,pick]=useState<string[]>([]);
  const [error,fail]=useState("");
  const [adding,spin]=useState(false);
  const [working,setWorking]=useState(false);
  const [project,setProject]=useState("project");
  const chosen=hosts.filter(h=>picked.includes(h.id));
  const update=async(fleet:FleetHost[])=>{
    const s=useAppStore.getState();
    await s.updateSettings({...s.settings,fleet});
  };
  const names:Partial<Record<Operation,string>>={
    connect:l("Открыть SSH","Connect SSH"),disconnect:l("Отключить SSH","Disconnect SSH"),
    diagnose:l("Диагностика","Diagnostics"),dependencies:l("Зависимости","Dependencies"),
    install:l("Установить / обновить Worker","Install / update Worker"),rollback:l("Откат Worker","Rollback Worker"),
    rollbackEngine:l("Откат CPU","Rollback CPU"),rollbackModel:l("Предыдущий GGUF","Previous GGUF"),
    engine:l("Установить CPU","Install CPU"),upload:l("Передать GGUF","Transfer GGUF"),
    start:l("Запустить Worker","Start Worker"),stop:l("Остановить Worker","Stop Worker"),
    modelStart:l("Запустить модель","Start model"),modelStop:l("Остановить модель","Stop model"),
    autostart:l("Автозапуск API и Worker","Enable API and Worker at login"),disableAuto:l("Снять автозапуск","Disable autostart"),
    wake:"Wake-on-LAN",invite:l("Получить код","Get invite"),
    test:"npm test",build:"npm run build",index:l("Индекс символов","Symbol index")
  };
  const plans:Partial<Record<Operation,string>>={
    rollbackEngine:l("Вернуть предыдущий CPU при следующем запуске API.","Use the previous CPU engine on next API start."),
    rollbackModel:l("Вернуть предыдущий GGUF при следующем запуске API.","Use the previous GGUF on next API start."),
    dependencies:l("Установка системных пакетов через sudo -n (apt-get / pacman). Изменения пакетов откатываются вручную.","Install system packages via sudo -n (apt-get / pacman). Revert package changes manually.")+
      "\nNode.js, OpenSSL, Python, curl, CA, numactl, OpenMP, Git, CMake, build tools, iproute2",
    install:l("Запись Worker, ключей при первом запуске и службы пользователя. Работающий Worker перезапустится. Предыдущую версию можно вернуть кнопкой отката.","Write Worker, initial keys and user service. An active Worker will restart. Roll back the previous version with the rollback button."),
    engine:l("Хост скачает llama.cpp b13586 с проверкой SHA-256 или соберёт закреплённую ревизию ARM64/RISC-V. Запишет службу CPU. Модель не запускается.","The host downloads SHA-256 verified llama.cpp b13586 or builds a pinned ARM64/RISC-V revision. Writes CPU service without starting inference."),
    modelStart:l("Запуск выбранного GGUF на CPU, порт 8092. Проверьте свободную RAM!","Load the selected GGUF on CPU, port 8092. Check available RAM!"),
    autostart:l("При старте пользовательского systemd будут запущены Worker и выбранная модель. Отмена через «Снять автозапуск».","User systemd will launch Worker and the selected model. Revert with Disable autostart."),
  };
  async function add(){
    if(adding||working)return;
    spin(true);onBusyChange?.(true);fail("");
    try{
      const h={...draft,host:draft.host.trim(),user:draft.user.trim(),name:draft.name.trim()||draft.host.trim(),mac:draft.mac.trim()};
      validateHost(h,hosts);
      if(!h.reverse){
        const {key,fingerprint}=await callFleet(h,"scan");
        if(!key||!fingerprint)throw Error("Ed25519");
        if(!await ask(h.user+"@"+h.host+":"+h.port+"\n"+fingerprint+"\n\n"+
          l("Сверь отпечаток на самом узле. Сохранить только при полном совпадении?","Verify the fingerprint on the host. Save only if it matches?")+
          "\nssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub",{kind:"warning"}))return;
        h.key=key;h.fingerprint=fingerprint;
      }
      const live=useAppStore.getState().settings.fleet??[];
      validateHost(h,live);
      await update([...live,h]);
      set(defaults([...live,h]));
    }catch(e){fail(String(e))}
    finally{spin(false);onBusyChange?.(false)}
  }
  async function execute(op:Operation,list:FleetHost[]){
    if(working)return;
    fail("");setWorking(true);onBusyChange?.(true);
    try{
      if(!list.length||list.some(h=>state[h.id]?.busy))throw Error("Busy");
      const job=["test","build","index"].includes(op);
      if(job&&!/^[\w][\w-]{0,62}$/.test(project))throw Error("Project · A-Z a-z 0-9 _ -");
      if(list.some(h=>h.reverse && op!=="wake"))throw Error("Reverse · Worker only");
      if(list.some(h=>h.compute && !job && !["wake","diagnose","dependencies"].includes(op)))
        throw Error(l("Исключи узлы без модели из этой операции.","Exclude compute-only nodes from this operation."));
      let extra:Record<string,string>={};
      let details=plans[op]??"";
      if(op==="upload"){
        const path=await open({multiple:false,filters:[{name:"GGUF",extensions:["gguf"]}]});
        if(!path)return;
        const hash=await callFleet(list[0],"hash",{file:path});
        if(!hash.digest||!hash.size)throw Error("GGUF");
        details=path+"\n"+(hash.size/2**30).toFixed(2)+" GiB × "+list.length+"\nSHA-256 "+hash.digest+
          "\n"+l("Файл останется на узле. Выбор модели заменится после проверки SHA-256. Для возврата нажми «Предыдущий GGUF».","Keeps the file on the host and selects it after verifying SHA-256. Use Previous GGUF to revert.");
        extra={file:path,digest:hash.digest};
      }
      if(job){
        details="~/GleipnirProjects/"+project+" · rootless Podman · localhost/gleipnir-jobs:1 · offline";
        extra={project};
      }
      if(!["diagnose","connect","disconnect"].includes(op)){
        if(op==="install"||op==="engine"){
          const {size}=await callFleet(list[0],op==="engine"?"enginePlan":"installPlan");
          details+="\n"+Math.ceil((size??0)/1024)+" KiB × "+list.length+
            (op==="engine"?l(" + загрузка с GitHub на узле, размер зависит от CPU. Откат CPU возвращает предыдущую сборку."," + GitHub download on the host, size depends on CPU. Rollback restores the previous engine."):"");
          details+="\n"+(op==="install"?"worker.mjs · identity/ · gleipnir-fleet-worker.service":"cpu.* · cpu · check-ram.sh · gleipnir-fleet-api.service");
        }
        const summary=list.map(h=>h.name+" · "+h.user+"@"+h.host).join("\n");
        if(!await ask([names[op],summary,details,
          job||op==="wake"?"":"~/.local/share/gleipnir-fleet · ~/.config/systemd/user"].filter(Boolean).join("\n\n"),{kind:"warning"}))return;
      }
      await parallel(list,op==="upload"?1:3,async h=>{
        try{
          const res=await control(h,op,names[op]??op,extra);
          if(op==="invite"){
            const code=res.text?.match(/[a-f0-9]{64}\.[a-f0-9]{48}/)?.[0];
            if(!code)throw Error("Invite unavailable");
            select(address(h),code);
          }
        }catch(e){fail(h.name+" · "+String(e).slice(-600))}
      });
    }catch(e){fail(String(e))}
    finally{setWorking(false);onBusyChange?.(false)}
  }
  async function remove(h:FleetHost){
    if(working)return;
    if(!await ask(l("Забыть настройки SSH? Службы и доступ Worker сохранятся. Для отзыва используй карточку Worker.","Forget SSH settings? Services and Worker trust remain. Use the Worker card to revoke access.")))return;
    setWorking(true);onBusyChange?.(true);
    try{
      if(!h.reverse&&!h.compute)await control(h,"disconnect","SSH");
      await update((useAppStore.getState().settings.fleet??[]).filter(x=>x.id!==h.id));
      pick(prev=>prev.filter(id=>id!==h.id));
    }finally{setWorking(false);onBusyChange?.(false)}
  }
  function buttons(list:FleetHost[],ops:Operation[]){
    return <div className="cluster-controls">{ops.map(op=><button key={op} type="button"
      disabled={working||!list.length||list.some(h=>!!state[h.id]?.busy)}
      className={"btn btn-xs "+(op==="modelStart"||op==="autostart"?"btn-danger":"btn-secondary")}
      onClick={()=>void execute(op,list)}>{names[op]}</button>)}</div>
  }
  const direct:Operation[]=["diagnose","connect","disconnect","start","stop","install"];
  const jobs:Operation[]=["index","test","build"];
  const group:Operation[]=chosen.some(h=>h.reverse)?["wake"]:chosen.every(h=>h.compute)?
    ["diagnose","dependencies",...jobs,"wake"]:chosen.some(h=>h.compute)?["diagnose","dependencies","wake"]:
    [...direct,"dependencies","engine","upload","modelStart","modelStop","wake"];
  return <section className="cluster-box fleet">
    <div className="cluster-line"><strong>Supercluster · SSH</strong><small>{hosts.length} {l("хостов","hosts")}</small></div>
    <small>{l("Действия SSH и добавление хостов применяются сразу. Права Worker сохраняются отдельно. Для прямого подключения используй ключ в SSH-агенте.","SSH actions and host changes apply immediately. Worker permissions are saved separately. Use a key in your SSH agent.")}</small>
    <details><summary>＋ {l("Добавить хост","Add host")}</summary>
      <div className="cluster-controls">
        <label><input type="checkbox" checked={draft.reverse} onChange={e=>set({...draft,reverse:e.target.checked,compute:false})}/> Reverse SSH</label>
        {!draft.reverse&&<label><input type="checkbox" checked={draft.compute} onChange={e=>set({...draft,compute:e.target.checked})}/> {l("Без модели · Podman","Compute only · Podman")}</label>}
      </div>
      <div className="fleet-grid">{(["name","host","user","port","local","worker","mac"] as const).map(k=>{
        const num=typeof draft[k]==="number";
        const titles={name:l("Имя","Name"),host:draft.reverse?l("Адрес координатора","Coordinator address"):"Linux · IP / DNS",user:"SSH user",port:"SSH port",local:"127.0.0.1 · "+l("туннель","tunnel"),worker:"Worker port",mac:"MAC · Wake-on-LAN"};
        return <label key={k}>{titles[k]}<input className="text-input" type={num?"number":"text"} value={num?(draft[k]||""):draft[k]}
          onChange={e=>set({...draft,[k]:num?(e.target.value.trim()===""?0:Number(e.target.value)):e.target.value})}/></label>
      })}</div>
      <button className="btn btn-primary btn-xs" disabled={adding} onClick={()=>void add()}>{draft.reverse?l("Добавить","Add"):l("Сверить отпечаток","Verify fingerprint")}</button>
    </details>
    {hosts.some(h=>h.compute)&&<small>{l("На узле нужны rootless Podman, локальный образ localhost/gleipnir-jobs:1 и копия проекта с зависимостями без секретов.","Requires rootless Podman, localhost/gleipnir-jobs:1 and a staged project with dependencies and no secrets.")}</small>}
    {hosts.some(h=>h.compute)&&<label>~/GleipnirProjects/<input className="text-input" value={project} onChange={e=>setProject(e.target.value)}/></label>}
    {hosts.length>1&&<><div className="cluster-line">
      <label><input type="checkbox" checked={chosen.length===hosts.length} onChange={e=>pick(e.target.checked?hosts.map(h=>h.id):[])}/> {l("Выбрать все","Select all")} · {chosen.length}</label>
    </div>{chosen.length>0&&buttons(chosen,group.filter(op=>op!=="wake"||chosen.every(h=>h.mac)))}</>}
    {hosts.map(h=>{
      const s=state[h.id],paired=nodes.find(n=>n.address===address(h));
      return <details key={h.id}>
        <summary><span>{s?.busy|| (h.reverse?"← SSH":h.compute?"Podman":s?.active?"SSH ●":s?.desired?"SSH ↻":"SSH ○")}</span>{h.name} · {address(h)}</summary>
        <label><input type="checkbox" checked={picked.includes(h.id)} onChange={e=>pick(e.target.checked?[...picked,h.id]:picked.filter(id=>id!==h.id))}/> {h.user}@{h.host}:{h.port}</label>
        {h.reverse?<><small>{l("На мини-ПК с Worker на 127.0.0.1 проверь ключ координатора и добавь его в known_hosts. Требуется GatewayPorts no на координаторе. Запусти на мини-ПК","On the Worker, verify and pin the coordinator in known_hosts. Require GatewayPorts no on coordinator. Run on mini-PC")}</small>
          <pre>node worker.mjs reverse {h.user}@{h.host} {h.local} {h.port}</pre>
          <button className="btn btn-secondary btn-xs" onClick={()=>select(address(h))}>{l("Подставить адрес","Use address")}</button></>:
          <><small>{h.fingerprint}</small>
          {h.compute?buttons([h],["diagnose","dependencies",...jobs]):<>
            {buttons([h],direct)}
            {buttons([h],["dependencies","engine","upload","rollback","rollbackEngine","rollbackModel"])}
            {buttons([h],["modelStart","modelStop","autostart","disableAuto"])}
            {paired?<small>Worker · {paired.name}</small>:buttons([h],["invite"])}
          </>}</>}
        {h.mac&&buttons([h],["wake"])}
        {s?.report&&<pre>{s.report}</pre>}
        {s?.error&&<small role="alert">{s.error}</small>}
        <button className="btn btn-danger btn-xs" disabled={!!s?.busy} onClick={()=>void remove(h).catch(e=>fail(String(e)))}>{l("Забыть SSH","Forget SSH")}</button>
      </details>
    })}
    {error&&<small role="alert">{error}</small>}
  </section>
}
