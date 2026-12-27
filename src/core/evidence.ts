import type { AgentEvent } from "./events";
import type { VerificationState } from "./verification";

import { category, testResult, type Kind } from "./checks";
import { pathKey } from "./platform";
import { normalizedPath, resolveWorkspacePath } from "./tools/types";
import type { Change } from "./checkpoints";

export type Outcome = {
  scope: string;
  command: string;
  kind: Kind;
  state: "ok" | "failed" | "pending" | "unknown";
  revision: number;
  code?: number;
  counts?: number[];
};
type Job = { scope: string; command: string; task?: string; original?: string; revision: number };

const claims: [Kind, RegExp][] = [
  [
    "test",
    /(?:\btests?\s+(?:(?:all|have|are|were|have been)\s+)*(?:passed|passing|green|successful)|\b[1-9]\d*\s+(?:tests? )?passed\b|тест[а-яё]*\s+(?:(?:все|были)\s+)?(?:успеш|пройд|прош|зел[её]н)|(?:прошл[ои]|пройдены|прошло успешно)\s+(?:все\s+)?(?:[1-9]\d*\s+)?тест)/i,
  ],
  [
    "build",
    /\bbuild (?:is |has )?(?:succeeded|passed|successful|green|complete)|built successfully|сборка завершена успешно|сборка (?:прошла|успеш|готов|завершилась успешно)|(?:msi|проект) (?:успешно )?собран|собрал[аи]? (?:msi|проект)/i,
  ],
  ["lint", /\blint(?:ing)? (?:passed|clean)|линт(?:ер)? (?:пройден|прош|успеш)/i],
  ["types", /type-?check (?:passed|clean)|проверка типов (?:прош|успеш)/i],
  [
    "push",
    /\b(?:i |changes |successfully )pushed\b|\bpush (?:successful|complete)|запушил|(?:изменения|коммиты) (?:успешно )?отправлены|пуш выполнен/i,
  ],
  ["commit", /\bi committed\b|\bcommit (?:created|successful)|закоммитил|коммит (?:создан|сделан)/i],
];

