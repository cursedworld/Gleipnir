// Desktop builds are native. Keep the CLI usable without Vite too.
declare const __LINUX__: boolean;
export const linux = typeof __LINUX__ === "boolean" ? __LINUX__
  : typeof process !== "undefined" && process.platform === "linux";
export const shellName = linux ? "Bash" : "Windows PowerShell 5.1";

export function pathKey(path:string) {
  return path.startsWith("/") && !path.startsWith("//") ? path : path.toLowerCase();
}
