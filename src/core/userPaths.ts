import type { HostBridge } from "./bridge";

export function homeFromAppData(dir: string): string {
  return (
    dir.match(/^(.*)[\\/]AppData[\\/]Roaming[\\/][^\\/]+[\\/]?$/i)?.[1] ??
    dir.match(/^(.*)\/\.local\/share\/[^/]+\/?$/)?.[1] ??
    dir.match(/^(.*)\/Library\/Application Support\/[^/]+\/?$/)?.[1] ??
    ""
  );
}

export async function currentHome(bridge: HostBridge, appDataDir?: string): Promise<string> {
  const home = await bridge.getHomeDir?.().catch(() => undefined);
  if (home) return home;
  return homeFromAppData(appDataDir ?? await bridge.getAppDataDir().catch(() => ""));
}

export function modelFolder(home: string, name: string): string {
  if (!home) return "";
  return [home.replace(/[\\/]+$/, ""), "Models", name].join(home.includes("\\") ? "\\" : "/");
}

export function basaltRoot(home: string, pack?: string): string {
  // The Windows installer requires a local directory named Basalt-Ada.
  const saved = pack?.replace(/\//g, "\\").match(/^([A-Z]:\\(?:.*\\)?Basalt-Ada)\\models\\[^\\]+$/i);
  return saved?.[1] ?? modelFolder(home, "Basalt-Ada");
}
