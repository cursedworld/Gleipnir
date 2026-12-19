import { describe, expect, it, vi } from "vitest";
import { selfReview } from "../selfReview";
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
