import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getDefaultSettings, loadSettings, saveSettings } from "../settings";
import { NodeBridge } from "../../../scripts/nodeBridge";
import {
  formatSkillsForPrompt,
  taskSkills,
  getSkillRootsForWorkspace,
  skillRootRevision,
  loadSkills,
  searchSkills,
} from "../skills";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSkill(dir: string, rel: string, content: string): string {
  const full = path.join(dir, rel, "SKILL.md");
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
  return full;
}

describe("skills loader and search", () => {
  it("migrates existing paths once and preserves custom priorities, disabled skills and VRAM", async () => {
    const dir = makeTempDir("gleipnir-migrate-");
    const bridge = new NodeBridge(dir);
    bridge.getHomeDir = async () => "C:\\Users\\Test";
    const defaults = getDefaultSettings("C:\\Users\\Test\\AppData\\Roaming\\gleipnir");
    expect(defaults.skills.roots).toContain("C:\\Users\\Test\\.codex\\skills");
    expect(defaults.skills.roots).toContain("C:\\Users\\Test\\.claude\\skills");
    expect(defaults.skills.roots).toContain("C:\\Users\\Test\\.agents\\skills");
    try {
      const roots = ["c:/users/test/.CLAUDE/skills/", "D:\\custom"];
      fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({
        settingsVersion: 2, skills: { roots, disabled: { old: true } },
        model: { minVramMiB: 0, customVramReserveMib: 768 },
      }));
      const config = await loadSettings(bridge);
      expect(config.skills.roots).toEqual([
        "C:\\Users\\Test\\.codex\\skills", "C:\\Users\\Test\\.gemini\\antigravity\\skills", ...roots,
      ]);
      expect(config.skills.disabled.old).toBe(true);
      expect(config.model.minVramMiB).toBe(0);
      expect(config.model.customVramReserveMib).toBe(768);
      config.skills.roots = [];
      await saveSettings(bridge, config);
      expect((await loadSettings(bridge)).skills.roots).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("discovers new portable skills, skips native directories and prefers local copies", async () => {
    const dir = makeTempDir("gleipnir-import-");
    const bridge = new NodeBridge(dir);
    const roots = getSkillRootsForWorkspace(getDefaultSettings(dir, dir).skills.roots, dir);
    const shared = "---\nname: threejs-shaders\ndescription: Shader materials\n---\n";
    try {
      const before = await skillRootRevision(bridge, roots);
      writeSkill(dir, ".codex/skills/.system/installer", "# native");
      writeSkill(dir, ".claude/skills/builtin/helper", "# native");
      writeSkill(dir, ".gemini/antigravity/skills/native/test", "# native");
      writeSkill(dir, ".claude/skills/threejs-shaders", shared);
      writeSkill(dir, ".codex/skills/shaders", shared);
      writeSkill(dir, ".codex/skills/omx", "---\nname: omx\ndescription: Use OMX modes\n---\n");
      writeSkill(dir, ".agents/skills/threejs-shaders", shared);
      const preferred = writeSkill(dir, ".gleipnir/skills/override", shared);
      const revision = await skillRootRevision(bridge, roots);
      expect(revision).not.toBe(before);
      const skills = await loadSkills(bridge, roots);
      expect(skills.map((s) => s.name)).toEqual(["omx", "threejs-shaders"]);
      expect(skills[0]).toMatchObject({ enabled: false, hostSpecific: true });
      expect(skills[1]).toMatchObject({ enabled: true, path: preferred });
      expect(searchSkills(skills, "Three.js")[0].path).toBe(preferred);
      expect(searchSkills(skills, "tree js")[0].path).toBe(preferred);
      expect((await loadSkills(bridge, roots, { "THREEJS-SHADERS": true }))[1].enabled).toBe(false);
      fs.rmSync(path.dirname(preferred), { recursive: true });
      expect(await skillRootRevision(bridge, roots)).not.toBe(revision);
      expect((await loadSkills(bridge, roots))[1].path).toContain(".agents");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses frontmatter, falls back to dir name, dedupes with later roots winning, and disables deprecated", async () => {
    const rootA = makeTempDir("gleipnir-skills-a-");
    const rootB = makeTempDir("gleipnir-skills-b-");
    const bridge = new NodeBridge();

    try {
      writeSkill(
        rootA,
        "alpha",
        "---\nname: alpha\ndescription: Original alpha skill for testing\n---\n# Alpha",
      );
      writeSkill(
        rootA,
        "old-shim",
        "---\nname: old-shim\ndescription: Deprecated compatibility shim\n---\n# Old",
      );
      writeSkill(rootA, "no-frontmatter", "# Just markdown without frontmatter");
      writeSkill(
        rootB,
        "alpha-override",
        "---\nname: alpha\ndescription: Overridden alpha from workspace\n---\n# Alpha 2",
      );

      const skills = await loadSkills(bridge, [rootA, rootB]);
      expect(skills.map((s) => s.name)).toEqual(["alpha", "no-frontmatter", "old-shim"]);

      const alpha = skills.find((s) => s.name === "alpha")!;
      expect(alpha.description).toBe("Overridden alpha from workspace");
      expect(alpha.root).toBe(rootB);
      expect(alpha.enabled).toBe(true);

      const oldShim = skills.find((s) => s.name === "old-shim")!;
      expect(oldShim.deprecated).toBe(true);
      expect(oldShim.enabled).toBe(false);

      // Explicit override can re-enable deprecated skill
      const withOverride = await loadSkills(bridge, [rootA, rootB], {}, { "old-shim": true });
      expect(withOverride.find((s) => s.name === "old-shim")!.enabled).toBe(true);

      // Search matches enabled skills by keyword
      const hits = searchSkills(skills, "workspace alpha");
      expect(hits.length).toBe(1);
      expect(hits[0].name).toBe("alpha");
    } finally {
      fs.rmSync(rootA, { recursive: true, force: true });
      fs.rmSync(rootB, { recursive: true, force: true });
    }
  });

  it("sends only relevant enabled skills for a specific task in smart mode", () => {
    const entries = ["threejs-geometry", "blender", "threejs-disabled"].map(name => ({
      name, description: name, path: name, root: ".", deprecated: false, enabled: !name.endsWith("disabled"),
    }));
    expect(taskSkills(entries, "Three.js", 32768, true).included.map(s => s.name)).toEqual(["threejs-geometry"]);
    expect(taskSkills(entries, "Three.js", 32768, false).included).toHaveLength(2);
  });

  it("enforces token budget and appends overflow notice", () => {
    const many = Array.from({ length: 120 }, (_, i) => ({
      name: `skill-${String(i).padStart(3, "0")}`,
      description: "Detailed description ".repeat(12),
      path: `C:\\skills\\skill-${i}\\SKILL.md`,
      root: "C:\\skills",
      deprecated: false,
      enabled: true,
    }));

    const formatted = formatSkillsForPrompt(many, 500);
    expect(formatted.estimatedTokens).toBeLessThanOrEqual(520);
    expect(formatted.omittedCount).toBeGreaterThan(0);
    expect(formatted.text).toContain("more skills — use `skill_search`");
    many.push({ ...many[0], name: "threejs-geometry" });
    expect(formatSkillsForPrompt(many, 20000, "Three.js").text)
      .toBe(formatSkillsForPrompt(many, 20000).text);
    const matched = formatSkillsForPrompt(many, 500, "Создай сцену Three.js");
    expect(matched.text.startsWith("- threejs-geometry ")).toBe(true);
    expect(matched.estimatedTokens).toBeLessThanOrEqual(520);
    expect(matched.included).toHaveLength(matched.includedCount);
    expect(matched.included[0].name).toBe("threejs-geometry");
  });
});
