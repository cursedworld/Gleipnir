import { pathKey } from "./platform";
export type SelectionMode = "manual" | "suggest" | "auto";
export type Role = "main" | "search" | "analysis" | "patch" | "review";
export type Preference = {
  pin?: boolean; exclude?: boolean; trust?: string;
  rating?: { version:string; value:1|-1 };
};
export type Preferences = Record<string, Preference>;
export type RoutingOptions = {
  mode?: SelectionMode;
  remember?: boolean;
  projects?: Record<string, Preferences>;
};
export type RouteItem = {
  id:string; name:string; version:string; reason:string; tokens:number; confirmed?:boolean;
  state:"suggested"|"loaded"|"called"|"returned"|"failed"|"denied"|"unavailable"|"changed";
};
export type RouteTrace = { skillTokens?:number; mcpTokens?:number; mcpSection?:string; role:Role; items:RouteItem[]; missing?:boolean };
export const projectKey = (path:string) => "project:" + pathKey(path.replace(/\\/g,"/")).replace(/\/+$/,"");
export const skillId = (name:string) => "skill:" + name.toLowerCase();
export const mcpId = (server:string,name:string) => "mcp:" + JSON.stringify([server,name]);
export function hasToken(text:string, needle:string):boolean {
  if (!needle) return false;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}_-])${escaped}(?![\\p{L}\\p{N}_-])`, "iu").test(text);
}
export async function digest(value:unknown) {
  const data = new TextEncoder().encode(JSON.stringify(value));
  const hash = await crypto.subtle.digest("SHA-256",data);
  return Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,"0")).join("");
}

// Match whole concepts across languages. File extensions are strong evidence,
// while project markers and worker roles only break ties between relevant matches.
const vocabulary: Record<string,RegExp> = {
  unity:/\bunity(?:mcp)?\b|юнити|\.prefab\b|монобех|monobehaviour/,
  threejs:/\b(?:three|tree)[ .-]*js\b|три[ .-]?дж[се]|webgl/,
  rust:/\brust\b|раст\b|\.rs\b|\bcargo\b|борроу/,
  python:/\bpython\b|\.py\b|питон|пайтон/,
  typescript:/\b(?:typescript|tsx?|tsconfig)\b|тайпскрипт/,
  javascript:/\b(?:javascript|jsx?|nodejs)\b|джаваскрипт/,
  csharp:/\bc#|\.cs\b|\bcsharp\b/,
  react:/\breact\b|реакт|\.tsx\b|\.jsx\b/,
  shader:/шейдер|материал|\b(?:shader\w*|materials?|glsl|hlsl)\b/,
  geometry:/геометр|меш\b|сетк|\b(?:geometry|mesh\w*|vertices)\b/,
  animation:/анимац|скелет|\b(?:animat\w*|skeleton|rigging)\b/,
  audio:/звук|аудио|микшер|\b(?:audio\w*|sounds?|mixer)\b/,
  scene:/сцен|иерархи|объект|\b(?:scene\w*|hierarchy|gameobject\w*)\b/,
  debug:/отлад|ошиб|баг|вылет|падени|падает|\b(?:debug\w*|errors?|bugs?|crash\w*|panic)\b/,
  test:/тест|провер[кьи]|покрыт|\b(?:tests?|testing|pytest|vitest|coverage)\b/,
  plan:/планирован|архитектур|\b(?:plan|planning|architecture)\b/,
  implement:/разработк|реализац|\b(?:implement|implementation|coding|development)\b/,
  review:/ревью|аудит|\b(?:review\w*|audit)\b/,
  performance:/ускор|производитель|оптимизац|\b(?:performance|profil\w*|optimiz\w*)\b/,
  browser:/браузер|скриншот|\b(?:browser|playwright|screenshot\w*)\b/,
  blender:/блендер|\bblender\w*\b|\.blend\b/,
  sql:/баз[аыу] данных|\b(?:sqlite|postgres\w*|sql)\b/,
  css:/стил[ьи]|вёрстк|верстк|\bcss\b/,
  git:/коммит|ветк|\b(?:git|commit|branch)\b/,
  docs:/документац|\b(?:docs|documentation|readme)\b/,
};
const aliases = (text:string) => Object.keys(vocabulary).filter(k=>vocabulary[k].test(text));
const norm = (s:string) => s.replace(/([a-z])([A-Z])/g,"$1 $2").toLowerCase()
  .replace(/(?:three|tree)[ .-]*js/g,"threejs").replace(/[_-]/g," ");
const words = (text:string) => new Set(text.match(/[\p{L}\p{N}]+/gu)?.filter(w=>w.length>=3 &&
  !/^(?:the|and|that|this|with|for|use|find|how|what|please|skill|tools?|mcp|для|как|это|мне|или|при|что|найди|сделай|проверь|добавь|используй|скилл?)$/.test(w)));
export type Candidate = {id:string; name:string; description:string; server?:string; version?:string};
export type MatchContext = {
  task:string; role:Role; environment?:string; phase?:string; prefs?:Preferences; remember?:boolean;
};
export function rank<T extends Candidate>(items:T[],ctx:MatchContext) {
  const query = norm(ctx.task.slice(0,6000));
  const terms = words(query), concepts = aliases(query);
  const environment = aliases(norm(ctx.environment??""));
  const stage = aliases(norm((ctx.phase??"")+" "+ctx.role));
  const phrase = " "+query.replace(/[^\p{L}\p{N}]+/gu," ")+" ";
  return items.flatMap(item=>{
    const pref=ctx.prefs?.[item.id];
    if(pref?.exclude)return [];
    const name=norm(item.name), desc=norm(item.description.slice(0,400)), server=norm(item.server??"");
    const fields = [name,server,desc];
    const termSets = fields.map(words);
    const hits = new Set<string>();
    let score=0;
    for(const word of terms){
      const pos=termSets.findIndex(s=>s.has(word));
      if(pos<0)continue;
      score+=[7,4,2][pos]; hits.add(word);
    }
    for(const key of concepts) {
      const pos=fields.findIndex(s=>vocabulary[key].test(s));
      if(pos<0)continue;
      score+=[10,6,5][pos]; hits.add(key);
    }
    const label=name.replace(/[^\p{L}\p{N}]+/gu," ").trim();
    const named = hasToken(ctx.task, "$"+item.name);
    const explicit=!!label && phrase.includes(" "+label+" ") &&
      (named || label.includes(" ") || /(?:use |skill |скилл |используй )/.test(query));
    if(explicit)score+=named?150:70;
    if(!score)return [];
    if(pref?.pin)score+=18;
    if(ctx.remember && item.version && item.version===pref?.rating?.version)score+=pref.rating.value*4;
    for(const key of [...new Set([...stage,...environment])]) {
      if(!concepts.includes(key) && fields.some(s=>vocabulary[key].test(s))) { score+=3; hits.add(key); }
    }
    if ((ctx.role==="search" || ctx.role==="analysis") && /^(get|read|list|find|search) /.test(name))score+=4;
    if (ctx.role==="patch" && /code|edit|develop|implement/.test(name))score+=4;
    if (ctx.role==="review" && /review|test|audit/.test(name))score+=6;
    const reason=[explicit?"$"+item.name:"",pref?.pin?"★":"",...hits].filter(Boolean).slice(0,5).join(" · ");
    return [{item,score,reason,explicit}];
  }).sort((a,b)=>b.score-a.score || a.item.id.localeCompare(b.item.id));
}
