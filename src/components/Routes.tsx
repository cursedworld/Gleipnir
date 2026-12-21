import { useState } from "react";
import { useAppStore } from "../store/appStore";
import { mcpId, projectKey, skillId, type RouteTrace, type RouteItem } from "../core/routing";
import { eligibleRead, toolVersion } from "../core/mcpPolicy";
import type { SkillEntry } from "../core/skills";
import type { McpEntry } from "../core/mcp";

const useRu = () => useAppStore(s=>s.settings.language==="ru");
const usePref = (id:string) => useAppStore(s=>
  s.settings.skills.routing?.projects?.[projectKey(s.activeConversation.workspacePath)]?.[id]);

function Controls({id,entry,skill,tool}:{id:string;entry?:RouteItem;skill?:SkillEntry;tool?:McpEntry}) {
  const ru=useRu(), pref=usePref(id);
  const remember=useAppStore(s=>s.settings.skills.routing?.remember);
  const change=useAppStore(s=>s.setRoutePreference);
  const trust=useAppStore(s=>s.trustSkill);
  const verify=useAppStore(s=>s.confirmResult);
  const running=useAppStore(s=>s.isRunning);
  const [error,setError]=useState(false);
  function run(action:Promise<void>){setError(false);void action.catch(()=>setError(true));}
  const canTrust=skill?.enabled || (tool && eligibleRead(tool));
  const rated=entry && pref?.rating?.version===entry.version ? pref.rating.value : 0;
  return <div className="route-controls">
    {entry?.state==="returned" && !entry.confirmed && <button disabled={running} onClick={()=>run(verify(entry))}>
      {ru?"Подтвердить результат":"Confirm result"}</button>}
    {canTrust && <button aria-pressed={!!pref?.trust} title={skill?.path??tool?.description}
      onClick={()=>{
        if(pref?.trust)run(change(id,{trust:undefined}));
        else if(skill)run(trust(skill));
        else if(tool)run(toolVersion(tool).then(version=>change(id,{trust:version})));
      }}>{pref?.trust?(ru?"✓ Доверие · отозвать":"✓ Trusted · revoke"):
        skill?(ru?"Доверять":"Trust"):(ru?"Доверять чтению":"Trust reads")}</button>}
    <button aria-pressed={!!pref?.pin} onClick={()=>run(change(id,{pin:!pref?.pin,exclude:false}))}>
      {ru?"Закрепить":"Pin"}</button>
    <button aria-pressed={!!pref?.exclude} onClick={()=>run(change(id,{exclude:!pref?.exclude,pin:false}))}>
      {ru?"Исключить для проекта":"Exclude for project"}</button>
    {remember && entry && ([1,-1] as const).map(value=><button key={value} aria-pressed={rated===value}
      onClick={()=>run(change(id,{rating:rated===value?undefined:{value,version:entry.version}}))}>
      {value>0?(ru?"Полезно":"Helpful"):(ru?"Лишнее":"Unhelpful")}</button>)}
    {pref && <button onClick={()=>run(change(id))}>{ru?"Сбросить":"Reset"}</button>}
    {error && <span role="alert">{ru?"Не удалось сохранить":"Could not save"}</span>}
  </div>;
}

export function SkillControls({skill}:{skill:SkillEntry}){
  return <Controls id={skillId(skill.name)} skill={skill}/>;
}

export function McpPermissions(){
  const ru=useRu();
  const tools=useAppStore(s=>s.mcpTools);
  const [query,setQuery]=useState("");
  if(!tools.length)return null;
  return <details className="route-panel">
    <summary>{ru?"Доступ к инструментам проекта":"Project tool permissions"} · {tools.length}</summary>
    <p>{ru?"Разрешай чтение без запроса только проверенным серверам. Для остальных действий координатор запросит подтверждение.":"Only trust reads on verified servers. All other operations require confirmation."}</p>
    <input className="text-input" value={query} onChange={e=>setQuery(e.target.value)} placeholder={ru?"Найти инструмент":"Find tool"}/>
    <div className="route-scroll">{tools.filter(t=>(t.server+" "+t.name).toLowerCase().includes(query.toLowerCase())).map(t=>
      <div key={mcpId(t.server,t.name)} className="route-line">
        <strong>{t.server} / {t.name}</strong><div>{t.description.slice(0,240)}</div>
        <Controls id={mcpId(t.server,t.name)} tool={t}/>
      </div>)}</div>
  </details>;
}

export function RouteCard({trace}:{trace?:RouteTrace}){
  const ru=useRu();
  if(!trace || (!trace.items.length && !trace.missing))return null;
  const labels=ru?{suggested:"Предложено",loaded:"Прочитано",called:"Вызов",returned:"Ответ получен",denied:"Отказ",failed:"Ошибка",unavailable:"Недоступно",changed:"Файл изменён · проверь доверие"}:
    {suggested:"Suggested",loaded:"Read",called:"Calling",returned:"Response received",denied:"Denied",failed:"Failed",unavailable:"Unavailable",changed:"Changed · check trust"};
  return <details className="route-panel">
    <summary>{ru?"Скиллы и MCP":"Skills & MCP"} · {trace.items.length}
      <small>{ru?"Контекст":"Context"} · {(trace.skillTokens??0)+(trace.mcpTokens??0)} {ru?"ток.":"tok"}</small>
    </summary>
    <div className="route-note">{ru?"Оценка токенов инструкций и схем. Закрепление влияет на подбор для проекта.":"Estimated instruction and schema tokens. Pinning affects selection for this project."}</div>
    {trace.items.map(item=><div className="route-line" key={item.id}>
      <strong>{item.name}</strong> · {item.confirmed?(ru?"✓ Подтверждено":"✓ Confirmed"):labels[item.state]}
      <div>{item.reason} {item.tokens>0 && " · "+item.tokens+" tok"}</div>
      <Controls id={item.id} entry={item}/>
    </div>)}
    {(trace.missing || trace.items.some(i=>i.state==="failed"||i.state==="unavailable"||i.state==="denied")) &&
      <p>{ru?"Часть действий MCP не подтверждена. Проверь локальные файлы или подключение сервера.":"Some MCP work is unverified. Check local files or the server connection."}</p>}
  </details>;
}

export function WorkerRoute({owner}:{owner:string}){
  const trace=useAppStore(s=>{
    for(const item of s.activeConversation.uiItems)if(item.kind==="user" && item.routes?.[owner])return item.routes[owner];
  });
  return <RouteCard trace={trace}/>;
}
