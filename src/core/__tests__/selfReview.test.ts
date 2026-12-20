import { describe, expect, it, vi } from "vitest";
import { selfReview, observeInput, reviewData } from "../selfReview";
import { DataReview } from "../dataReview";
import type { Change, Preview } from "../checkpoints";
import type { LlmClient } from "../llm";

function fixture(files: Record<string, Preview | null>) {
  const review = vi.fn(async () => ({ content: "reviewed", toolCalls: [], finishReason: "stop" }));
  const preview = vi.fn(async (_id: string, change: Change) => files[change.path]);
  const changes = async (): Promise<Change[]> => Object.keys(files).map(path => ({
    path, expected: "digest", type: "modified", status: path === "moved.ts" ? "conflict" : "ready",
  }));
  const controller = new AbortController();
  const options = {
    id: "checkpoint", history: { changes, preview }, task: "fix renderer", language: "ru",
    signal: controller.signal, model: "mock", baseUrl: "http://127.0.0.1:8088/v1",
    llm: { chatCompletion: review } as unknown as LlmClient,
  };
  return { review, preview, controller, options };
}

describe("read-only Self-Review", () => {
  it("catches empty selections, wrong order and duplicate precedence without assuming names or a scene", () => {
    const review = new DataReview("Only enabled items, no duplicates");
    review.observe("input.json", JSON.stringify([
      {id:"a",enabled:false,bytes:6},{id:"b",enabled:true,bytes:0},
      {id:"a",enabled:true,bytes:4},{id:"a",enabled:true,bytes:5},
    ]));
    const check = (items: unknown[]) => review.check(new Map([
      ["result.json",JSON.stringify(items)],["metrics.json",'{"count":2,"bytes":4}'],
    ]));
    expect(check([])[0].kind).toBe("selection");
    expect(check([{key:"a",size:4},{key:"b",size:0}])[0].detail).toBe("[0].key");
    expect(check([{key:"b",size:0},{key:"a",size:4}])).toEqual([]);
    expect(check([{key:"b",size:0},{key:"a",size:5}])[0].detail).toContain("5 → 4");
  });
  it("filters before deduplication and recalculates dependent totals directly from source", async () => {
    const data = new DataReview("Выполни задания из TASK.md");
    observeInput(data, "D:/project/TASK.md", "Без повторов. Учитывай только включённые записи.");
    const input = JSON.stringify([
      { scene:"other", id:"wind", enabled:true, bytes:999 },
      { scene:"crypt", id:"door", enabled:true, bytes:84 },
      { scene:"crypt", id:"wind", enabled:false, bytes:40 },
      { scene:"crypt", id:"bell", enabled:true, bytes:19 },
      { scene:"crypt", id:"door", enabled:true, bytes:101 },
      { scene:"crypt", id:"WIND", enabled:true, bytes:63 },
    ]);
    const bank = {before:"", after:'[{"key":"sfx/door","size":84},{"key":"sfx/bell","size":19},{"key":"sfx/wind","size":40}]'};
    const stats = {before:"", after:'{"count":3,"bytes":143}'};
    const { options, preview } = fixture({
      "out/items.json": bank, "out/summary.json": stats, "out/state.json": {before:"", after:'{"scene":"crypt"}'},
    });
    const check = () => reviewData(options.history,options.id,data,options.signal);
    observeInput(data, "D:/project/.private/records.json", input);
    expect(await check()).toEqual([]);
    expect(preview).not.toHaveBeenCalled();
    observeInput(data, "D:/project/records.json", input);
    const issues = await check();
    expect(issues.map(i=>i.detail)).toEqual(["[2].size = 40 → 63","count = 3, bytes = 166"]);
    expect((await selfReview({...options,data})).issues).toEqual(issues);
    bank.after = bank.after.replace("40","63");
    expect(await check()).toEqual([issues[1]]);
    stats.after = stats.after.replace("143","166");
    expect(await check()).toEqual([]);
    observeInput(data, "D:/project/another.json", input);
    expect(data.active).toBe(false);
  });
  it("checks only checkpoint changes, flags issues and excludes secrets, conflicts and binaries", async () => {
    const { options, review, preview } = fixture({
      "app.json": { before: "{}", after: "{invalid}" },
      "empty.ts": { before: "const x = 1", after: "" },
      "merge.ts": { before: "", after: "<<<<<<< HEAD\n..." },
      "config.ts": { before: "", after: 'api_key = "sensitive-value"' },
      ".env": { before: "", after: "private" },
      "moved.ts": { before: "", after: "changed-outside" },
      "icon.png": null,
    });
    const report = await selfReview(options);
    expect(report).toMatchObject({ checked: 4, skipped: 3, excerpts: 3, feedback: "reviewed" });
    expect(report.issues.map(i => i.kind)).toEqual(["json", "empty", "conflict", "secret"]);
    expect(preview).toHaveBeenCalledTimes(5);
    expect(review).toHaveBeenCalledOnce();
    const request = JSON.stringify(review.mock.calls);
    expect(request).toContain("{invalid}");
    expect(request).not.toMatch(/sensitive-value|changed-outside|\.env|"tools"/);
  });

  it("limits long edits and treats truncated responses as review failure", async () => {
    const { options, review } = fixture(Object.fromEntries(Array.from({ length: 30 }, (_, i) =>
      [`file${i}.ts`, { before: "", after: "x".repeat(20000) }])));
    review.mockResolvedValueOnce({ toolCalls: [], content: "truncated", finishReason: "length" });
    const result = await selfReview(options);
    expect(result.status).toBe("failed");
    expect(result.partial).toBe(true);
    expect(result.skipped).toBe(6);
    expect(result.excerpts).toBeLessThanOrEqual(10);
    expect(JSON.stringify(review.mock.calls).length).toBeLessThan(16000);
  });

  it("never sends excerpts to remote endpoints or continues after cancellation", async () => {
    const { options, controller, review } = fixture({ "app.ts": { before: "old", after: "new" } });
    const report = await selfReview({ ...options, baseUrl: "https://localhost.example.org" });
    expect(report.status).toBe("remote");
    controller.abort();
    await expect(selfReview(options)).rejects.toThrow();
    expect(review).not.toHaveBeenCalled();
  });
});
