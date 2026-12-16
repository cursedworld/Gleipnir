import YAML from "yaml";
import type { HostBridge } from "./bridge";
import { estimateTokens } from "./llm";
import type { AgentTool } from "./tools/types";

export interface SkillEntry {
  name: string;
  description: string;
  path: string;
  root: string;
  deprecated: boolean;
  enabled: boolean;
}

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "target",
  "dist",
  "__pycache__",
  ".venv",
  "venv",
]);

function isExcludedBuiltinPath(p: string): boolean {
  const norm = p.replace(/\\/g, "/").toLowerCase();
  return norm.includes("/antigravity/builtin/");
}

function parentDirName(filePath: string): string {
  const parts = filePath.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts.length >= 2 ? parts[parts.length - 2] : "unnamed-skill";
}

export function parseSkillFrontmatter(content: string, fallbackName: string): {
  name: string;
  description: string;
} {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) {
    return { name: fallbackName, description: "" };
  }
  try {
    const parsed = YAML.parse(match[1]) as Record<string, unknown> | null;
    const rawName = typeof parsed?.name === "string" ? parsed.name.trim() : "";
    const rawDesc = typeof parsed?.description === "string" ? parsed.description.trim() : "";
    return {
      name: rawName || fallbackName,
      description: rawDesc.replace(/\s+/g, " "),
    };
  } catch {
    return { name: fallbackName, description: "" };
  }
}

async function scanRootRecursive(
  bridge: HostBridge,
  dir: string,
  depth: number,
  maxDepth: number,
  outFiles: string[],
): Promise<void> {
  if (depth > maxDepth || isExcludedBuiltinPath(dir)) return;
  let entries;
  try {
    entries = await bridge.fsListDir(dir);
  } catch {
    return;
  }

  for (const entry of entries) {
    if (isExcludedBuiltinPath(entry.path)) continue;
    if (entry.is_dir) {
      if (SKIP_DIRS.has(entry.name)) continue;
      await scanRootRecursive(bridge, entry.path, depth + 1, maxDepth, outFiles);
    } else if (entry.name.toLowerCase() === "skill.md") {
      outFiles.push(entry.path);
    }
  }
}

export function getSkillRootsForWorkspace(
  configuredRoots: string[],
  workspacePath?: string,
): string[] {
  const roots = [...configuredRoots];
  if (workspacePath && workspacePath.trim()) {
    const sep = workspacePath.includes("\\") ? "\\" : "/";
    const wsSkills = `${workspacePath.replace(/[\\/]+$/, "")}${sep}.gleipnir${sep}skills`;
    if (!roots.some((r) => r.toLowerCase() === wsSkills.toLowerCase())) {
      roots.push(wsSkills);
    }
  }
  return roots;
}

export async function loadSkills(
  bridge: HostBridge,
  roots: string[],
  disabledMap: Record<string, boolean> = {},
  enabledOverrides: Record<string, boolean> = {},
  maxDepth = 5,
): Promise<SkillEntry[]> {
  const byName = new Map<string, SkillEntry>();

  for (const root of roots) {
    if (!root || isExcludedBuiltinPath(root)) continue;
    const stat = await bridge.fsStat(root).catch(() => ({ exists: false, is_dir: false }));
    if (!stat.exists || !stat.is_dir) continue;

    const files: string[] = [];
    await scanRootRecursive(bridge, root, 0, maxDepth, files);

    for (const filePath of files) {
      try {
        const { content } = await bridge.fsReadText(filePath, 1, 60);
        const { name, description } = parseSkillFrontmatter(content, parentDirName(filePath));
        const deprecated = /deprecated/i.test(description);
        let enabled = !deprecated;
        if (enabledOverrides[name] === true) enabled = true;
        else if (disabledMap[name] === true) enabled = false;

        byName.set(name.toLowerCase(), {
          name,
          description,
          path: filePath,
          root,
          deprecated,
          enabled,
        });
      } catch {
        // Ignore unreadable SKILL.md
      }
    }
  }

  return Array.from(byName.values()).sort((a, b) =>
    a.name.toLowerCase().localeCompare(b.name.toLowerCase()),
  );
}

export function formatSkillsForPrompt(
  skills: SkillEntry[],
  maxTokens = 6000,
): { text: string; includedCount: number; omittedCount: number; estimatedTokens: number } {
  const enabled = skills.filter((s) => s.enabled);
  const lines: string[] = [];
  let usedTokens = 0;
  let includedCount = 0;

  for (const skill of enabled) {
    const desc =
      skill.description.length > 160
        ? `${skill.description.slice(0, 157)}...`
        : skill.description;
    const line = `- ${skill.name} (${skill.path}): ${desc}`;
    const lineTokens = estimateTokens(line + "\n");
    // Reserve ~25 tokens for potential overflow footer
    if (usedTokens + lineTokens > maxTokens - 25) {
      break;
    }
    lines.push(line);
    usedTokens += lineTokens;
    includedCount++;
  }

  const omittedCount = enabled.length - includedCount;
  if (omittedCount > 0) {
    lines.push(`(${omittedCount} more skills — use \`skill_search\` to discover them)`);
  }

  const text = lines.join("\n");
  return {
    text,
    includedCount,
    omittedCount,
    estimatedTokens: estimateTokens(text),
  };
}

export function searchSkills(
  skills: SkillEntry[],
  query: string,
  limit = 10,
  includeDisabled = false,
): SkillEntry[] {
  const q = query.trim().toLowerCase();
  const pool = includeDisabled ? skills : skills.filter((s) => s.enabled);
  if (!q) return pool.slice(0, limit);

  const tokens = q.split(/[\s,._/-]+/).filter((t) => t.length >= 2);
  const scored: Array<{ skill: SkillEntry; score: number }> = [];

  for (const skill of pool) {
    const nameL = skill.name.toLowerCase();
    const descL = skill.description.toLowerCase();
    let score = 0;

    if (nameL === q) score += 20;
    else if (nameL.includes(q)) score += 10;
    if (descL.includes(q)) score += 5;

    for (const tok of tokens) {
      if (nameL.includes(tok)) score += 4;
      if (descL.includes(tok)) score += 1.5;
    }

    if (score > 0) {
      scored.push({ skill, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name));
  return scored.slice(0, limit).map((s) => s.skill);
}

export function createSkillSearchTool(getSkills: () => SkillEntry[]): AgentTool {
  return {
    name: "skill_search",
    description: "Search installed skills by keyword and return matching SKILL.md paths.",
    readOnly: true,
    planAllowed: true,
    parameters: {
      type: "object",
      properties: {
        Query: { type: "string", description: "Keywords describing the task or domain" },
      },
      required: ["Query"],
    },
    async execute(args) {
      const query = String(args.Query ?? "");
      const matches = searchSkills(getSkills(), query, 10);
      if (matches.length === 0) {
        return `No skills matched '${query}'.`;
      }
      return matches
        .map((s) => `- ${s.name} (${s.path}): ${s.description.slice(0, 220)}`)
        .join("\n");
    },
  };
}
