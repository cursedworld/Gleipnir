export const APP_ID = "io.github.cursedworld.gleipnir";
export const LEGACY_ID = "com.denis.gleipnir";

// Rebase only known metadata, never code, commands, prompts or tool payloads.
// Reads are idempotent; subsequent ordinary saves persist the rebased paths.
export function parseAppData(text: string, dataDir: string) {
  const root = dataDir.replace(/[\\/]+$/, "");
  const sep = root.lastIndexOf("/") > root.lastIndexOf("\\") ? "/" : "\\";
  const base = root.slice(0, root.lastIndexOf(sep) + 1);
  if (!base || root !== base + APP_ID) return JSON.parse(text);
  const old = base + LEGACY_ID;
  const path = (value: unknown) => {
    if (typeof value !== "string") return value;
    const prefix = value.slice(0, old.length);
    const matches = sep === "\\" ? prefix.replace(/\//g, "\\").toLowerCase() === old.toLowerCase() : prefix === old;
    if (!matches || (value.length > old.length && !/[\\/]/.test(value[old.length]))) return value;
    return root + value.slice(old.length);
  };
  return JSON.parse(text, (key, value) => {
    if (["roots", "imagePaths", "scriptArgs", "args", "paths"].includes(key) && Array.isArray(value))
      return value.map(path);
    if (["workspacePath", "project", "lastWorkspace", "path", "root", "cwd", "command", "scriptPath",
      "basaltModelPath", "visionMmprojPath", "modelPath", "artifactsDir"].includes(key))
      return path(value);
    return value;
  });
}
