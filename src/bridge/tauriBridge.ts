import type { LineStats } from "../core/checkpoints";
import { homeDir } from "@tauri-apps/api/path";
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import type {
  BasaltInstallation,
  BasaltSetup,
  DirEntry,
  FileStat,
  HostBridge,
  McpExitEvent,
  McpMessageEvent,
  ReadTextResult,
  SearchMatch,
  ShellExitEvent,
  ShellOutputEvent,
  ShellTaskStatus,
  UnlistenFn,
} from "../core/bridge";

export class TauriBridge implements HostBridge {
  getHomeDir = homeDir;

  projectRules(workspace: string, path: string) {
    return invoke<[string,string][]>("project_rules", { workspace, path });
  }

  syntaxIssue(workspace: string, path: string) {
    return invoke<number | null>("syntax_issue", { workspace, path });
  }

  getAppDataDir(): Promise<string> {
    return invoke<string>("get_app_data_dir");
  }

  fsReadText(path: string, startLine?: number, endLine?: number): Promise<ReadTextResult> {
    return invoke<ReadTextResult>("fs_read_text", {
      path,
      startLine: startLine ?? null,
      endLine: endLine ?? null,
    });
  }

  async fsWriteText(path: string, content: string, overwrite = false, append = false, atomic = false,
    onStats?: (lines: LineStats) => void, expected?: string): Promise<void> {
    const stats = await invoke<LineStats | null>("fs_write_text", {
      path, content, overwrite, append, atomic, expected, track: !!onStats,
    });
    if (stats) onStats?.(stats);
  }

  fsListDir(path: string): Promise<DirEntry[]> {
    return invoke<DirEntry[]>("fs_list_dir", { path });
  }

  insideWorkspace(root: string, path: string): Promise<boolean> {
    return invoke("inside_workspace", {root, path});
  }
  async publicGet(url: string, agent: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const [status,text] = await invoke<[number,string]>("public_get", {url,agent});
    signal?.throwIfAborted();
    return new Response([204,205,304].includes(status) ? null : text, {status});
  }
  fsStat(path: string): Promise<FileStat> {
    return invoke<FileStat>("fs_stat", { path });
  }

  fsRemoveFile(path: string): Promise<void> {
    return invoke<void>("fs_remove_file", { path });
  }

  fsWriteBinary(path: string, base64Data: string): Promise<void> {
    return invoke<void>("fs_write_binary", { path, base64Data });
  }

  fsReadBinaryBase64(path: string, maxBytes?: number): Promise<string> {
    return invoke<string>("fs_read_binary_base64", {
      path,
      maxBytes: maxBytes ?? null,
    });
  }

  searchText(
    root: string,
    pattern: string,
    isRegex = false,
    glob?: string,
    maxResults?: number,
  ): Promise<SearchMatch[]> {
    return invoke<SearchMatch[]>("search_text", {
      root,
      pattern,
      isRegex,
      glob: glob ?? null,
      maxResults: maxResults ?? null,
    });
  }

  findFiles(root: string, glob: string, maxResults?: number): Promise<string[]> {
    return invoke<string[]>("find_files", {
      root,
      glob,
      maxResults: maxResults ?? null,
    });
  }

  shellStart(command: string, cwd: string): Promise<string> {
    return invoke<string>("shell_start", { command, cwd });
  }

  shellWriteStdin(taskId: string, input: string): Promise<void> {
    return invoke<void>("shell_write_stdin", { taskId, input });
  }

  shellKill(taskId: string): Promise<void> {
    return invoke<void>("shell_kill", { taskId });
  }

  shellStatus(taskId: string): Promise<ShellTaskStatus> {
    return invoke<ShellTaskStatus>("shell_status", { taskId });
  }

  shellList(): Promise<ShellTaskStatus[]> {
    return invoke<ShellTaskStatus[]>("shell_list");
  }

  async onShellOutput(cb: (ev: ShellOutputEvent) => void): Promise<UnlistenFn> {
    return listen<ShellOutputEvent>("shell-output", (e) => cb(e.payload));
  }

  async onShellExit(cb: (ev: ShellExitEvent) => void): Promise<UnlistenFn> {
    return listen<ShellExitEvent>("shell-exit", (e) => cb(e.payload));
  }

  mcpSpawn(
    id: string,
    command: string,
    args: string[],
    env?: Record<string, string>,
    cwd?: string,
  ): Promise<void> {
    return invoke<void>("mcp_spawn", {
      id,
      command,
      args,
      env: env ?? null,
      cwd: cwd ?? null,
    });
  }

  mcpSend(id: string, line: string): Promise<void> {
    return invoke<void>("mcp_send", { id, line });
  }

  mcpKill(id: string): Promise<void> {
    return invoke<void>("mcp_kill", { id });
  }

  async onMcpMessage(cb: (ev: McpMessageEvent) => void): Promise<UnlistenFn> {
    return listen<McpMessageEvent>("mcp-message", (e) => cb(e.payload));
  }

  async onMcpExit(cb: (ev: McpExitEvent) => void): Promise<UnlistenFn> {
    return listen<McpExitEvent>("mcp-exit", (e) => cb(e.payload));
  }

  basaltSetup(options: BasaltSetup, onProgress: (line: string) => void): Promise<BasaltInstallation> {
    const progress = new Channel<string>();
    progress.onmessage = onProgress;
    return invoke("basalt_setup", { ...options, progress });
  }

  basaltDraftStatus(pack: string): Promise<import("../core/bridge").DraftStatus> {
    return invoke("basalt_draft_status", { pack });
  }

  basaltCancel(): Promise<void> {
    return invoke("basalt_cancel");
  }

  cpuPortAvailable(port:number): Promise<boolean> {
    return invoke<boolean>("cpu_port_available", { port });
  }

  ggufKvBytes(path:string):Promise<number|null>{ return invoke("gguf_kv_bytes",{path}); }

  cpuInfo(): Promise<import("../core/cpu").CpuInfo> {
    return invoke("cpu_info");
  }

  systemResources(): Promise<import("../core/resourceGuard").Resources> {
    return invoke("system_resources");
  }

  modelStart(scriptPath: string, args: string[], writeLogs?: boolean, cpuBinding?: import("../core/cpu").CpuBinding): Promise<number> {
    return invoke<number>("model_start", { scriptPath, args, writeLogs, cpuBinding });
  }

  modelStop(): Promise<boolean> {
    return invoke<boolean>("model_stop");
  }

  modelLogTail(lines?: number): Promise<string> {
    return invoke<string>("model_log_tail", { lines: lines ?? null });
  }

  async onModelExit(cb: (ev: { pid: number; code: number | null }) => void): Promise<UnlistenFn> {
    return listen<{ pid: number; code: number | null }>("model-exit", (e) => cb(e.payload));
  }

  fetch(input: string, init?: RequestInit): Promise<Response> {
    return tauriFetch(input, init);
  }
}
