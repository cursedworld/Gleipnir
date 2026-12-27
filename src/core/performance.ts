import { version } from "../../package.json";
import type { AgentEvent } from "./events";
import type { LlmResponse, UsageScope } from "./llm";
import type { ModelStatusSnapshot } from "./model";
import { pathKey } from "./platform";
import { vramReserve, vramThreshold, type Resources } from "./resourceGuard";
import type { AppSettings } from "./settings";

export const release = version;
export type Slots = 1 | 2;
const storageKey = "gleipnir.performance.v1";
const maximum = 300;
const classes = ["parallel", "change", "inspect", "plan", "chat"] as const;
type Kind = (typeof classes)[number];
export function classify(task: string, plan: boolean): Kind {
  if (plan) return "plan";
  if (/параллел|субагент|исполнител|parallel|sub.?agents?|background_task|workers?/i.test(task))
    return "parallel";
  if (
    /измени|исправ|реализ|создай|добав|напиши|почини|обнови|удали|рефактор|\b(edit|fix|implement|build|create|write|update|remove|change|add|refactor)\b/i.test(
      task,
    )
  )
    return "change";
  if (
    /проверь|изучи|найди|аудит|сравни|анализ|исследуй|тест|\b(review|inspect|analy[sz]e|audit|test|compare|find)\b/i.test(
      task,
    )
  )
    return "inspect";
  return "chat";
}
export type Context = {
  settings: AppSettings;
  status: ModelStatusSnapshot;
  resources: Resources | null;
  task: string;
  workspace: string;
  mode: string;
  fresh: boolean;
  chat: string;
  pending: boolean;
};
async function digest(input: unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(input));
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
}
function normPath(p?: string) {
  return p ? pathKey(p.replace(/\\/g, "/").replace(/\/+$/, "")) : p;
}
export async function profileKey({ settings: s, status, resources: r, workspace, mode }: Context) {
  const m = s.model;
  return digest([
    normPath(workspace),
    mode,
    status.modelId,
    normPath(m.basaltModelPath),
    normPath(status.basaltExecutable ?? m.scriptPath),
    m.maxContext,
    m.kvFormat,
    m.ecoMode,
    status.launchedEcoMode,
    m.specTokens,
    m.speedProfile === true,
    m.fastRouting,
    m.draftConf,
    m.learnExperts,
    m.thinkingEffort,
    m.temperature,
    m.topP,
    m.topK,
    m.minP,
    m.maxSteps,
    m.subagentMaxSteps,
    m.reasoningBudgetTokens,
    m.fitMaxTokens,
    m.smallModel,
    s.selfReview,
    s.verification,
    s.smartContext,
    s.worktrees,
    s.executionPolicy,
    s.skills.routing?.mode,
    m.minRamMiB,
    vramThreshold(m),
    vramReserve(m),
    r?.gpuName,
    r?.vramTotal,
    r?.ramTotal,
    status.serverSlots,
    status.basaltPlan?.spec,
    status.basaltPlan?.["kv-resident"],
    status.basaltPlan?.["adapt-swaps"],
    status.basaltPlan?.["conversation-cache-mib"],
    status.basaltPlan?.["vram-reserve-mib"],
  ]);
}
const counters = {
  ms: 0,
  reviewMs: 0,
  reviewTokens: 0,
  input: 0,
  output: 0,
  cached: 0,
  cacheReports: 0,
  requests: 0,
  rereads: 0,
  rereadChars: 0,
  api: 0,
  compatibility: 0,
  vision: 0,
  toolErrors: 0,
  loops: 0,
  repairs: 0,
  peak: 0,
  ram: 0,
  vram: 0,
  polls: 0,
};
type Grade = "pending" | "pass" | "fail" | "error";
export type Sample = typeof counters & {
  id: string;
  profile: string;
  example: string;
  kind: Kind;
  version: string;
  slots: Slots;
  grade: Grade;
  unsafe: boolean;
  estimated: boolean;
  checkFailed: boolean;
};
export function blank(profile: string, example: string, kind: Kind, slots: Slots): Sample {
  return {
    ...counters,
    id: crypto.randomUUID(),
    profile,
    example,
    kind,
    slots,
    version,
    grade: "error",
    unsafe: false,
    estimated: false,
    checkFailed: false,
  };
}
function valid(s: Sample) {
  const hex = /^[0-9a-f]{64}$/;
  return (
    s &&
    typeof s.example === "string" &&
    typeof s.profile === "string" &&
    hex.test(s.example) &&
    hex.test(s.profile) &&
    typeof s.id === "string" &&
    /^[0-9a-f-]{36}$/.test(s.id) &&
    typeof s.version === "string" &&
    /^\d+\.\d+\.\d+$/.test(s.version) &&
    classes.includes(s.kind) &&
    (s.slots === 1 || s.slots === 2) &&
    ["pending", "pass", "fail", "error"].includes(s.grade) &&
    [s.unsafe, s.estimated, s.checkFailed].every((b) => typeof b === "boolean") &&
    Object.keys(counters).every(
      (k) => Number.isFinite(s[k as keyof typeof counters]) && s[k as keyof typeof counters] >= 0,
    )
  );
}
function median(nums: number[]) {
  if (!nums.length) return 0;
  const a = nums.sort((a, b) => a - b);
  return (a[Math.floor((a.length - 1) / 2)] + a[Math.floor(a.length / 2)]) / 2;
}
export function summary(rows: Sample[]) {
  const done = rows.filter((r) => r.grade !== "error");
  const polled = rows.filter((r) => r.polls > 0);
  const total = (k: keyof typeof counters) => rows.reduce((s, r) => s + r[k], 0);
  const minimum = (k: "ram" | "vram") => (polled.length ? Math.min(...polled.map((r) => r[k])) : 0);
  const good = rows.filter((r) => r.grade === "pass" && !r.checkFailed);
  return {
    count: rows.length,
    approved: good.length,
    errors: rows.filter((r) => r.grade === "error").length,
    pending: rows.filter((r) => r.grade === "pending").length,
    unsafe: rows.some((r) => r.unsafe || r.polls < 2),
    overlap: rows.filter((r) => r.peak >= 2).length,
    ms: median(done.map((r) => r.ms)),
    reviewMs: median(done.map((r) => r.reviewMs)),
    reviewTokens: total("reviewTokens"),
    ram: minimum("ram"),
    vram: minimum("vram"),
    cached: total("cached"),
    cacheReports: total("cacheReports"),
    input: total("input"),
    output: total("output"),
    requests: total("requests"),
    estimated: rows.some((r) => r.estimated),
    rereads: total("rereads"),
    rereadChars: total("rereadChars"),
    api: total("api"),
    compatibility: total("compatibility"),
    vision: total("vision"),
    toolErrors: total("toolErrors"),
    loops: total("loops"),
    repairs: total("repairs"),
  };
}
export function compare(rows: Sample[]) {
  const a = summary(rows.filter((r) => r.slots === 1)),
    b = summary(rows.filter((r) => r.slots === 2));
  if (a.unsafe || b.unsafe) return "reserve";
  if (a.errors || b.errors) return "failures";
  if (a.pending || b.pending) return "rate";
  if (a.approved < a.count || b.approved < b.count) return "quality";
  if (a.count < 5 || b.count < 5) return "more";
  if (b.overlap !== b.count) return "serial";
  if (!a.ms || !b.ms || b.ms * 100 > a.ms * 95) return "gain";
  if (
    b.api / b.count > a.api / a.count ||
    b.toolErrors / b.count > a.toolErrors / a.count ||
    b.loops / b.count > a.loops / a.count ||
    b.repairs / b.count > a.repairs / a.count
  )
    return "failures";
  return "winner";
}
export function decide(rows: Sample[], profile: string, kind: Kind) {
  const group = rows.filter((r) => r.profile === profile && r.kind === kind && r.version === version);
  const comparisons = Array.from(new Set(group.map((r) => r.example)), (id) =>
    compare(group.filter((r) => r.example === id)),
  );
  // Never pool unrelated prompts or use a result from a different release.
  return comparisons.find((c) => c !== "winner") ?? comparisons[0] ?? "more";
}
export function regression(current: Sample[], previous: Sample[]) {
  const a = summary(previous),
    b = summary(current);
  if (!a.count || !b.count) return "";
  if ((b.unsafe && !a.unsafe) || b.errors / b.count > a.errors / a.count) return "risk";
  if (a.pending || b.pending || a.count < 5 || b.count < 5) return "few";
  if (!a.approved && !b.approved && (a.errors || b.errors)) return "risk";
  if (b.approved / b.count < a.approved / a.count) return "drop";
  if (a.ms > 0 && b.ms > 0 && b.ms > a.ms * 1.05) return "slower";
  if (
    (b.api + b.compatibility + b.vision + b.repairs + b.loops + b.toolErrors) / b.count >
    (a.api + a.compatibility + a.vision + a.repairs + a.loops + a.toolErrors) / a.count
  )
    return "retriesUp";
  if (b.rereads / b.count > a.rereads / a.count) return "readsUp";
  if (!a.estimated && !b.estimated && (b.input + b.output) / b.count > (1.1 * (a.input + a.output)) / a.count)
    return "tokensUp";
  return "stable";
}

