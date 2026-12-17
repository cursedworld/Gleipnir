import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NodeBridge } from "../../../scripts/nodeBridge";
import { FileDrafts } from "../fileDrafts";
import { createFsTools } from "../tools/fsTools";
import type { ToolContext } from "../tools/types";

describe("file round trips", () => {
  let dir: string;
  let file: string;
  let bridge: NodeBridge;
  let context: ToolContext;
  const original = "\uFEFFA\r\nB\nC\r\n";

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "gleipnir-drafts-"));
    file = path.join(dir, "sample.txt");
    bridge = new NodeBridge(dir);
    context = {
      bridge, workspacePath: dir, artifactsDir: dir, conversationId: "test", mode: "auto",
      requestApproval: async () => "deny",
      askQuestion: async () => "",
      onSteps: () => {}, onArtifact: () => {}, onPlan: () => {}, signalStopAfterTool: () => {},
    };
    fs.writeFileSync(file, original);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("preserves BOM, untouched mixed endings and final newline during edit_file", async () => {
    const edit = createFsTools().find((t) => t.name === "edit_file")!;
    await edit.execute({
      Path: file,
      Edits: [{ Target: "A", Replacement: "AA" }, { Target: "C", Replacement: "CC" }],
    }, context);
    expect(fs.readFileSync(file)).toEqual(Buffer.from("\uFEFFAA\r\nB\nCC\r\n"));
    expect((await bridge.fsReadText(file, 1, 2)).content).toBe("AA\nB");
  });

  it("does not interpret a missing replacement as deletion", async () => {
    const edit = createFsTools().find((t) => t.name === "edit_file")!;
    await expect(edit.execute({ Path: file, Target: "B" },
      context)).rejects.toThrow("Replacement");
    expect(fs.readFileSync(file, "utf8")).toBe(original);
  });

  it("retains edits by absolute path across file switches and checks for conflicts", async () => {
    const drafts = new FileDrafts();
    const first = await drafts.open(bridge, file);
    drafts.edit(first, "changed\r\n");
    const other = path.join(dir, "other", "sample.txt");
    await bridge.fsWriteText(other, "unrelated");
    expect((await drafts.open(bridge, other)).content).toBe("unrelated");
    const restored = await drafts.open(bridge, file);
    expect(restored.content).toBe("changed\r\n");
    fs.writeFileSync(file, "external");
    await expect(drafts.save(bridge, restored, "conflict")).rejects.toThrow("conflict");
    expect(fs.readFileSync(file, "utf8")).toBe("external");
    expect((await drafts.open(bridge, file)).content).toBe("changed\r\n");
    expect((await drafts.reload(bridge, restored)).content).toBe("external");
    fs.writeFileSync(file, original);
    const edited = drafts.edit(await drafts.open(bridge, file), "changed\r\n");
    await drafts.save(bridge, edited, "conflict");
    expect(fs.readFileSync(file, "utf8")).toBe("\uFEFFchanged\r\n");
  });
});
