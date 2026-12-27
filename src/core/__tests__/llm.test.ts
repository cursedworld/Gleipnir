import { describe, expect, it } from "vitest";
import { AsyncMutex, LlmClient, createSseAccumulator, processSseDataLine, requestHistory, retryDelay } from "../llm";
import { extractFallbackToolCalls } from "../toolParse";
import type { HostBridge } from "../bridge";

function sseResponse(lines: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const l of lines) {
        controller.enqueue(encoder.encode(`${l}\n`));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function makeFakeBridge(fetchImpl: (input: string, init?: RequestInit) => Promise<Response>): HostBridge {
  return {
    fetch: fetchImpl,
  } as unknown as HostBridge;
}

describe("LlmClient SSE parsing", () => {
  it("sends valid JSON for a broken historical call and preserves its diagnostic and valid siblings", async () => {
    const broken = '{"Content":';
    const valid = '{"Path":"a.py"}';
    const calls = [broken, valid].map((args, i) => ({
      id: String(i), type: "function" as const, function: { name: i ? "read_file" : "write_file", arguments: args },
    }));
    const client = new LlmClient(makeFakeBridge(async (_, init) => {
      const { messages } = JSON.parse(String(init?.body));
      expect(messages[0].tool_calls[0].function.arguments).toBe("{}");
      expect(messages[0].tool_calls[1].function.arguments).toBe(valid);
      expect(messages[1]).toEqual({ role: "tool", tool_call_id: "0", content: "truncated" });
      return sseResponse(['data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}', "data: [DONE]"]);
    }));
    await client.chatCompletion({
      model: "fake", baseUrl: "http://localhost/v1",
      messages: [
        { role: "assistant", content: "", tool_calls: calls },
        { role: "tool", tool_call_id: "0", content: "truncated" },
        { role: "tool", tool_call_id: "1", content: "ok" },
      ],
    });
    expect(calls[0].function.arguments).toBe(broken);
  });

  it("accumulates streamed text, reasoning, and structured tool_calls", async () => {
    const chunks: string[] = [];
    const bridge = makeFakeBridge(async () =>
      sseResponse([
        'data: {"choices":[{"delta":{"reasoning_content":"think "}}]}',
        'data: {"choices":[{"delta":{"content":"Hello "}}]}',
        'data: {"choices":[{"delta":{"content":"world"}}]}',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"get_weather","arguments":"{\\"ci"}}]}}]}',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"ty\\":\\"Kyiv\\"}"}}]}}]}',
        'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":20,"completion_tokens":15,"total_tokens":35}}',
        "data: [DONE]",
      ]),
    );

    const client = new LlmClient(bridge);
    const res = await client.chatCompletion({
      baseUrl: "http://127.0.0.1:8088/v1",
      model: "test",
      messages: [{ role: "user", content: "hi" }],
      onTextDelta: (d) => chunks.push(d),
    });

    expect(chunks.join("")).toBe("Hello world");
    expect(res.content).toBe("Hello world");
    expect(res.reasoningContent).toBe("think ");
    expect(res.metrics.toolCallSource).toBe("structured");
    expect(res.toolCalls).toEqual([
      { id: "call_1", name: "get_weather", argumentsRaw: '{"city":"Kyiv"}' },
    ]);
    expect(res.usage).toEqual({
      promptTokens: 20,
      completionTokens: 15,
      totalTokens: 35,
      estimated: false,
    });
  });

  it("falls back to parsing <tool_call> tags from content when structured tool_calls are empty", async () => {
    const bridge = makeFakeBridge(async () =>
      sseResponse([
        'data: {"choices":[{"delta":{"content":"<tool_call><function=get_weather><parameter=city>Kyiv</parameter></function></tool_call>"}}]}',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
        "data: [DONE]",
      ]),
    );

    const client = new LlmClient(bridge);
    const res = await client.chatCompletion({
      baseUrl: "http://127.0.0.1:8088/v1",
      model: "test",
      messages: [{ role: "user", content: "weather?" }],
    });

    expect(res.metrics.toolCallSource).toBe("fallback");
    expect(res.content).toBe("");
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0].name).toBe("get_weather");
    expect(JSON.parse(res.toolCalls[0].argumentsRaw)).toEqual({ city: "Kyiv" });
    expect(res.usage.estimated).toBe(true);
  });

  it("serializes concurrent calls through AsyncMutex", async () => {
    const mutex = new AsyncMutex();
    const order: string[] = [];

    const p1 = mutex.runExclusive(async () => {
      order.push("start-1");
      await new Promise((r) => setTimeout(r, 30));
      order.push("end-1");
    });
    const p2 = mutex.runExclusive(async () => {
      order.push("start-2");
      order.push("end-2");
    });

    await Promise.all([p1, p2]);
    expect(order).toEqual(["start-1", "end-1", "start-2", "end-2"]);
  });

  it("stops on [DONE] line in processSseDataLine", () => {
    const acc = createSseAccumulator();
    processSseDataLine(acc, "data: [DONE]", 100);
    expect(acc.done).toBe(true);
  });

  it("retries multimodal image_url request as text fallback when server returns 400", async () => {
    let attempts = 0;
    let secondBody = "";
    const bridge = makeFakeBridge(async (_url, init) => {
      attempts++;
      if (attempts === 1) {
        return new Response("vision is not enabled", { status: 400 });
      }
      secondBody = String(init?.body ?? "");
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"Got path fallback."}}]}',
        "data: [DONE]",
      ]);
    });

    const client = new LlmClient(bridge);
    const res = await client.chatCompletion({
      baseUrl: "http://127.0.0.1:8088/v1",
      model: "test",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "What is in this photo? (saved at E:\\img.png)" },
            { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
          ],
        },
      ],
    });

    expect(attempts).toBe(2);
    expect(secondBody).not.toContain("image_url");
    expect(secondBody).toContain("vision encoder");
    expect(res.metrics.visionFallback).toBe(true);
    expect(res.content).toBe("Got path fallback.");
  });

  it("rejects a disconnected tool stream but accepts a terminal finish_reason without DONE", async () => {
    const options = { baseUrl: "http://test/v1", model: "test", messages: [] };
    const delta = { tool_calls: [{ index: 0, id: "x", function: { name: "write_file", arguments: "{}" } }] };
    const client = (finish_reason: string | null) => new LlmClient(makeFakeBridge(async () =>
      sseResponse([`data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}`]),
    ));
    await expect(client(null).chatCompletion(options)).rejects.toThrow("before completion");
    expect((await client("tool_calls").chatCompletion(options)).toolCalls).toHaveLength(1);
  });

  it("reports engine decode, prompt reuse and draft acceptance separately from client time", async () => {
    const bridge = makeFakeBridge(async () => sseResponse([
      'data: {"choices":[{"delta":{"content":"abc"}}]}',
      'data: {"choices":[{"delta":{"content":"def"}}]}',
      'data: {"choices":[{"delta":{"content":"ghi"}}]}',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"timings":{"predicted_per_second":35.4,"prompt_per_second":853,"decode_windows":270,"decode_window_tokens":633,"draft_n":680,"draft_n_accepted":361,"cache_n":10566}}',
      'data: {"choices":[],"usage":{"prompt_tokens":124201,"completion_tokens":633}}',
      'data: [DONE]',
    ]));
    const chunks: string[] = [];
    const res = await new LlmClient(bridge).chatCompletion({
      baseUrl: "http://test", model: "mock", messages: [], onTextDelta: d => chunks.push(d),
    });
    expect(chunks.join("")).toBe("abcdefghi");
    expect(chunks[0]).toBe("abc");
    expect(res.metrics).toMatchObject({
      engineSpeed: true, decodeTps: 35.4, prefillTps: 853, cachedTokens: 10566, draftAcceptedPercent: 53,
      drafts: { offered: 680, accepted: 361 }, window: { tokens: 633, count: 270 },
    });
    expect(res.usage.completionTokens).toBe(633);
  });

  it("reports live token counts without a first-millisecond speed spike", async () => {
    const stats: Array<{ liveTps: number; generatedTokens: number }> = [];
    const bridge = makeFakeBridge(async () =>
      sseResponse([
        'data: {"choices":[{"delta":{"content":"Streaming chunk one "}}]}',
        'data: {"choices":[{"delta":{"content":"and chunk two with more words."}}]}',
        "data: [DONE]",
      ]),
    );

    const client = new LlmClient(bridge);
    await client.chatCompletion({
      baseUrl: "http://127.0.0.1:8088/v1",
      model: "test",
      messages: [{ role: "user", content: "stream" }],
      onStreamStats: (s) => stats.push({ liveTps: s.liveTps, generatedTokens: s.generatedTokens }),
    });

    expect(stats.length).toBeGreaterThanOrEqual(1);
    expect(stats[0].liveTps).toBe(0);
    expect(stats[0].generatedTokens).toBeGreaterThan(0);
  });

  it("sends per-request reasoning_effort and chat_template_kwargs for off and xhigh", async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    const bridge = makeFakeBridge(async (_url, init) => {
      sentBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"ok"}}]}',
        "data: [DONE]",
      ]);
    });

    const client = new LlmClient(bridge);
    await client.chatCompletion({
      baseUrl: "http://127.0.0.1:8088/v1",
      model: "qwen4",
      messages: [{ role: "user", content: "hi" }],
      reasoningEffort: "off",
    });
    await client.chatCompletion({
      baseUrl: "http://127.0.0.1:8088/v1",
      model: "qwen4",
      messages: [{ role: "user", content: "think hard" }],
      reasoningEffort: "xhigh",
      reasoningBudgetTokens: 4096,
    });

    expect(sentBodies[0].reasoning_effort).toBe("none");
    expect(sentBodies[0].chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(sentBodies[1].reasoning_effort).toBe("xhigh");
    expect(sentBodies[1].thinking_budget_tokens).toBe(4096);
    expect(sentBodies[1].chat_template_kwargs).toBeUndefined();
  });

  it("repairs structural tool history, merges consecutive user messages, handles SSE index collisions, and ignores <think> tool tags", () => {
    const repaired = requestHistory([
      { role: "system", content: "sys" },
      { role: "tool", tool_call_id: "orphan", content: "stale" },
      { role: "user", content: "[Conversation summary]\nEarlier." },
      { role: "user", content: "Next request" },
      { role: "assistant", content: "no calls", tool_calls: [] },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "dup", type: "function", function: { name: "read_file", arguments: '{"Path":"a"}' } },
          { id: "dup", type: "function", function: { name: "read_file", arguments: "{broken" } },
        ],
      },
      { role: "tool", tool_call_id: "dup", content: "file a" },
      { role: "user", content: "follow up" },
    ]);
    expect(repaired.map(m => m.role)).toEqual(["system", "user", "assistant", "assistant", "tool", "tool", "user"]);
    expect(repaired[1].content).toBe("[Conversation summary]\nEarlier.\n\nNext request");
    expect(repaired[2].tool_calls).toBeUndefined();
    expect(repaired[3].tool_calls).toHaveLength(2);
    expect(repaired[3].tool_calls![0].id).not.toBe(repaired[3].tool_calls![1].id);
    expect(repaired[3].tool_calls![1].function.arguments).toBe("{}");
    expect(repaired[4].content).toBe("file a");
    expect(repaired[5].content).toContain("unavailable");

    const acc = createSseAccumulator();
    processSseDataLine(acc, 'data: {"choices":[{"delta":{"reasoning":"plan "}}]}', 10);
    processSseDataLine(acc, 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"read_file","arguments":"{\\"Path\\":\\"a\\"}"}}]}}]}', 20);
    processSseDataLine(acc, 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c2","function":{"name":"list_dir","arguments":"{\\"Path\\":\\"."}}]}}]}', 30);
    processSseDataLine(acc, 'data: {"choices":[{"delta":{"tool_calls":[{"function":{"arguments":"\\"}"}}]}}]}', 40);
    expect(acc.reasoningContent).toBe("plan ");
    const calls = [...acc.toolCallsByIndex.values()];
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ id: "c1", name: "read_file", argumentsRaw: '{"Path":"a"}' });
    expect(calls[1]).toMatchObject({ id: "c2", name: "list_dir", argumentsRaw: '{"Path":"."}' });

    const parsed = extractFallbackToolCalls('<think>Example <tool_call><function=run_command></function></tool_call></think>\nDone.');
    expect(parsed.toolCalls).toEqual([]);
    expect(parsed.content).toContain("Done.");
  });
});

