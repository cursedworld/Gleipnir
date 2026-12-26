import { linux } from "../platform";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NodeBridge } from "../../../scripts/nodeBridge";
import { describe, expect, it, vi } from "vitest";
import { createVerifier, detectChecks, type VerificationMode } from "../verification";
import type { HostBridge } from "../bridge";
import type { ToolContext } from "../tools/types";

function setup(mode: VerificationMode = "repair", url = "http://localhost:8090") {
  let version = 0;
  const commands: string[] = [];
  const states: string[] = [];
  const controller = new AbortController();
  const ctx = {
    signal: controller.signal, mode: "auto", workspacePath: "C:/project",
    requestApproval: vi.fn(async () => "allow"),
    emitEvent: (e: {type: string;state: string}) => { if (e.type === "verification") states.push(e.state); },
    bridge: {
      fsStat: async (p: string) => ({ is_file: p.endsWith("package.json") || p.endsWith("src-tauri/Cargo.toml") }),
      fsReadText: async () => ({ content: JSON.stringify({ scripts: { test: "sensitive script body", build: "pack" } }) }),
      shellStart: async (cmd: string) => { commands.push(cmd); return "id"; },
      shellStatus: vi.fn(async () => ({ running: false, exit_code: 1, output: "error" })),
      shellKill: vi.fn(async () => {}),
    },
  } as unknown as ToolContext;
  const verify = createVerifier({ mode, changed: async () => [
    { path: "a.ts", expected: String(version), type: "modified", status: "ready" },
  ] }, url);
  return { ctx, states, commands, controller, run: (mutate = true) => {
    if (mutate) version++;
    return verify(ctx,true,async () => {});
  } };
}

