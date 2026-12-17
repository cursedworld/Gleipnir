import { describe, expect, it } from "vitest";
import { deriveMetricsUrl, parseStrataMetrics } from "../strataMetrics";

describe("strataMetrics parser", () => {
  it("derives /metrics URL from OpenAI /v1 baseUrl", () => {
    expect(deriveMetricsUrl("http://127.0.0.1:8088/v1")).toBe("http://127.0.0.1:8088/metrics");
    expect(deriveMetricsUrl("http://127.0.0.1:8088/v1/")).toBe("http://127.0.0.1:8088/metrics");
  });

  it("parses a full Strata /metrics JSON snapshot cleanly", () => {
    const sample = {
      engine: {
        model: "qwen4-35b-a3b-gsq-rco-iq3_xxs",
        max_context: 65536,
        version: "0.1.77",
        expert_slots: 4336,
        images: false,
      },
      live: {
        state: "idle",
        tok_s: null,
        prefill_tok_s_mean: null,
      },
      totals: {
        requests: 3,
        prompt_tokens: 6084,
        output_tokens: 120,
        reused: 4015,
        prompt_ms: 2408,
        decode_ms: 1233,
        since: 1797457080,
      },
      requests: [
        { decode_tok_s: 84.4, prompt_tokens: 2000, reused: 0, prompt_ms: 19600 },
        { decode_tok_s: 127.0, prompt_tokens: 2084, reused: 1000, prompt_ms: 964 },
      ],
      hardware: {
        gpu_util: 18,
        gpu_mem_used: 10.5 * 1024 ** 3,
        gpu_mem_total: 12 * 1024 ** 3,
        gpu_temp: 45,
        gpu_power: 115,
        gpu_power_limit: 220,
        gpu_pcie_gen: 4,
        gpu_pcie_gen_max: 4,
        gpu_pcie_width: 16,
        gpu_pcie_width_max: 16,
        gpu_pcie_rx_mb: 27,
        cpu: 32,
        ram_used: 24.8 * 1024 ** 3,
        ram_total: 32 * 1024 ** 3,
        disk_read_mb: 5.1,
        disk_write_mb: 0.3,
      },
      hardware_static: {
        gpu_name: "NVIDIA GeForce RTX 4070 SUPER",
        cores: 6,
        threads: 12,
      },
      history: {
        tok_s: [84.4, 97.3, 127.0],
        prefill_tok_s_mean: [620, 859, 940],
        gpu_util: [15, 22, 18],
        gpu_mem_used: [10.5 * 1024 ** 3, 10.5 * 1024 ** 3],
        gpu_temp: [44, 45, 45],
        gpu_power: [110, 118, 115],
        gpu_pcie_rx_mb: [0, 42, 27],
        cpu: [28, 35, 32],
        ram_used: [24.2 * 1024 ** 3, 24.8 * 1024 ** 3],
        disk_read_mb: [1.2, 8.4, 5.1],
      },
    };

    const parsed = parseStrataMetrics(sample);
    expect(parsed.engine.model).toBe("qwen4-35b-a3b-gsq-rco-iq3_xxs");
    expect(parsed.engine.expertSlots).toBe(4336);
    expect(parsed.totals.avgDecodeTps).toBeCloseTo(97.3, 1);
    expect(parsed.totals.avgPrefillTps).toBe(859);
    expect(parsed.totals.minDecodeTps).toBe(84.4);
    expect(parsed.totals.maxDecodeTps).toBe(127.0);
    expect(parsed.totals.promptReusedPct).toBe(66);
    expect(parsed.hardware.gpuName).toBe("NVIDIA GeForce RTX 4070 SUPER");
    expect(parsed.hardware.pcieGenMax).toBe(4);
    expect(parsed.hardware.cpuCores).toBe(6);
    expect(parsed.hardware.ramUsedBytes).toBe(24.8 * 1024 ** 3);
    expect(parsed.hardware.ramTotalBytes).toBe(32 * 1024 ** 3);
    expect(parsed.hardware.diskWriteMb).toBe(0.3);
    expect(parsed.history.gpuUtil).toEqual([15, 22, 18]);
    expect(parsed.history.ramUsed).toEqual([24.2 * 1024 ** 3, 24.8 * 1024 ** 3]);
    expect(parsed.history.prefillTokS).toEqual([620, 859, 940]);
  });
});
