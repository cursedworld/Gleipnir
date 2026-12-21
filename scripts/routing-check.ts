// Offline routing comparison. No weights, network, user data or model calls.
import {createRoutes,skillVersion} from "../src/core/routePlan";
import {McpGate,toolVersion} from "../src/core/mcpPolicy";
import {planMcp, type McpEntry} from "../src/core/mcp";
import {skillId,mcpId} from "../src/core/routing";
import {createSkillSearchTool,taskSkills} from "../src/core/skills";
import {estimateTokens} from "../src/core/llm";
import {toToolDefinition,type ToolContext} from "../src/core/tools/types";

const task="Покажи иерархию сцены в Unity. Не изменяй проект.";
const skill={name:"unity-scene",enabled:true,path:"X:/fixture/unity-scene/SKILL.md",root:"X:/fixture",
  description:"Inspect scene hierarchy",deprecated:false};
const content="Read get_scene first. Check instance IDs and parent paths. Do not change objects.";
const scene:McpEntry={server:"UnityMCP",name:"get_scene",identity:"fixture",generation:1,description:"Read hierarchy",
  inputSchema:{type:"object",properties:{}}};
const entries=[...Array.from({length:70},(_,i)=>({...scene,server:"Unrelated",name:"other_"+i,description:"Other"})),scene];
let calls=0;
const hub={listAllTools:()=>entries,callToolRich:async(server:string,name:string)=>{
  if(server!==scene.server || name!==scene.name)throw Error("Unexpected tool");
  calls++;
  return {text:"[]"};
}};
const ctx={mode:"auto",requestApproval:async()=>{throw Error("Unexpected approval");}} as unknown as ToolContext;
async function main(){
  const prefs={
    [skillId(skill.name)]:{trust:await skillVersion(skill,content)},
    [mcpId(scene.server,scene.name)]:{trust:await toolVersion(scene)},
  };
  const route=createRoutes({bridge:{fsReadText:async()=>({content,total_lines:1})},skills:()=>[skill],
    prefs:()=>prefs,hub,mode:"auto",denied:new Set(),plan:false,gate:new McpGate(),ru:true,publish:()=>{}});
  for(const modern of [false,true]){
    const samples:number[]=[];
    let initial=0,lookups=0;
    for(let i=0;i<35;i++){
      const before=calls;
      const start=performance.now();
      const legacy=modern?null:planMcp(entries,task,32768,hub);
      const current=modern?await route("main","main",task,32768):null;
      const tools=current?.tools??[createSkillSearchTool(()=>[skill]),...legacy!.tools];
      const instructions=current?.skills??taskSkills([skill],task,32768,true).text;
      const section=current?.mcp??legacy!.section;
      initial=estimateTokens([instructions,section,current?.hint??legacy?.hint,JSON.stringify(tools.map(toToolDefinition))].join("\n"));
      const direct=tools.find(t=>t.name==="mcp__UnityMCP__get_scene");
      if(direct)await direct.execute({},ctx);
      else {
        lookups=1;
        const schema=await tools.find(t=>t.name==="search_mcp_tools")!.execute({Query:scene.name},ctx);
        if(!String(schema).includes(scene.name))throw Error("Missing schema");
        await tools.find(t=>t.name==="call_mcp_tool")!.execute({ServerName:scene.server,ToolName:scene.name,Arguments:{}},ctx);
      }
      if(calls!==before+1)throw Error("Expected one scene read");
      if(i>=5)samples.push(performance.now()-start);
    }
    console.log({mode:modern?"0.16 auto":"legacy lexical",initialEstimatedTokens:initial,schemaLookups:lookups,
      medianToMockReadMs:+samples.sort((a,b)=>a-b)[15].toFixed(3)});
  }
}
void main().catch(error=>{console.error(error);process.exitCode=1;});