describe("verification boundaries", () => {
  it("discovers only predefined commands including nested Tauri checks", async () => {
    const { ctx } = setup();
    const checks = await detectChecks(ctx.bridge, ctx.workspacePath, ["a.ts", "src-tauri/src/lib.rs"]);
    expect(checks.map(c => c.command)).toEqual(["npm run test", "npm run build", "cargo check --offline -j 1", "cargo test --offline -j 1"]);
    expect(checks[2].cwd).toBe("C:/project/src-tauri");
  });
  it("discovers nested checks and configured C++ builds with literal commands",async()=>{
    const {ctx}=setup();
    const paths=new Set(["C:/project/ui/package.json","C:/project/game/build/CMakeCache.txt","C:/project/app/Cargo.toml"]);
    ctx.bridge.fsStat=async p=>({is_file:paths.has(p),exists:paths.has(p),is_dir:false,size:0,modified_ms:0});
    ctx.bridge.fsListDir=async()=>[];
    const checks=await detectChecks(ctx.bridge,ctx.workspacePath,["ui/src/a.ts","ui/src/b.ts","game\\src\\menu.cpp","app/src/main.rs","../outside/foo.cpp"]);
    expect(checks.map(c=>c.command)).toEqual(["npm run test","npm run build","cargo check --offline -j 1",
      "cargo test --offline -j 1","cmake --build build --parallel 1"]);
    expect(checks[0].cwd).toBe("C:/project/ui");
    expect(checks[4].cwd).toBe("C:/project/game");
    ctx.bridge.fsListDir=async()=>[{name:"example.vcxproj",path:"",size:0,modified_ms:0,is_dir:false}];
    expect(await detectChecks(ctx.bridge,ctx.workspacePath,["a.cpp"])).toEqual(linux ? [] : [{command:"msbuild /m:1 /t:Build",cwd:ctx.workspacePath}]);
  });
  it("distinguishes an unsupported change, a missing native project and a checkpoint error without a spurious repair",async()=>{
    const {ctx,states,commands}=setup();
    ctx.bridge.fsListDir=async()=>[];
    for(const path of ["README.md","menu.cpp","broken"]) {
      const verify=createVerifier({mode:"repair",changed:async()=>{
        if(path==="broken")throw Error("scan failed");
        return [{path,status:"ready",type:"modified",expected:"v1"}];
      }},"http://localhost");
      await verify(ctx,true,async()=>{});
      if(path!=="broken")await verify(ctx,true,async()=>{});
    }
    expect(states).toEqual(["noChecks","noNativeBuild","snapshotError"]);
    expect(commands).toEqual([]);
  });
  it("does not repair missing tools or bad configuration as source failures",async()=>{
    const test=setup();
    vi.mocked(test.ctx.bridge.shellStatus).mockResolvedValue({task_id:"1",running:false,exit_code:127,
      output:"GLEIPNIR_MISSING_TOOL\n",command:"",cwd:""});
    expect(await test.run()).toBeUndefined();
    test.ctx.bridge.fsReadText=async()=>({content:"{",total_lines:1});
    await test.run();
    expect(test.states).toEqual(["missingTool","discoveryError"]);
  });
  it("does not run after refusal, cancellation, in plan mode or when disabled", async () => {
    const denied = setup();
    vi.mocked(denied.ctx.requestApproval).mockResolvedValue("deny");
    await denied.run();
    expect(denied.states).toEqual(["denied"]);
    const aborted = setup();
    aborted.controller.abort();
    const plan = setup();
    plan.ctx.mode = "plan";
    for (const test of [aborted, plan, setup("off")]) {
      await test.run();
      expect(test.commands).toHaveLength(0);
    }
    expect(denied.commands).toHaveLength(0);
  });
  it("never sends diagnostic output to a remote endpoint or when only checking", async () => {
    for (const test of [setup("repair","https://localhost.invalid"),setup("check")]) {
      expect(await test.run()).toBeUndefined();
      expect(test.states).toEqual(["failed"]);
    }
  });
  it("stops on repeated failure or lack of edits", async () => {
    const a = setup(), b = setup();
    await a.run(); await a.run();
    await b.run(); await b.run(false);
    expect(a.states).toEqual(["retry","failed"]);
    expect(b.states).toEqual(["retry","unchanged"]);
    expect(b.commands).toHaveLength(1);
  });
  it("caps repairs at two even when error messages change", async () => {
    const test = setup();
    let n = 0;
    vi.mocked(test.ctx.bridge.shellStatus).mockImplementation(async () => ({
      task_id: "id", running: false, exit_code: 1, output: "failure " + (++n), command: "", cwd: "",
    }));
    await test.run(); await test.run(); await test.run();
    expect(test.states).toEqual(["retry","retry","failed"]);
  });
  it("keeps the passed result across a critic follow-up until the revision changes", async () => {
    const test = setup();
    vi.mocked(test.ctx.bridge.shellStatus).mockResolvedValue({
      task_id: "id", running: false, exit_code: 0, output: "1 passed", command: "", cwd: "",
    });
    await test.run();
    await test.run(false);
    expect(test.commands).toHaveLength(2);
    expect(test.states).toEqual(["passed"]);
    await test.run();
    expect(test.states).toEqual(["passed", "passed"]);
    expect(test.commands).toHaveLength(4);
  });
  it("kills an unfinished verification on cancellation", async () => {
    const test = setup();
    vi.mocked(test.ctx.bridge.shellStatus).mockImplementation(async () => {
      test.controller.abort();
      return { task_id: "id", running: true, exit_code: null, output: "", command: "", cwd: "" };
    });
    await test.run();
    expect(test.ctx.bridge.shellKill).toHaveBeenCalledWith("id");
  });
});