describe("endpoint compatibility", () => {
  it("assembles parallel argument deltas without indices in order", () => {
    const acc = createSseAccumulator();
    for (const calls of [
      ["a","b"].map(id => ({ id, function:{ name:"read_file", arguments:'{"Path":"' } })),
      ["one","two"].map(name => ({ function:{ arguments:name+'"}' } })),
    ]) processSseDataLine(acc, "data: " + JSON.stringify({choices:[{delta:{tool_calls:calls}}]}), 1);
    expect([...acc.toolCallsByIndex.values()].map(c=>c.argumentsRaw)).toEqual(['{"Path":"one"}','{"Path":"two"}']);
  });

  it.each([400,429,500,503])("retries rejected request once on HTTP %i",async status=>{
    const bodies: Record<string, unknown>[] = [];
    const client = new LlmClient(makeFakeBridge(async (_,init)=>{
      bodies.push(JSON.parse(String(init?.body)));
      if (bodies.length===1) return new Response("unsupported top_k",{status,headers:{"Retry-After":"0"}});
      return sseResponse(['data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}',"data: [DONE]"]);
    }));
    await client.chatCompletion({model:"fake",baseUrl:"http://fake",messages:[],topK:4,topP:.5});
    expect(bodies).toHaveLength(2);
    expect(bodies[1].top_k).toBe(status === 400 ? undefined : 4);
    expect(bodies[1].top_p).toBe(.5);
  });

  it("does not retry deterministic failures", async()=>{
    let count=0;
    const client=new LlmClient(makeFakeBridge(async()=>{count++;return new Response("out of memory",{status:500});}));
    await expect(client.chatCompletion({model:"fake",baseUrl:"http://fake",messages:[]})).rejects.toThrow("500");
    expect(count).toBe(1);
  });
});

