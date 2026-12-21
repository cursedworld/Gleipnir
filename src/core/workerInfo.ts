import type { AgentEvent } from "./events";
import type { TaskRow, WorkerState } from "./background";
import type { UiTimelineItem } from "./conversations";

export const nameParameter = {
  type: "string",
  description: "Short distinct display name assigned by the coordinator, e.g. Vega. Keep the task in Prompt.",
};

export function assignedName(args: Record<string, unknown>): string | undefined {
  const value = args.Name ?? args.name ?? args.AgentName ?? args.agent_name ?? args.agentName;
  if (typeof value !== "string") return undefined;
  return value.replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, " ").trim().slice(0, 64) || undefined;
}

export interface WorkerTrace {
  steps: number;
  tokens: number;
  calls: { id: string; name: string; path?: string; state: "running" | "complete" | "failed" }[];
}

export interface WorkerProgress extends WorkerTrace {
  phase: "waiting" | "request" | "receiving" | "tool" | "running";
  liveTokens: number;
  draft: string;
}

export type WorkerListener = (key: string, progress: WorkerProgress) => void;
export const taskKey = (job: TaskRow) => job.turn + "/" + job.id;

// Only the compact trace is saved. Streaming text stays in memory.
export function traceOf(p?: WorkerProgress): WorkerTrace | undefined {
  return p && { steps: p.steps, tokens: p.tokens, calls: p.calls };
}

function toolPath(args: string) {
  try {
    const data = JSON.parse(args);
    const path = data?.Path ?? data?.path;
    return typeof path === "string" ? path.slice(0, 300) : undefined;
  } catch { return undefined; }
}

export function observeWorker(key: string, publish?: WorkerListener, signal?: AbortSignal,
                              forward?: (event: AgentEvent) => void) {
  let progress: WorkerProgress = { phase: "running", steps: 0, tokens: 0, liveTokens: 0, draft: "", calls: [] };
  let draft = "";
  const update = (patch: Partial<WorkerProgress>) => {
    if (!publish || signal?.aborted) return;
    progress = { ...progress, ...patch };
    publish(key, progress);
  };
  return {
    onRequest() {
      draft = "";
      update({ phase: "waiting", steps: progress.steps + 1, draft, liveTokens: 0 });
    },
    onAdmitted() { update({ phase: "request" }); },
    onEvent(event: AgentEvent) {
      forward?.(event);
      if (!publish || signal?.aborted) return;
      switch (event.type) {
        case "text-delta":
          draft = (draft + event.delta).slice(-4000);
          break;
        case "stream-stats":
          update({ phase: "receiving", liveTokens: event.generatedTokens, draft });
          break;
        case "usage":
          update({ phase: "running", tokens: progress.tokens + event.usage.completionTokens, liveTokens: 0, draft });
          break;
        case "tool-start":
          update({ phase: "tool", calls: [...progress.calls.slice(-39), {
            id: event.callId, name: event.name, path: toolPath(event.argumentsRaw), state: "running",
          }] });
          break;
        case "tool-result":
          update({ calls: progress.calls.map(call => call.id === event.callId
            ? { ...call, state: event.isError ? "failed" : "complete" } : call) });
          break;
      }
    },
  };
}

export interface WorkerInfo {
  key: string;
  name?: string;
  role: string;
  title: string;
  prompt: string;
  state: WorkerState;
  started?: number;
  ended?: number;
  trace?: WorkerTrace;
  report?: string;
  job?: TaskRow;
}

export function workersInChat(items: UiTimelineItem[]): WorkerInfo[] {
  const rows: WorkerInfo[] = [];
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind === "user" && item.tasks) {
      for (const job of item.tasks) rows.push({
        ...job, job, key: taskKey(job), prompt: job.prompt || job.title,
      });
    } else if (item.kind === "subagent") {
      rows.push({
        key: item.subagentId, name: item.name, role: item.role, title: item.prompt, prompt: item.prompt,
        state: item.outcome ?? (item.done ? "complete" : "running"), report: item.output,
        started: item.started, ended: item.ended, trace: item.trace,
      });
    }
  }
  return rows;
}
