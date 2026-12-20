import { resolveWorkspacePath, type AgentTool } from "./types";

function clampWait(ms: unknown): number {
  const n = typeof ms === "number" && Number.isFinite(ms) ? ms : 5000;
  return Math.max(500, Math.min(10000, Math.floor(n)));
}

export function createShellTools(): AgentTool[] {
  const runCommandTool: AgentTool = {
    name: "run_command",
    description:
      "Run a Windows PowerShell 5.1 command. Waits up to WaitMsBeforeAsync (500-10000ms) before returning a background TaskId.",
    readOnly: false,
    planAllowed: false,
    parameters: {
      type: "object",
      properties: {
        CommandLine: { type: "string", description: "PowerShell command to run" },
        Cwd: { type: "string", description: "Working directory (defaults to workspace)" },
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
        title: "Run PowerShell command",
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
        if (!status.running || exitedCode !== null) {
          return `Exit code: ${status.exit_code ?? exitedCode ?? -1}\n${status.output}`;
        }

        return [
          `TaskId: ${targetTaskId}`,
          "Status: running in background; use manage_task to inspect status, send input, or kill.",
          status.output ? `Partial output:\n${status.output}` : "(no output yet)",
        ].join("\n");
      } finally {
        unlisten();
      }
    },
  };

  const manageTaskTool: AgentTool = {
    name: "manage_task",
    description: "Inspect or control background shell tasks: list, status, kill, or send_input.",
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
        const list = await ctx.bridge.shellList();
        if (list.length === 0) return "No shell tasks.";
        return list
          .map(
            (t) =>
              `${t.task_id} | ${t.running ? "RUNNING" : `EXITED(${t.exit_code})`} | ${t.command}`,
          )
          .join("\n");
      }
      const taskId = String(args.TaskId ?? "");
      if (!taskId) return `Error: TaskId is required for action '${action}'.`;

      if (action === "status") {
        const st = await ctx.bridge.shellStatus(taskId);
        return `TaskId: ${st.task_id}\nRunning: ${st.running}\nExit code: ${st.exit_code}\nOutput:\n${st.output}`;
      }
      if (action === "kill") {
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
