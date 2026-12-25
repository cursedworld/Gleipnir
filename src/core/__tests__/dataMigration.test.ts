import { describe, expect, it } from "vitest";
import { APP_ID, LEGACY_ID, parseAppData } from "../dataMigration";
import { openExperience } from "../experience";
import type { HostBridge } from "../bridge";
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
      args: [old + "/local", "--config=" + old + "/cfg.json"],
      env: { DATA_ROOT: old + "/data", KEEP: "plain" },
      content: old, project: old + "/demo", scriptPath: "/external/model",
    };
    const result = parseAppData(JSON.stringify(payload), next);
    expect(result).toEqual({
      ...payload, workspacePath: next + "/demo", projects: [{ path: next + "/demo" }],
      skills: { roots: [next + "/skills", old + "-other/skills"] },
      args: [next + "/local", "--config=" + next + "/cfg.json"],
      env: { DATA_ROOT: next + "/data", KEEP: "plain" },
      project: next + "/demo",
    });
    expect(parseAppData(JSON.stringify(result), next)).toEqual(result);
    expect(parseAppData(JSON.stringify(payload), parent + "custom")).toEqual(payload);
  });

  it("rebases projectKey maps in cluster/routing settings and loads legacy experience for internal workspaces", async () => {
    const winDir = `C:\\Users\\Tester\\AppData\\Roaming\\${APP_ID}`;
    const oldWinKey = `project:c:/users/tester/appdata/roaming/${LEGACY_ID}/workspace`;
    const newWinKey = `project:c:/users/tester/appdata/roaming/${APP_ID}/workspace`;
    const parsed = parseAppData(JSON.stringify({
      skills: { routing: { projects: { [oldWinKey]: { "skill:demo": { pin: true } } } } },
      cluster: { nodes: [{ id: "n1", projects: { [oldWinKey]: { roles: ["review"], names: [], files: [] } } }] },
    }), winDir);
    expect(parsed.skills.routing.projects[newWinKey]).toEqual({ "skill:demo": { pin: true } });
    expect(parsed.skills.routing.projects[oldWinKey]).toBeUndefined();
    expect(parsed.cluster.nodes[0].projects[newWinKey]).toEqual({ roles: ["review"], names: [], files: [] });

    const files = new Map<string, string>();
    const bridge = {
      getAppDataDir: async () => winDir,
      fsStat: async (p: string) => ({
        exists: files.has(p), is_dir: false, is_file: files.has(p), size: (files.get(p) ?? "").length, modified_ms: 0,
      }),
      fsReadText: async (p: string) => ({ content: files.get(p) ?? "", total_lines: 1 }),
      fsWriteText: async (p: string, content: string) => { files.set(p, content); },
      fsRemoveFile: async (p: string) => { files.delete(p); },
    } as unknown as HostBridge;

    // Seed an experience file saved under the legacy internal workspace hash.
    const oldWs = `C:\\Users\\Tester\\AppData\\Roaming\\${LEGACY_ID}\\workspace`;
    const newWs = `${winDir}\\workspace`;
    const seeded = await openExperience(bridge, oldWs);
    seeded.observe({ type: "tool-start", callId: "1", name: "edit_file", argumentsRaw: '{"Path":"a.ts"}' });
    seeded.observe({ type: "tool-result", callId: "1", name: "edit_file", output: "Error editing", isError: true });
    seeded.observe({ type: "tool-start", callId: "2", name: "edit_file", argumentsRaw: '{"Path":"a.ts"}' });
    seeded.observe({ type: "tool-result", callId: "2", name: "edit_file", output: "Applied 1 edit", isError: false });
    await seeded.save();

    const migrated = await openExperience(bridge, newWs);
    expect(migrated.entries).toEqual([{ key: "edit", count: 1 }]);
    await migrated.clear();
    expect(files.size).toBe(0);
  });

  it("shares the desktop ID and moves the CLI profile once without locking out populated targets", () => {
    expect(tauri.identifier).toBe(APP_ID);
    const dir = mkdtempSync(join(tmpdir(), "gleipnir-upgrade-"));
    try {
      const old = join(dir, LEGACY_ID);
      const target = join(dir, APP_ID);
      mkdirSync(old);
      writeFileSync(join(old, "settings.json"), "first");
      migrateCliData(dir);
      migrateCliData(dir);
      writeFileSync(old, "stale-file");
      expect(() => migrateCliData(dir)).not.toThrow();
      rmSync(old);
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
