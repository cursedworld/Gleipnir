import { expect, it, vi } from "vitest";
import {
  PerformanceLab,
  Measurement,
  blank,
  compare,
  summary,
  decide,
  regression,
  profileKey,
  classify,
  release,
  type Context,
  type Sample,
  type Slots,
} from "../performance";
import { getDefaultSettings } from "../settings";
import { SlotGuard } from "../resourceGuard";
import { LlmClient, type LlmResponse } from "../llm";
import type { HostBridge } from "../bridge";

function context(): Context {
  const settings = getDefaultSettings("/tmp/fake");
  Object.assign(settings.model, {
    provider: "basalt",
    slotMode: "auto",
    minRamMiB: 8192,
    minVramMiB: 8192,
    customVramReserveMib: 768,
    basaltModelPath: "/fake/secret-path.basalt",
  });
  return {
    settings,
    status: {
      modelId: "test",
      state: "ready",
      serverSlots: 2,
      launchedMaxContext: 65536,
      launchedEcoMode: false,
      error: null,
    },
    resources: { ramFree: 16000, ramTotal: 32000, vramTotal: 12288, vramFree: 1400, gpuName: "gpu" },
    task: "parallel workers inspect private-code",
    workspace: "/private/project",
    mode: "auto",
    fresh: true,
    chat: "c",
    pending: false,
  };
}
function store() {
  let value = "";
  const backend = {
    getItem: () => value || null,
    setItem: (_: string, s: string) => {
      value = s;
    },
    removeItem: () => {
      value = "";
    },
  };
  return { load: () => new PerformanceLab(() => backend), backend };
}
const response = {
  usage: { promptTokens: 80, completionTokens: 20, totalTokens: 100, estimated: false },
  metrics: { cachedTokens: 30 },
} as LlmResponse;
function trials() {
  return Array.from({ length: 10 }, (_, i): Sample => ({
    ...blank("a", "b", "parallel", i < 5 ? 1 : 2),
    grade: "pass",
    ms: i < 5 ? 100 : 80,
    peak: i < 5 ? 1 : 2,
    polls: 3,
    requests: 2,
    ram: 16000,
    vram: 1500,
  }));
}
async function run(lab: PerformanceLab, c: Context, n: Slots, ms: number, ok = true) {
  lab.arm({ chat: c.chat, model: c.settings.activeModelId, slots: n });
  await lab.begin(c, 2);
  expect(lab.limit(2, "auto")).toBe(n);
  const m = lab.current!;
  const end = m.admit(),
    other = n === 2 ? m.admit() : null;
  m.usage(response);
  end();
  other?.();
  m.memory(c.resources);
  const now = vi.spyOn(performance, "now").mockReturnValue(performance.now() + ms);
  try {
    lab.finish(ok);
  } finally {
    now.mockRestore();
  }
  if (m.row.grade === "pending") lab.grade(m.row.id, "pass");
}

it("requires per-mode warm-ups and 5 full trials per profile, then limits the real request pool", async () => {
  const disk = store(),
    lab = disk.load(),
    c = context();
  for (const n of [1, 2] as const) {
    for (let i = 0; i < 6; i++) await run(lab, c, n, n === 1 ? 1200 : 700);
  }
  expect(lab.snapshot().rows).toHaveLength(10);
  expect(compare(lab.snapshot().rows)).toBe("winner");
  const saved = disk.backend.getItem();
  expect(saved).not.toMatch(/private|secret|project|test|workers|gpu/);
  const loaded = disk.load();
  await loaded.begin({ ...c, task: "parallel workers on another file" }, 2);
  expect(loaded.limit(2, "auto")).toBe(2);
  expect(loaded.limit(2, "single")).toBe(1);
  loaded.memory({ ...c.resources!, vramFree: 400 });
  expect(loaded.limit(2, "auto")).toBe(1);
  loaded.finish(false);
  await loaded.begin(c, 2);
  expect(loaded.snapshot().reason).toBe("blocked");
  expect(loaded.limit(2, "auto")).toBe(1);
  expect(disk.backend.getItem()).toBe(saved);
  loaded.finish(true);
  loaded.remove();
  expect(disk.backend.getItem()).toBeNull();
});

