import { invoke } from "@tauri-apps/api/core";

export interface Checkpoint {
  id: string;
  stamp: number;
  label: string;
  kind: "manual" | "agent" | "rollback";
  skipped: number;
  count: number | null;
}

export interface Change {
  path: string;
  expected: string | null;
  status: "ready" | "conflict" | "restored";
  type: "added" | "deleted" | "modified";
}

export interface LineStats {
  added: number;
  removed: number;
  partial: boolean;
}

export interface FileEdit {
  path: string;
  lines: LineStats;
}

export interface ChangeSummary {
  files?: FileEdit[];
  count: number;
  lines: LineStats;
  checkpointId?: string;
}

export interface Preview {
  before: string;
  after: string;
}

export function checkpoints(workspace: string) {
  const run = <T>(kind: string, args: object = {}) =>
    invoke<T>("checkpoint", { workspace, action: { kind, ...args } });
  return {
    list: () => run<Checkpoint[]>("list"),
    create: (label: string, automatic = false) =>
      run<{id: string; skipped: number}>("create", { label, automatic }),
    fileStats: (id: string, path: string) => run<LineStats | null>("fileStats", { id, path }),
    finish: (id: string) => run<ChangeSummary & { skipped: number }>("finish", { id }),
    changes: (id: string) => run<Change[]>("changes", { id }),
    preview: (id: string, { path, expected }: Change) =>
      run<Preview | null>("preview", { id, path, expected }),
    restore: (id: string, changes: Change[], replacement?: string) =>
      run<string>("restore", {
        id, files: changes.map(({ path, expected }) => ({ path, expected, replacement })),
      }),
    remove: (id: string) => run<void>("delete", { id }),
  };
}