export class Measurement {
  private active = 0;
  private waiting = 0;
  private pauseStart = 0;
  private paused = 0;
  private repairs = 0;
  private verificationFailed = false;
  private checklistFailed = false;
  private files = new Set<string>();
  private calls = new Map<string, string>();
  private lastPoll = 0;
  private start = performance.now();
  constructor(
    readonly row: Sample,
    private ram: number,
    private vram: number,
  ) {}
  pause() {
    if (this.waiting++ === 0) this.pauseStart = performance.now();
    let ended = false;
    return () => {
      if (!ended && --this.waiting === 0) this.paused += performance.now() - this.pauseStart;
      ended = true;
    };
  }
  admit() {
    this.row.peak = Math.max(this.row.peak, ++this.active);
    return () => {
      this.active--;
    };
  }
  memory(r: Resources | null) {
    const s = this.row,
      now = performance.now();
    if (this.lastPoll && now - this.lastPoll > 11000) s.unsafe = true;
    this.lastPoll = now;
    if (
      !r ||
      r.vramFree == null ||
      !Number.isFinite(r.ramFree) ||
      !Number.isFinite(r.vramFree) ||
      r.ramFree < 0 ||
      r.vramFree < 0
    ) {
      s.unsafe = true;
      return;
    }
    s.ram = s.polls ? Math.min(s.ram, r.ramFree) : r.ramFree;
    s.vram = s.polls ? Math.min(s.vram, r.vramFree) : r.vramFree;
    s.polls++;
    if (s.ram < this.ram || s.vram < this.vram) s.unsafe = true;
  }
  usage(r: LlmResponse, scope?: UsageScope) {
    const s = this.row;
    s.requests++;
    s.input += r.usage.promptTokens;
    s.output += r.usage.completionTokens;
    s.estimated ||= r.usage.estimated;
    if (r.metrics.cachedTokens != null) {
      s.cacheReports++;
      s.cached += r.metrics.cachedTokens;
    }
    if (scope?.kind === "review") s.reviewTokens += r.usage.promptTokens + r.usage.completionTokens;
  }
  tool(e: AgentEvent, worker = "main") {
    if (e.type === "loop-guard" && worker !== "main") this.row.loops++;
    if (e.type === "tool-start" && e.name === "read_file") {
      try {
        const a = JSON.parse(e.argumentsRaw);
        const p = typeof a.Path === "string" ? pathKey(a.Path.replace(/\\/g, "/")) : a.Path;
        this.calls.set(worker + ":" + e.callId, JSON.stringify([worker, p, a.StartLine ?? 1, a.EndLine]));
      } catch {
        /* malformed call counted in tool-result */
      }
    }
    if (e.type === "tool-result") {
      if (e.isError) this.row.toolErrors++;
      const key = worker + ":" + e.callId,
        path = this.calls.get(key);
      this.calls.delete(key);
      if (!e.isError && path) {
        if (this.files.has(path)) {
          this.row.rereads++;
          this.row.rereadChars += e.output.length;
        }
        this.files.add(path);
      }
    }
  }
  event(e: AgentEvent) {
    if (e.type === "loop-guard") this.row.loops++;
    if (e.type === "requirements") {
      this.repairs = Math.max(this.repairs, e.report.repairs);
      this.checklistFailed =
        e.report.rows.some((r) => r.state === "failed" || r.state === "stale") || e.report.review === "gap";
    }
    if (e.type === "verification") {
      if (e.state === "retry") this.row.repairs++;
      if (
        [
          "failed",
          "syntaxFailed",
          "timeout",
          "snapshotError",
          "saveError",
          "empty",
          "stale",
          "unchanged",
          "discoveryError",
          "missingTool",
          "unavailable",
          "unknown",
          "denied",
        ].includes(e.state)
      )
        this.verificationFailed = true;
      if (e.state === "passed" || e.state === "syntaxPassed") this.verificationFailed = false;
    }
  }
  finish(ok: boolean) {
    const now = performance.now();
    this.row.ms = Math.max(
      1,
      Math.round(now - this.start - this.paused - (this.waiting ? now - this.pauseStart : 0)),
    );
    this.row.repairs = Math.max(this.repairs, this.row.repairs);
    this.row.checkFailed ||= this.checklistFailed || this.verificationFailed;
    this.row.grade = ok && this.row.requests > 0 ? "pending" : "error";
    if (this.active || this.row.polls < 2 || now - this.lastPoll > 11000 || this.row.peak > this.row.slots)
      this.row.unsafe = true;
    return this.row;
  }
}

