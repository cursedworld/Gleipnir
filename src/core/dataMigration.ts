export const APP_ID = "io.github.cursedworld.gleipnir";
export const LEGACY_ID = "com.denis.gleipnir";

function dataRoots(dataDir: string): { root: string; old: string; windows: boolean } | null {
  const root = dataDir.replace(/[\\/]+$/, "");
  const sep = root.lastIndexOf("/") > root.lastIndexOf("\\") ? "/" : "\\";
  const idx = root.lastIndexOf(sep);
  if (idx < 0) return null;
  const base = root.slice(0, idx + 1);
  if (!base || root !== base + APP_ID) return null;
  const windows = sep === "\\" || /^[a-z]:[\\/]/i.test(root);
  return { root, old: base + LEGACY_ID, windows };
}

export function rebaseLegacyPath(value: string, dataDir: string): string {
  const roots = dataRoots(dataDir);
  if (!roots) return value;
  const { root, old, windows } = roots;
  const rewrite = (raw: string): string => {
    const prefix = raw.slice(0, old.length);
    const matches = windows
      ? prefix.replace(/\//g, "\\").toLowerCase() === old.replace(/\//g, "\\").toLowerCase()
      : prefix === old;
    if (!matches || (raw.length > old.length && !/[\\/]/.test(raw[old.length]))) return raw;
    const suffix = raw.slice(old.length);
    const useForward = prefix.includes("/") && !prefix.includes("\\");
    const nextRoot = useForward ? root.replace(/\\/g, "/") : root;
    return nextRoot + suffix;
  };
  const direct = rewrite(value);
  if (direct !== value) return direct;
  const eq = value.indexOf("=");
  if (eq > 0 && value.startsWith("-")) {
    const rhs = value.slice(eq + 1);
    const rebased = rewrite(rhs);
    if (rebased !== rhs) return value.slice(0, eq + 1) + rebased;
  }
  return value;
}

export function legacyWorkspacePath(workspace: string, dataDir: string): string | null {
  const roots = dataRoots(dataDir);
  if (!roots) return null;
  const { root, old, windows } = roots;
  const prefix = workspace.slice(0, root.length);
  const matches = windows
    ? prefix.replace(/\//g, "\\").toLowerCase() === root.replace(/\//g, "\\").toLowerCase()
    : prefix === root;
  if (!matches || (workspace.length > root.length && !/[\\/]/.test(workspace[root.length]))) return null;
  return old + workspace.slice(root.length);
}

// Rebase only known metadata, never code, commands, prompts or tool payloads.
// Reads are idempotent; subsequent ordinary saves persist the rebased paths.
export function parseAppData(text: string, dataDir: string) {
  const roots = dataRoots(dataDir);
  if (!roots) return JSON.parse(text);
  const path = (value: unknown) =>
    typeof value === "string" ? rebaseLegacyPath(value, dataDir) : value;
  const rebaseProjectKey = (k: string): string => {
    if (!k.startsWith("project:")) return k;
    const raw = k.slice("project:".length);
    const next = rebaseLegacyPath(raw, dataDir);
    if (next === raw) return k;
    return "project:" + (roots.windows ? next.replace(/\\/g, "/").toLowerCase() : next.replace(/\\/g, "/"));
  };
  return JSON.parse(text, (key, value) => {
    if (["roots", "imagePaths", "scriptArgs", "args", "paths"].includes(key) && Array.isArray(value))
      return value.map(path);
    if (["workspacePath", "project", "lastWorkspace", "path", "root", "cwd", "command", "scriptPath",
      "basaltModelPath", "visionMmprojPath", "modelPath", "artifactsDir"].includes(key))
      return path(value);
    if (key === "env" && value && typeof value === "object" && !Array.isArray(value)) {
      const out: Record<string, unknown> = {};
      for (const [ek, ev] of Object.entries(value as Record<string, unknown>)) {
        out[ek] = path(ev);
      }
      return out;
    }
    if (key === "projects" && value && typeof value === "object" && !Array.isArray(value)) {
      const entries = Object.entries(value as Record<string, unknown>);
      if (!entries.some(([pk]) => pk.startsWith("project:"))) return value;
      const out: Record<string, unknown> = {};
      for (const [pk, pv] of entries) {
        const nextKey = rebaseProjectKey(pk);
        if (nextKey === pk || !(nextKey in out)) out[nextKey] = pv;
      }
      return out;
    }
    return value;
  });
}
