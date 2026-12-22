// Desktop builds are native. Keep the CLI usable without Vite too.
declare const __LINUX__: boolean;
export const linux = typeof __LINUX__ === "boolean" ? __LINUX__
  : typeof process !== "undefined" && process.platform === "linux";
export const shellName = linux ? "Bash" : "Windows PowerShell 5.1";

export function pathKey(path:string) {
  return path.startsWith("/") && !path.startsWith("//") ? path : path.toLowerCase();
}

// A relative path inherits its workspace's case rules.
export function workspaceFileKey(workspace:string, path:string) {
  const normalized = path.replace(/\\/g, "/");
  return workspace.startsWith("/") && !workspace.startsWith("//")
    ? normalized : normalized.toLowerCase();
}

export function matchesWorkspaceFile(workspace:string, relative:string, requested?:string) {
  if (!requested) return false;
  const target = workspaceFileKey(workspace,requested);
  const file = workspaceFileKey(workspace,relative);
  return target === file || target === workspaceFileKey(workspace,workspace).replace(/\/+$/,"")+"/"+file;
}
