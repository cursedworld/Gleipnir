import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { NodeBridge } from "../../../scripts/nodeBridge";
import { runAgent } from "../agent";
import type { LlmCallOptions, LlmClient, LlmResponse } from "../llm";

describe("Multi-step E2E workflow (real NodeBridge + real Python unittest)", () => {
  it("creates calc.py + test_calc.py, observes failing unittest, fixes via edit_file, and passes", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gleipnir-e2e-"));
    const bridge = new NodeBridge(path.join(tmpDir, "appdata"));
    const workspace = path.join(tmpDir, "ws");
    fs.mkdirSync(workspace, { recursive: true });

    let step = 0;
    const fakeLlm = {
      chatCompletion: async (_opts: LlmCallOptions): Promise<LlmResponse> => {
        step++;
        const mk = (
          content: string,
          toolCalls: LlmResponse["toolCalls"] = [],
        ): LlmResponse => ({
          content,
          reasoningContent: "",
          toolCalls,
          usage: { promptTokens: 100, completionTokens: 40, totalTokens: 140, estimated: true },
          metrics: {
            ttftMs: 5,
            totalMs: 15,
            decodeTps: 100,
            toolCallSource: toolCalls.length > 0 ? "structured" : "none",
          },
          finishReason: toolCalls.length > 0 ? "tool_calls" : "stop",
        });

        if (step === 1) {
          // Deliberate initial bug: div returns 0 instead of raising ValueError
          return mk("", [
            {
              id: "c1",
              name: "write_file",
              argumentsRaw: JSON.stringify({
                Path: "calc.py",
                Content: "def add(a, b):\n    return a + b\n\ndef div(a, b):\n    if b == 0:\n        return 0\n    return a / b\n",
                Overwrite: true,
              }),
            },
            {
              id: "c2",
              name: "write_file",
              argumentsRaw: JSON.stringify({
                Path: "test_calc.py",
                Content:
                  "import unittest\nfrom calc import add, div\n\nclass TestCalc(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(2, 3), 5)\n\n    def test_div(self):\n        self.assertEqual(div(10, 2), 5)\n\n    def test_div_zero(self):\n        with self.assertRaises(ValueError):\n            div(10, 0)\n\nif __name__ == '__main__':\n    unittest.main()\n",
                Overwrite: true,
              }),
            },
          ]);
        }

        if (step === 2) {
          return mk("", [
            {
              id: "c3",
              name: "run_command",
              argumentsRaw: JSON.stringify({
                CommandLine: process.platform === "linux" ? "python3 -m unittest test_calc.py" : "python -m unittest test_calc.py",
                WaitMsBeforeAsync: 8000,
              }),
            },
          ]);
        }

        if (step === 3) {
          // Fix bug with edit_file
          return mk("", [
            {
              id: "c4",
              name: "edit_file",
              argumentsRaw: JSON.stringify({
                Path: "calc.py",
                Target: "    if b == 0:\n        return 0",
                Replacement: "    if b == 0:\n        raise ValueError('Division by zero')",
              }),
            },
          ]);
        }

        if (step === 4) {
          return mk("", [
            {
              id: "c5",
              name: "run_command",
              argumentsRaw: JSON.stringify({
                CommandLine: process.platform === "linux" ? "python3 -m unittest test_calc.py" : "python -m unittest test_calc.py",
                WaitMsBeforeAsync: 8000,
              }),
            },
          ]);
        }

        return mk("Готово: calc.py и test_calc.py созданы, ошибка деления на 0 исправлена, все 3 теста unittest прошли.");
      },
    } as unknown as LlmClient;

    try {
      let commands = 0;
      const failures: string[] = [];
      const writes: string[] = [];
      const res = await runAgent({
        onEvent: event => {
          if (event.type === "command-started") commands++;
          if (event.type === "tool-result" && event.isError) failures.push(event.callId);
          if (event.type === "file-written") writes.push(path.basename(event.path));
        },
        bridge,
        llm: fakeLlm,
        baseUrl: "http://127.0.0.1:8088/v1",
        model: "fake",
        workspacePath: workspace,
        artifactsDir: path.join(tmpDir, "appdata", "brain", "e2e"),
        conversationId: "e2e",
        mode: "execute",
        messages: [
          {
            role: "user",
            content:
              "создай модуль calc.py с функциями add и div (div бросает ValueError при делении на 0) и тест test_calc.py на unittest, запусти тесты и исправь, если падают",
          },
        ],
        commandPolicy: "auto",
      });

      const firstRun = res.messages.find((m) => m.role === "tool" && m.tool_call_id === "c3");
      expect(firstRun?.content).toContain("Exit code: 1");
      expect(firstRun?.content).toContain("ValueError not raised");

      const editRes = res.messages.find((m) => m.role === "tool" && m.tool_call_id === "c4");
      expect(editRes?.content).toContain("Applied 1 edit(s)");

      const secondRun = res.messages.find((m) => m.role === "tool" && m.tool_call_id === "c5");
      expect(secondRun?.content).toContain("Exit code: 0");
      expect(secondRun?.content).toContain("OK");

      expect(commands).toBe(2);
      expect(failures).toEqual(["c3"]);
      expect(writes).toEqual(["calc.py", "test_calc.py", "calc.py"]);
      expect(res.stepsUsed).toBe(5);
      expect(fs.readFileSync(path.join(workspace, "calc.py"), "utf8")).toContain("raise ValueError");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 20_000);
});
