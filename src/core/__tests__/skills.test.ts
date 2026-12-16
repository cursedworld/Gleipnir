import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NodeBridge } from "../../../scripts/nodeBridge";
import {
  formatSkillsForPrompt,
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
  });
});
