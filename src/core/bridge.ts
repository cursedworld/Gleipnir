import type { LineStats } from "./checkpoints";
export interface ReadTextResult {
  content: string;
  total_lines: number;
  has_bom?: boolean;
}

export interface DirEntry {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
  modified_ms: number;
}

export interface FileStat {
  exists: boolean;
  is_dir: boolean;
  is_file: boolean;
  size: number;
  modified_ms: number;
}

export interface SearchMatch {
  path: string;
  line: number;
  text: string;
}

export interface ShellTaskStatus {
  task_id: string;
  command: string;
  cwd: string;
  running: boolean;
  exit_code: number | null;
  output: string;
}

export interface ShellOutputEvent {
  task_id: string;
  stream: "stdout" | "stderr" | string;
  chunk: string;
}

export interface ShellExitEvent {
  task_id: string;
  code: number;
}

export interface McpMessageEvent {
  id: string;
  line: string;
}

export interface McpExitEvent {
  id: string;
  code: number;
  stderr?: string;
}

export type UnlistenFn = () => void;

export type DraftStatus = "original" | "draft" | "pending" | "other";
export interface BasaltSetup {
  engine?: "ada" | "ampere";
  root: string;
  action: "install" | "pack" | "convert" | "draft" | "restore";
  variant?: "q5" | "swift";
  gguf?: string;
  donor?: string;
}
export interface BasaltInstallation {
  exe: string;
  pack: string | null;
}

export interface HostBridge {
  basaltSetup?(options: BasaltSetup, progress: (line: string) => void): Promise<BasaltInstallation>;
  basaltCancel?(): Promise<void>;
  basaltDraftStatus?(pack: string): Promise<DraftStatus>;
  getAppDataDir(): Promise<string>;
  projectRules?(workspace: string, path: string): Promise<[string,string][]>;
  syntaxIssue?(workspace: string, path: string): Promise<number | null>;
  getHomeDir?(): Promise<string>;

  fsReadText(path: string, startLine?: number, endLine?: number): Promise<ReadTextResult>;
  fsWriteText(path: string, content: string, overwrite?: boolean, append?: boolean, atomic?: boolean,
    onStats?: (lines: LineStats) => void, expected?: string): Promise<void>;
  fsListDir(path: string): Promise<DirEntry[]>;
  insideWorkspace?(root: string, path: string): Promise<boolean>;
  publicGet?(url: string, agent: string, signal?: AbortSignal): Promise<Response>;
  fsStat(path: string): Promise<FileStat>;
  fsRemoveFile(path: string): Promise<void>;
  fsWriteBinary(path: string, base64Data: string): Promise<void>;
  fsReadBinaryBase64(path: string, maxBytes?: number): Promise<string>;

  searchText(
    root: string,
    pattern: string,
    isRegex?: boolean,
    glob?: string,
    maxResults?: number,
  ): Promise<SearchMatch[]>;
  findFiles(root: string, glob: string, maxResults?: number): Promise<string[]>;

  shellStart(command: string, cwd: string): Promise<string>;
  shellWriteStdin(taskId: string, input: string): Promise<void>;
  shellKill(taskId: string): Promise<void>;
  shellStatus(taskId: string): Promise<ShellTaskStatus>;
  shellList(): Promise<ShellTaskStatus[]>;
  onShellOutput(cb: (ev: ShellOutputEvent) => void): Promise<UnlistenFn>;
  onShellExit(cb: (ev: ShellExitEvent) => void): Promise<UnlistenFn>;

  mcpSpawn(
    id: string,
    command: string,
    args: string[],
    env?: Record<string, string>,
    cwd?: string,
  ): Promise<void>;
  mcpSend(id: string, line: string): Promise<void>;
  mcpKill(id: string): Promise<void>;
  onMcpMessage(cb: (ev: McpMessageEvent) => void): Promise<UnlistenFn>;
  onMcpExit(cb: (ev: McpExitEvent) => void): Promise<UnlistenFn>;

  cpuPortAvailable?(port:number): Promise<boolean>;
  ggufKvBytes?(path:string):Promise<number|null>;
  cpuInfo?(): Promise<import("./cpu").CpuInfo>;
  systemResources?(): Promise<import("./resourceGuard").Resources>;
  modelStart(scriptPath: string, args: string[], writeLogs?: boolean, cpuBinding?: import("./cpu").CpuBinding): Promise<number>;
  modelStop(): Promise<boolean>;
  modelLogTail(lines?: number): Promise<string>;
  onModelExit?(cb: (ev: { pid: number; code: number | null }) => void): Promise<UnlistenFn>;

  fetch(input: string, init?: RequestInit): Promise<Response>;
}
