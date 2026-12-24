import { parseAppData } from "./dataMigration";
import type { HostBridge } from "./bridge";
import type { ConversationData } from "./conversations";
import type { LlmResponse, UsageScope } from "./llm";
import { appendUsage, buckets, type SessionStats } from "./tokenStats";

type Chat = Pick<ConversationData, "id" | "createdAt" | "updatedAt" | "workspacePath">;
const validId = /^[a-z0-9_-]{1,160}$/i;
const snapshot = (chat: Chat, rows: SessionStats["rows"]): SessionStats => ({
  id: chat.id, project: chat.workspacePath, createdAt: chat.createdAt, updatedAt: chat.updatedAt, rows,
});

// A single writer per app. Jobs carry counters only, never transcripts or attachments.
export class UsageArchive {
  private tail = Promise.resolve();
  private dirty = new Map<string, SessionStats>();
  constructor(private bridge: HostBridge) {}

  private run<T>(fn: () => Promise<T>) {
    const next = this.tail.then(fn);
    this.tail = next.then(() => {}, () => {});
    return next;
  }

  flush() { return this.tail; }

  private async dir() {
    return (await this.bridge.getAppDataDir()).replace(/[\\/]+$/, "") + "/usage-v1";
  }

  hasPending(): boolean {
    return this.dirty.size > 0;
  }

  private async get(id: string, dir: string) {
    if (!validId.test(id)) throw Error("Invalid session ID");
    const pending = this.dirty.get(id);
    if (pending) return pending;
    const file = dir + "/" + id + ".json";
    if (!(await this.bridge.fsStat(file)).exists) return;
    const data = parseAppData((await this.bridge.fsReadText(file)).content, dir.slice(0, -"/usage-v1".length)) as SessionStats;
    if (data?.id !== id || !Array.isArray(data.rows)) throw Error("Invalid statistics");
    return data;
  }

  private async put(dir: string, data: SessionStats) {
    if (!data.rows.length) return;
    this.dirty.set(data.id, data);
    await this.bridge.fsWriteText(dir + "/" + data.id + ".json", JSON.stringify(data), true, false, true);
    this.dirty.delete(data.id);
  }

  record(chat: ConversationData, model: string, response: LlmResponse, scope?: UsageScope, now = new Date()) {
    const seed = snapshot(chat, buckets(chat));
    const { usage, metrics } = response;
    return this.run(async () => {
      const dir = await this.dir();
      const data = await this.get(seed.id, dir) ?? seed;
      const rows = appendUsage(data.rows, model, {usage, metrics}, now, scope);
      await this.put(dir, {...data, updatedAt: +now, rows});
    });
  }

  finishTask(id: string, model: string, elapsed: number, day: string) {
    return this.run(async () => {
      const dir = await this.dir();
      const data = await this.get(id, dir);
      const row = data?.rows.find(r => r.kind === "main" && !r.worker && r.model === model && r.day === day);
      if (data && row && elapsed > (row.longestTaskMs ?? 0)) {
        row.longestTaskMs = Math.floor(elapsed);
        await this.put(dir, data);
      }
    });
  }

  // Never replace a newer archive with a legacy copy from the chat file.
  preserve(chat: ConversationData) {
    const seed = snapshot(chat, buckets(chat));
    return this.run(async () => {
      const dir = await this.dir();
      const stored = await this.get(seed.id, dir);
      if (!stored || this.dirty.has(seed.id)) await this.put(dir, stored ?? seed);
    });
  }

  async read(ids: string[], load: (id: string) => Promise<ConversationData | null>, signal: AbortSignal) {
    const dir = await this.dir();
    await this.tail;
    const all = new Set([...ids, ...this.dirty.keys()]);
    if ((await this.bridge.fsStat(dir)).exists) {
      for (const file of await this.bridge.fsListDir(dir)) {
        if (!file.is_dir && /^[a-z0-9_-]{1,160}\.json$/i.test(file.name)) all.add(file.name.slice(0,-5));
      }
    }
    const sessions: SessionStats[] = [];
    for (const id of all) {
      signal.throwIfAborted();
      // Serialize only one session at a time, leaving room for generation updates.
      // Isolate corrupted files so a single damaged archive never breaks /stats.
      const session = await this.run(async () => {
        try {
          const stored = await this.get(id, dir);
          if (stored) {
            if (this.dirty.has(id)) await this.put(dir, stored).catch(() => {});
            return stored;
          }
          const chat = await load(id);
          if (!chat) return;
          const seed = snapshot(chat, buckets(chat));
          await this.put(dir, seed).catch(() => {});
          return seed;
        } catch {
          return undefined;
        }
      });
      if (session) sessions.push(session);
    }
    return sessions;
  }
}
