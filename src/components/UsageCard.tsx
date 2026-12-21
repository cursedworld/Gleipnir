import {useEffect,useMemo,useRef,useState} from "react";
import {useTranslation} from "react-i18next";
import {readUsage} from "../store/appStore";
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
  const stats=useMemo(()=>summarizeUsage(sessions??[],since,model),[sessions,since,model]);
  const start=offset(today,-((today.getDay()+6)%7)-7*(25+page*26));
  const week=Array.from({length:26},(_,i)=>offset(start,7*i));
  const days=Array.from({length:182},(_,i)=>localDay(offset(start,i)));
  const values=days.map(d=>stats.days.get(d)??0);
  const max=Math.max(...values);
  const oldest=[...stats.days.keys()].sort()[0];
  const numeric=(n?:number)=>n===undefined?"—":n.toLocaleString(lang,{notation:"compact",maximumFractionDigits:1});
  const date=(s?:string)=>s?new Date(s+"T12:00:00").toLocaleDateString(lang,{day:"numeric",month:"short",year:"numeric"}):"—";
  const time=Math.floor(stats.longest/60000);
  const overview=[
    [ru?"Частая модель":"Favorite model",stats.favorite??"—"],
    [ru?"Всего токенов":"Total tokens",numeric(stats.total)],
    [ru?"Чаты":"Sessions",String(stats.chats)],
    [ru?"Самый долгий":"Longest session",time>=1440?Math.floor(time/1440)+(ru?" д ":"d ")+Math.floor(time/60)%24+(ru?" ч":"h"):Math.floor(time/60)+(ru?" ч ":"h ")+time%60+(ru?" мин":"m")],
    [ru?"Активные дни":"Active days",String(stats.days.size)],
    [ru?"Пик":"Most active day",date(stats.peak)]
  ];
  const totals:[string,number|undefined][]=[
    [ru?"Вход":"Input",stats.input|| (stats.partial?undefined:0)],
    [ru?"Выход":"Output",stats.output],
    [ru?"Чтение кэша":"Cache read",stats.read],
    [ru?"Запись кэша":"Cache write",stats.write],
    [ru?"Всего":"Total",stats.total]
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
          <select aria-label={ru?"Модель":"Model"} value={model} onChange={e=>{setModel(e.target.value);setPage(0);}}>
            <option value="">{ru?"Обзор":"Overview"}</option>
            {all.models.map(m=><option key={m}>{m}</option>)}
          </select>
          <select aria-label={ru?"Период":"Period"} value={period} onChange={e=>{setPeriod(+e.target.value);setPage(0);}}>
            {[0,7,30,180].map((n,i)=><option key={n} value={n}>{ranges[i]}</option>)}
          </select>
        </div>
        <p>{ru?"По сохранённым чатам на этом компьютере.":"Counts chats saved on this computer."}</p>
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
        <small>{ru?"Кэш показан отдельно и повторно не суммируется.":"Cache is shown separately and not added twice."}
          {stats.partial&&(ru?" Старые чаты содержат неполные данные.":" Older chats have partial data.")}
          {stats.estimated&&(ru?" Часть значений оценочная.":" Some counts are estimated.")}</small>
      </>}
    </section>
  </div>;
}
