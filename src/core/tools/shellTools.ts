import { shellName } from "../platform";
import { resolveWorkspacePath, type AgentTool, type ToolContext } from "./types";
import { toolKey } from "../loopGuard";

// One tracker per agent run. Only a real running process can enter the backoff.
function shellPoller() {
  const previous = new Map<string, { key: string; delay: number; unchangedCount: number }>();
  const MAX_UNCHANGED_POLLS = 10;
  return async (ctx: ToolContext, id?: string) => {
    const target = id ? "task:" + id : "list";
    const last = previous.get(target);
    const read = async () => id ? [await ctx.bridge.shellStatus(id)] : (await ctx.bridge.shellList()).filter(t=>!ctx.shellInbox || ctx.shellInbox.owns(t.task_id));
    let wake!: () => void;
    const changed = new Promise<void>(resolve => { wake = resolve; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Subscribe before sampling so even a very short command cannot lose its exit event.
    const unlisten = last && await ctx.bridge.onShellExit(event => {
      if (!id || event.task_id === id) wake();
    });
    ctx.signal?.addEventListener("abort", wake, { once: true });
    try {
      ctx.signal?.throwIfAborted();
      let rows = await read();
      const signature = () => id ? toolKey(id, rows[0].output)
        : JSON.stringify(rows.map(t => [t.task_id, t.running, t.exit_code]).sort());
      const active = () => rows.some(t => t.running);
      if (last && active() && last.key === signature()) {
        timer = setTimeout(wake, last.delay);
        await changed;
        ctx.signal?.throwIfAborted();
        rows = await read();
      }
      ctx.signal?.throwIfAborted();
      const key = signature();
      const unchanged = active() && last?.key === key;
      const unchangedCount = unchanged ? (last?.unchangedCount ?? 0) + 1 : 0;
      if (active()) previous.set(target, { key, delay: unchanged ? Math.min(30000, last.delay * 2) : 2000, unchangedCount });
      else previous.delete(target);
      return { rows, unchanged, pendingPoll: active() && unchangedCount < MAX_UNCHANGED_POLLS };
    } finally {
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", wake);
      unlisten?.();
    }
  };
}

function clampWait(ms: unknown): number {
  const n = typeof ms === "number" && Number.isFinite(ms) ? ms : 5000;
  return Math.max(500, Math.min(10000, Math.floor(n)));
}

export function createShellTools(): AgentTool[] {
  const poll = shellPoller();
  const runCommandTool: AgentTool = {
    name: "run_command",
    description:
      `Run a ${shellName} command. Waits up to WaitMsBeforeAsync (500-10000ms) before returning a background TaskId.`,
    readOnly: false,
    planAllowed: false,
    parameters: {
      type: "object",
      properties: {
        CommandLine: { type: "string", description: shellName+" command to run" },
        Cwd: { type: "string", description: "Working directory (defaults to workspace)" },
        TaskKind: { type:"string", enum:["finite","server","input"], description:"Default finite. Use server for watchers and input for interactive commands." },
        ContinueWhileRunning: {type:"boolean",description:"True only for independent work. Finite tasks deliver completion automatically. Never poll."},
        WaitMsBeforeAsync: {
          type: "integer",
          description: "Wait time in ms before backgrounding (500-10000, default 5000)",
        },
      },
      required: ["CommandLine"],
    },
    async execute(args, ctx) {
      const commandLine = String(args.CommandLine ?? "").trim();
      if (!commandLine) return "Error: CommandLine must not be empty.";
      const cwd = args.Cwd
        ? resolveWorkspacePath(ctx.workspacePath, String(args.Cwd))
        : ctx.workspacePath;
      const waitMs = clampWait(args.WaitMsBeforeAsync);

      const decision = await ctx.requestApproval({
        kind: "command",
        title: "Run "+shellName+" command",
        detail: `${commandLine}\n(cwd: ${cwd})`,
      });
      if (decision === "deny") {
        return `User denied running command: ${commandLine}`;
      }

      let exitedCode: number | null = null;
      let resolveExit!: () => void;
      const exitPromise = new Promise<void>((resolve) => {
        resolveExit = resolve;
      });

      let targetTaskId = "";
      const unlisten = await ctx.bridge.onShellExit((ev) => {
        if (ev.task_id === targetTaskId) {
          exitedCode = ev.code;
          resolveExit();
        }
      });

      try {
        const started=Date.now();
        targetTaskId = await ctx.bridge.shellStart(commandLine, cwd);
        ctx.emitEvent?.({ type: "command-started" });
        // Check if it already exited before listener registered targetTaskId
        const immediate = await ctx.bridge.shellStatus(targetTaskId);
        if (!immediate.running) {
          return `Exit code: ${immediate.exit_code ?? -1}\n${immediate.output}`;
        }

        let timer:ReturnType<typeof setTimeout> | undefined;
        const abort = () => resolveExit();
        ctx.signal?.addEventListener("abort",abort,{once:true});
        try {
          if (!ctx.signal?.aborted) await Promise.race([exitPromise, new Promise<void>(r=>{timer=setTimeout(r,waitMs);})]);
          if (ctx.signal?.aborted) {
            await ctx.bridge.shellKill(targetTaskId);
            throw Error("Command cancelled");
          }
        } finally {
          clearTimeout(timer);
          ctx.signal?.removeEventListener("abort",abort);
        }

        const status = await ctx.bridge.shellStatus(targetTaskId);
        if (ctx.signal?.aborted) {
          if (status.running) await ctx.bridge.shellKill(targetTaskId).catch(() => {});
          throw Error("Command cancelled");
        }
        if (!status.running || exitedCode !== null) {
          return `Exit code: ${status.exit_code ?? exitedCode ?? -1}\n${status.output}`;
        }

        await ctx.shellInbox?.register(targetTaskId,commandLine,started,args.TaskKind,args.ContinueWhileRunning===true);
        return [
          `TaskId: ${targetTaskId}`,
          ctx.shellInbox ? "Status: running in background. Finite results arrive automatically. Do not poll." : "Status: running in background; use manage_task to inspect status, send input, or kill.",
          status.output ? `Partial output:\n${status.output}` : "(no output yet)",
        ].join("\n");
      } finally {
        unlisten();
      }
    },
  };

  const manageTaskTool: AgentTool = {
    name: "manage_task",
    description: "Inspect or control background shell tasks: list, status, kill, or send_input. Finite commands deliver completion automatically — never poll them; use manage_task for servers, interactive input, or cancellation.",
    readOnly: false,
    planAllowed: false,
    parameters: {
      type: "object",
      properties: {
        Action: {
          type: "string",
          enum: ["list", "status", "kill", "send_input"],
          description: "Action to perform",
        },
        TaskId: { type: "string", description: "Task ID (required for status, kill, send_input)" },
        Input: { type: "string", description: "Text to send to stdin (for send_input)" },
      },
      required: ["Action"],
    },
    async execute(args, ctx) {
      const action = String(args.Action ?? "");
      if (action === "list") {
        ctx.shellInbox?.waitNext();
        const { rows: list, pendingPoll } = await poll(ctx);
        if (list.length === 0) return "No shell tasks.";
        const text = list
          .map(
            (t) =>
              `${t.task_id} | ${t.running ? "RUNNING" : `EXITED(${t.exit_code})`} | ${t.command}`,
          )
          .join("\n");
        return { text, pendingPoll };
      }
      const taskId = String(args.TaskId ?? "");
      if (!taskId) return `Error: TaskId is required for action '${action}'.`;

      if(ctx.shellInbox && !ctx.shellInbox.owns(taskId))return "Error: Unknown task in this chat.";
      if (action === "status") {
        const { rows: [st], unchanged, pendingPoll } = await poll(ctx, taskId);
        ctx.shellInbox?.waitNext(taskId);
        ctx.shellInbox?.acknowledge(st);
        const output = unchanged ? "(unchanged; still running)" : st.output;
        return { pendingPoll, text: `TaskId: ${st.task_id}\nRunning: ${st.running}\nExit code: ${st.exit_code}\nOutput:\n${output}` };
      }
      if (action === "kill") {
        ctx.shellInbox?.markKilled(taskId);
        await ctx.bridge.shellKill(taskId);
        return `Killed task ${taskId}.`;
      }
      if (action === "send_input") {
        const input = String(args.Input ?? "");
        await ctx.bridge.shellWriteStdin(taskId, input);
        return `Sent ${input.length} chars to task ${taskId}.`;
      }
      return `Error: Unknown manage_task action '${action}'.`;
    },
  };

  return [runCommandTool, manageTaskTool];
}
