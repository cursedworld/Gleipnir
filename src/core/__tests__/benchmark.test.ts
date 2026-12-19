import { describe, expect, it, vi } from "vitest";
import { benchmark, speedSummary } from "../benchmark";
import type { LlmCallOptions, LlmMetrics, LlmResponse } from "../llm";

function sample(speed: number, accepted: number, offered: number): LlmMetrics {
  return { decodeTps: speed, engineSpeed: true, ttftMs: 250, totalMs: 500, toolCallSource: "none",
    drafts: { accepted, offered }, window: { tokens: 25, count: 10 } };
}

function response(speed: number): LlmResponse {
  return {
    content: "stub", reasoningContent: "", toolCalls: [], finishReason: "length",
    metrics: sample(speed, 15, 30),
    usage: { promptTokens: 100, completionTokens: 25, totalTokens: 125, estimated: false },
  };
}

describe("offline benchmark", () => {
  it("weights draft acceptance by offers, not number of replies", () => {
    expect(speedSummary([sample(80, 1, 1), sample(60, 9, 99)])).toMatchObject({
      tps: 70, acceptance: 10, tokensPerWindow: 2.5, offered: 100,
    });
    expect(speedSummary([])).toMatchObject({ tps: null, acceptance: null, tokensPerWindow: null });
  });

  it("discards warm-up and takes the median of three isolated code requests", async () => {
    const speeds = [1, 93, 71, 83];
    const chatCompletion = vi.fn(async (_opts: LlmCallOptions) => response(speeds.shift()!));
    const speed = await benchmark({ chatCompletion }, "http://127.0.0.1:8090/v1", "fake",
      new AbortController().signal, vi.fn());
    expect(speed).toMatchObject({ tps: 83, offered: 90, acceptance: 50 });
    expect(chatCompletion.mock.calls.map(([opts]) => opts.maxTokens)).toEqual([32, 256, 256, 256]);
    for (const [opts] of chatCompletion.mock.calls) {
      expect(opts.tools).toBeUndefined();
      expect(opts.messages).toHaveLength(1);
      expect(opts.reasoningEffort).toBe("off");
    }
  });

  it("rejects remote URLs and stops immediately on cancel", async () => {
    const control = new AbortController();
    const chatCompletion = vi.fn(async () => {
      control.abort();
      return response(40);
    });
    await expect(benchmark({ chatCompletion }, "https://example.org", "m", control.signal, vi.fn())).rejects.toThrow("Local");
    expect(chatCompletion).not.toHaveBeenCalled();
    await expect(benchmark({ chatCompletion }, "http://localhost", "m", control.signal, vi.fn())).rejects.toThrow();
    expect(chatCompletion).toHaveBeenCalledTimes(1);
  });
});