export class Evidence {
  private files = new Map<string, number>();
  private versions = new Map<string, string>();
  private lastChange = new Map<string, number>();
  private baseline = 0;
  private serial = 0;
  constructor(private root = "") {}
  private relative(path: string) {
    if (!this.root) return pathKey(normalizedPath(path));
    const root = pathKey(normalizedPath(this.root)).replace(/\/+$/, "");
    const file = pathKey(normalizedPath(resolveWorkspacePath(this.root, path)));
    if (file === root || file === root + "/") return "";
    return file.startsWith(root + "/") && !file.split("/").includes("..")
      ? file.slice(root.length + 1)
      : undefined;
  }
  private touch(file: string) {
    this.revision++;
    this.lastChange.set(file, this.revision);
    this.files.set(file, this.revision);
    this.verification = undefined;
  }
  // The checkpoint also observes shell writes, reversions and external edits.
  sync(changes: Change[], links?: Map<string, Set<string>>) {
    const next = new Map<string, string>();
    for (const change of changes) {
      const file = this.relative(change.path);
      if (change.status !== "ready") {
        this.invalidate();
        continue;
      }
      if (!file) continue;
      const version = change.type + ":" + (change.expected ?? "deleted");
      next.set(file, version);
      if (this.versions.get(file) !== version && (this.files.get(file) ?? 0) <= this.baseline) this.touch(file);
    }
    for (const file of this.files.keys())
      if (!next.has(file)) {
        this.touch(file);
        this.files.delete(file);
      }
    // Invalidate consumer checks without reporting consumers as edited.
    for (const [source, targets] of links ?? []) {
      const file = this.relative(source);
      const revision = file && this.lastChange.get(file);
      if (!revision || revision <= this.baseline) continue;
      for (const target of targets) {
        const path = this.relative(target);
        if (path) this.lastChange.set(path, Math.max(revision, this.lastChange.get(path) ?? 0));
      }
    }
    this.versions = next;
    this.baseline = this.revision;
  }
  private invalidated = -1;
  invalidate() {
    this.invalidated = ++this.revision;
    this.verification = "snapshotError";
  }
  private current(o: Outcome) {
    if (o.revision < this.invalidated) return false;
    if (o.scope === "..") return false;
    if (!o.scope) return o.revision === this.revision;
    for (const [path, rev] of this.lastChange) {
      if (rev <= o.revision) continue;
      if (
        path.startsWith(o.scope + "/") ||
        !path.includes("/") ||
        o.scope.startsWith(path.slice(0, path.lastIndexOf("/")) + "/")
      )
        return false;
    }
    return true;
  }
  snapshot() {
    const latest = new Map<string, Outcome>();
    for (const item of this.outcomes.values()) {
      const id = JSON.stringify([item.scope, item.command.trim()]);
      latest.delete(id);
      latest.set(id, item);
    }
    return {
      revision: this.revision,
      files: [...this.files].map(([path, revision]) => ({ path, revision })),
      checks: [...latest.values()].map((o) => ({ ...o, current: this.current(o) })),
    };
  }
  private calls = new Map<string, Job>();
  private background = new Map<string, Job>();
  private outcomes = new Map<string, Outcome>();
  private revision = 0;
  private history: string[] = [];
  verification?: VerificationState;
  denied = false;
  errors = 0;
  backgroundKind(id: string): Kind | undefined {
    const bg = this.background.get(id);
    return bg ? category(bg.command) : undefined;
  }
  observe(e: AgentEvent) {
    if (e.type === "subagent-event") {
      // Live self-subagents edit the parent workspace directly; worktree/research workers never emit file-written.
      if (e.event.type === "file-written") this.observe(e.event);
      return;
    }
    if (e.type === "file-written") {
      const file = this.relative(e.path);
      if (file) this.touch(file);
      this.history.push("saved " + e.path.slice(-150));
    }
    if (e.type === "verification") {
      if (e.state === "snapshotError" || e.state === "stale") this.invalidate();
      this.verification = e.state;
      if (e.state === "denied") this.denied = true;
    }
    if (e.type === "tool-start" && ["run_command", "manage_task"].includes(e.name)) {
      try {
        const a = JSON.parse(e.argumentsRaw);
        if (e.name === "run_command" && typeof a.CommandLine === "string") {
          this.calls.set(e.callId, {
            command: a.CommandLine,
            revision: this.revision,
            scope: typeof a.Cwd === "string" && a.Cwd.trim() ? (this.relative(a.Cwd) ?? "..") : "",
          });
        } else if (a.Action === "status" && this.background.has(a.TaskId)) {
          this.calls.set(e.callId, { ...this.background.get(a.TaskId)!, task: a.TaskId });
        }
      } catch {
        /* malformed calls have no authority */
      }
    }
    if (e.type !== "tool-result") return;
    if (e.name === "manage_task" && !e.isError) {
      const id = /^Killed task ([^\n]+)\.$/.exec(e.output)?.[1];
      const killed = id && this.background.get(id);
      if (killed && id) {
        this.background.delete(id);
        if (killed.original) this.outcomes.delete(killed.original);
      }
    }
    if (e.isError) {
      this.errors++;
    }
    this.history.push(e.name + (e.isError ? " failed" : " returned"));
    const job = this.calls.get(e.callId);
    this.calls.delete(e.callId);
    if (!job) return;
    const { command, revision, task } = job;
    const kind = category(command);
    const running = /^TaskId: ([^\n]+)\nStatus: running/.exec(e.output);
    if (running && !task && !e.isError) {
      const original = String(++this.serial);
      this.background.set(running[1], { ...job, original });
      this.outcomes.set(original, { command, kind, scope: job.scope, state: "pending", revision });
      return;
    }
    const status = /^TaskId: ([^\n]+)\nRunning: false\nExit code: (null|-?\d+)\n/.exec(e.output);
    const rawCode = task
      ? status?.[1] === task
        ? status[2]
        : undefined
      : /^Exit code: (null|-?\d+)(?:\n|$)/.exec(e.output)?.[1];
    if (task && rawCode === undefined) return;
    if (task) this.background.delete(task);
    if (job.original) this.outcomes.delete(job.original);
    const code = rawCode === "null" ? undefined : rawCode;
    const result = kind === "test" ? testResult(e.output) : undefined;
    this.outcomes.set(String(++this.serial), {
      command,
      kind,
      scope: job.scope,
      counts: e.verificationResult?.counts ?? result?.counts,
      revision,
      code: code === undefined ? undefined : Number(code),
      state:
        e.verificationResult?.state ??
        (e.isError
          ? "failed"
          : code === undefined
            ? "unknown"
            : code !== "0"
              ? "failed"
              : result?.state === "empty"
                ? "unknown"
                : (result?.state ?? "ok")),
    });
  }

