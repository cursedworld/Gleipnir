import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NodeBridge } from "../../../scripts/nodeBridge";
import { describe, expect, it, vi } from "vitest";
import { createVerifier, detectChecks, type VerificationMode } from "../verification";
import type { ToolContext } from "../tools/types";

function setup(mode: VerificationMode = "repair", url = "http://localhost:8090") {
  let version = 0;
  const commands: string[] = [];
  const states: string[] = [];
  const controller = new AbortController();
  const ctx = {
    signal: controller.signal, mode: "auto", workspacePath: "C:/project",
    requestApproval: vi.fn(async () => "allow"),
    emitEvent: (e: {type: string;state: string}) => { if (e.type === "verification") states.push(e.state); },
    bridge: {
      fsStat: async (p: string) => ({ is_file: p.endsWith("package.json") || p.endsWith("src-tauri/Cargo.toml") }),
      fsReadText: async () => ({ content: JSON.stringify({ scripts: { test: "sensitive script body", build: "pack" } }) }),
      shellStart: async (cmd: string) => { commands.push(cmd); return "id"; },
      shellStatus: vi.fn(async () => ({ running: false, exit_code: 1, output: "error" })),
      shellKill: vi.fn(async () => {}),
    },
  } as unknown as ToolContext;
  const verify = createVerifier({ mode, changed: async () => [
    { path: "a.ts", expected: String(version), type: "modified", status: "ready" },
  ] }, url);
  return { ctx, states, commands, controller, run: (mutate = true) => {
    if (mutate) version++;
    return verify(ctx,true,async () => {});
  } };
}

describe("verification boundaries", () => {
  it("discovers only predefined commands including nested Tauri checks", async () => {
    const { ctx } = setup();
    const checks = await detectChecks(ctx.bridge, ctx.workspacePath, ["a.ts", "src-tauri/src/lib.rs"]);
    expect(checks.map(c => c.command)).toEqual(["npm run test", "npm run build", "cargo check --offline -j 1", "cargo test --offline -j 1"]);
    expect(checks[2].cwd).toBe("C:/project/src-tauri");
  });
  it("does not run after refusal, cancellation, in plan mode or when disabled", async () => {
    const denied = setup();
    vi.mocked(denied.ctx.requestApproval).mockResolvedValue("deny");
    await denied.run();
    expect(denied.states).toEqual(["denied"]);
    const aborted = setup();
    aborted.controller.abort();
    const plan = setup();
    plan.ctx.mode = "plan";
    for (const test of [aborted, plan, setup("off")]) {
      await test.run();
      expect(test.commands).toHaveLength(0);
    }
    expect(denied.commands).toHaveLength(0);
  });
  it("never sends diagnostic output to a remote endpoint or when only checking", async () => {
    for (const test of [setup("repair","https://localhost.invalid"),setup("check")]) {
      expect(await test.run()).toBeUndefined();
      expect(test.states).toEqual(["failed"]);
    }
  });
  it("stops on repeated failure or lack of edits", async () => {
    const a = setup(), b = setup();
    await a.run(); await a.run();
    await b.run(); await b.run(false);
    expect(a.states).toEqual(["retry","failed"]);
    expect(b.states).toEqual(["retry","unchanged"]);
    expect(b.commands).toHaveLength(1);
  });
  it("caps repairs at two even when error messages change", async () => {
    const test = setup();
    let n = 0;
    vi.mocked(test.ctx.bridge.shellStatus).mockImplementation(async () => ({
      task_id: "id", running: false, exit_code: 1, output: "failure " + (++n), command: "", cwd: "",
    }));
    await test.run(); await test.run(); await test.run();
    expect(test.states).toEqual(["retry","retry","failed"]);
  });
  it("keeps the passed result across a critic follow-up until the revision changes", async () => {
    const test = setup();
    vi.mocked(test.ctx.bridge.shellStatus).mockResolvedValue({
      task_id: "id", running: false, exit_code: 0, output: "ok", command: "", cwd: "",
    });
    await test.run();
    await test.run(false);
    expect(test.commands).toHaveLength(2);
    expect(test.states).toEqual(["passed"]);
    await test.run();
    expect(test.states).toEqual(["passed", "passed"]);
    expect(test.commands).toHaveLength(4);
  });
  it("kills an unfinished verification on cancellation", async () => {
    const test = setup();
    vi.mocked(test.ctx.bridge.shellStatus).mockImplementation(async () => {
      test.controller.abort();
      return { task_id: "id", running: true, exit_code: null, output: "", command: "", cwd: "" };
    });
    await test.run();
    expect(test.ctx.bridge.shellKill).toHaveBeenCalledWith("id");
  });
});

it.runIf(process.platform === "win32")("checks real PowerShell exit codes in an isolated npm project", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gleipnir-verification-"));
  try {
    const test = setup();
    test.ctx.workspacePath = root;
    test.ctx.bridge = new NodeBridge(path.join(root, "data"));
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts: { test: "node check.cjs" } }));
    const script = path.join(root, "check.cjs");
    fs.writeFileSync(script, "process.exit(1)");
    expect(await test.run()).toContain("Exit code: 1");
    fs.writeFileSync(script, "process.exit(0)");
    await test.run();
    expect(test.states).toEqual(["retry", "passed"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30000);
