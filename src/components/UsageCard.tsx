import {duration} from "../core/duration";
import {useEffect,useMemo,useRef,useState} from "react";
import {useTranslation} from "react-i18next";
import { UsageMenu } from "./UsageMenu";
import {compareUsage,readUsage,useAppStore,usageBaseline} from "../store/appStore";
import {localDay,summarizeUsage,type SessionStats} from "../core/tokenStats";

const shades=["#262629","#184984","#2266b6","#3086ed","#65a8f8","#a2ceff"];
function offset(date:Date,n:number){
  return new Date(date.getFullYear(),date.getMonth(),date.getDate()+n,12);
}
export function UsageCard({close}:{close:()=>void}){
  const {i18n}=useTranslation();
  const ru=i18n.language.startsWith("ru");
  const lang=ru?"ru-RU":"en-US";
  const [sessions,setSessions]=useState<SessionStats[]>();
  const [error,setError]=useState(false);
  const [model,setModel]=useState("");
  const [project,setProject]=useState("");
  const warning=useAppStore(s=>s.usageWarning);
  const [period,setPeriod]=useState(0);
  const [page,setPage]=useState(0);
  const [hover,setHover]=useState("");
  const [copied,setCopied]=useState(false);
  const ref=useRef<HTMLElement>(null);
  useEffect(()=>{
    const controller=new AbortController();
    void readUsage(controller.signal).then(s=>{if(!controller.signal.aborted)setSessions(s);},
      ()=>{if(!controller.signal.aborted)setError(true);});
    return ()=>controller.abort();
  },[]);
  useEffect(()=>{ref.current?.scrollIntoView({block:"nearest"});},[sessions]);
  const today=new Date(), day=localDay(today);
  const since=period?localDay(offset(today,1-period)):"";
  const all=useMemo(()=>summarizeUsage(sessions??[]),[sessions]);
  const stats=useMemo(()=>summarizeUsage(sessions??[],since,model,project),[sessions,since,model,project]);
  const start=offset(today,-((today.getDay()+6)%7)-7*(25+page*26));
  const week=Array.from({length:26},(_,i)=>offset(start,7*i));
  const days=Array.from({length:182},(_,i)=>localDay(offset(start,i)));
  const values=days.map(d=>stats.days.get(d)??0);
  const max=Math.max(...values);
  const oldest=[...stats.days.keys()].sort()[0];
  const numeric=(n?:number)=>n===undefined?"—":n.toLocaleString(lang,{notation:"compact",maximumFractionDigits:1});
  const date=(s?:string)=>s?new Date(s+"T12:00:00").toLocaleDateString(lang,{day:"numeric",month:"short",year:"numeric"}):"—";
  const time=Math.floor(stats.longest/60000);
  const breakdown: Record<string,string> = ru
    ? {main:"Главный агент",worker:"Субагенты",review:"Self-Review",advisor:"Проверки и планирование",memory:"Память",compact:"Сжатие",aggregate:"Сводка",legacy:"Без детализации"}
    : {main:"Main agent",worker:"Subagents",review:"Self-Review",advisor:"Checks and planning",memory:"Memory",compact:"Compaction",aggregate:"Synthesis",legacy:"Uncategorized"};
  const overview=[
    [ru?"Частая модель":"Favorite model",stats.favorite??"—"],
    [stats.partial?(ru?"Учтено":"Recorded"):(ru?"Всего токенов":"Total tokens"),numeric(stats.total)],
    [ru?"Чаты":"Sessions",String(stats.chats)],
    [ru?"Макс. чат":"Longest session",time>=1440?Math.floor(time/1440)+(ru?" д ":"d ")+Math.floor(time/60)%24+(ru?" ч":"h"):Math.floor(time/60)+(ru?" ч ":"h ")+time%60+(ru?" мин":"m")],
    [ru?"Активные дни":"Active days",String(stats.days.size)],
    [ru?"Пик":"Most active day",date(stats.peak)],
    [ru?"Макс. задача":"Longest task",stats.longestTaskMs?duration(stats.longestTaskMs):"—"]
  ];
  const totals:[string,number|undefined][]=[
    [ru?"Вход":"Input",stats.input|| (stats.partial?undefined:0)],
    [ru?"Выход":"Output",stats.output],
    [ru?"Чтение кэша":"Cache read",stats.read],
    [ru?"Запись кэша":"Cache write",stats.write],
    [stats.partial?(ru?"Учтено":"Recorded"):(ru?"Всего":"Total"),stats.total],
    ...(stats.partial ? [[ru?"Минимум с известным кэшем":"Minimum incl. known cache",stats.knownMinimum] as [string,number]]:[])
  ];
  const ranges=ru?["Всё время","7 дней","30 дней","180 дней"]:["All time","7 days","30 days","180 days"];
  return <div className="local-stats">
    <div className="msg msg-user"><div className="msg-bubble">/stats</div></div>
    <section className="usage-card" ref={ref} aria-label="Stats">
      <header><strong>{ru?"Статистика":"Stats"}</strong>
        <button title={ru?"Копировать":"Copy"} onClick={async()=>{
          try{await navigator.clipboard.writeText(ref.current?.innerText??"");setCopied(true);}catch{setCopied(false);}
        }}>{copied?"✓":<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5"><rect x="6" y="6" width="11" height="11" rx="2"/><path d="M13 6V3H3v10h3"/></svg>}</button>
        <button aria-label={ru?"Закрыть":"Close"} onClick={close}>×</button>
      </header>
      {error?<p>{ru?"Не удалось прочитать статистику":"Could not load stats"}</p>:!sessions?<p>…</p>:<>
        <div className="usage-controls">
          <UsageMenu label={ru?"Модель":"Model"} value={model}
            options={[["",ru?"Обзор":"Overview"],...all.models.map(m=>[m,m] as [string,string])]}
            change={m=>{setModel(m);setPage(0);setHover("");}} />
          <UsageMenu label={ru?"Период":"Period"} value={String(period)}
            options={[0,7,30,180].map((n,i)=>[String(n),ranges[i]])}
            change={n=>{setPeriod(+n);setPage(0);setHover("");}} />
        </div>
        <div className="stats-project">
          <UsageMenu label={ru?"Проект":"Project"} value={project}
            options={[["",ru?"Все проекты":"All projects"],...[...all.projects.keys()].map(p=>[p,p] as [string,string])]}
            change={p=>{setProject(p);setPage(0);setHover("");}} />
        </div>
        <p>{ru?"Локальные счётчики, включая удалённые чаты.":"Local counts, including deleted chats."}</p>
        {warning && <p role="alert">{ru?"Ошибка записи. Часть данных могла не сохраниться.":"Write failed. Some counts may be missing."}</p>}
        <div className="usage-grid" onMouseLeave={()=>setHover("")}>
          {(ru?["Пн","Ср","Пт"]:["Mon","Wed","Fri"]).map((d,i)=><small key={d} style={{gridColumn:1,gridRow:i*2+1}}>{d}</small>)}
          {days.map((d,i)=>{
            const n=values[i];
            const label=date(d)+" · "+n.toLocaleString(lang);
            return <button key={d} title={label} aria-label={label} disabled={d>day||d<since}
              onMouseEnter={()=>setHover(label)} onFocus={()=>setHover(label)} onClick={()=>setHover(label)}
              style={{gridRow:i%7+1,gridColumn:2+Math.floor(i/7),background:shades[n?Math.max(1,Math.ceil(5*Math.sqrt(n/max))):0]}}/>;
          })}
          {week.map((m,i)=>i<=23 && (i===0?week[2].getMonth()===m.getMonth():m.getMonth()!==week[i-1].getMonth())?
            <small key={i} style={{gridColumn:(i+2)+" / span 3",gridRow:8}}>{m.toLocaleDateString(lang,{month:"short"}).replace(".","")}</small>:null)}
        </div>
        <div className="usage-scale">
          <button disabled={!oldest||oldest>=days[0]} aria-label={ru?"Раньше":"Earlier"} onClick={()=>setPage(p=>p+1)}>‹</button>
          <button disabled={!page} aria-label={ru?"Позже":"Later"} onClick={()=>setPage(p=>p-1)}>›</button>
          <span>{hover||start.getFullYear()}</span>
          0 {shades.map(c=><i key={c} style={{background:c}}/>)} {numeric(max)}
        </div>
        <div className="usage-overview">{overview.map(([label,value])=>
          <div key={label}><span>{label}</span><b title={value}>{value}</b></div>)}</div>
        <div className="usage-totals">
          <div><strong>{ru?"Токены":"Tokens"}</strong>{ranges[[0,7,30,180].indexOf(period)]}</div>
          {totals.map(([label,value])=><div key={label}><span>{label}</span><b title={value?.toLocaleString(lang)}>{numeric(value)}</b></div>)}
        </div>
        {stats.cacheRate!==undefined && <div className="stats-cache">
          <div>{ru?"Повторно использовано":"Cache hit rate"} <strong>{stats.cacheRate.toLocaleString(lang,{style:"percent",maximumFractionDigits:1})}</strong></div>
          <progress max={1} value={stats.cacheRate} />
          <small>{ru?"Из измеренного входа":"Of measured input"} · {numeric(stats.cacheBase)}</small>
        </div>}
        <small>{ru?"Кэш показан отдельно и повторно не суммируется.":"Cache is shown separately and not added twice."}
          {stats.partial&&(ru?" У старых чатов неизвестен полный вход. Минимум включает только известную часть пропущенного входа.":" Older chats have partial data.")}
          {stats.estimated&&(ru?" Часть значений оценочная.":" Some counts are estimated.")}</small>
        <details className="stats-block">
          <summary>{ru?"Куда ушли токены":"Token breakdown"}</summary>
          <div className="usage-totals">
            {[...stats.byKind].map(([kind,n])=><div key={kind}><span>{breakdown[kind]}</span><b title={n.toLocaleString(lang)}>{numeric(n)}</b></div>)}
          </div>
          <div className="usage-totals">
            <div><strong>{ru?"В составе этих запросов":"Within those requests"}</strong></div>
            <div><span>{ru?"Рассуждения":"Reasoning"}{stats.reasoningEstimated && "*"}</span><b>{numeric(stats.reasoning)}</b></div>
            <div><span>{ru?"Инструменты · вход*":"Tools · input*"}</span><b>{numeric(stats.toolInput)}</b></div>
            <div><span>{ru?"Вызовы · выход*":"Calls · output*"}</span><b>{numeric(stats.toolOutput)}</b></div>
            <div><span>{ru?"Прервано":"Interrupted"} · {stats.interrupted} / {stats.requests}</span><b>{numeric(stats.interruptedTokens)}</b></div>
          </div>
          <small>{ru?"* Оценка. Вход инструментов включает схемы, прошлые вызовы и результаты. Детализация доступна с 0.15.2.":"* Estimated. Tool input includes schemas, prior calls and results. Details since 0.15.2."}</small>
        </details>
        {!!stats.byNode.size && <details className="stats-block">
          <summary>Cluster · {numeric(stats.clusterTokens)}</summary>
          <div className="usage-totals"><div><span>{ru?"Остальные запросы":"Other requests"}</span><b>{numeric(stats.total-stats.clusterTokens)}</b></div>
          {[...stats.byNode].map(([name,total])=><div key={name}><span>{name}</span><b>{numeric(total)}</b></div>)}</div>
        </details>}
        {!!stats.workers.size && <details className="stats-block">
          <summary>{ru?"Субагенты":"Subagents"} · {stats.workers.size}</summary>
          <div className="usage-totals">
            <div><strong>{ru?"Имя и дата":"Name and date"}</strong>{ru?"Вход / выход":"Input / output"}</div>
            {[...stats.workers].reverse().map(([id,w])=><div key={id}>
              <span title={id}>{w.name} · {date(w.day)}</span>
              <b title={w.input+" / "+w.output}>{numeric(w.input)} / {numeric(w.output)}</b>
            </div>)}
          </div>
        </details>}
        <details className="stats-block">
          <summary>{ru?"По дням и проектам":"Days and projects"}</summary>
          <div className="stats-bars">{[...stats.projects].sort((a,b)=>b[1]-a[1]).map(([path,n])=>
            <div key={path}><span title={path}>{path.split(/[\\/]/).pop()||path}</span><b title={n.toLocaleString(lang)}>{numeric(n)}</b>
              <progress value={n} max={stats.total||1}/></div>)}</div>
          <div className="stats-bars stats-days">{[...stats.days].sort(([a],[b])=>b.localeCompare(a)).map(([d,n])=>
            <div key={d}><span>{date(d)}</span><b title={n.toLocaleString(lang)}>{numeric(n)}</b>
              <progress value={n} max={stats.days.get(stats.peak??"")||1}/></div>)}</div>
        </details>
        <ServerCheck ru={ru}/>
      </>}
    </section>
  </div>;
}

function ServerCheck({ru}:{ru:boolean}) {
  const endpoint=useAppStore(s=>s.settings.model.baseUrl);
  const baseline=usageBaseline(endpoint);
  const ready=useAppStore(s=>s.settings.model.provider==="basalt" && s.modelStatus.state==="ready" && !s.isRunning);
  const [sample,setSample]=useState<Awaited<ReturnType<typeof compareUsage>>>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState(false);
  useEffect(()=>{setSample(undefined);setError(false);},[endpoint]);
  const compare=async(reset:boolean)=>{
    setBusy(true);
    setError(false);
    try { setSample(await compareUsage(reset)); }
    catch { setError(true); setSample(undefined); }
    finally { setBusy(false); }
  };
  return <details className="stats-block">
    <summary>{ru?"Сверка с Basalt-Ada":"Compare with Basalt-Ada"}</summary>
    <p>{ru?"На свободном сервере зафиксируй старт, выполни задачу и снова открой /stats → Сверить. Сравниваются все запросы к серверу за интервал, включая другие клиенты.":"Set a baseline on an idle server, run a task, then reopen /stats and compare. Includes all clients of this server."}</p>
    <div className="stats-actions">
      <button disabled={!ready||busy} onClick={()=>void compare(true)}>{ru?"Задать старт":"Set baseline"}</button>
      <button disabled={!ready||busy||!baseline} onClick={()=>void compare(false)}>{ru?"Сверить":"Compare"}</button>
    </div>
    {baseline && !sample && <small>{ru?"Старт":"Baseline"} · {new Date(baseline).toLocaleString()}</small>}
    {!ready && <small>{ru?"Нужен запущенный Basalt-Ada без активной задачи.":"Requires an idle running Basalt-Ada server."}</small>}
    {error && <small>{ru?"Нет метрик или счётчики сброшены. Задай старт заново.":"Metrics unavailable or reset. Set a new baseline."}</small>}
    {sample && <div className="usage-totals">
      <div><strong>{new Date(sample.time).toLocaleTimeString()}</strong>Gleipnir / Basalt</div>
      {(["input","output","cached"] as const).map((key,i)=><div key={key}>
        <span>{ru?["Вход","Выход","Кэш"][i]:key}</span>
        <b>{sample.client[key].toLocaleString()} / {sample.server[key].toLocaleString()}</b>
      </div>)}
    </div>}
  </details>;
}
