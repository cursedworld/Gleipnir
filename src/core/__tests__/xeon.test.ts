import { describe, expect, it, vi } from "vitest";
import { cpuBudget, cpuLaunch, cpuPreset, workerUrl, type CpuInfo, type CpuOptions } from "../cpu";
import { tuneCpu } from "../cpuTune";
import { ModelManager, type ModelStatusSnapshot } from "../model";
import { LlmClient } from "../llm";
import { MODEL_TEMPLATES } from "../settings";
import type { HostBridge } from "../bridge";

const hw = (n = 14): CpuInfo => ({
  server: "/usr/lib/gleipnir/cpu/llama-server",
  sockets: 2,
  nodes: 2,
  cores: 2 * n,
  logical: 4 * n,
  firstMask: "ff",
  firstCores: n,
  avx2: true,
  microarch: n === 12 ? "Broadwell-EP" : "Haswell-EP",
  haswellKernel: true,
  numactl: true,
  domains: [0, 1].map((socket) => ({
    socket,
    id: socket + 2,
    freeMiB: 32000,
    cpus: Array.from({ length: n }, (_, i) => socket * 32 + i),
  })),
});
const mem = { ramFree: 64000, ramTotal: 65536, vramFree: null, vramTotal: null };
const size = 16 * 1024 ** 3;
const single: CpuOptions = { threads: 0, numa: "auto" };
const config = (cpu: CpuOptions = single) => ({
  ...MODEL_TEMPLATES.find((v) => v.id === "cpu")!.defaults,
  scriptPath: "/models/Тест $name.gguf",
  cpu,
});
const dual = config({ threads: 0, numa: "dual" });
const get = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