type Reason =
  | ReturnType<typeof compare>
  | "fixed"
  | "memory"
  | "outside"
  | "warm"
  | "warming"
  | "saving"
  | "saved"
  | "blocked"
  | "storage"
  | "full"
  | "reset"
  | "context"
  | "cold"
  | "rejected";
interface Snapshot {
  rows: Sample[];
  armed?: { chat: string; model: string; slots: Slots };
  reason?: Reason;
  category?: Kind;
  error?: boolean;
}
export class PerformanceLab {
  private listeners = new Set<() => void>();
  private state: Snapshot = { rows: [] };
  private warm = new Set<string>();
  private veto = new Set<string>();
  private key = "";
  private warming = false;
  private cap: Slots = 1;
  private selected = false;
  private generation = 0;
  private session = 0;
  current?: Measurement;
  constructor(private store: () => Pick<Storage, "getItem" | "setItem" | "removeItem"> = () => localStorage) {
    if (typeof window === "undefined" && arguments.length === 0) return;
    try {
      const rows = JSON.parse(store().getItem(storageKey) ?? "[]");
      if (
        !Array.isArray(rows) ||
        rows.length > maximum ||
        !rows.every(valid) ||
        new Set(rows.map((r) => r.id)).size !== rows.length
      )
        throw Error();
      this.state = { rows };
    } catch {
      this.state = { rows: [], error: true, reason: "storage" };
    }
  }
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  snapshot = () => this.state;
  private update(data: Partial<Snapshot>) {
    this.state = { ...this.state, ...data };
    this.listeners.forEach((fn) => fn());
  }
  private save(rows: Sample[]) {
    try {
      if (rows.length) this.store().setItem(storageKey, JSON.stringify(rows));
      else this.store().removeItem(storageKey);
      this.update({ rows, error: false });
      return true;
    } catch {
      this.update({ error: true, reason: "storage" });
      return false;
    }
  }
  grade(id: string, grade: "pass" | "fail") {
    const item = this.state.rows.find((r) => r.id === id);
    if (!this.current && item?.grade === "pending" && !(grade === "pass" && item.checkFailed))
      this.save(this.state.rows.map((r) => (r === item ? { ...r, grade } : r)));
  }
  remove(example?: string, profile?: string) {
    if (this.current) return;
    if (this.save(this.state.rows.filter((r) => !!example && (r.example !== example || r.profile !== profile))))
      this.reset();
  }
  arm(armed?: Snapshot["armed"]) {
    if (!this.current) this.update({ armed, reason: undefined, category: undefined });
  }
  reset() {
    this.generation++;
    this.warm.clear();
    this.veto.clear();
    this.cap = 1;
    if (this.current) this.current.row.unsafe = true;
    if (this.state.reason || this.state.armed)
      this.update({ reason: this.state.error ? "storage" : undefined, category: undefined, armed: undefined });
  }
  limit(available: number, mode?: string, pending = false): Slots {
    const enabled = mode === "two" || (mode === "auto" && this.cap === 2);
    if (!enabled || pending || available < 2) {
      if (this.current?.row.slots === 2) {
        this.current.row.unsafe = true;
        this.cap = 1;
        if (this.state.reason !== "reserve" && this.state.reason !== "memory") this.update({ reason: "memory" });
      }
      return 1;
    }
    return 2;
  }
  memory(r: Resources | null) {
    this.current?.memory(r);
    if (this.current?.row.unsafe) {
      this.cap = 1;
      if (this.state.reason !== "reserve") this.update({ reason: "reserve" });
    }
  }
  async begin(c: Context, available: number) {
    this.cap = 1;
    const { armed, rows, error } = this.state;
    const m = c.settings.model;
    const kind = classify(c.task, c.mode === "plan");
    const show = (reason: Reason) => this.update({ armed: undefined, reason, category: kind });
    if (
      m.provider !== "basalt" ||
      c.status.state !== "ready" ||
      !c.status.launchedMaxContext ||
      c.pending ||
      c.settings.cluster?.enabled
    ) {
      show("outside");
      return;
    }
    if (m.speedProfile || m.slotMode !== "auto") {
      show(armed ? "rejected" : "fixed");
      return;
    }
    if (armed && (!c.fresh || armed.chat !== c.chat || armed.model !== c.settings.activeModelId)) {
      show("rejected");
      return;
    }
    if (error) {
      show("storage");
      return;
    }
    if (!armed && !rows.length) {
      show("more");
      return;
    }
    if (!armed && (!c.task.trim() || !c.fresh)) {
      show("context");
      return;
    }
    this.session = this.generation;
    try {
      const profile = await profileKey(c);
      const example = armed ? await digest(c.task) : "";
      if (this.session !== this.generation) {
        show("reset");
        return;
      }
      const latestRows = this.state.rows;
      const decision = decide(latestRows, profile, kind);
      const slots = armed?.slots ?? (decision === "winner" ? 2 : 1);
      if (slots === 2 && (available !== 2 || c.status.serverSlots !== 2)) {
        show("memory");
        return;
      }
      if (
        armed &&
        (!c.resources ||
          c.resources.vramFree == null ||
          !Number.isFinite(c.resources.ramFree) ||
          !Number.isFinite(c.resources.vramFree) ||
          c.resources.ramFree < 0 ||
          c.resources.vramFree < 0)
      ) {
        show("memory");
        return;
      }
      if (!armed && this.veto.has(profile + kind)) {
        show("blocked");
        return;
      }
      if (!armed && decision !== "winner") {
        show(decision);
        return;
      }
      this.key = profile + ":" + slots;
      this.warming = !!armed && !this.warm.has(this.key);
      this.selected = !!armed;
      const row = blank(profile, example, kind, slots);
      if (armed && !this.warming) {
        if (latestRows.length >= maximum) {
          show("full");
          return;
        }
        // Reserve an error record before the first request. A crash cannot be counted as a success.
        if (!this.save([...latestRows, { ...row }])) {
          show("storage");
          return;
        }
      }
      this.current = new Measurement(
        row,
        Math.max(4096, m.minRamMiB ?? 8192),
        Math.max(vramReserve(m), c.status.basaltPlan?.["vram-reserve-mib"] ?? 0),
      );
      this.cap = slots;
      show(armed ? (this.warming ? "warming" : "saving") : "winner");
      this.memory(c.resources);
    } catch {
      this.cap = 1;
      show("storage");
    }
  }
  finish(ok: boolean) {
    const m = this.current;
    this.current = undefined;
    this.cap = 1;
    if (!m) return;
    const row = m.finish(ok && this.session === this.generation);
    const bad = row.unsafe || row.grade === "error" || row.checkFailed;
    let reason: Reason | undefined;
    if (!this.selected) {
      if (bad) {
        this.veto.add(row.profile + row.kind);
        reason = "blocked";
      }
    } else if (this.warming) {
      if (!bad && row.peak === row.slots) {
        this.warm.add(this.key);
        reason = "warm";
      } else reason = row.unsafe ? "reserve" : row.peak < row.slots ? "serial" : "cold";
    } else {
      if (!this.save(this.state.rows.map((r) => (r.id === row.id ? row : r)))) return;
      reason = row.unsafe ? "reserve" : row.grade === "error" ? "failures" : "saved";
    }
    if (reason) this.update({ reason });
  }
}
export const lab = new PerformanceLab();
