import { afterEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { useAppStore } from "../../store/appStore";
import { WorkerGroup } from "../../components/WorkerGroup";
import { WorkerList, WorkersPanel } from "../../components/WorkersPanel";
import { assignedName, observeWorker, traceOf, workersInChat, type WorkerProgress } from "../workerInfo";
import type { TaskRow } from "../background";
import type { UiTimelineItem } from "../conversations";
import "../../i18n";

const job: TaskRow = {
  turn: "b", role: "search", id: "t1", title: "Check routes", prompt: "Check routes in app.ts",
  state: "running", dependencies: [], limit: { steps: 10, tokens: 4096, ms: 180000, context: 8192 },
};
const user = { kind: "user", content: "", createdAt: 1 } as const;
const items: UiTimelineItem[] = [
  { ...user, id: "a", tasks: [{ ...job, turn: "a", state: "complete", title: "Earlier", report: "Old report" }] },
  { ...user, id: "b", tasks: [job] },
  { kind: "subagent", id: "legacy", subagentId: "seq", typeName: "research", prompt: "Inspect imports",
    role: "Imports", nestedTools: [], done: false },
];
afterEach(() => { useAppStore.setState(useAppStore.getInitialState(), true); });

it("opens the correct agent of the current turn without changing the chat or sending a message", () => {
  const activeConversation = { ...useAppStore.getState().activeConversation, uiItems: items };
  useAppStore.setState({ activeConversation, isRunning: true });
  const workers = workersInChat(items);
  const sidebar = renderToStaticMarkup(<WorkerList workers={workers} />);
  expect(sidebar).toContain("Check routes");
  expect(sidebar).toContain("Inspect imports");
  expect(sidebar).not.toContain("Earlier");
  useAppStore.getState().showWorker("b/t1");
  const state = useAppStore.getState();
  expect(state.activeConversation).toBe(activeConversation);
  expect(state.rightPanelOpen).toBe(true);
  expect(state.rightTab).toBe("tasks");
  expect(state.workerFocus?.chat).toBe(activeConversation.id);
  const details = renderToStaticMarkup(<WorkersPanel workers={workers} selected={state.workerFocus?.key} />);
  expect(details).toContain(job.prompt);
  expect(details).not.toContain("Old report");
  const old = renderToStaticMarkup(<WorkersPanel workers={workers} selected="a/t1" />);
  expect(old).toContain("Old report");
});

it("separates live output from saved traces and ignores late progress after cancellation", () => {
  const abort = new AbortController();
  const publish = vi.fn();
  const monitor = observeWorker("turn/t1", publish, abort.signal);
  monitor.onRequest();
  monitor.onAdmitted();
  monitor.onEvent({ type: "reasoning-delta", delta: "private" });
  monitor.onEvent({ type: "text-delta", delta: "working" });
  monitor.onEvent({ type: "stream-stats", generatedTokens: 19, liveTps: 20, liveContextTokens: 100, ttftMs: 30 });
  monitor.onEvent({ type: "tool-start", callId: "a", name: "read_file", argumentsRaw: '{"Path":"a.ts","extra":"private"}' });
  monitor.onEvent({ type: "tool-start", callId: "b", name: "read_file", argumentsRaw: '{"Path":"b.ts"}' });
  monitor.onEvent({ type: "tool-result", callId: "a", name: "read_file", output: "private", isError: false });
  const progress: WorkerProgress = publish.mock.calls[publish.mock.calls.length - 1][1];
  expect(progress.draft).toBe("working");
  expect(progress.liveTokens).toBe(19);
  expect(progress.calls.map(call => call.state)).toEqual(["complete", "running"]);
  expect(JSON.stringify(progress)).not.toContain("private");
  expect(traceOf(progress)).not.toHaveProperty("draft");
  expect(traceOf(progress)?.calls[0].path).toBe("a.ts");
  abort.abort();
  publish.mockClear();
  monitor.onAdmitted();
  expect(publish).not.toHaveBeenCalled();
});

it("keeps coordinator names across sidebar, dependencies, chat group, detail and restored history", () => {
  const first = { ...job, name: "Вега" };
  const second = { ...job, id: "t2", name: "Орбита", dependencies: ["t1"] };
  const chat = JSON.parse(JSON.stringify([
    { ...user, id: "b", tasks: [first, second] },
    { ...items[2], name: "Лира" },
  ]));
  const workers = workersInChat(chat);
  const list = renderToStaticMarkup(<WorkerList workers={workers} />);
  for (const name of ["Вега", "Орбита", "Лира"]) expect(list).toContain("<strong>" + name + "</strong>");
  const details = renderToStaticMarkup(<WorkersPanel workers={workers} selected="b/t2" />);
  expect(details).toContain("<h2>Орбита</h2>");
  expect(details).toContain("Вега · t1");
  expect(renderToStaticMarkup(<WorkerGroup tasks={[first, second]} />)).toContain("Вега");
  first.state = "complete";
  const done = workersInChat([{ ...user, id: "b", tasks: [first] }]);
  expect(renderToStaticMarkup(<WorkerList workers={done} />)).not.toContain("Вега");
  expect(renderToStaticMarkup(<WorkersPanel workers={done} />)).toContain("Вега");
});

it("normalizes assigned display names and leaves unnamed workers on the role fallback", () => {
  expect(assignedName({ Name: "   " })).toBeUndefined();
  expect(assignedName({ Name: 4 })).toBeUndefined();
  expect(assignedName({ agent_name: "  Север\n  2 " })).toBe("Север 2");
  expect(assignedName({ Name: "a".repeat(100) })).toHaveLength(64);
  const view = renderToStaticMarkup(<WorkerList workers={workersInChat(items)} />);
  expect(view).toContain("Imports");
  expect(view).toContain(" · t1");
});