it.runIf(linux === (process.platform === "linux"))("checks native shell exit codes in an isolated npm project", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gleipnir-verification-"));
  try {
    const test = setup();
    test.ctx.workspacePath = root;
    test.ctx.bridge = new NodeBridge(path.join(root, "data"));
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts: { test: "node check.cjs" } }));
    const script = path.join(root, "check.cjs");
    fs.writeFileSync(script, "process.exit(1)");
    expect(await test.run()).toContain("Exit code: 1");
    fs.writeFileSync(script, "console.log(\u00271 passed\u0027)");
    await test.run();
    expect(test.states).toEqual(["retry", "passed"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30000);

it("uses only safe standalone C++ names and never requests repairs without project flags",async()=>{
  const {ctx,commands,states}=setup();
  ctx.bridge.fsListDir=async()=>[];
  ctx.bridge.fsStat=async p=>({exists:true,is_dir:false,is_file:p.endsWith(".cpp"),size:1,modified_ms:0});
  const checks=await detectChecks(ctx.bridge,ctx.workspacePath,["menu.cpp","$(echo foo).cpp","a';dir;'.cpp","../escape.cpp"]);
  expect(checks).toEqual([{command:"g++ -fsyntax-only './menu.cpp'",cwd:ctx.workspacePath,syntaxOnly:true}]);
  const verify=createVerifier({mode:"repair",changed:async()=>[
    {path:"menu.cpp",status:"ready",type:"modified",expected:"1"}
  ]},"http://localhost");
  expect(await verify(ctx,true,async()=>{})).toBeUndefined();
  expect(commands).toHaveLength(1);
  expect(states).toEqual(["syntaxFailed"]);
});

it("resolves monorepo parent lockfiles for nested package.json", async () => {
  const files = new Map<string, string>([
    ["/repo/pnpm-lock.yaml", "lockfileVersion: 9"],
    ["/repo/packages/web/package.json", JSON.stringify({ scripts: { test: "vitest run" } })],
  ]);
  const bridge = {
    fsStat: async (p: string) => {
      const k = p.replace(/\\/g, "/");
      return { exists: files.has(k), is_file: files.has(k), is_dir: false, size: 1, modified_ms: 0 };
    },
    fsReadText: async (p: string) => ({ content: files.get(p.replace(/\\/g, "/")) ?? "", total_lines: 1 }),
    fsListDir: async () => [],
  } as unknown as HostBridge;
  const checks = await detectChecks(bridge, "/repo", ["packages/web/src/app.ts"]);
  expect(checks.some(c => c.command === "pnpm run test")).toBe(true);
});

it("runs only affected project checks on repair",async()=>{
  const t=setup();
  const commands:string[]=[];
  t.ctx.bridge.shellStart=async(cmd,cwd)=>{commands.push(cwd);return cmd;};
  vi.mocked(t.ctx.bridge.shellStatus).mockResolvedValue({
    task_id:"id",running:false,exit_code:0,output:"1 passed",command:"",cwd:"",
  });
  let version=1;
  const verify=createVerifier({mode:"repair",changed:async()=>["ui","api"].map(dir=>({
    path:dir+"/a.ts",status:"ready",type:"modified",expected:dir==="ui"?String(version):"stable",
  }))},"http://localhost");
  await verify(t.ctx,true,async()=>{});
  version++;
  await verify(t.ctx,true,async()=>{});
  expect(commands.filter(p=>p.endsWith("/api"))).toHaveLength(2);
  expect(commands.filter(p=>p.endsWith("/ui"))).toHaveLength(4);
});

it("does not announce success when the files changed during the check",async()=>{
  const t=setup();
  let revision=0;
  const verify=createVerifier({mode:"repair",changed:async()=>[
    {path:"a.ts",status:"ready",type:"modified",expected:String(revision)}
  ]},"http://localhost");
  vi.mocked(t.ctx.bridge.shellStatus).mockResolvedValue({
    task_id:"id",running:false,exit_code:0,output:"2 passed",command:"",cwd:"",
  });
  t.ctx.bridge.shellStart=async()=>{revision++;return "id";};
  await verify(t.ctx,true,async()=>{});
  expect(t.states).toEqual(["stale"]);
});

it("returns an inconclusive state on zero collected tests despite a successful build",async()=>{
  const t=setup();
  vi.mocked(t.ctx.bridge.shellStatus).mockResolvedValue({
    task_id:"id",running:false,exit_code:0,output:"no tests found",command:"",cwd:"",
  });
  await t.run();
  expect(t.states).toEqual(["empty"]);
});

it("does not execute approved checks if the user changed the files during approval",async()=>{
  const t=setup();
  let version=1;
  const verify=createVerifier({mode:"repair",changed:async()=>[
    {path:"a.ts",status:"ready",type:"modified",expected:String(version)}
  ]},"http://localhost");
  await verify(t.ctx,true,async()=>{version++;});
  expect(t.commands).toHaveLength(0);
  expect(t.states).toEqual(["stale"]);
});

it("refreshes checks in a dependent package and keeps unrelated checks cached",async()=>{
  const t=setup();
  const commands:string[]=[];
  t.ctx.bridge.shellStart=async(cmd,cwd)=>{commands.push(cwd);return cmd;};
  vi.mocked(t.ctx.bridge.shellStatus).mockResolvedValue({
    task_id:"id",running:false,exit_code:0,output:"Tests 2 passed",command:"",cwd:"",
  });
  let rev=0;
  const verify=createVerifier({mode:"check",changed:async()=>["lib","other"].map(dir=>({
    path:dir+"/a.ts",expected:dir==="lib"?String(rev):"same",status:"ready",type:"modified",
  })),related:async p=>p==="lib/a.ts"?["consumer/main.ts"]:[]},"http://localhost");
  await verify(t.ctx,true,async()=>{});
  rev++;
  await verify(t.ctx,true,async()=>{});
  expect(commands.filter(p=>p.endsWith("/consumer"))).toHaveLength(4);
  expect(commands.filter(p=>p.endsWith("/other"))).toHaveLength(2);
});