  shellFinished(job: import("./shellInbox").ShellJob) {
    const bg = this.background.get(job.id);
    if (!bg) return;
    const callId = "shell:" + job.id;
    if (job.state === "unknown" || job.exit == null) {
      this.background.delete(job.id);
      if (bg.original) this.outcomes.delete(bg.original);
      this.outcomes.set(callId, {
        command: bg.command,
        scope: bg.scope,
        kind: category(bg.command),
        revision: bg.revision,
        code: undefined,
        state: "unknown",
      });
      return;
    }
    this.observe({
      type: "tool-start",
      callId,
      name: "manage_task",
      argumentsRaw: JSON.stringify({ Action: "status", TaskId: job.id }),
    });
    this.observe({
      type: "tool-result",
      callId,
      name: "manage_task",
      isError: job.exit !== 0,
      output:
        "TaskId: " + job.id + "\nRunning: false\nExit code: " + job.exit + "\nOutput:\n" + (job.tail ?? ""),
    });
  }

  report() {
    return {
      recent: this.history.slice(-18),
      verification: this.verification ?? "not run",
      commands: [...this.outcomes.values()].slice(-14).map((o) => ({
        kind: o.kind,
        state: o.state,
        code: o.code,
        counts: o.counts,
        current: this.current(o),
      })),
    };
  }

  unsupported(text: string) {
    const kinds = new Set<string>();
    const checks = this.snapshot().checks;
    const latest = checks.filter((o) => o.current);
    // A passing current check of the same kind and scope supersedes an older command string (e.g. npm test -> npm run test).
    const activeChecks = checks.filter(
      (o) => o.current || !latest.some((n) => n.kind === o.kind && n.scope === o.scope && n.state === "ok"),
    );

    const plain = text
      .replace(/```[\s\S]*?(?:```|$)/g, "")
      .replace(/[*_`]/g, "")
      .replace(/(?:не\s+|не удалось\s+)(?:запушил|закоммитил|собрал|прошли|пройдены)/gi, "")
      .replace(/(?:not|never|didn't|did not|failed to)\s+(?:pass|passed|build|built|push|pushed|commit|committed)\b/gi, "")
      .replace(/\b\d+\s+(?:tests?\s+)?passed\s*[,;]\s*[1-9]\d*\s+failed\b/gi, "")
      .replace(/(?:^|[.!?\n])[^.!?\n]*\?/g, "");
    for (const [kind, pattern] of claims) {
      if (!pattern.test(plain)) continue;
      if (
        !latest.some((o) => o.kind === kind) ||
        activeChecks.some((o) => o.kind === kind && (!o.current || o.state !== "ok")) ||
        [...this.background.values()].some((job) => category(job.command) === kind)
      )
        kinds.add(kind);
    }
    for (const match of plain.matchAll(
      /\b([1-9]\d*)\s+(?:тест[а-яё]*\s+(?:прош|пройд)|(?:tests?\s+)?passed\b)|(?:прошл[ио]|пройдены)\s+(?:все\s+)?([1-9]\d*)\s+тест/gi,
    )) {
      if (
        !latest.some(
          (o) => o.kind === "test" && o.state === "ok" && o.counts?.includes(Number(match[1] ?? match[2])),
        )
      )
        kinds.add("count");
    }
    if (
      /(?:all checks passed|все проверки (?:прошли|пройдены|успешны))/i.test(plain) &&
      (this.verification !== "passed" ||
        !latest.length ||
        latest.some((c) => c.kind !== "other" && c.state !== "ok"))
    )
      kinds.add("checks");
    for (const match of plain.matchAll(/(?:exit code|код выхода)\s*[:=]?\s*(-?\d+)/gi)) {
      if (!latest.some((o) => o.code === Number(match[1]))) kinds.add("exit");
    }
    return [...kinds];
  }
}
