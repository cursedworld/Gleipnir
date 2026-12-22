import { matchesWorkspaceFile } from "../platform";
import {describe, expect, it, vi} from "vitest";
import { cpuLabel, cpuLaunch, cpuThreads, type CpuInfo } from "../cpu";
import { ModelManager } from "../model";
import { launchBudget } from "../resourceGuard";
import { loadSettings, applyProfileToModelSettings, getDefaultSettings, MODEL_TEMPLATES, profileFromModelSettings } from "../settings";
import type { HostBridge } from "../bridge";
import { isPathInsideWorkspace } from "../tools/types";
import { projectKey } from "../routing";
import { basaltConfig } from "../basalt";

const memory={ramTotal:65536,ramFree:40000,vramFree:null,vramTotal:null};
const config={...MODEL_TEMPLATES.find(t=>t.id==="cpu")!.defaults,scriptPath:"/mnt/Модели Q5/test.gguf"};
const cpu:CpuInfo={server:"/usr/lib/gleipnir/cpu/llama-server",cores:28,logical:56,sockets:2,
  nodes:2,avx2:true,firstCores:14,firstMask:"3fff"};

describe("CPU desktop without inference",()=>{
  it.each([["riscv64","RISC-V 64"],["arm64","ARM64"],["aarch64","ARM64"],["x86_64","AMD64"]])("labels %s without inferring x86 from missing AVX2",(arch,label)=>{
    expect(cpuLabel({arch,avx2:false})).toBe(label);
  });
  it.each([28,24,20])("leaves two cores free on a dual Xeon with %i physical cores",cores=>{
    expect(cpuThreads({...cpu,cores})).toBe(cores-2);
    expect(cpuThreads({...cpu,firstCores:cores/2},{threads:0,numa:"first"})).toBe(cores/2-2);
  });

  it("launches the bundled server with one GGUF argument despite missing VRAM",async()=>{
    const modelStart=vi.fn(async()=>1);
    const bridge={modelStart, cpuInfo:async()=>cpu, systemResources:async()=>memory,
      fetch:async()=>{throw Error("offline")}, fsStat:async()=>({is_file:true,size:2**34})} as unknown as HostBridge;
    expect(launchBudget(memory,config,true)).toEqual({blocked:"",reduce:false});
    expect((await new ModelManager(bridge,config).start()).state).toBe("starting");
    expect(modelStart).toHaveBeenCalledWith(cpu.server,expect.arrayContaining([config.scriptPath,"--numa","distribute","--n-gpu-layers","0"]),false);
  });

  it("starts a clean install in a writable workspace without a workstation drive", async()=>{
    const settings=await loadSettings({
      getAppDataDir:async()=>"/home/new/.local/share/gleipnir",
      fsStat:async()=>({exists:false,is_file:false,is_dir:false}),
    } as unknown as HostBridge);
    expect(settings.lastWorkspace).toBe("/home/new/.local/share/gleipnir/workspace");
    expect(settings.model).toMatchObject({provider:"cpu",autoStart:false,scriptPath:""});
    expect(isPathInsideWorkspace("","/etc")).toBe(false);
  });

  it("keeps the CPU reserve separate from GPU startup settings on an 8 GiB host",()=>{
    const low={...memory,ramTotal:8192,ramFree:6800};
    const small={...config,minRamMiB:8192,minVramMiB:8192,maxContext:4096};
    expect(launchBudget(low,small,true).blocked).toBe("");
    expect(cpuLaunch(small,cpu,low,2*1024**3).scriptPath).toBe(cpu.server);
    expect(()=>cpuLaunch({...small,cpu:{threads:0,numa:"auto",reserveMiB:4096}},cpu,low,2*1024**3)).toThrow(/RAM/);
    expect(launchBudget(low,{...small,provider:"strata"},true).blocked).toContain("VRAM");
  });

  it("blocks an occupied port before adopting a different model",async()=>{
    const manager=new ModelManager({fetch:async()=>Response.json({data:[{id:"other"}]})} as unknown as HostBridge,config);
    expect((await manager.start()).error).toContain("port in use");
  });

  it("checks RAM, format, loopback and first-socket affinity",()=>{
    expect(()=>cpuLaunch(config,cpu,memory,2**36)).toThrow(/RAM/);
    expect(()=>cpuLaunch({...config,scriptPath:"/tmp/file.exe"},cpu,memory,100)).toThrow(/GGUF/);
    expect(()=>cpuLaunch({...config,baseUrl:"http://0.0.0.0:8092/v1"},cpu,memory,100)).toThrow(/127/);
    const options={threads:10,numa:"first"} as const;
    const launch=cpuLaunch({...config,cpu:options},{...cpu,server:"C:/cpu/llama-server.exe"},memory,100);
    expect(launch.args).toEqual(expect.arrayContaining(["--cpu-mask","3fff","--threads","10"]));
    expect(launch.args).not.toContain("--numa");
    const profile={...config,cpu:options,id:"mycpu"};
    const saved=applyProfileToModelSettings(getDefaultSettings("C:/tmp").model,profile);
    expect(profileFromModelSettings("mycpu","local",saved).cpu).toEqual(options);
  });

  it("separates Unix workspaces and keeps case-insensitive Windows access",()=>{
    expect(isPathInsideWorkspace("/home/Test","/home/test/foo")).toBe(false);
    expect(projectKey("/home/Test")).not.toBe(projectKey("/home/test"));
    expect(isPathInsideWorkspace("C:/Test","c:/test/foo")).toBe(true);
  });

  it("generates the Ada plan for a Linux pack with a space in its path",()=>{
    const plan=basaltConfig({...config,provider:"basalt",specTokens:8,
      scriptPath:"/opt/basalt-v0.10.0-gleipnir-sm89-linux-x64/bin/basalt",
      basaltModelPath:"/mnt/Swift Heretic/Q5.basalt"}, {...memory,vramFree:10240,vramTotal:12288},"/tmp/experts",false);
    expect(plan.models[0]).toMatchObject({drafter:"dflash2",spec:8,"adapt-swaps":32});
  });
});

