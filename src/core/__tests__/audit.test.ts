import {it, expect} from "vitest";
import {isSafeAutoCommand} from "../agent";
import {isPathInsideWorkspace} from "../tools/types";
import {selectContext} from "../context";
import {readRpcResponse} from "../mcp";
import {Evidence} from "../evidence";
import {deleteConversation,loadConversation} from "../conversations";
import type {HostBridge} from "../bridge";

it("requires approval for execution and branch mutation",()=>{
  for(const cmd of ["node -e test","python -c test","npx foo","git branch -f example","echo (pwd)","dir {pwd}"])
    expect(isSafeAutoCommand(cmd)).toBe(false);
});
it("keeps UNC paths distinct and normalizes parent components",()=>{
  expect(isPathInsideWorkspace("//server/share","/server/share/file")).toBe(false);
  expect(isPathInsideWorkspace("E:/ws","../sibling/a")).toBe(false);
  expect(isPathInsideWorkspace("E:/ws","E:/x/../ws/a")).toBe(true);
});
it("keeps three fresh tool results intact with spare budget",()=>{
  const batch = ["a","b","c"].map(s=>({role:"tool" as const, tool_call_id:s, content:s.repeat(8000)}));
  expect(selectContext(batch,65536,0,512,"").messages).toEqual(batch);
});
it("rejects invalid conversation IDs before touching disk",async()=>{
  const b={} as HostBridge;
  await expect(deleteConversation(b,"../settings")).rejects.toThrow("Invalid conversation ID");
  expect(await loadConversation(b,"index")).toBeNull();
});
it("does not treat tool diagnostics as a user refusal",()=>{
  const evidence=new Evidence();
  evidence.observe({type:"tool-result",name:"run_command",callId:"1",output:"403 request denied",isError:true});
  expect(evidence.denied).toBe(false);
});
it("ignores server requests and closes SSE after a matching response",async()=>{
  const stream=new ReadableStream({start(c){
    c.enqueue(new TextEncoder().encode('data: {"id":1,"method":"ping"}\n\ndata: {"id":2,"result":0}\n\ndata: {"id":1,\ndata: "result":7}\n\n'));
  }});
  const res=new Response(stream,{headers:{"Content-Type":"text/event-stream"}});
  expect(await readRpcResponse(res,1)).toEqual({id:1,result:7});
});
