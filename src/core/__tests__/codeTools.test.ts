import { expect, it } from "vitest";
import { createCodeTools, describeLsp } from "../tools/codeTools";
import { prepareCall } from "../toolDispatch";
import { formatIndex } from "../projectIndex";

it("maps one-based editor positions and reports diagnostics without altering source", () => {
  const range = { start: { line: 1, character: 4 } };
  expect(describeLsp("definition", [{ uri: "file:///E:/work/a%20b.ts", range }])).toContain("E:/work/a b.ts:2:5");
  expect(describeLsp("diagnostics", { items: [{ range, severity: 1, message: "Bad type" }] })).toContain("2:5 [error] Bad type");
  const tools = new Map(createCodeTools().map(t => [t.name, t]));
  const prepared = prepareCall({ id: "i", name: "lsp", argumentsRaw: '{"operation":"hover","path":"a.ts","line":"2","column":5}' }, tools);
  expect(prepared.args).toMatchObject({ Line: 2, Character: 5, Operation: "hover" });
  expect(tools.get("edit_symbol")).toMatchObject({ readOnly: false, planAllowed: false });
});

it("includes direct and reverse links within the prompt budget", () => {
  const report = { files: 3, symbols: 0, scanned: 0, partial: false,
    hits: [{ path: "m.ts", symbols: [], links: { imports: ["b.ts"], importedBy: ["a.ts"] } }] };
  expect(formatIndex(report, 200)).toContain('imports ["b.ts"] used by ["a.ts"]');
  expect(formatIndex(report, 10)).toBe("");
});
