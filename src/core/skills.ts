import { pathKey } from "./platform";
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
  hostSpecific?: boolean;
  enabled: boolean;
}

const guides = {
  coding: ["Implement or refactor code, реализация и рефакторинг API",
    "Find the symbol and read its implementation, callers and nearby tests. Identify the contract and edge cases. Check the manifest before importing a library. Change the smallest coherent unit, update affected callers, then run its focused test and type check."],
  debugging: ["Debug errors, trace exceptions, исправить ошибку",
    "Capture the exact failure and smallest reproducer without private data. Trace inputs backwards from the first failing frame. Test one hypothesis at a time. Add a regression case that distinguishes the failing behavior from the fix, then repeat the original check."],
  tests: ["Write regression tests, тесты и проверки",
    "Identify the runner in the manifest and read a neighboring test. Cover normal behavior, boundary values and one error. Isolate network, clock and disk. Check observable output and side effects. Report the command, result and skipped cases."],
  git: ["Git status, diff, commit, коммит и проверка изменений",
    "Inspect status, staged and unstaged diffs separately. Preserve unrelated work. Stage only requested paths, inspect the staged diff and run git diff --cached --check. Obtain authorization for publishing or history changes. Report the resulting revision."],
  linux: ["Linux Bash, Debian, Arch, Mint, терминал Linux",
    "Inspect the distribution and shell before choosing commands. Check availability with command -v and quote paths. Respect case-sensitive names. Inspect exit codes and permissions. Prefer project-local tools. Ask before privileged or system-wide changes."],
  windows: ["Windows PowerShell, пути и команды Windows",
    "Check PSVersionTable and command availability. Use Get-ChildItem and Get-Content with -LiteralPath. Quote paths, check LASTEXITCODE for native programs and avoid && on PowerShell 5.1. Keep file operations in one shell and verify encoding."],
};

// Seed only the configured application directory. Existing files and trust decisions belong to the user.
export async function ensureBundledSkills(bridge: HostBridge, roots: string[]) {
  const home = await bridge.getAppDataDir();
  if (!home) return;
  const sep = home.includes("\\") ? "\\" : "/";
  const base = home.replace(/[\\/]+$/, "") + sep + "skills";
  const key = (p:string) => pathKey(p.replace(/\\/g, "/").replace(/\/+$/, ""));
  if (!roots.some(root => key(root) === key(base))) return;
  for (const [topic, [description, body]] of Object.entries(guides)) {
    const name = "gleipnir-" + topic;
    const path = [base, name, "SKILL.md"].join(sep);
    try {
      if ((await bridge.fsStat(path)).exists) continue;
      if (bridge.insideWorkspace && !await bridge.insideWorkspace(home, path)) continue;
      await bridge.fsWriteText(path, ["---", "name: " + name, "description: " + JSON.stringify(description),
        "---", "", body, ""].join("\n"), false, false);
    } catch { /* Read-only profiles still support installed skills. */ }
  }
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
  return /\/(?:\.system|\.?built-?ins?)(?:\/|$)/.test(norm) ||
    /\/(?:\.codex|\.claude)\/plugins\/cache(?:\/|$)/.test(norm) ||
    /\/(?:\.codex|\.claude|antigravity)\/skills\/(?:system|native)(?:\/|$)/.test(norm);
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
    roots.push(wsSkills);
  }
  const normalized = new Map<string, string>();
  for (const root of roots) {
    const key = pathKey(root.replace(/\\/g, "/").replace(/\/+$/, ""));
    normalized.delete(key);
    normalized.set(key, root);
  }
  return [...normalized.values()];
}

// New installs usually add a folder or a SKILL.md inside an existing folder.
// Compare directory entries before paying for a full recursive scan and YAML parse.
export async function skillRootRevision(bridge: HostBridge, roots: string[]): Promise<string> {
  const revisions = await Promise.all(roots.map(async (root) => {
    if (!root || isExcludedBuiltinPath(root)) return [];
    try {
      const entries = await bridge.fsListDir(root);
      return entries.filter((e) => !isExcludedBuiltinPath(e.path)).map((e) => [e.name, e.modified_ms, e.size]);
    } catch {
      return [];
    }
  }));
  return JSON.stringify([roots, revisions]);
}

