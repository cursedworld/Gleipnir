import { describe, expect, it } from "vitest";
import { APP_ID, LEGACY_ID, parseAppData } from "../dataMigration";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateCliData } from "../../../scripts/nodeBridge";
import tauri from "../../../src-tauri/tauri.conf.json";

describe("data directory upgrade", () => {
  it.each(["D:\\Test\\Roaming\\", "/home/test/.local/share/"])("rebases metadata under %s only", parent => {
    const old = parent + LEGACY_ID;
    const next = parent + APP_ID;
    const payload = {
      workspacePath: old + "/demo", projects: [{ path: old + "/demo" }],
      skills: { roots: [old + "/skills", old + "-other/skills"] },
      args: [old + "/local"], content: old, project: old + "/demo", scriptPath: "/external/model",
    };
    const result = parseAppData(JSON.stringify(payload), next);
    expect(result).toEqual({
      ...payload, workspacePath: next + "/demo", projects: [{ path: next + "/demo" }],
      skills: { roots: [next + "/skills", old + "-other/skills"] },
      args: [next + "/local"], project: next + "/demo",
    });
    expect(parseAppData(JSON.stringify(result), next)).toEqual(result);
    expect(parseAppData(JSON.stringify(payload), parent + "custom")).toEqual(payload);
  });

  it("shares the desktop ID and moves the CLI profile once", () => {
    expect(tauri.identifier).toBe(APP_ID);
    const dir = mkdtempSync(join(tmpdir(), "gleipnir-upgrade-"));
    try {
      const old = join(dir, LEGACY_ID);
      const target = join(dir, APP_ID);
      mkdirSync(old);
      writeFileSync(join(old, "settings.json"), "first");
      migrateCliData(dir);
      migrateCliData(dir);
      mkdirSync(old);
      writeFileSync(join(old, "settings.json"), "second");
      migrateCliData(dir);
      expect(readFileSync(join(target, "settings.json"), "utf8")).toBe("first");
      expect(readFileSync(join(old, "settings.json"), "utf8")).toBe("second");
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});
