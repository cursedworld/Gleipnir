// Per-turn evidence only. Use complete, already permitted reads and checkpoint
// previews. Never discover files or run project code to validate a transform.
type Row = { id: string; enabled: boolean; bytes: number; scene?: string };
type Output = { key: string; size: number };
export type DataIssue = { path: string; kind: "selection" | "aggregate"; detail: string };

const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const bytes = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;
const normalize = (p: string) => p.replace(/\\/g, "/").toLowerCase();
const folder = (p: string) => normalize(p).split("/").slice(0,-1).join("/");
function parse(text: string): unknown {
  try { return JSON.parse(text.replace(/^\uFEFF/, "")); } catch { return undefined; }
}

export class DataReview {
  private catalogs = new Map<string, Row[]>();
  private enabledOnly = false;
  private distinct = false;
  constructor(task: string) { this.requirements(task); }

  private requirements(text: string) {
    this.enabledOnly ||= /только\s+включ[её]нн|only\s+enabled|enabled\s+only/i.test(text);
    this.distinct ||= /без\s+(повтор|дубликат)|дедуплик|unique|deduplicat|no duplicates|without duplicates/i.test(text);
  }

  observe(path: string, text: string) {
    if (text.length > 128 * 1024) return;
    if (/(?:^|[\\/])(?:task|requirements|spec)\.md$/i.test(path)) this.requirements(text);
    if (!/\.json$/i.test(path)) return;
    const key = normalize(path);
    this.catalogs.delete(key);
    if (this.catalogs.size >= 8) return;
    const data = parse(text);
    if (!Array.isArray(data) || !data.length || data.length > 4096 ||
        !data.every(r => object(r) && typeof r.id === "string" && r.id.length > 0 &&
          typeof r.enabled === "boolean" && bytes(r.bytes) &&
          (r.scene === undefined || typeof r.scene === "string") &&
          (r.scene === undefined) === (data[0].scene === undefined))) return;
    this.catalogs.set(key, data.map(({ id, enabled, bytes, scene }) => ({ id, enabled, bytes, scene })));
  }

  get active() { return this.enabledOnly && this.distinct && this.catalogs.size === 1; }

  check(files: Map<string, string>): DataIssue[] {
    if (!this.active) return [];
    const [[source, rows]] = this.catalogs;
    if ([...files.keys()].some(p => source.endsWith("/" + normalize(p)) || source === normalize(p))) return [];
    const entries = [...files].map(([path, text]) => ({ path, data: parse(text) }));
    const outputs = entries.filter(({ data }) => Array.isArray(data) &&
      data.every(r => object(r) && typeof r.key === "string" && bytes(r.size)));
    if (outputs.length !== 1) return [];
    const { path, data } = outputs[0];
    const actual = data as Output[];
    const siblings = entries.filter(e => folder(e.path) === folder(path));
    const scenes = new Set(siblings.flatMap(({ data }) =>
      object(data) && typeof data.scene === "string" ? [data.scene] : []));
    if (rows.some(r => r.scene !== undefined) && scenes.size !== 1) return [];
    const expected = new Map<string, number>();
    for (const row of rows) {
      if (!row.enabled || (row.scene !== undefined && !scenes.has(row.scene))) continue;
      const key = row.id.toLowerCase();
      if (!expected.has(key)) expected.set(key, row.bytes);
    }
    const first = actual[0]?.key ?? "";
    const prefix = first.slice(0, first.lastIndexOf("/") + 1);
    const keys = [...expected.keys()].map(id => prefix + id);
    const stats = siblings.filter(({ data }) => object(data) && "count" in data && "bytes" in data);
    const sourceIds = new Set(rows.map(r => r.id.toLowerCase()));
    if (actual.length ? !actual.some(r => sourceIds.has(r.key.slice(prefix.length)) && r.key.startsWith(prefix))
        : stats.length !== 1) return [];
    const issues: DataIssue[] = [];
    const values = [...expected.values()];
    const index = actual.findIndex((item, i) => item.key !== keys[i] || item.size !== values[i]);
    if (index >= 0 || actual.length !== keys.length) {
      const i = index < 0 ? actual.length : index;
      issues.push({ path, kind: "selection", detail: actual[i]?.key === keys[i] && i < keys.length
        ? `[${i}].size = ${actual[i].size} → ${values[i]}`
        : actual.length === keys.length ? `[${i}].key` : `[${i}] · count = ${actual.length} → ${keys.length}` });
    }
    // Recompute from the eligible input, even when the output agrees with its own summary.
    const total = values.reduce((a,b) => a + b, 0);
    if (stats.length === 1 && bytes(total)) {
      const { path, data } = stats[0];
      if (object(data) && (data.count !== keys.length || data.bytes !== total)) {
        issues.push({ path, kind: "aggregate", detail: `count = ${keys.length}, bytes = ${total}` });
      }
    }
    return issues;
  }
}
