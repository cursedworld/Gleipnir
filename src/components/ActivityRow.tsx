import { memo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { parseToolArguments } from "../core/toolParse";
import type { ActionGroup } from "../core/activity";

// Show the applied replacements at this step, even if another step edits
// the file again. Reuse saved tool arguments without storing extra code.
export function ScriptPreview({ item }: { item: ActionGroup["items"][number] }) {
  if (item.kind !== "tool" || !item.done || item.isError ||
      !["edit_file", "write_file", "edit_symbol"].includes(item.name)) return null;
  const parsed = parseToolArguments(item.argumentsRaw);
  if (!parsed.ok) return null;
  const args = parsed.value;
  const excerpt = (text: string) => {
    const part = text.slice(0, 1200).split(/\r?\n/, 10).join("\n");
    return part.length < text.replace(/\r\n/g, "\n").length ? part + "\n…" : part;
  };
  if (item.name !== "edit_file") {
    const content = args.Replacement ?? args.Content ?? args.content;
    return typeof content === "string" && content
      ? <pre className="script-preview"><code>{excerpt(content)}</code></pre> : null;
  }
  const edits = args.Edits ?? args.edits;
  const list = Array.isArray(edits) ? edits : [args];
  return <div className="script-preview">{list.slice(0, 5).map((edit, i) => {
    const before = edit?.Target ?? edit?.target;
    const after = edit?.Replacement ?? edit?.replacement;
    if (typeof before !== "string" || typeof after !== "string" || before === after) return null;
    return <pre key={i}>
      {before && <code className="script-before">− {excerpt(before)}</code>}
      {after && <code className="script-after">+ {excerpt(after)}</code>}
    </pre>;
  })}{list.length > 5 && <small>…</small>}</div>;
}

export function commandSummary(item:Extract<ActionGroup["items"][number],{kind:"tool"}>){
  const parsed = parseToolArguments(item.argumentsRaw);
  const a = parsed.ok ? parsed.value : {};
  const file = item.action?.paths?.[0] ?? a.Path ?? a.path;
  const path = typeof file === "string" ? file : "";
  const name = path.split(/[\\/]/).pop() || path;
  const mcp = /^mcp__(.+?)__(.+)$/.exec(item.name);
  const clean = (v:unknown)=>typeof v==="string"?v.replace(/_/g," "):"";
  if(mcp || item.name==="call_mcp_tool"){
    const rawServer = item.action?.servers?.[0] ?? mcp?.[1] ?? a.ServerName ?? a.server_name;
    const server = typeof rawServer === "string" ? rawServer : "";
    const tool = clean(a.ToolName ?? a.tool_name ?? mcp?.[2]);
    return {verb:"used",label:[server,tool].filter(Boolean).join(": ")||item.name};
  }
  if(item.name==="run_command"){
    const desc = a.Description ?? a.description ?? a.CommandLine ?? a.command_line;
    return {verb:"ran",label:typeof desc === "string" && desc ? desc : item.name};
  }
  if(name && ["edit_file","edit_symbol","write_file","read_file"].includes(item.name)){
    return {verb:item.name==="read_file"?"readFile":item.name==="write_file"?"wrote":"edited",label:name,path};
  }
  return {verb:"used",label:clean(item.name)};
}

const memoryScopes = new Map([
  ["project", "memory.tabProject"], ["global", "memory.tabGlobal"], ["chat", "memory.tabChat"],
  ["lesson_project", "memory.projectLessons"], ["lesson_global", "memory.globalLessons"], ["fact", "notes.title"],
]);

export function MemoryUpdate({ item }: { item: Extract<ActionGroup["items"][number], { kind: "tool" }> }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const parsed = parseToolArguments(item.argumentsRaw);
  const args = parsed.ok ? parsed.value : {};
  const field = (key: string) => {
    const value = args[key] ?? args[key.toLowerCase()];
    return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
      ? String(value)
      : "";
  };
  const scopeKey = field("Scope").trim().toLowerCase();
  const scope = memoryScopes.get(scopeKey);
  const removed = item.name === "remove_memory";
  const showTopic = !removed && ["fact", "lesson_project", "lesson_global"].includes(scopeKey);
  const showSource = !removed && scopeKey === "fact";
  return <div className="activity-row">
    <button type="button" className="activity-toggle" aria-expanded={open} onClick={() => setOpen(v => !v)}>
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true">
        <path d="M2 12.5V4a2 2 0 0 1 2-2h9v12H4a1.5 1.5 0 1 1 0-3h9M5 2v9"/>
      </svg>
      Updated memory
      <svg className="activity-arrow" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
        <path d="m4.5 3 3 3-3 3" fill="none" stroke="currentColor" strokeWidth="1.5"/>
      </svg>
    </button>
    {open && <div className="tool-card-body">
      <div className="tool-sublabel">{[scope && t(scope), showTopic && field("Topic"), showSource && field("Source")].filter(Boolean).join(" · ")}</div>
      <div className="activity-label">{removed ? t("memory.removedMatch", { match: field("Match") }) : field("Entry")}</div>
    </div>}
  </div>;
}

interface Props {
  group: ActionGroup;
  onReview: (id: string,path?:string) => void;
  renderCard: (item: ActionGroup["items"][number], checkpoint?:string) => ReactNode;
}

export const ActivityRow = memo(function ActivityRow({ group, onReview, renderCard }: Props) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const { changes, commands, servers } = group.activity;
  const lines = changes?.lines;
  const checkpoint = changes?.checkpointId;
  const parts: string[] = [];
  if (changes?.count) parts.push(t("activity.files", { count: changes.count }));
  if (commands) parts.push(t("activity.commands", { count: commands }));
  const reads = group.activity.reads;
  if (reads?.length) parts.push(t("activity.read", { name: reads.length === 1 ? reads[0] : reads.length }));
  if (servers.length) {
    const names = [...new Set(servers)].map(name => {
      const count = servers.filter(s => s === name).length;
      return count > 1 ? `${name} ×${count}` : name;
    });
    parts.push(t("activity.servers", { names: names.join(", ") }));
  }
  const running = group.items.find(item => !item.done);
  if (running) parts.push(running.kind === "tool" ? running.name : running.role);
  if (!parts.length) parts.push(t("activity.actions", { count: group.items.length }));
  const label = parts.join(", ");
  const caption = running && parts.length === 1 ? label : label.charAt(0).toUpperCase() + label.slice(1);
  const latest = group.items[group.items.length - 1];
  const errors = latest?.done && (latest.kind === "tool" ? latest.isError
    : latest.nestedTools[latest.nestedTools.length - 1]?.isError);

  return (
    <div className="activity-row">
      <div className="activity-head">
      <button type="button" className="activity-toggle" aria-expanded={expanded}
        onClick={() => setExpanded(value => !value)}>
        {running && <span className="spin-glyph" aria-label={t("chat.toolRunning")}>⟳</span>}
        <span className="activity-label">{caption}</span>
        {errors && <span className="activity-error">{t("chat.toolError")}</span>}
      </button>
        {lines && (lines.added > 0 || lines.removed > 0) && (
          <button type="button" className="activity-counts" title={checkpoint ? t("changes.review") : undefined}
            onClick={()=>{
              if(!checkpoint){setExpanded(true);return;}
              const full=group.activity.paths?.[0]?.replace(/\\/g,"/");
              onReview(checkpoint,full ?? changes?.files?.find(f=>f.lines.added+f.lines.removed)?.path);
            }}>
            <span className="activity-added">+{lines.added}</span>
            <span className="activity-removed">−{lines.removed}</span>
          </button>
        )}
        {lines?.partial && <span title={t("activity.partial")}>{t("activity.incomplete")}</span>}
      <button type="button" className="activity-toggle" aria-label={caption} aria-expanded={expanded} onClick={()=>setExpanded(v=>!v)}>
        <svg className="activity-arrow" aria-hidden="true" width="12" height="12" viewBox="0 0 12 12">
          <path d="m4.5 3 3 3-3 3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </button>
      </div>
      {expanded && (
        <div className="activity-details">
          <div className="activity-list">{group.items.map(item=>renderCard(item,checkpoint))}</div>
          {lines?.partial && <small className="muted">{t("activity.partial")}</small>}
          {checkpoint && <button type="button" className="btn btn-secondary btn-xs"
            onClick={() => onReview(checkpoint)}>{t("changes.review")}</button>}
        </div>
      )}
    </div>
  );
});