it("uses Bash for Linux prompts and approved verification",async()=>{
  vi.doMock("../platform",()=>({linux:true,shellName:"Bash",pathKey:(s:string)=>s}));
  vi.resetModules();
  try {
    const {buildSystemPrompt}=await import("../systemPrompt");
    const {createVerifier}=await import("../verification");
    const prompt=buildSystemPrompt({workspacePath:"/work",mode:"auto",artifactsDir:"/artifacts"});
    expect(prompt).toContain("Shell: Bash");
    expect(prompt).not.toContain("PowerShell");
    const shellStart=vi.fn(async()=>"1");
    const verify=createVerifier({mode:"check",changed:async()=>[
      {path:"pkg/src/a.py",type:"modified",status:"ready",expected:"x"}
    ]},"http://localhost");
    await verify({workspacePath:"/work",mode:"auto",requestApproval:async()=>"allow",
      bridge:{
        fsStat:async(p:string)=>({is_file:p==="/work/pkg/pytest.ini"}),
        shellStart,shellStatus:async()=>({running:false,exit_code:0,output:""})
      }} as unknown as import("../tools/types").ToolContext,false,async()=>{});
    expect(shellStart).toHaveBeenCalledWith(expect.stringContaining("command -v python3"),"/work/pkg");
  } finally {
    vi.doUnmock("../platform");
    vi.resetModules();
  }
});

describe("CPU profile preflight, no weights",()=>{
  function mock() {
    return {modelStart:vi.fn(async()=>42),modelStop:vi.fn(async()=>true),
      cpuInfo:async()=>cpu,systemResources:async()=>memory,
      cpuPortAvailable:vi.fn(async()=>true),
      fsStat:async()=>({is_file:true,size:4096}),
      fetch:vi.fn(async():Promise<Response>=>{throw Error("offline")})};
  }

  it.each([401,404,503,200])("rejects HTTP %i even without a model id and retries after release",async status=>{
    const bridge=mock();
    Reflect.deleteProperty(bridge,"cpuPortAvailable"); // HTTP-only bridge
    bridge.fetch.mockResolvedValueOnce(new Response("other service",{status}));
    const manager=new ModelManager(bridge as unknown as HostBridge,config);
    expect((await manager.start()).error).toContain("port in use");
    expect(bridge.modelStart).not.toHaveBeenCalled();
    expect((await manager.start()).state).toBe("starting");
    expect(bridge.modelStart).toHaveBeenCalledOnce();
    bridge.fetch.mockResolvedValueOnce(Response.json({data:[{id:"stub"}]}));
    expect((await manager.checkNow()).modelId).toBe("stub");
    await manager.stop();
    expect(bridge.modelStop).toHaveBeenCalledOnce();
  });

  it("detects a non-HTTP listener and allows another port",async()=>{
    const bridge=mock();
    bridge.cpuPortAvailable.mockResolvedValueOnce(false);
    const manager=new ModelManager(bridge as unknown as HostBridge,config);
    expect((await manager.start()).error).toContain("port in use");
    expect(bridge.modelStart).not.toHaveBeenCalled();
    expect(bridge.fetch).not.toHaveBeenCalled();
    manager.updateConfig({baseUrl:"http://127.0.0.1:8100/v1"});
    expect((await manager.start()).state).toBe("starting");
    expect(bridge.cpuPortAvailable).toHaveBeenLastCalledWith(8100);
  });

  it("never probes a remote address from a managed CPU profile",async()=>{
    const bridge=mock();
    const manager=new ModelManager(bridge as unknown as HostBridge,{...config,baseUrl:"http://example.org/v1"});
    expect((await manager.start()).state).toBe("error");
    expect(bridge.fetch).not.toHaveBeenCalled();
    expect(bridge.modelStart).not.toHaveBeenCalled();
  });

  it("clamps automatic affinity to quota and rejects invalid manual limits",()=>{
    expect(cpuThreads({...cpu,logical:2},{numa:"first",threads:0})).toBe(1);
    expect(()=>cpuThreads(cpu,{numa:"auto",threads:NaN})).toThrow();
    expect(()=>cpuLaunch(config,cpu,{...memory,ramFree:NaN},4096)).toThrow(/RAM/);
    expect(()=>cpuLaunch({...config,cpu:{threads:0,numa:"first"}},{...cpu,firstMask:"0"},memory,4096)).toThrow(/mask/);
    expect(isPathInsideWorkspace("/", "/home/test")).toBe(true);
  });
});

it("opens the requested diff when two paths differ only in case",()=>{
  const files=["src/Menu.cpp","src/menu.cpp"];
  for (const target of ["src/menu.cpp","/app/src/menu.cpp"])
    expect(files.find(path=>matchesWorkspaceFile("/app",path,target))).toBe(files[1]);
  expect(matchesWorkspaceFile("C:/App",files[0],"c:/app/src/menu.cpp")).toBe(true);
});
