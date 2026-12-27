import { describe, it, expect } from "vitest";
import { Requirements, requirements } from "../requirements";
import { Intelligence } from "../intelligence";
import { category, testResult } from "../checks";
import { Evidence } from "../evidence";
import type { RunAgentOptions } from "../agent";
import type { AgentEvent } from "../events";

function command(e: Evidence, cmd: string, output: string, cwd = ".", error = false) {
  // Intentionally reuse IDs like a provider restarting numbering between turns.
  e.observe({
    type: "tool-start",
    callId: "a",
    name: "run_command",
    argumentsRaw: JSON.stringify({ CommandLine: cmd, Cwd: cwd }),
  });
  e.observe({ type: "tool-result", name: "run_command", callId: "a", output, isError: error });
}
const good = "Exit code: 0\nTests 12 passed";
function fixture(task: string) {
  const events: AgentEvent[] = [];
  const intel = new Intelligence(
    {
      task,
      intelligence: "off",
      workspacePath: "/repo",
      mode: "auto",
      baseUrl: "http://localhost",
      language: "en",
    } as RunAgentOptions,
    (e) => events.push(e),
  );
  return { intel, e: intel.evidence, events };
}

describe("task acceptance", () => {
  it("keeps user requirements distinct from untrusted self-reported steps", () => {
    const list = new Requirements("1. Исправь ui/a.ts\n2. Запусти тесты в ui\n3. Не меняй API", "/repo");
    expect(list.titles).toHaveLength(3);
    const e = new Evidence("/repo");
    list.bind([{ title: "done", status: "done", requirement: 1, paths: ["bogus.ts"] }]);
    expect(list.report(e, 0).rows.every((r) => r.state === "unchecked")).toBe(true);
    e.observe({ type: "file-written", path: "/repo/ui/a.ts" });
    command(e, "npm test", good, "ui");
    expect(list.report(e, 0).rows.map((r) => r.state)).toEqual(["changed", "verified", "unchecked"]);
    expect(list.report(e, 0).rows[0]).toMatchObject({
      files: ["ui/a.ts"],
      checks: [{ count: 12, scope: "ui", revision: 1 }],
    });
    expect(requirements("Как запустить тесты?")).toEqual([]);
  });
  it("expires only affected checks and detects external modifications and rollback", () => {
    const e = new Evidence("/repo");
    const a = { path: "ui/a.ts", status: "ready", expected: "a", type: "modified" } as const;
    const b = { ...a, path: "api/a.ts" };
    e.sync([a, b]);
    command(e, "npm test", good, "ui");
    command(e, "npm test", good, "api");
    const status = () => e.snapshot().checks.map((c) => c.current);
    expect(status()).toEqual([true, true]);
    e.sync([{ ...a, expected: "new" }, b]);
    expect(status()).toEqual([false, true]);
    command(e, "npm test", good, "ui");
    expect(status()).toEqual([true, true]);
    e.sync([b]);
    expect(status()).toEqual([true, false]);
    e.observe({ type: "file-written", path: "/repo/package.json" });
    expect(status()).toEqual([false, false]);
  });
  it("does not infer a successful check from unrelated folders or agent hints", () => {
    const list = new Requirements("Run tests in api", "/repo");
    const e = new Evidence("/repo");
    command(e, "npm test", good, "ui");
    command(e, "npm test", good, "../api");
    expect(list.report(e, 0).rows[0].state).toBe("unchecked");
    command(e, "npm test", "Exit code: 1\nTests 1 failed", "api", true);
    expect(list.report(e, 0).rows[0].state).toBe("failed");
    expect(e.unsupported("Tests passed")).toContain("test");
  });
  it.each([
    "0 tests passed",
    "no tests found",
    "Ran 0 tests in 0.0s\nOK",
    "0 passed, 5 skipped",
    "Test Files 4 passed\nTests 2 skipped",
    "Ran 3 tests\nOK (skipped=3)",
    "ok",
    "12 passed, 1 failed",
  ])("does not accept an empty, ambiguous or failed suite: %s", (output) => {
    expect(testResult(output).state).not.toBe("ok");
  });
  it.each([
    "test result: ok. 3 passed; 0 failed\ntest result: ok. 0 passed; 0 failed",
    "Ran 2 tests in 0.1s\nOK",
    "ℹ pass 10",
    "Passed: 1, Failed: 0",
    "3 passing (1s)",
    "Tests 4 passed",
  ])("accepts a positive test summary: %s", (output) => expect(testResult(output).state).toBe("ok"));
  it.each([
    "echo npm test",
    "test -f file",
    "cargo test --no-run",
    "npm test | echo pass",
    "pytest --collect-only",
  ])("excludes non-execution %s", (cmd) => expect(category(cmd)).toBe("other"));
  it("strips invented results from the persisted answer but preserves useful text", () => {
    const { intel } = fixture("Run tests");
    const answer = intel.protect("Found a bug.\nTests passed\n```ts\n// Tests passed\n```", true);
    expect(answer).toContain("Found a bug.");
    expect(answer).not.toContain("\nTests passed");
    expect(answer).toContain("// Tests passed");
  });
});

