import { describe, expect, it } from "vitest";
import { recordResponse, sampleHardware, startBasaltMonitor } from "../basaltMetrics";
import { speedSummary } from "../speedSummary";
import type { LlmMetrics } from "../llm";

function sample(speed: number, accepted: number, offered: number): LlmMetrics {
  return { decodeTps: speed, engineSpeed: true, ttftMs: 250, totalMs: 500, toolCallSource: "none",
    drafts: { accepted, offered }, window: { tokens: 25, count: 10 } };
}

describe("passive speed statistics", () => {
  it("feeds the existing monitor with hardware readings and real usage only", () => {
    const initial = startBasaltMonitor("Q5", 8192);
    const measured = sampleHardware(initial, { ramTotal: 32768, ramFree: 10240, vramTotal: 12282,
      vramFree: 2048, gpuTemp: 53, cpuPct: 17 });
    expect(measured.hardware.gpuMemUsedBytes).toBe((12282 - 2048) * 1024 ** 2);
    expect(measured.history.cpu).toEqual([17]);
    const usage = { promptTokens: 100, completionTokens: 40, totalTokens: 140, estimated: false };
    const first = recordResponse(measured, usage, { ...sample(100, 1, 1), cachedTokens: 30, prefillTps: 200 });
    const second = recordResponse(first, usage, { ...sample(80, 1, 1), cachedTokens: 50 });
    expect(second.totals).toMatchObject({ requests: 2, outputTokens: 80, promptReusedPct: 40,
      avgDecodeTps: 90, minDecodeTps: 80, maxDecodeTps: 100, avgPrefillTps: 200 });
    expect(initial.totals.requests).toBe(0);
    expect(recordResponse(measured, usage, sample(100, 1, 1)).totals.promptReusedPct).toBeNull();
  });

  it("weights draft acceptance by offers, not number of replies", () => {
    expect(speedSummary([sample(80, 1, 1), sample(60, 9, 99)])).toMatchObject({
      tps: 70, acceptance: 10, tokensPerWindow: 2.5, offered: 100,
    });
    expect(speedSummary([])).toMatchObject({ tps: null, acceptance: null, tokensPerWindow: null });
  });
});