it("does not warm on serial execution of a requested two-slot run", async () => {
  const disk = store(),
    lab = disk.load(),
    c = context();
  lab.arm({ chat: c.chat, model: c.settings.activeModelId, slots: 2 });
  await lab.begin(c, 2);
  const m = lab.current!;
  m.admit()();
  m.admit()();
  m.usage(response);
  m.memory(c.resources);
  lab.finish(true);
  expect(lab.snapshot().reason).toBe("serial");
  expect(disk.backend.getItem()).toBeNull();
});
it("saves an interruption conservatively and forgets warm-ups on restart", async () => {
  const disk = store(),
    lab = disk.load(),
    c = context();
  await run(lab, c, 1, 300);
  lab.arm({ chat: c.chat, model: c.settings.activeModelId, slots: 1 });
  await lab.begin(c, 2);
  expect(disk.load().snapshot().rows[0].grade).toBe("error");
  lab.finish(false);
  lab.reset();
  await run(lab, c, 1, 300);
  expect(lab.snapshot().rows).toHaveLength(1);
  expect(lab.snapshot().reason).toBe("warm");
});
it("never stores ordinary turns and rejects changed chats or unavailable hardware", async () => {
  const disk = store(),
    lab = disk.load(),
    c = context();
  await lab.begin(c, 2);
  expect(lab.limit(2, "auto")).toBe(1);
  expect(lab.limit(2, "two")).toBe(2);
  expect(lab.limit(2, "two", true)).toBe(1);
  for (const ctx of [{ ...c, chat: "other" }, { ...c, fresh: false }, { ...c, pending: true }, c]) {
    lab.arm({ chat: c.chat, model: c.settings.activeModelId, slots: 2 });
    await lab.begin(ctx, 1);
    expect(lab.current).toBeUndefined();
    expect(lab.snapshot().armed).toBeUndefined();
  }
  expect(disk.backend.getItem()).toBeNull();
});
it("refuses malformed records and full storage without breaking chat", async () => {
  const c = context();
  const lab = new PerformanceLab(() => ({ getItem: () => "{}", setItem: () => {}, removeItem: () => {} }));
  await lab.begin(c, 2);
  expect(lab.snapshot().error).toBe(true);
  const disk = store(),
    next = disk.load();
  await run(next, c, 1, 150);
  disk.backend.setItem = () => {
    throw Error("quota");
  };
  next.arm({ chat: c.chat, model: c.settings.activeModelId, slots: 1 });
  await next.begin(c, 2);
  expect(next.snapshot().reason).toBe("storage");
  expect(next.limit(2, "auto")).toBe(1);
});
it.each([
  ["reserve", { unsafe: true }],
  ["reserve", { polls: 1 }],
  ["serial", { peak: 1 }],
  ["quality", { grade: "fail" }],
  ["quality", { checkFailed: true }],
  ["rate", { grade: "pending" }],
  ["failures", { grade: "error" }],
  ["failures", { api: 1 }],
  ["failures", { toolErrors: 1 }],
])("vetoes an unsafe result: %s", (reason, change) => {
  const group = trials();
  Object.assign(group[6], change);
  expect(compare(group)).toBe(reason);
});
it("compares matched prompts using the median and excludes other releases or configurations", () => {
  const rows = trials();
  expect(compare(rows.slice(1))).toBe("more");
  rows[9].ms = 800;
  expect(compare(rows)).toBe("winner");
  expect(decide([...rows, { ...rows[3], example: "z" }], "a", "parallel")).toBe("more");
  expect(
    decide(
      rows.map((r) => ({ ...r, version: "0.1.0" })),
      "a",
      "parallel",
    ),
  ).toBe("more");
  expect(decide(rows, "a", "inspect")).toBe("more");
  expect(decide(rows, "c", "parallel")).toBe("more");
  rows
    .filter((r) => r.slots === 2)
    .forEach((r) => {
      r.ms = 96;
    });
  expect(compare(rows)).toBe("gain");
  expect(release).toBe(rows[0].version);
});
it("identifies regressions on matched series", () => {
  const rows = trials().slice(0, 5);
  expect(regression(rows, rows)).toBe("stable");
  expect(
    regression(
      rows.map((r) => ({ ...r, api: 1 })),
      rows,
    ),
  ).toBe("retriesUp");
  expect(
    regression(
      rows.map((r) => ({ ...r, rereads: 2 })),
      rows,
    ),
  ).toBe("readsUp");
  expect(
    regression(
      rows.map((r) => ({ ...r, input: 123 })),
      rows,
    ),
  ).toBe("tokensUp");
  expect(regression(rows.slice(1), rows)).toBe("few");
  expect(
    regression(
      rows.map((r) => ({ ...r, ms: 120 })),
      rows,
    ),
  ).toBe("slower");
  expect(
    regression(
      rows.map((r) => ({ ...r, grade: "fail" })),
      rows,
    ),
  ).toBe("drop");
  expect(
    regression(
      rows.map((r) => ({ ...r, unsafe: true })),
      rows,
    ),
  ).toBe("risk");
});
it("identifies task type independently of active conversation or temporary free memory", async () => {
  const c = context();
  expect(classify("Проверь проект", false)).toBe("inspect");
  expect(classify("исправь ошибку", false)).toBe("change");
  expect(classify("parallel", true)).toBe("plan");
  const key = await profileKey(c);
  expect(await profileKey({ ...c, resources: { ...c.resources!, ramFree: 12000 }, chat: "d" })).toBe(key);
  expect(await profileKey({ ...c, settings: { ...c.settings, selfReview: !c.settings.selfReview } })).not.toBe(
    key,
  );
  expect(await profileKey({ ...c, workspace: "/other" })).not.toBe(key);
});
it("accounts for cache, review, repeat reads and retries without inflating totals", () => {
  const m = new Measurement(blank("a", "b", "parallel", 1), 8192, 768);
  m.usage(response);
  m.usage(response, { kind: "review" });
  for (const id of ["a", "b"]) {
    m.tool({ type: "tool-start", name: "read_file", callId: id, argumentsRaw: '{"Path":"main.ts"}' });
    m.tool({ type: "tool-result", name: "read_file", callId: id, output: "abc", isError: false });
  }
  m.event({ type: "verification", state: "retry", count: 1, attempts: 1 });
  m.event({ type: "loop-guard", action: "warn", name: "read_file" });
  expect(summary([m.finish(true)])).toMatchObject({
    input: 160,
    output: 40,
    reviewTokens: 100,
    cached: 60,
    cacheReports: 2,
    rereads: 1,
    rereadChars: 3,
    repairs: 1,
    loops: 1,
  });
});
it("checks live reserve including launch overrides, not the start threshold", () => {
  const guard = new SlotGuard(),
    c = context();
  for (let i = 0; i < 3; i++) guard.sample(c.resources, c.settings.model, true, 100 + i);
  expect(guard.slots(103)).toBe(2);
  guard.sample(c.resources, c.settings.model, true, 104, 1300);
  expect(guard.slots(105)).toBe(1);
});
it("observes real admissions and compatibility retries using synthetic streams", async () => {
  let count = 0;
  const client = new LlmClient({
    fetch: async () => {
      if (++count === 1) return new Response("unsupported stream_options", { status: 400 });
      return new Response(
        'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      );
    },
  } as unknown as HostBridge);
  const retry = vi.fn(),
    end = vi.fn();
  client.slots = () => 2;
  client.includeUsage = true;
  client.onRetry = retry;
  const m = new Measurement(blank("a", "b", "parallel", 2), 8192, 768);
  client.onRequestStart = () => {
    const finish = m.admit();
    return () => {
      finish();
      end();
    };
  };
  await Promise.all(
    [1, 2].map(() => client.chatCompletion({ baseUrl: "http://invalid", model: "fake", messages: [] })),
  );
  expect(m.row.peak).toBe(2);
  expect(retry).toHaveBeenCalledWith("compatibility");
  expect(end).toHaveBeenCalledTimes(2);
});

it("excludes user wait time and fails closed after stale telemetry", () => {
  let time = 100;
  const now = vi.spyOn(performance, "now").mockImplementation(() => time);
  try {
    const m = new Measurement(blank("a", "b", "change", 1), 4096, 768);
    m.memory(context().resources);
    m.usage(response);
    time += 100;
    const done = m.pause();
    time += 15000;
    done();
    done();
    time += 50;
    m.memory(context().resources);
    expect(m.finish(true)).toMatchObject({ ms: 150, unsafe: true });
  } finally {
    now.mockRestore();
  }
});
it("rejects unapproved examples and makes measuring ×2 a one-turn choice", async () => {
  const disk = store(),
    lab = disk.load(),
    c = context();
  await run(lab, c, 2, 300);
  lab.arm({ chat: c.chat, model: c.settings.activeModelId, slots: 2 });
  await lab.begin(c, 2);
  const m = lab.current!;
  const finish = m.admit();
  m.admit()();
  finish();
  m.usage(response);
  m.memory(c.resources);
  m.event({ type: "verification", state: "failed", count: 1, attempts: 1 });
  lab.finish(true);
  lab.grade(m.row.id, "pass");
  expect(lab.snapshot().rows[0].grade).toBe("pending");
  lab.grade(m.row.id, "fail");
  expect(disk.load().snapshot().rows[0].grade).toBe("fail");
  await lab.begin(c, 2);
  expect(lab.limit(2, "auto")).toBe(1);
  expect(lab.snapshot().reason).toBe("quality");
});
it("does not use remote, resumed, or mismatched profiles for automatic mode", async () => {
  const c = context(),
    disk = store(),
    lab = disk.load();
  const profile = await profileKey(c);
  disk.backend.setItem("x", JSON.stringify(trials().map((r) => ({ ...r, profile, example: "a".repeat(64) }))));
  const restored = disk.load();
  await restored.begin({ ...c, fresh: false }, 2);
  expect(restored.limit(2, "auto")).toBe(1);
  await restored.begin({ ...c, status: { ...c.status, launchedMaxContext: null } }, 2);
  expect(restored.snapshot().reason).toBe("outside");
  await restored.begin({ ...c, workspace: "/other" }, 2);
  expect(restored.limit(2, "auto")).toBe(1);
  await restored.begin(c, 2);
  expect(restored.limit(2, "auto")).toBe(2);
  expect(lab.snapshot().rows).toHaveLength(0);
});

it("counts worker loop-guard, flags unchanged verification, handles empty/all-error summaries and rejects malformed example types", async () => {
  const m = new Measurement(blank("a", "b", "parallel", 2), 8192, 768);
  m.tool({ type: "loop-guard", action: "warn", name: "read_file" }, "worker-1");
  m.event({ type: "verification", state: "unchanged", count: 0, attempts: 1 });
  const finished = m.finish(true);
  expect(finished.loops).toBe(1);
  expect(finished.checkFailed).toBe(true);

  expect(summary([]).ram).toBe(0);
  expect(summary([]).vram).toBe(0);
  const allErrors = Array.from({ length: 5 }, () => ({ ...blank("a", "b", "parallel", 1), grade: "error" as const }));
  expect(regression(allErrors, allErrors)).toBe("risk");

  const badStorage = new PerformanceLab(() => ({
    getItem: () => JSON.stringify([{ ...blank("a".repeat(64), "b".repeat(64), "parallel", 1), example: ["b".repeat(64)] }]),
    setItem: () => {},
    removeItem: () => {},
  }));
  expect(badStorage.snapshot().error).toBe(true);

  const disk = store(),
    lab = disk.load(),
    c = context();
  lab.arm({ chat: c.chat, model: c.settings.activeModelId, slots: 1 });
  await lab.begin({ ...c, resources: null }, 2);
  expect(lab.current).toBeUndefined();
  expect(lab.snapshot().rows).toHaveLength(0);
});