export async function loadSkills(
  bridge: HostBridge,
  roots: string[],
  disabledMap: Record<string, boolean> = {},
  enabledOverrides: Record<string, boolean> = {},
  maxDepth = 5,
): Promise<SkillEntry[]> {
  const byName = new Map<string, SkillEntry>();
  const disabled = new Set(Object.keys(disabledMap).filter((k) => disabledMap[k]).map((k) => k.toLowerCase()));
  const overrides = new Set(Object.keys(enabledOverrides).filter((k) => enabledOverrides[k]).map((k) => k.toLowerCase()));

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
        const key = name.toLowerCase();
        // Imported workflow skills can depend on commands only provided by their host.
        const hostSpecific = /\b(?:OMX|OMC|CLAUDE_PLUGIN_ROOT|CODEX_HOME)\b|oh-my-(?:codex|claudecode)/i
          .test(description);
        const enabled = !disabled.has(key) && (overrides.has(key) || (!deprecated && !hostSpecific));
        const previous = byName.get(key);
        if (previous?.enabled && !enabled) continue;

        byName.set(key, {
          hostSpecific,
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

export function skillBudget(maxContext: number, smart: boolean) {
  return smart ? Math.min(1500, Math.max(256, Math.floor(maxContext * 0.05))) : 6000;
}

export function formatSkillsForPrompt(
  skills: SkillEntry[],
  maxTokens = 6000,
  query = "",
) {
  const enabled = skills.filter((s) => s.enabled);
  // Prefer matching skills when the full catalog exceeds the prompt budget.
  const words = new Set(normalizeSkillQuery(query).split(/[^\p{L}\p{N}_-]+/u));
  const exact = enabled.filter((s) => words.has(normalizeSkillQuery(s.name)));
  const related = enabled.filter((s) => words.has(s.name.toLowerCase().split(/[-_]/)[0]));
  const ordered = [...new Set([...exact, ...related, ...enabled])];
  const lines: string[] = [];
  let usedTokens = 0;
  const includedSkills: SkillEntry[] = [];
  let includedCount = 0;

  for (const skill of ordered) {
    const desc =
      skill.description.length > 160
        ? `${skill.description.slice(0, 157)}...`
        : skill.description;
    const line = `- ${skill.name} (${skill.path}): ${desc}`;
    const lineTokens = estimateTokens(line + "\n");
    // Reserve ~25 tokens for potential overflow footer
    if (usedTokens + lineTokens > maxTokens - 25) {
      continue;
    }
    includedSkills.push(skill);
    lines.push(line);
    usedTokens += lineTokens;
    includedCount++;
  }

  // Keep the system prefix stable across tasks whenever the whole catalog fits.
  if (includedCount === enabled.length && ordered.some((s, i) => enabled[i] !== s)) {
    const bySkill = new Map(ordered.map((s, i) => [s, lines[i]]));
    lines.splice(0, lines.length, ...enabled.map(s => bySkill.get(s)!));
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
    included: (omittedCount ? includedSkills : enabled).map((s, i) => ({
      name: s.name, tokens: estimateTokens(lines[i]),
    })),
  };
}

export function normalizeSkillQuery(query: string): string {
  return query.trim().toLowerCase().replace(/\b(?:three|tree)[ .-]*js\b/g, "threejs");
}

export function searchSkills(
  skills: SkillEntry[],
  query: string,
  limit = 10,
  includeDisabled = false,
): SkillEntry[] {
  const q = normalizeSkillQuery(query);
  const pool = includeDisabled ? skills : skills.filter((s) => s.enabled);
  if (!q) return pool.slice(0, limit);

  const tokens = q.split(/[\s,._/-]+/).filter((t) => t.length >= 2);
  const scored: Array<{ skill: SkillEntry; score: number }> = [];

  for (const skill of pool) {
    const nameL = skill.name.toLowerCase();
    const descL = normalizeSkillQuery(skill.description);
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

export function taskSkills(skills: SkillEntry[], task: string, maxContext: number, smart: boolean) {
  const budget = skillBudget(maxContext, smart);
  if (!smart || !task.trim()) return formatSkillsForPrompt(skills, budget, task);
  const query = task.slice(0,2000).replace(/(?:^|\s)(?:the|and|this|that|with|для|как|или|это|мне|при)(?=\s|$)/gi, " ");
  const matches = searchSkills(skills,query,8);
  const selected = formatSkillsForPrompt(matches,budget,query);
  return { ...selected, omittedCount: skills.filter(s=>s.enabled).length - selected.included.length };
}

export function createSkillSearchTool(getSkills: () => SkillEntry[], find = searchSkills): AgentTool {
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
      const matches = find(getSkills(), query, 10);
      if (matches.length === 0) {
        return `No skills matched '${query}'.`;
      }
      return matches
        .map((s) => `- ${s.name} (${s.path}): ${s.description.slice(0, 220)}`)
        .join("\n");
    },
  };
}
