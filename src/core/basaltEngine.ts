import type { HostBridge } from "./bridge";

export const ADA_BINARY = "basalt-gleipnir-sm89-026.exe";
export const LEGACY_ADA_BINARY = "basalt-gleipnir-sm89-014.exe";
export const BASALT_RELEASE = "basalt-v0.10.0-ada.1-windows-x64";
export const ADA_LINUX = "basalt-v0.10.0-gleipnir-sm89-026-linux-x64";
export const LEGACY_ADA_LINUX = "basalt-v0.10.0-gleipnir-sm89-linux-x64";
export const AMPERE_VERSION = "0.11.0-ampere.2";
export type BasaltEngine = "ada" | "ampere" | "sm80";

export function gpuEngine(sm?: string | null): BasaltEngine | undefined {
  switch (sm?.trim()) {
    case "8.9": return "ada";
    case "8.6": return "ampere";
    case "8.0": return "sm80";
    default: return undefined;
  }
}

export function engineName(kind: BasaltEngine) {
  return kind === "ada" ? "Basalt-Ada" : "Basalt-Ampere";
}

export function engineKind(path: string): BasaltEngine {
  const parts = path.replace(/\\/g, "/").split("/");
  const folder = parts[parts.length - 3] ?? "";
  if (/^basalt-ampere-sm80$/i.test(folder)) return "sm80";
  return /^basalt-(?:v[\d.]+-)?ampere(?:[.-]|$)/i.test(folder) ? "ampere" : "ada";
}

export function isAda26(path: string) {
  return path.endsWith("/" + ADA_LINUX + "/bin/basalt") ||
    path.replace(/\\/g, "/").toLowerCase().endsWith("/" + ADA_BINARY);
}

export function isTunedAda(path: string) {
  return isAda26(path) || path.endsWith("/" + LEGACY_ADA_LINUX + "/bin/basalt") ||
    path.replace(/\\/g, "/").toLowerCase().endsWith("/" + LEGACY_ADA_BINARY);
}

export function engineLabel(path: string) {
  if (isAda26(path)) return "Gleipnir CUDA 0.26 · SM 8.9";
  return isTunedAda(path) ? "Gleipnir CUDA · SM 8.9" : engineName(engineKind(path));
}

export function releaseName(kind: "ada" | "ampere", unix: boolean) {
  return kind === "ada" ? (unix ? ADA_LINUX : BASALT_RELEASE)
    : "basalt-v" + AMPERE_VERSION + (unix ? "-linux-x64" : "-windows-x64");
}

function join(root: string, ...parts: string[]) {
  return [root.replace(/[\\/]+$/, ""), ...parts].join(root.includes("\\") ? "\\" : "/");
}

// Only consider installations next to the configured executable. Never use a
// model's location as a search path for executable files.
export function installationRoot(exe: string): string | undefined {
  const match = /^(.*)[\\/]basalt-v[\w.-]+[\\/]bin[\\/]basalt(?:-gleipnir-sm89-(?:014|026))?(?:\.exe)?$/i.exec(exe);
  return match?.[1] || undefined;
}

export async function installedEngines(bridge: HostBridge, root: string) {
  const exists = async (p: string) => (await bridge.fsStat(p).catch(() => null))?.is_file;
  const engines: { name: string; exe: string }[] = [];
  if (!root) return engines;
  const unix = root.startsWith("/");
  const releases = [releaseName("ada", unix), releaseName("ampere", unix)];
  if (unix) releases.push(LEGACY_ADA_LINUX);
  else releases.push("basalt-v0.9.0-ada.1-windows-x64");
  for (const release of releases) {
    const dir = join(root, release);
    const exe = join(dir, "bin", unix ? "basalt" : "basalt.exe");
    if (!await exists(join(dir, ".gleipnir-installed")) ||
        !await exists(unix ? join(dir, ".venv", "bin", "python") : join(dir, ".venv", "Scripts", "python.exe")) ||
        !await exists(exe)) continue;
    const version = engineKind(exe) === "ampere" ? AMPERE_VERSION : release === BASALT_RELEASE ? "0.10.0" : "0.9.0";
    engines.push({ name: isTunedAda(exe) ? engineLabel(exe) : engineLabel(exe) + " " + version, exe });
    if (release === BASALT_RELEASE) {
      for (const file of [ADA_BINARY, LEGACY_ADA_BINARY]) {
        const ada = join(dir, "bin", file);
        if (await exists(ada)) engines.push({name: engineLabel(ada), exe: ada});
      }
    }
  }
  return engines;
}

export function engineProblem(path: string, sm?: string | null) {
  if (sm === undefined && engineKind(path) === "ada") return ""; // legacy bridge
  const expected = gpuEngine(sm);
  if (!expected) return `Basalt: GPU 0 SM ${sm || "?"}. Check nvidia-smi or use CPU · GGUF.`;
  if (expected === engineKind(path)) return "";
  if (expected === "sm80") return "SM 8.0 requires a custom Basalt-Ampere SM80 build (basalt-ampere-sm80/bin).";
  const required = { ada: "8.9", ampere: "8.6", sm80: "8.0" }[engineKind(path)];
  return `${engineLabel(path)} requires SM ${required}. GPU 0: ${sm}. Install ${engineName(expected)}.`;
}

export async function resolveEngine(bridge: HostBridge, path: string, sm?: string | null, speed = false) {
  const wanted = gpuEngine(sm);
  const root = installationRoot(path);
  const upgrade = speed && wanted === "ada" && !isAda26(path) && !!root && /[\\/]Basalt-Ada$/i.test(root);
  if (!wanted || !root || (!upgrade && engineKind(path) === wanted)) return path;
  const options = await installedEngines(bridge, root);
  const tuned = upgrade && options.find(e => isAda26(e.exe));
  if (tuned) return tuned.exe;
  return engineKind(path) === wanted ? path : options.find(e => engineKind(e.exe) === wanted)?.exe ?? path;
}
