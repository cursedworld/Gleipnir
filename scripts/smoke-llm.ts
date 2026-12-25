import { NodeBridge } from "./nodeBridge";
import { LlmClient } from "../src/core/llm";
import { ModelManager } from "../src/core/model";
import { loadSettings } from "../src/core/settings";
import { parseToolArguments } from "../src/core/toolParse";

async function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  const bridge = new NodeBridge();
  const settings = await loadSettings(bridge);
  const modelCfg = settings.model;
  const modelManager = new ModelManager(bridge, modelCfg);
  const llm = new LlmClient(bridge);

  console.log("[1/3] Checking model server at", modelCfg.baseUrl);
  let status = await modelManager.checkNow();
  if (status.state !== "ready") {
    console.log("Model not ready; starting model via", modelCfg.scriptPath || "(configured provider)");
    await modelManager.start();
    const deadline = Date.now() + 300_000;
    while (Date.now() < deadline) {
      status = await modelManager.checkNow();
      if (status.state === "ready") break;
      if (status.state === "error") {
        throw new Error(`Model start error: ${status.error}`);
      }
      process.stdout.write(".");
      await sleep(2000);
    }
    console.log("");
  }

  if (status.state !== "ready" || !status.modelId) {
    const tail = await modelManager.logTail(40);
    throw new Error(`Model failed to become ready.\nLog tail:\n${tail}`);
  }

  console.log("Model ready:", status.modelId);

  // Test 1: Streaming chat in Russian
  console.log("\n[2/3] Plain streaming chat in Russian...");
  process.stdout.write("Stream: ");
  const chatRes = await llm.chatCompletion({
    baseUrl: modelCfg.baseUrl,
    model: status.modelId,
    messages: [
      { role: "system", content: "Отвечай кратко на русском языке." },
      { role: "user", content: "Привет! Назови 3 преимущества локальных LLM в одном коротком абзаце." },
    ],
    temperature: 0.6,
    maxTokens: 256,
    onTextDelta: (d) => process.stdout.write(d),
  });
  console.log("\n---");
  console.log(
    `Chat metrics: TTFT=${chatRes.metrics.ttftMs}ms, total=${chatRes.metrics.totalMs}ms, decode=${chatRes.metrics.decodeTps} tok/s, tokens=${chatRes.usage.completionTokens} (estimated=${chatRes.usage.estimated})`,
  );

  // Test 2: Tool calling
  console.log("\n[3/3] Tool call test (get_weather)...");
  const toolRes = await llm.chatCompletion({
    baseUrl: modelCfg.baseUrl,
    model: status.modelId,
    messages: [
      { role: "system", content: "You are a helpful assistant. Always call the available tool when asked about weather." },
      { role: "user", content: "Какая сейчас погода в Киеве?" },
    ],
    tools: [
      {
        type: "function",
        function: {
          name: "get_weather",
          description: "Get current weather for a city",
          parameters: {
            type: "object",
            properties: {
              city: { type: "string", description: "City name" },
            },
            required: ["city"],
          },
        },
      },
    ],
    toolChoice: "auto",
    temperature: 0.2,
    maxTokens: 256,
  });

  console.log("Tool call source:", toolRes.metrics.toolCallSource);
  console.log(
    `Tool call metrics: TTFT=${toolRes.metrics.ttftMs}ms, total=${toolRes.metrics.totalMs}ms, decode=${toolRes.metrics.decodeTps} tok/s`,
  );
  console.log("Assistant text:", JSON.stringify(toolRes.content));
  console.log("Parsed tool calls:", JSON.stringify(toolRes.toolCalls, null, 2));

  if (toolRes.toolCalls.length === 0) {
    throw new Error("Expected at least one tool call from model, got 0.");
  }

  for (const tc of toolRes.toolCalls) {
    const parsedArgs = parseToolArguments(tc.argumentsRaw);
    console.log(`Args for ${tc.name}:`, parsedArgs);
    if (!parsedArgs.ok) {
      throw new Error(`Failed to parse arguments for ${tc.name}: ${parsedArgs.error}`);
    }
  }

  console.log("\nSMOKE TEST PASSED!");
}

main().catch((err) => {
  console.error("\nSMOKE TEST FAILED:", err);
  process.exit(1);
});
