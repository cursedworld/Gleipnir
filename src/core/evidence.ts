import type { AgentEvent } from "./events";
import type { VerificationState } from "./verification";

type Kind = "test" | "build" | "push" | "commit" | "lint" | "types" | "other";
type Outcome = {
  command: string;
  kind: Kind;
  state: "ok" | "failed" | "pending" | "unknown";
  revision: number;
  code?: number;
  counts?: number[];
};
type Job = { command: string; task?: string; original?: string; revision: number };

// A zero exit from echo, a pipeline or a different task is not evidence
// that a particular build/test passed. Only recognize direct invocations.
function category(command: string): Kind {
  const cmd = command.trim().toLowerCase();
  if (/[;&|<>\r\n`]|\$\(/.test(cmd)) return "other";
  if (/--help|--version|--list|--dry-run|--collect-only/.test(cmd)) return "other";
  if (/^git push(?:\s|$)/.test(cmd) && !/--dry-run|\s-n\b/.test(cmd)) return "push";
  if (/^git commit(?:\s|$)/.test(cmd)) return "commit";
  const stripped = cmd.replace(/^(?:npm|pnpm|yarn|bun|npx)\s+(?:run\s+)?/, "");
  if (
    /^(?:(?:dotnet|cargo|go|bun) test|tests?(?::[\w-]+)?|(?:python(?:3)? -m )?(?:unittest|pytest)|vitest|jest)(?:\s|$)/.test(
      stripped,
    )
  )
    return "test";
  if (/^(?:cmake --build|msbuild \/m:1 \/t:build)(?:\s|$)/.test(cmd)) return "build";
  if (/^(?:(?:dotnet|cargo|go|vite|tauri) )?build(?:\s|$)/.test(stripped)) return "build";
  if (/^(?:type-?check|tsc|cargo check)(?:\s|$)/.test(stripped)) return "types";
  if (/^(?:lint|eslint|ruff check)(?:\s|$)/.test(stripped)) return "lint";
  return "other";
}

const claims: [Kind, RegExp][] = [
  [
    "test",
    /(?:\btests?\s+(?:(?:all|have|are|were)\s+)*(?:passed|passing|green|successful)|\b\d+\s+(?:tests? )?passed\b|тест[а-яё]*\s+(?:все\s+)?(?:успеш|пройд|прош|зел[её]н)|(?:прошл[ои]|пройдены|прошло успешно)\s+(?:все\s+)?(?:\d+\s+)?тест)/i,
  ],
  [
    "build",
    /\bbuild (?:is |has )?(?:succeeded|passed|successful|green)|сборка (?:прошла|успеш|готов)|(?:msi|проект) (?:успешно )?собран|собрал[аи]? (?:msi|проект)/i,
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
  private calls = new Map<string, Job>();
  private background = new Map<string, Job>();
  private outcomes = new Map<string, Outcome>();
  private revision = 0;
  private history: string[] = [];
  verification?: VerificationState;
  denied = false;
  errors = 0;
  observe(e: AgentEvent) {
    if (e.type === "subagent-event") {
      const event=e.event;
      this.observe("callId" in event ? {...event,callId:e.id + ":" + event.callId} : event);
      return;
    }
    if (e.type === "file-written") {
      this.revision++;
      this.history.push("saved " + e.path.slice(-150));
    }
    if (e.type === "verification") {
      this.verification = e.state;
      if (e.state === "denied") this.denied = true;
    }
    if (e.type === "tool-start" && ["run_command", "manage_task"].includes(e.name)) {
      try {
        const a = JSON.parse(e.argumentsRaw);
        if (e.name === "run_command" && typeof a.CommandLine === "string") {
          this.calls.set(e.callId, { command: a.CommandLine, revision: this.revision });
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
      this.background.set(running[1], { ...job, original: e.callId });
      this.outcomes.set(e.callId, { command, kind, state: "pending", revision });
      return;
    }
    const status = /^TaskId: ([^\n]+)\nRunning: false\nExit code: (-?\d+)\n/.exec(e.output);
    const code = task
      ? status?.[1] === task
        ? status[2]
        : undefined
      : /^Exit code: (-?\d+)(?:\n|$)/.exec(e.output)?.[1];
    if (task && code === undefined) return;
    if (task) this.background.delete(task);
    if (job.original) this.outcomes.delete(job.original);
    const counts =
      kind === "test"
        ? Array.from(e.output.matchAll(/(?:\bRan\s+|\bTests?\s+)?\b(\d+)\s+(?:tests?\b|passed\b)/gi), (match) =>
            Number(match[1]),
          ).slice(-32)
        : undefined;
    this.outcomes.set(e.callId, {
      command, kind,
      counts,
      revision,
      code: code === undefined ? undefined : Number(code),
      state: e.isError ? "failed" : code === undefined ? "unknown" : code === "0" ? "ok" : "failed",
    });
  }

  shellFinished(job:import("./shellInbox").ShellJob){
    const bg=this.background.get(job.id);
    if(!bg)return;
    const callId="shell:"+job.id;
    if(job.state==="unknown" || job.exit===undefined){
      this.background.delete(job.id);
      if(bg.original)this.outcomes.delete(bg.original);
      this.outcomes.set(callId,{
        command:bg.command,
        kind:category(bg.command),
        revision:bg.revision,
        code:undefined,
        state:"unknown",
      });
      return;
    }
    this.observe({type:"tool-start",callId,name:"manage_task",argumentsRaw:JSON.stringify({Action:"status",TaskId:job.id})});
    this.observe({type:"tool-result",callId,name:"manage_task",isError:job.exit!==0,
      output:"TaskId: "+job.id+"\nRunning: false\nExit code: "+job.exit+"\nOutput:\n"+(job.tail??"")});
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
        current: o.revision === this.revision,
      })),
    };
  }

  unsupported(text: string) {
    const kinds = new Set<string>();
    const current = [...this.outcomes.values()].filter((o) => o.revision === this.revision).reverse();
    const latest = current.filter((o,i) => current.findIndex(x=>x.command === o.command) === i);
    const plain = text
      .replace(/```[\s\S]*?(?:```|$)/g, "")
      .replace(/[*_`]/g, "")
      .replace(/(?:не\s+|не удалось\s+)(?:запушил|закоммитил|собрал|прошли|пройдены)/gi, "")
      .replace(/(?:^|[.!?\n])[^.!?\n]*\?/g, "");
    for (const [kind, pattern] of claims) {
      if (!pattern.test(plain)) continue;
      if (
        !latest.some(o=>o.kind===kind) || latest.some(o=>o.kind===kind && o.state!=="ok") ||
        [...this.background.values()].some((job) => category(job.command) === kind)
      )
        kinds.add(kind);
    }
    for (const match of plain.matchAll(
      /\b(\d+)\s+(?:тест[а-яё]*\s+(?:прош|пройд)|(?:tests?\s+)?passed\b)|(?:прошл[ио]|пройдены)\s+(?:все\s+)?(\d+)\s+тест/gi,
    )) {
      if (
        !latest.some(o => o.kind === "test" && o.state === "ok" && o.counts?.includes(Number(match[1] ?? match[2])))
      )
        kinds.add("count");
    }
    for (const match of plain.matchAll(/(?:exit code|код выхода)\s*[:=]?\s*(-?\d+)/gi)) {
      if (!current.some((o) => o.code === Number(match[1]))) kinds.add("exit");
    }
    return [...kinds];
  }
}