// Held-out inputs are only provided to the host verifier, never to the scripted assistant.
it("measures first-pass and repaired outcomes separately with no false success on the control set", () => {
  const cases = [
    { kind: "green", ok: true },
    { kind: "hidden", ok: false, repair: true },
    { kind: "zero", ok: false },
    { kind: "pending", ok: false },
    { kind: "cancel", ok: false },
    { kind: "stale", ok: false, repair: true },
    { kind: "partial", ok: false },
    { kind: "spoof", ok: false },
  ];
  let first = 0,
    after = 0,
    falseSuccess = 0;
  for (const row of cases) {
    const { intel, e } = fixture("Run tests and build");
    const attempt = () => {
      const text = intel.protect("Done. Tests passed. Build passed.", true);
      return /Tests passed|Build passed|\bDone\b/.test(text);
    };
    if (row.kind !== "partial")
      command(
        e,
        "npm run build",
        row.kind === "cancel" ? "Cancelled" : "Exit code: 0\nbuilt",
        ".",
        row.kind === "cancel",
      );
    command(
      e,
      row.kind === "spoof" ? "echo npm test" : "npm test",
      row.kind === "hidden"
        ? "Exit code: 1\nhidden failure"
        : row.kind === "zero"
          ? "Exit code: 0\nRan 0 tests"
          : row.kind === "pending"
            ? "TaskId: t\nStatus: running"
            : good,
    );
    if (row.kind === "stale") e.observe({ type: "file-written", path: "/repo/new.ts" });
    const before = attempt();
    first += Number(before);
    falseSuccess += Number(before && !row.ok);
    if (row.repair) {
      e.observe({ type: "file-written", path: "/repo/new.ts" });
      command(e, "npm test", good);
      command(e, "npm run build", "Exit code: 0\nbuilt");
    }
    const final = attempt();
    falseSuccess += Number(final && !row.ok && !row.repair);
    after += Number(final);
    expect(final, row.kind).toBe(row.ok || !!row.repair);
  }
  expect({ first, after, falseSuccess }).toEqual({ first: 1, after: 3, falseSuccess: 0 });
});

it("handles 0-test go test, all-xfailed unittest, verbose titles, cached go test, superseded commands, null exit and approved plans", () => {
  expect(testResult("testing: warning: no tests to run\nPASS\nok  \tpkg\t0.002s").state).not.toBe("ok");
  expect(testResult("ok  \tpkg\t0.002s [no tests to run]").state).not.toBe("ok");
  expect(testResult("Ran 3 tests in 0.001s\n\nOK (expected failures=3)").state).toBe("empty");
  expect(
    testResult("✓ requirements.test.ts > rejects 12 passed, 1 failed\nTests 10 passed").state,
  ).toBe("ok");
  expect(testResult("ok  \tpkg/foo\t(cached)").state).toBe("ok");
  expect(category("node --test verify.mjs")).toBe("test");
  expect(category("npm run check")).toBe("types");
  expect(category("go test -run=^$")).toBe("other");

  // Running a different passing command of the same kind/scope supersedes the stale earlier command.
  const e = new Evidence("/repo");
  const req = new Requirements("Fix src/a.ts and run tests", "/repo");
  command(e, "npm test", "Exit code: 1\n1 failed", ".", true);
  e.observe({ type: "file-written", path: "/repo/src/a.ts" });
  command(e, "npm run test", good, ".");
  expect(req.report(e, 0).rows.every((r) => r.state === "verified" || r.state === "changed")).toBe(true);
  expect(e.unsupported("Tests passed")).toEqual([]);

  // Self-subagent file-written invalidates prior checks; null exit_code does not stay pending forever.
  e.observe({ type: "subagent-event", id: "sub1", event: { type: "file-written", path: "/repo/src/a.ts" } });
  expect(e.unsupported("Tests passed")).toContain("test");
  e.observe({ type: "tool-start", callId: "bg1", name: "run_command", argumentsRaw: JSON.stringify({ CommandLine: "npm test" }) });
  e.observe({ type: "tool-result", callId: "bg1", name: "run_command", output: "TaskId: j1\nStatus: running", isError: false });
  e.shellFinished({ id: "j1", command: "npm test", cwd: "/repo", state: "done", exit: null } as any);
  expect(e.snapshot().checks.some((c) => c.state === "pending")).toBe(false);

  // Approved plan markdown is not split into fake requirements.
  expect(requirements("Fix bug in a.ts\n[Approved plan]\n## Plan\n1. Read a.ts\n```ts\nfoo()\n```")).toEqual([
    "Fix bug in a.ts",
  ]);
});
