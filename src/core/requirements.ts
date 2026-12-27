import type { Evidence } from "./evidence";
import type { Kind } from "./checks";
import type { StepItem } from "./tools/types";
import { workspaceFileKey } from "./platform";

export type RequirementState = "unchecked" | "changed" | "verified" | "failed" | "pending" | "stale";
export type Requirement = {
  title: string;
  state: RequirementState;
  files: string[];
  checks: { kind: Kind; scope: string; revision: number; state: string; count?: number }[];
  optional?: boolean;
};
export type Checklist = {
  rows: Requirement[];
  revision: number;
  repairs: number;
  review?: "requested" | "gap" | "clear" | "unavailable";
  limited: boolean;
};

const action =
  /(?:исправ|обнови|смени|поменя|измени|добав|удали|сдела|реализ|созда|внедри|проверь|напиши|перенеси|собер|собра|запусти|тестир|прогони|коммит|запуш|отремонт|почини|отлад|перепиши|оптимиз|рефактор|мигрир|разработ|\b(?:fix|debug|create|change|refactor|update|edit|implement|replace|add|remove|run|test|build|write|migrate|commit|push|verify|deploy|optimize)\b)/i;
const constraint = /(?:^|\s)(?:не\s|без\s|нельзя|do not\b|don't\b|never\b|without\b|must not\b)/i;
const mutation =
  /(?:исправ|обнов|смени|поменя|измени|добав|удали|сдела|реализ|созда|внедри|напиши|перепиши|почини|перенеси|рефактор|\b(?:fix|create|change|refactor|update|edit|implement|replace|add|remove|write|migrate)\b)/i;

export function requirements(task: string) {
  // Approved plans append Markdown below the original request; parse only the user's requirements.
  const source = task.split(/\r?\n\[Approved plan\]\r?\n/i)[0] ?? task;
  const input = source.trim();
  if (
    !input ||
    !action.test(input) ||
    /^(?:как |зачем |почему |что такое |объясни|how (?:do|can|to)|why |what is|explain )/i.test(input)
  )
    return [];
  return input
    .slice(0, 16000)
    .replace(/^\s*\[Approved plan\]\s*$/gm, "")
    .split(
      /(?:\r?\n|[;!?]\s*|\.\s+(?!\d)|(?:,\s*|\s+(?:и|and)\s+)(?=(?:не |без |исправ|обнови|измени|добав|удали|созда|напиши|реализ|проверь|собер|запусти|прогони|запуш|коммит|fix |edit |add |change |run |build\b|test\b|update |push\b|commit\b|do not |without )))/i,
    )
    .map((line) => line.trim().replace(/^(?:[-*] (?:\[[ x]\] )?|\d+[.)]\s+)/i, ""))
    .filter((line) => line.length > 1)
    .slice(0, 25);
}

function expected(title: string): Kind[] {
  const kinds: Kind[] = [];
  if (/тест|pytest|vitest|jest|unittest|node --test|\btests?\b/i.test(title)) kinds.push("test");
  if (/сборк|собер|собра|\bbuild\b/i.test(title)) kinds.push("build");
  if (/линт|lint|eslint|ruff/i.test(title)) kinds.push("lint");
  if (/проверк[а-яё]* типов|проверь типы|type-?check|\btsc\b|cargo check/i.test(title)) kinds.push("types");
  if (/коммит|\bcommit\b/i.test(title)) kinds.push("commit");
  if (/пуш|\bpush\b/i.test(title)) kinds.push("push");
  return kinds;
}

const fileExt = /^(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|cs|cpp|cc|c|h|hpp|json|toml|yaml|yml|md|txt|css|scss|html|sql|sh|ps1|cmd|bat|xml|vue|svelte|rb|php|swift|zig|lock|cfg|ini|env)$/i;

