import { describe, expect, it } from "vitest";
import { extractFallbackToolCalls, parseToolArguments } from "../toolParse";

describe("toolParse", () => {
  it("extracts Qwen XML tool_call blocks and parses JSON-like values", () => {
    const raw = `Проверяю файл.\n<tool_call>\n<function=read_file>\n<parameter=Path>D:\\sample-project\\package.json</parameter>\n<parameter=StartLine>1</parameter>\n<parameter=EndLine>20</parameter>\n</function>\n</tool_call>`;
    const res = extractFallbackToolCalls(raw);
    expect(res.content).toBe("Проверяю файл.");
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0].name).toBe("read_file");
    const args = parseToolArguments(res.toolCalls[0].argumentsRaw);
    expect(args.ok).toBe(true);
    if (args.ok) {
      expect(args.value).toEqual({
        Path: "D:\\sample-project\\package.json",
        StartLine: 1,
        EndLine: 20,
      });
    }
  });

  it("requires complete XML and keeps text fields literal", () => {
    const start = "<tool_call><function=write_file><parameter=Content>false";
    for (const suffix of ["", "</function></tool_call>", "</parameter></tool_call>", "</parameter></function>"]) {
      expect(extractFallbackToolCalls(start + suffix).toolCalls).toEqual([]);
    }
    const result = extractFallbackToolCalls(start + "</parameter></function></tool_call>");
    expect(JSON.parse(result.toolCalls[0].argumentsRaw).Content).toBe("false");
  });

  it("extracts JSON tool_call blocks", () => {
    const raw = `<tool_call>\n{"name": "get_weather", "arguments": {"city": "Kyiv"}}\n</tool_call>`;
    const res = extractFallbackToolCalls(raw);
    expect(res.content).toBe("");
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0].name).toBe("get_weather");
    const args = parseToolArguments(res.toolCalls[0].argumentsRaw);
    expect(args.ok).toBe(true);
    if (args.ok) {
      expect(args.value).toEqual({ city: "Kyiv" });
    }
  });

  it("repairs trailing commas and single quotes in arguments", () => {
    const trailing = parseToolArguments('{"city": "Kyiv", "unit": "c",}');
    expect(trailing.ok).toBe(true);
    if (trailing.ok) expect(trailing.value).toEqual({ city: "Kyiv", unit: "c" });

    const singleQuoted = parseToolArguments("{'city': 'Kyiv'}");
    expect(singleQuoted.ok).toBe(true);
    if (singleQuoted.ok) expect(singleQuoted.value).toEqual({ city: "Kyiv" });

    const broken = parseToolArguments("{not json at all");
    expect(broken.ok).toBe(false);
  });
});
