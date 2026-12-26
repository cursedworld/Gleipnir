import {createIndexTool} from "../projectIndex";
import {it, expect} from "vitest";
import type {HostBridge} from "../bridge";
import {inspectEndpoint} from "../diagnostics";
import {ensureBundledSkills} from "../skills";
import {projectHooks} from "../hooks";
import {createFsTools} from "../tools/fsTools";
import type {ToolContext} from "../tools/types";

it("diagnostics only reads metadata, never guesses tool support",async()=>{
  const bridge = {fetch:async(url:string,init:RequestInit)=>{
    expect([url,init.method]).toEqual(["http://fake/v1/models","GET"]);
    return Response.json({data:[{id:"m",context_length:2048}]});
  }} as HostBridge;
  const check=(id:string)=>inspectEndpoint(bridge,"http://fake/v1/",id,4096,new AbortController().signal);
  expect(await check("m")).toMatchObject({found:true,oversized:true,tools:"unknown"});
  expect((await check("missing")).found).toBe(false);
});

it("seeds six local guides once without overwriting custom edits",async()=>{
  const files = new Map<string,string>();
  const bridge = {getAppDataDir:async()=>"/app",fsStat:async(p:string)=>({exists:files.has(p)}),
    fsWriteText:async(p:string,text:string)=>{files.set(p,text);}} as unknown as HostBridge;
  await ensureBundledSkills(bridge,[]);
  expect(files.size).toBe(0);
  await ensureBundledSkills(bridge,["/app/skills"]);
  expect(files.size).toBe(6);
  const git="/app/skills/gleipnir-git/SKILL.md";
  files.set(git,"custom");
  await ensureBundledSkills(bridge,["/app/skills"]);
  expect(files.get(git)).toBe("custom");
});

it("requires a fresh read if the file changed",async()=>{
  let size=2;
  const hooks=projectHooks({fsStat:async()=>({size,is_file:true,modified_ms:0})} as unknown as HostBridge,"/project");
  await hooks("read_file","main.ts","after");
  size++;
  await expect(hooks("edit_file","main.ts","before")).rejects.toThrow("changed");
  await hooks("read_file","main.ts","after");
  await hooks("edit_file","main.ts","before");
});

it("suggests missing file candidates without opening them",async()=>{
  let reads=0;
  const ctx={workspacePath:"/project",bridge:{
    fsReadText:async()=>{reads++;throw Error("ENOENT");},
    findFiles:async()=>["src/a.ts"],
  }} as unknown as ToolContext;
  await expect(createFsTools()[0].execute({Path:"a.ts"},ctx)).rejects.toThrow("src/a.ts");
  expect(reads).toBe(1);
});

it("falls back to a bounded literal search if the native index is unavailable",async()=>{
  let count = 0;
  const ctx={workspacePath:"/project",bridge:{
    searchText:async(root:string,q:string,regex:boolean,glob:string|undefined,limit:number)=>{
      expect([root,q,regex,glob,limit]).toEqual(["/project","loadUser",false,undefined,8]);
      count++;
      return [{path:"user.ts",line:9,text:"not included"}];
    },
  }} as unknown as ToolContext;
  const result=await createIndexTool().execute({Query:"loadUser"},ctx);
  expect(count).toBe(1);
  expect(result).toContain('["user.ts",9]');
  expect(result).not.toContain("not included");
});

it("checks the byte-exact previous text including BOM when replacing a file",async()=>{
  let revision:string|undefined;
  const ctx={workspacePath:"/project",bridge:{
    fsReadText:async()=>({content:"const x = 1;\r\n",has_bom:true}),
    fsWriteText:async(...args:unknown[])=>{revision=args[6] as string;},
  }} as unknown as ToolContext;
  await createFsTools().find(t=>t.name==="edit_file")!.execute({Path:"a.ts",Target:"1",Replacement:"2"},ctx);
  expect(revision).toBe("\uFEFFconst x = 1;\r\n");
});