describe("CPU optimization without a server or weights", () => {
  it.each([10, 12, 14])("pins one hardware thread per physical core on two %i-core Xeons", (n) => {
    const h = hw(n),
      preset = cpuPreset(h, single, true);
    const { args } = cpuLaunch(config(preset), h, mem, size);
    expect(get(args, "--threads")).toBe(String(n * 2 - 2));
    expect(get(args, "--threads-batch")).toBe(String(n * 2));
    const bits = (1n << BigInt(n - 1)) - 1n;
    expect(get(args, "--cpu-mask")).toBe(((bits << 32n) | bits).toString(16));
    expect(args).toContain("--repack");
    expect(args).not.toContain("--numa");
    expect(cpuLaunch(config(), h, mem, size).args).toContain("distribute");
  });
  it("limits memory, uses Q8 Flash Attention and preserves the reserve", () => {
    const economy = cpuPreset(hw(), { ...single, reserveMiB: 8192 }, false);
    expect(economy.reserveMiB).toBe(8192);
    const { args } = cpuLaunch(config({ ...economy, speculate: "ngram-mod" }), hw(), mem, size);
    for (const flag of ["--cache-type-k", "--cache-type-v"]) expect(get(args, flag)).toBe("q8_0");
    expect(get(args, "--flash-attn")).toBe("on");
    expect(get(args, "--spec-type")).toBe("ngram-mod");
    expect(get(args, "--poll")).toBe("0");
    expect(() => cpuLaunch(config({ ...economy, flash: "off" }), hw(), mem, size)).toThrow(/Q8/);
    expect(() => cpuLaunch(config({ ...single, batchThreads: 100 }), hw(), mem, size)).toThrow(/thread/);
  });
  it("keeps dual listeners on loopback and isolates their CPU and memory policies", () => {
    const { args, binding, workerId } = cpuLaunch(dual, hw(), mem, size);
    const worker = binding!.worker!;
    expect(get(args, "--port")).toBe("8092");
    expect(get(worker.args, "--port")).toBe("8093");
    expect(get(worker.args, "--host")).toBe("127.0.0.1");
    expect(get(worker.args, "--alias")).toBe(workerId);
    expect(get(worker.args, "--threads")).toBe("12");
    expect(get(worker.args, "--model")).toBe(dual.scriptPath);
    expect(binding!.policy).toContain("--membind=2");
    expect(worker.policy).toContain("--membind=3");
    expect(worker.policy[0]).toMatch(/^--physcpubind=32,33/);
    for (const argv of [args, worker.args]) {
      expect(get(argv, "--load-mode")).toBe("none");
      expect(argv).not.toContain("--no-mmap");
    }
    expect(cpuBudget(dual, size)).toBe(cpuBudget(config(), size) * 2 - 2048);
    expect(() => workerUrl("http://127.0.0.1:65535/v1")).toThrow();
  });
  it("fails closed when a NUMA domain, CPU quota, RAM or numactl is missing", () => {
    const limited = {...hw(),logical:12};
    expect(get(cpuLaunch(dual,limited,mem,size).args,"--threads")).toBe("5");
    expect(() => cpuLaunch(config({...dual.cpu,batchThreads:7}), limited, mem, size)).toThrow(/thread/);
    expect(() => cpuLaunch(config({...single,numa:"first",batchThreads:26}), hw(),mem,size)).toThrow(/thread/);
    expect(() => cpuLaunch(dual, { ...hw(), numactl: false }, mem, size)).toThrow(/numactl/);
    expect(() => cpuLaunch(dual, hw(), { ...mem, ramFree: 30000 }, size)).toThrow(/RAM/);
    const h = hw();
    h.domains![1].freeMiB = 1000;
    expect(() => cpuLaunch(dual, h, mem, size)).toThrow(/NUMA 3 RAM/);
    const local = cpuLaunch(config({ ...single, numa: "local" }), h, mem, size);
    expect(local.binding?.policy).toContain("--membind=2");
    expect(local.binding?.worker).toBeUndefined();
    expect(cpuLaunch(config({ ...single, numa: "interleave" }), hw(), mem, size).binding?.policy).toEqual([
      "--interleave=2,3",
    ]);
  });
  it("does not start either server on a collision and requires both models to be ready", async () => {
    const bridge = {
      modelStart: vi.fn(async () => 5),
      modelStop: vi.fn(async () => true),
      cpuInfo: async () => hw(),
      systemResources: async () => mem,
      cpuPortAvailable: vi.fn(async () => true),
      fsStat: async () => ({ is_file: true, size }),
      fetch: vi.fn(async (): Promise<Response> => {
        throw Error("offline");
      }),
    };
    const manager = new ModelManager(bridge as unknown as HostBridge, dual);
    bridge.cpuPortAvailable.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect((await manager.start()).error).toContain("worker port");
    expect(bridge.modelStart).not.toHaveBeenCalled();
    const launched = await manager.start();
    expect(launched.state).toBe("starting");
    expect(bridge.modelStart).toHaveBeenCalledWith(
      hw().server,
      expect.any(Array),
      false,
      expect.objectContaining({ worker: expect.anything() }),
    );
    bridge.fetch.mockImplementation(async () => Response.json({ data: [{ id: "foreign" }] }));
    expect((await manager.checkNow()).state).toBe("starting");
    bridge.fetch
      .mockResolvedValueOnce(Response.json({ data: [{ id: "main" }] }))
      .mockResolvedValueOnce(Response.json({ data: [{ id: launched.cpuWorker!.model }] }));
    expect((await manager.checkNow()).state).toBe("ready");
    bridge.fetch.mockRejectedValue(Error("closed"));
    await manager.stop();
    expect(manager.getSnapshot().cpuWorker).toBeUndefined();
    expect(bridge.modelStop).toHaveBeenCalledOnce();
  });
  it("runs a worker and a main request concurrently while queuing a second worker", async () => {
    const calls: string[] = [];
    let release!: () => void;
    const blocked = new Promise<void>((r) => (release = r));
    const client = new LlmClient({
      fetch: async (url: string, init: RequestInit) => {
        calls.push(url + " " + JSON.parse(String(init.body)).model);
        await blocked;
        return new Response("mock", { status: 503 });
      },
    } as HostBridge);
    client.cpuWorker = { base: dual.baseUrl, url: workerUrl(dual.baseUrl), model: "second" };
    const ask = (worker = false) =>
      client
        .chatCompletion({
          baseUrl: dual.baseUrl,
          model: "main",
          messages: [],
          scope: worker ? { worker: { key: "key", name: "helper" } } : {},
        })
        .catch((e) => String(e));
    const all = Promise.all([ask(), ask(true), ask(true)]);
    await vi.waitFor(() => expect(calls.length).toBe(2));
    expect(calls[0]).toContain("8092/v1/chat/completions main");
    expect(calls[1]).toContain("8093/v1/chat/completions second");
    client.cpuWorker = undefined;
    release();
    expect((await all)[2]).toContain("worker stopped");
    expect(calls).toHaveLength(2);
  });
  it("compares synthetic workloads, releases every trial and restores the original config", async () => {
    const ready: ModelStatusSnapshot = {
      state: "ready",
      modelId: "mock",
      launchedMaxContext: 8192,
      launchedEcoMode: false,
      error: null,
    };
    const manager = {
      getSnapshot: () => ({ ...ready, state: "stopped" as const }),
      updateConfig: vi.fn(),
      start: vi.fn(async () => ready),
      stop: vi.fn(async () => {}),
      checkNow: async () => ready,
    };
    const bridge = {
      cpuInfo: async () => hw(),
      cpuPortAvailable: async () => true,
      fetch: vi.fn(async (_: string, init: RequestInit) => {
        const input = JSON.parse(String(init.body));
        return Response.json({
          usage: { completion_tokens: input.max_tokens },
          timings: { predicted_n: input.max_tokens, predicted_ms: 2000 },
        });
      }),
    } as unknown as HostBridge;
    const winner = await tuneCpu(manager, bridge, config(), new AbortController().signal, () => {});
    expect(winner.ms).toBeGreaterThanOrEqual(0);
    expect(winner.decodeTps).toBe(16);
    expect(manager.stop).toHaveBeenCalledTimes(7);
    expect(manager.updateConfig).toHaveBeenLastCalledWith(config());
    expect(bridge.fetch).toHaveBeenCalledTimes(21);
    const controller = new AbortController();
    manager.start.mockImplementationOnce(async () => {
      controller.abort();
      return ready;
    });
    await expect(tuneCpu(manager, bridge, config(), controller.signal, () => {})).rejects.toThrow();
    expect(manager.stop).toHaveBeenCalledTimes(8);
    await expect(tuneCpu(manager, bridge, dual, new AbortController().signal, () => {})).rejects.toThrow(
      /single/,
    );
  });
});

it("budgets a dense 32-head KV cache independently on each socket",()=>{
  expect(cpuBudget(config(),size,524288)-cpuBudget(config(),size)).toBe(2048);
  expect(cpuBudget(dual,size,524288)-cpuBudget(dual,size)).toBe(4096);
  expect(cpuBudget(dual,size,null)).toBe(cpuBudget(dual,size));
});