it("cancels a pending HTTP retry without sending another request",async()=>{
  const controller=new AbortController();
  let count=0;
  const client=new LlmClient(makeFakeBridge(async()=>{
    count++;
    setTimeout(()=>controller.abort(),5);
    return new Response("busy",{status:429,headers:{"Retry-After":"2"}});
  }));
  await expect(client.chatCompletion({model:"fake",baseUrl:"http://fake",messages:[],signal:controller.signal}))
    .rejects.toMatchObject({name:"AbortError"});
  expect(count).toBe(1);
});

it("strips multiple sequential unsupported fields without losing transient retry budget and parses fractional Retry-After", async () => {
  const bodies: Record<string, unknown>[] = [];
  const client = new LlmClient(
    makeFakeBridge(async (_, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      if (bodies.length === 1) return new Response("Unknown parameter: 'top_k'", { status: 400 });
      if (bodies.length === 2) return new Response("Unknown parameter: 'min_p'", { status: 400 });
      return sseResponse(['data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}', "data: [DONE]"]);
    }),
  );
  const res = await client.chatCompletion({ model: "fake", baseUrl: "http://fake", messages: [], topK: 40, minP: 0.05 });
  expect(res.content).toBe("ok");
  expect(bodies).toHaveLength(3);
  expect(bodies[2].top_k).toBeUndefined();
  expect(bodies[2].min_p).toBeUndefined();
  expect(retryDelay(" 2.5 ", 429)).toBe(2500);
});