// Step paths are suggestions only. They cannot create files or fabricate a check.
export class Requirements {
  readonly titles: string[];
  readonly limited: boolean;
  private hints = new Map<number, string[]>();
  constructor(
    task: string,
    private root: string,
  ) {
    const rows = requirements(task);
    this.limited = rows.length > 24 || task.length > 16000 || rows.some((t) => t.length > 320);
    this.titles = rows.slice(0, 24).map((t) => t.slice(0, 320));
  }
  bind(steps: StepItem[]) {
    this.hints.clear();
    for (const step of steps) {
      if (!Number.isInteger(step?.requirement) || !Array.isArray(step.paths)) continue;
      const req = step.requirement!;
      const prev = this.hints.get(req) ?? [];
      const next = step.paths.filter((p): p is string => typeof p === "string");
      this.hints.set(req, [...new Set([...prev, ...next])].slice(0, 12));
    }
  }
  report(evidence: Evidence, repairs: number, review?: Checklist["review"]): Checklist {
    const { files, checks, revision } = evidence.snapshot();
    const key = (p: string) => workspaceFileKey(this.root, p.replace(/^\.\//, ""));
    const rows = this.titles.map((title, i): Requirement => {
      const required = expected(title);
      const blocked = constraint.test(title);
      const edit = mutation.test(title);
      const names = Array.from(title.matchAll(/(?:[\p{L}\p{N}_@./\\-]+)\.([a-z][a-z\d]{0,8})\b/giu))
        .filter((m) => m[0].includes("/") || m[0].includes("\\") || fileExt.test(m[1]))
        .map((m) => key(m[0]));
      const hints = (this.hints.get(i + 1) ?? []).map(key);
      const selected = files.filter((f) =>
        names.length
          ? names.some((n) => n === f.path || f.path.endsWith("/" + n))
          : hints.includes(f.path) || (edit && this.titles.length === 1),
      );
      const paths = selected.map((f) => f.path);
      const location = /(?:\bin\b|в)\s+(?:каталоге\s+|папке\s+)?[`'"]?([\w.-]+(?:\/[\w.-]+)*)[`'"]?\s*$/i.exec(
        title,
      )?.[1];
      const scope = location ? key(location) : "";
      const relevant = checks.filter(
        (c) =>
          c.scope !== ".." &&
          (!scope || c.scope === scope || (c.scope === "" && scope.includes("/"))) &&
          (required.length
            ? required.includes(c.kind)
            : edit && ["test", "build", "types", "lint"].includes(c.kind)) &&
          (!c.scope ||
            paths.some((p) => p.startsWith(c.scope + "/")) ||
            (!paths.length &&
              (!names.length
                ? !files.length || files.some((f) => f.path.startsWith(c.scope + "/"))
                : names.some((n) => n.startsWith(c.scope + "/"))))),
      );
      const active = relevant.filter(
        (c) =>
          c.current ||
          !relevant.some((n) => n.current && n.state === "ok" && n.kind === c.kind && n.scope === c.scope),
      );
      const current = active.filter((c) => c.current);
      const failed = current.some((c) => c.state === "failed");
      const pending = current.some((c) => c.state === "pending");
      const missing = names.some((n) => paths.filter((p) => n === p || p.endsWith("/" + n)).length !== 1);
      const verified =
        required.length > 0 &&
        required.every((k) => current.some((c) => c.kind === k && c.state === "ok")) &&
        active.every((c) => c.current && c.state === "ok") &&
        (!edit || (paths.length > 0 && !missing));
      let state: RequirementState = "unchecked";
      if (!blocked) {
        if (failed) state = "failed";
        else if (pending) state = "pending";
        else if (active.some((c) => !c.current)) state = "stale";
        else if (verified) state = "verified";
        else if (paths.length) state = "changed";
      }
      return {
        title,
        state,
        files: paths.slice(0, 12),
        optional: blocked || (!required.length && edit && paths.length > 0 && !missing),
        checks: blocked
          ? []
          : active.slice(-8).map((c) => ({
              kind: c.kind,
              scope: c.scope,
              revision: c.revision,
              state: c.current ? c.state : "stale",
              count: c.counts?.length === 1 ? c.counts[0] : undefined,
            })),
      };
    });
    return { rows, revision, repairs, review, limited: this.limited };
  }
}
