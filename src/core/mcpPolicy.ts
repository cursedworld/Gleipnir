import type { McpEntry, McpHub } from "./mcp";
import {digest, mcpId, type Preferences, type Role, type RouteItem} from "./routing";
import type {AgentTool} from "./tools/types";

export type Hub = Pick<McpHub,"listAllTools"|"callToolRich">;
export const toolVersion = (item:McpEntry) =>
  digest([item.server,item.identity,item.name,item.inputSchema,item.description]);

// An operator must trust this exact server, schema and operation. Even then,
// only these narrow read operations are eligible to run in an inspector.
const reads = new Set(["get_scene","get_hierarchy","get_scene_hierarchy","list_scenes",
  "get_scene_info","get_object_info","get_gameobject","find_gameobjects","read_console",
  "get_project_info","get_editor_state","list_objects","get_active_scene","manage_scene"]);
export function eligibleRead(item:McpEntry) {
  return !!item.identity && reads.has(item.name) && item.inputSchema?.type==="object";
}
export function safeRead(item:McpEntry, args:Record<string,unknown>) {
  if(!eligibleRead(item))return false;
  if(item.name==="manage_scene" && !["get_hierarchy","get_active","get_build_settings"].includes(String(args.action)))return false;
  const props=item.inputSchema?.properties as Record<string,unknown>|undefined;
  return Object.entries(args).every(([key,value])=>
    (key==="action" ? item.name==="manage_scene" :
      /^(?:id|name|target|search_term|search_method|include_inactive|page_size|page_number|cursor|limit|count|offset|depth|max_depth|parent|instance_id|filter_text|format)$/.test(key))
    && !!props && Object.prototype.hasOwnProperty.call(props,key) && ["string","boolean","number"].includes(typeof value));
}

export class McpGate {
  private tails = new Map<string,Promise<void>>();
  private uncertain = new Set<string>();
  async run<T>(server:string, job:(uncertain:boolean, mark:(value:boolean)=>void)=>Promise<T>, signal?:AbortSignal) {
    signal?.throwIfAborted();
    const resource = /unity/i.test(server) ? "unity" : /blender/i.test(server) ? "blender" : server.toLowerCase();
    const previous = this.tails.get(resource) ?? Promise.resolve();
    let release!: () => void;
    let acquired = false;
    const done = new Promise<void>(r => { release = r; });
    const tail = previous.then(() => done);
    this.tails.set(resource, tail);
    try {
      if (signal) {
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => reject(new Error("MCP call cancelled while queued"));
          signal.addEventListener("abort", onAbort, { once: true });
          previous.then(() => { signal.removeEventListener("abort", onAbort); resolve(); });
        });
      } else {
        await previous;
      }
      acquired = true;
      signal?.throwIfAborted();
      return await job(this.uncertain.has(resource), value => {
        if (value) this.uncertain.add(resource);
        else this.uncertain.delete(resource);
      });
    } finally {
      release();
      if (acquired) {
        if (this.tails.get(resource) === tail) this.tails.delete(resource);
      } else {
        void tail.then(() => { if (this.tails.get(resource) === tail) this.tails.delete(resource); });
      }
    }
  }
}

export type Access = {
  hub: Hub; gate:McpGate; role:Role; plan:boolean;
  prefs:()=>Preferences; ru:boolean;
  report:(item:RouteItem)=>void;
  denied:Set<string>;
};
export type BoundTool = McpEntry & {id:string; version:string};
export function guardCatalog(tools:AgentTool[], entries:BoundTool[], access:Access):AgentTool[] {
  if(access.plan)return [];
  const worker=access.role!=="main";
  if(worker && !["search","analysis"].includes(access.role))return [];
  return tools.map(tool=>({...tool,
    // Read-only workers use the internal plan registry, but never during a user plan.
    planAllowed:worker, readOnly:worker || tool.readOnly,
    async execute(args,ctx) {
      if(access.plan || (ctx.mode==="plan" && !worker))throw Error("MCP unavailable in planning mode");
      if(tool.name==="search_mcp_tools") return tool.execute(args,ctx);
      const server=tool.mcpTarget?.server ?? String(args.ServerName??"").trim();
      const name=tool.mcpTarget?.name ?? String(args.ToolName??"").trim();
      const input=tool.mcpTarget ? args : args.Arguments;
      if(!input || typeof input!=="object" || Array.isArray(input))throw Error("Expected MCP arguments object");
      const id=mcpId(server,name), item=entries.find(e=>e.id===id);
      if(!item)throw Error("MCP tool unavailable for this role or project");
      const report=(state:RouteItem["state"])=>access.report({id,name:server+" / "+name,version:item.version,reason:"MCP",state,tokens:0});
      return access.gate.run(server,async(uncertain,mark)=>{
        const current=()=>{
          ctx.signal?.throwIfAborted();
          const available=access.hub.listAllTools().filter(t=>t.server===server&&t.name===name);
          const live=available[0];
          const pref=access.prefs()[id];
          if(available.length!==1 || live.generation!==item.generation || live.identity!==item.identity ||
            live.description!==item.description || JSON.stringify(live.inputSchema)!==JSON.stringify(item.inputSchema) || pref?.exclude) {
            report("unavailable");
            throw Error("MCP catalog changed or disconnected. Check local files or report what remains unverified.");
          }
          return pref?.trust===item.version && safeRead(item,input as Record<string,unknown>);
        };
        const trusted=current();
        if(access.denied.has(id) || (worker && !trusted)) {
          report("denied");
          throw Error("MCP operation not permitted. Do not retry through another tool.");
        }
        if(!trusted) {
          if(uncertain) {
            const checked=await ctx.requestApproval({kind:"mcp",
              title:access.ru?"Состояние проверено вручную?":"Have you checked the current state?",
              detail:server+" · "+(access.ru
                ? "Предыдущий результат неизвестен. Сначала проверь состояние ресурса. Подтверди только если повтор безопасен."
                : "Previous outcome unknown. Check the resource and confirm only if safe to retry.")});
            if(checked==="deny") {
              access.denied.add(id);
              report("denied");
              throw Error("Unknown state. Do not retry.");
            }
            current();
          }
          const decision=await ctx.requestApproval({kind:"mcp",title:"MCP · "+server+" / "+name,
            detail:JSON.stringify(input,null,2)});
          if(decision==="deny") {
            access.denied.add(id);
            report("denied");
            throw Error("User denied MCP operation. Do not retry.");
          }
        }
        if(!current() && trusted) {report("denied");throw Error("MCP permission revoked");}
        report("called");
        try {
          const result=await tool.execute(args,ctx);
          const failed=(typeof result==="string"?result:result.text).startsWith("MCP tool error:");
          report(failed?"failed":"returned");
          if(!trusted)mark(failed);
          return result;
        } catch (error) {
          if(!trusted)mark(true);
          report("failed");
          throw Error(String(error)+". Outcome unknown. Inspect state before retrying, or report unverified work.");
        }
      }, ctx.signal);
    }
  }));
}
