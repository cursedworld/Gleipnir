import { APP_ID, LEGACY_ID } from "../src/core/dataMigration";
import {lookup} from "node:dns/promises";
import {get as httpGet} from "node:http";
import {get as httpsGet} from "node:https";
import {once} from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import type {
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
} from "../src/core/bridge";

const RING_LIMIT = 64 * 1024;

function isBinaryBuffer(buf: Buffer): boolean {
  const len = Math.min(buf.length, 8192);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function globToRegex(glob: string): RegExp {
  const escaped = glob
    .replace(/\\/g, "/")
    .replace(/[.+^${}()|[\]]/g, "\\$&")
    .replace(/\*\*/g, "__DOUBLE_STAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/__DOUBLE_STAR__/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

function killTree(pid: number): void {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], { windowsHide: true });
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // ignore
    }
  }
}

interface NodeShellTask {
  command: string;
  cwd: string;
  proc: ChildProcess;
  running: boolean;
  exitCode: number | null;
  output: string;
}

function isPopulatedDir(dir: string): boolean {
  const st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!st) return false;
  if (!st.isDirectory()) throw new Error("Unsafe Gleipnir data directory");
  return fs.readdirSync(dir).length > 0;
}

// Match the desktop migration when the CLI is the first client after upgrade.
export function migrateCliData(parent: string) {
  const source = path.join(parent, LEGACY_ID);
  const target = path.join(parent, APP_ID);
  const current = fs.lstatSync(target, { throwIfNoEntry: false });
  if (current) {
    if (!current.isDirectory()) throw new Error("Unsafe Gleipnir data directory");
    if (fs.readdirSync(target).length) return;
  }
  const old = fs.lstatSync(source, { throwIfNoEntry: false });
  if (!old) return;
  if (!old.isDirectory()) throw new Error("Unsafe Gleipnir data directory");
  if (current) {
    try {
      fs.rmdirSync(target);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") {
        if (isPopulatedDir(target)) return;
        throw e;
      }
    }
  }
  try {
    fs.renameSync(source, target);
  } catch (e) {
    if (isPopulatedDir(target)) return;
    throw e;
  }
}

export class NodeBridge implements HostBridge {
  private readonly dataDir: string;
  private shellTasks = new Map<string, NodeShellTask>();
  private shellOutputListeners = new Set<(ev: ShellOutputEvent) => void>();
  private shellExitListeners = new Set<(ev: ShellExitEvent) => void>();
  private mcpProcs = new Map<string, ChildProcess>();
  private mcpMsgListeners = new Set<(ev: McpMessageEvent) => void>();
  private mcpExitListeners = new Set<(ev: McpExitEvent) => void>();
  private logging = false;
  private modelPid: number | null = null;

  constructor(dataDir?: string) {
    if (dataDir) {
      this.dataDir = dataDir;
    } else if (process.platform === "win32") {
      this.dataDir = path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), APP_ID);
    } else if (process.platform === "darwin") {
      this.dataDir = path.join(os.homedir(), "Library", "Application Support", APP_ID);
    } else {
      const xdg = process.env.XDG_DATA_HOME;
      const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), ".local", "share");
      this.dataDir = path.join(base, APP_ID);
    }
    if (!dataDir) migrateCliData(path.dirname(this.dataDir));
  }

  async getHomeDir(): Promise<string> {
    return os.homedir();
  }

  async getAppDataDir(): Promise<string> {
    await fsp.mkdir(this.dataDir, { recursive: true });
    return this.dataDir;
  }

  async fsReadText(filePath: string, startLine?: number, endLine?: number): Promise<ReadTextResult> {
    const stat = await fsp.stat(filePath);
    if (stat.size > 32 * 1024 * 1024) {
      throw new Error(`Cannot read '${filePath}': file exceeds 32 MiB limit`);
    }
    const buf = await fsp.readFile(filePath);
    if (isBinaryBuffer(buf)) {
      throw new Error(`Cannot read '${filePath}': file appears to be binary (contains NUL byte)`);
    }
    const has_bom = buf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
    if (!text) return { content: "", total_lines: 0, has_bom };
    const lines = text.split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === "" && text.endsWith("\n")) {
      lines.pop();
    }
    const total_lines = lines.length;
    if (startLine === undefined && endLine === undefined) {
      return { content: text, total_lines, has_bom };
    }
    const start = Math.max(1, startLine ?? 1);
    const end = Math.min(total_lines, endLine ?? total_lines);
    if (start > end || total_lines === 0) {
      return { content: "", total_lines };
    }
    return {
      content: lines.slice(start - 1, end).join("\n"),
      total_lines,
    };
  }

  async fsWriteText(
    filePath: string,
    content: string,
    overwrite = false,
    append = false,
    atomic = false,
    _onStats?: unknown, expected?:string,
  ): Promise<void> {
    if (overwrite && append) {
      throw new Error("Cannot set both overwrite and append");
    }
    const exists = fs.existsSync(filePath);
    if (exists && !overwrite && !append) {
      throw new Error(`File '${filePath}' already exists and neither overwrite nor append is true`);
    }
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    if (atomic) {
      if (!overwrite || append) throw new Error("Atomic writes require overwrite without append");
      const existingMode = exists && process.platform !== "win32"
        ? (await fsp.stat(filePath)).mode & 0o777
        : null;
      const temp = path.join(path.dirname(filePath), `.gleipnir-${crypto.randomUUID()}.tmp`);
      const file = await fsp.open(temp, "wx", 0o600);
      try {
        try {
          await file.writeFile(content, "utf8");
          await file.sync();
        } finally {
          await file.close();
        }
        if (existingMode !== null) {
          await fsp.chmod(temp, existingMode);
        }
        if (expected!==undefined && await fsp.readFile(filePath,"utf8")!==expected)
          throw Error("Patch conflict. Re-analyze the file.");
        await fsp.rename(temp, filePath);
      } catch (error) {
        await fsp.unlink(temp).catch(() => {});
        throw error;
      }
    } else if (append) {
      await fsp.appendFile(filePath, content, "utf8");
    } else {
      await fsp.writeFile(filePath, content, "utf8");
    }
  }

  async fsListDir(dirPath: string): Promise<DirEntry[]> {
    const entries = await fsp.readdir(dirPath, { withFileTypes: true });
    const out: DirEntry[] = [];
    for (const ent of entries) {
      const full = path.join(dirPath, ent.name);
      let size = 0;
      let modified_ms = 0;
      let is_dir = ent.isDirectory();
      try {
        const st = await fsp.stat(full);
        size = st.size;
        modified_ms = Math.floor(st.mtimeMs);
        is_dir = st.isDirectory();
      } catch {
        // ignore broken symlink
      }
      out.push({ name: ent.name, path: full, is_dir, size, modified_ms });
    }
    out.sort((a, b) => {
      if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
      return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    });
    return out;
  }

  async insideWorkspace(root:string, target:string) {
    if (target.split(/[\\/]/).includes("..")) return false;
    const base = await fsp.realpath(root);
    let current = path.resolve(target);
    for (;;) {
      try { await fsp.lstat(current); }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT" || path.dirname(current) === current) return false;
        current = path.dirname(current);
        continue;
      }
      const rel = path.relative(base, await fsp.realpath(current));
      return !path.isAbsolute(rel) && !/^\.\.(?:[\\/]|$)/.test(rel);
    }
  }

  async publicGet(input:string, agent:string, signal?: AbortSignal) {
    const url = new URL(input);
    if (/^[\d.]+$|:/.test(url.hostname) || url.username || url.password || !/^https?:$/.test(url.protocol)) throw Error("Invalid web URL");
    const abort = AbortSignal.any([AbortSignal.timeout(15000), ...(signal ? [signal] : [])]);
    return new Promise<Response>((resolve,reject) => {
      const req = (url.protocol === "https:" ? httpsGet : httpGet)(url, {
        family:4, signal:abort, headers:{"user-agent":agent},
        lookup(host,_opts,cb) {
          lookup(host,{family:4}).then(({address}) => {
            if (/^(?:0|10|127|169\.254|172\.(?:1[6-9]|2\d|3[01])|192\.(?:0|168)|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])|198\.1[89]|22[4-9]|2[3-5]\d)\./.test(address))
              cb(Error("Public web addresses only"),"",4);
            else cb(null,address,4);
          },e=>cb(e,"",4));
        }
      },res=>{
        const chunks:Buffer[]=[];
        let size=0;
        res.on("error",reject);
        res.on("data",(b:Buffer)=>{
          size+=b.length;
          if(size>4194304) res.destroy(Error("Page exceeds 4 MiB"));
          else chunks.push(b);
        });
        res.on("end",()=> {
          const status=res.statusCode ?? 500;
          resolve(new Response([204,205,304].includes(status)?null:Buffer.concat(chunks).toString("utf8"),{status}));
        });
      });
      req.on("error",reject);
    });
  }

  async fsStat(targetPath: string): Promise<FileStat> {
    try {
      const st = await fsp.stat(targetPath);
      return {
        exists: true,
        is_dir: st.isDirectory(),
        is_file: st.isFile(),
        size: st.size,
        modified_ms: Math.floor(st.mtimeMs),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return { exists: false, is_dir: false, is_file: false, size: 0, modified_ms: 0 };
    }
  }

  async fsRemoveFile(targetPath: string): Promise<void> {
    await fsp.unlink(targetPath);
  }

  async fsWriteBinary(filePath: string, base64Data: string): Promise<void> {
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    const buf = Buffer.from(base64Data.trim(), "base64");
    await fsp.writeFile(filePath, buf);
  }

  async fsReadBinaryBase64(filePath: string, maxBytes = 10 * 1024 * 1024): Promise<string> {
    const st = await fsp.stat(filePath);
    if (st.size > maxBytes) {
      throw new Error(`File '${filePath}' (${st.size} bytes) exceeds max limit of ${maxBytes} bytes`);
    }
    const buf = await fsp.readFile(filePath);
    return buf.toString("base64");
  }

  private async walkFiles(root: string, out: string[], maxFiles = 10000): Promise<void> {
    if (out.length >= maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(root, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (out.length >= maxFiles) break;
      if (ent.isDirectory()) {
        if (ent.name === ".git" || ent.name === "node_modules" || ent.name === "target") continue;
        await this.walkFiles(path.join(root, ent.name), out, maxFiles);
      } else if (ent.isFile()) {
        out.push(path.join(root, ent.name));
      }
    }
  }

  async searchText(
    root: string,
    pattern: string,
    isRegex = false,
    glob?: string,
    maxResults = 200,
  ): Promise<SearchMatch[]> {
    const re = isRegex
      ? new RegExp(pattern)
      : new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const globRe = glob ? globToRegex(glob) : null;
    const files: string[] = [];
    await this.walkFiles(root, files);
    const matches: SearchMatch[] = [];

    for (const file of files) {
      if (matches.length >= maxResults) break;
      if (globRe) {
        const rel = path.relative(root, file).replace(/\\/g, "/");
        const base = path.basename(file);
        if (!globRe.test(rel) && (glob!.includes("/") || !globRe.test(base))) continue;
      }
      let buf: Buffer;
      try {
        const st = await fsp.stat(file);
        if (st.size > 5 * 1024 * 1024) continue;
        buf = await fsp.readFile(file);
      } catch {
        continue;
      }
      if (isBinaryBuffer(buf)) continue;
      const lines = buf.toString("utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i])) {
          matches.push({ path: file, line: i + 1, text: lines[i].slice(0, 400) });
          if (matches.length >= maxResults) break;
        }
      }
    }
    return matches;
  }

  async findFiles(root: string, glob: string, maxResults = 500): Promise<string[]> {
    const globRe = globToRegex(glob);
    const files: string[] = [];
    await this.walkFiles(root, files);
    const out: string[] = [];
    for (const file of files) {
      if (out.length >= maxResults) break;
      const rel = path.relative(root, file).replace(/\\/g, "/");
      const base = path.basename(file);
      if (globRe.test(rel) || (!glob.includes("/") && globRe.test(base))) {
        out.push(file);
      }
    }
    return out;
  }

  async shellStart(command: string, cwd: string): Promise<string> {
    const taskId = crypto.randomUUID();
    const wrapped = `[Console]::OutputEncoding=[Text.Encoding]::UTF8; $OutputEncoding=[Text.Encoding]::UTF8; ${command}`;
    const proc = spawn(process.platform==="win32"?"powershell.exe":"/bin/bash",
      process.platform==="win32"?["-NoProfile", "-NonInteractive", "-Command", wrapped]:["--noprofile","--norc","-c",command], {
      detached:process.platform!=="win32",
      cwd,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const task: NodeShellTask = {
      command,
      cwd,
      proc,
      running: true,
      exitCode: null,
      output: "",
    };
    await once(proc, "spawn");
    proc.on("error", () => { task.running = false; });
    this.shellTasks.set(taskId, task);

    const append = (stream: "stdout" | "stderr", str: string) => {
      task.output += str;
      if (task.output.length > RING_LIMIT) {
        task.output = task.output.slice(task.output.length - RING_LIMIT);
      }
      for (const cb of this.shellOutputListeners) {
        cb({ task_id: taskId, stream, chunk: str });
      }
    };

    proc.stdout?.setEncoding("utf8").on("data", (d: string) => append("stdout", d));
    proc.stderr?.setEncoding("utf8").on("data", (d: string) => append("stderr", d));
    proc.on("close", (code: number | null) => {
      task.running = false;
      task.exitCode = code ?? -1;
      for (const cb of this.shellExitListeners) {
        cb({ task_id: taskId, code: task.exitCode ?? -1 });
      }
    });

    return taskId;
  }

  async shellWriteStdin(taskId: string, input: string): Promise<void> {
    const task = this.shellTasks.get(taskId);
    if (!task) throw new Error(`Unknown task_id: ${taskId}`);
    if (!task.proc.stdin || task.proc.stdin.destroyed) {
      throw new Error("Task stdin is closed");
    }
    task.proc.stdin.write(input);
  }

  async shellKill(taskId: string): Promise<void> {
    const task = this.shellTasks.get(taskId);
    if (!task) throw new Error(`Unknown task_id: ${taskId}`);
    if (task.running && task.proc.pid) killTree(task.proc.pid);
  }

  async shellStatus(taskId: string): Promise<ShellTaskStatus> {
    const task = this.shellTasks.get(taskId);
    if (!task) throw new Error(`Unknown task_id: ${taskId}`);
    return {
      task_id: taskId,
      command: task.command,
      cwd: task.cwd,
      running: task.running,
      exit_code: task.exitCode,
      output: task.output,
    };
  }

  async shellList(): Promise<ShellTaskStatus[]> {
    return Array.from(this.shellTasks.entries()).map(([id, task]) => ({
      task_id: id,
      command: task.command,
      cwd: task.cwd,
      running: task.running,
      exit_code: task.exitCode,
      output: task.output,
    }));
  }

  async onShellOutput(cb: (ev: ShellOutputEvent) => void): Promise<UnlistenFn> {
    this.shellOutputListeners.add(cb);
    return () => this.shellOutputListeners.delete(cb);
  }

  async onShellExit(cb: (ev: ShellExitEvent) => void): Promise<UnlistenFn> {
    this.shellExitListeners.add(cb);
    return () => this.shellExitListeners.delete(cb);
  }

  async mcpSpawn(
    id: string,
    command: string,
    args: string[],
    env?: Record<string, string>,
    cwd?: string,
  ): Promise<void> {
    await this.mcpKill(id);
    if (process.platform === "win32" && !path.extname(command)) {
      const dirs=(env?.PATH ?? process.env.PATH ?? "").split(path.delimiter).filter(d=>path.isAbsolute(d));
      command = dirs.flatMap(d=>[".exe",".cmd",".bat"].map(ext=>path.resolve(d,command+ext)))
        .find(p=>fs.existsSync(p)) ?? command;
    }
    const batch = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
    if (batch && [command,...args].some(v=>/[%!&|<>^"\r\n]/.test(v))) throw Error("Unsafe batch argument");
    const proc = batch
        ? (() => {
            const joined = args.map((a) => (a.includes(" ") ? `"${a}"` : a)).join(" ");
            const cmdLine = joined ? `""${command}" ${joined}"` : `""${command}""`;
            return spawn("cmd.exe", ["/d", "/s", "/c", cmdLine], {
              cwd: cwd || undefined,
              env: { ...process.env, ...(env ?? {}) },
              windowsVerbatimArguments: true,
              windowsHide: true,
              stdio: ["pipe", "pipe", "pipe"],
            });
          })()
        : spawn(command, args, {
            detached:process.platform!=="win32",
            cwd: cwd || undefined,
            env: { ...process.env, ...(env ?? {}) },
            windowsHide: true,
            stdio: ["pipe", "pipe", "pipe"],
          });

    await once(proc, "spawn");
    proc.on("error", () => {});
    proc.stderr?.resume();
    this.mcpProcs.set(id, proc);

    let buf = "";
    proc.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      if (this.mcpProcs.get(id) !== proc) return;
      buf += chunk;
      if (buf.length > 16777216) { if (proc.pid) killTree(proc.pid); else proc.kill(); return; }
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const line of lines) {
        for (const cb of this.mcpMsgListeners) {
          cb({ id, line });
        }
      }
    });
    // Drain stderr
    proc.stderr?.resume();
    proc.on("close", (code: number | null) => {
      if (this.mcpProcs.get(id) !== proc) return;
      this.mcpProcs.delete(id);
      for (const cb of this.mcpExitListeners) {
        cb({ id, code: code ?? -1 });
      }
    });
  }

  async mcpSend(id: string, line: string): Promise<void> {
    const proc = this.mcpProcs.get(id);
    if (!proc || !proc.stdin) throw new Error(`MCP server '${id}' is not running`);
    proc.stdin.write(line.endsWith("\n") ? line : `${line}\n`);
  }

  async mcpKill(id: string): Promise<void> {
    const proc = this.mcpProcs.get(id);
    if (proc) {
      this.mcpProcs.delete(id);
      if (proc.pid) killTree(proc.pid);
    }
  }

  async onMcpMessage(cb: (ev: McpMessageEvent) => void): Promise<UnlistenFn> {
    this.mcpMsgListeners.add(cb);
    return () => this.mcpMsgListeners.delete(cb);
  }

  async onMcpExit(cb: (ev: McpExitEvent) => void): Promise<UnlistenFn> {
    this.mcpExitListeners.add(cb);
    return () => this.mcpExitListeners.delete(cb);
  }

  async systemResources() {
    const output = await promisify(execFile)("nvidia-smi", [
      "--query-gpu=memory.free,memory.total", "--format=csv,noheader,nounits", "-i", "0",
    ], { timeout: 2000, windowsHide: true }).catch(() => null);
    const [free, total] = output?.stdout.trim().split(",").map(Number) ?? [];
    let ramFree = Math.floor(os.freemem() / 1048576);
    let ramTotal = Math.floor(os.totalmem() / 1048576);
    if (process.platform === "linux") {
      try {
        const meminfo = fs.readFileSync("/proc/meminfo", "utf8");
        const avail = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB/m)?.[1];
        if (avail) ramFree = Math.floor(Number(avail) / 1024);
        const cgLine = fs.readFileSync("/proc/self/cgroup", "utf8").match(/^0::(\/.*)$/m)?.[1] ?? "/";
        const cgRoot = "/sys/fs/cgroup";
        let dir = path.join(cgRoot, cgLine.replace(/^\/+/, ""));
        while (dir.startsWith(cgRoot)) {
          try {
            const maxRaw = fs.readFileSync(path.join(dir, "memory.max"), "utf8").trim();
            if (maxRaw !== "max") {
              const maxBytes = Number(maxRaw);
              const curBytes = Number(fs.readFileSync(path.join(dir, "memory.current"), "utf8").trim()) || 0;
              let reclaim = 0;
              try {
                const statText = fs.readFileSync(path.join(dir, "memory.stat"), "utf8");
                const m = statText.match(/^inactive_file\s+(\d+)/m);
                if (m) reclaim = Number(m[1]) || 0;
              } catch { /* ignore */ }
              if (Number.isFinite(maxBytes)) {
                ramTotal = Math.min(ramTotal, Math.floor(maxBytes / 1048576));
                ramFree = Math.min(ramFree, Math.floor(Math.max(0, maxBytes - Math.max(0, curBytes - reclaim)) / 1048576));
              }
            }
          } catch { /* ignore */ }
          if (dir === cgRoot) break;
          const parent = path.dirname(dir);
          if (parent === dir) break;
          dir = parent;
        }
      } catch { /* fallback to os.freemem() */ }
    }
    return {
      ramFree,
      ramTotal,
      vramFree: Number.isFinite(free) ? free : null,
      vramTotal: Number.isFinite(total) ? total : null,
    };
  }

  async modelStart(scriptPath: string, args: string[], writeLogs?: boolean): Promise<number> {
    if (this.modelPid) return this.modelPid;
    if (!fs.existsSync(scriptPath)) {
      throw new Error(`Model launch script not found: ${scriptPath}`);
    }
    const ext = path.extname(scriptPath).toLowerCase();
    const isBatch = process.platform === "win32" && (ext === ".cmd" || ext === ".bat");
    if (isBatch && [scriptPath, ...args].some(v => /[%!&|<>^"\r\n]/.test(v))) {
      throw Error("Unsafe batch argument");
    }
    this.logging = writeLogs === true;
    let logFd: number | "ignore" = "ignore";
    if (this.logging) {
      const logsDir = path.join(await this.getAppDataDir(), "logs");
      await fsp.mkdir(logsDir, { recursive: true });
      logFd = fs.openSync(path.join(logsDir, "model.log"), "w");
    }

    let proc: ChildProcess;
    try {
      if (isBatch) {
        const joinedArgs = args.map((a) => (a.includes(" ") ? `"${a}"` : a)).join(" ");
        const cmdLine = joinedArgs ? `""${scriptPath}" ${joinedArgs}"` : `""${scriptPath}""`;
        proc = spawn("cmd.exe", ["/d", "/s", "/c", cmdLine], {
          cwd: path.dirname(scriptPath),
          windowsVerbatimArguments: true,
          windowsHide: true,
          detached: true,
          stdio: ["ignore", logFd, logFd],
        });
      } else {
        proc = spawn(scriptPath, args, {
          cwd: path.dirname(scriptPath),
          windowsHide: true,
          detached: true,
          stdio: ["ignore", logFd, logFd],
        });
      }
    } finally {
      if (typeof logFd === "number") fs.closeSync(logFd);
    }
    await once(proc, "spawn");
    proc.on("error", () => {});
    proc.unref();
    const pid = proc.pid ?? 0;
    this.modelPid = pid;
    proc.on("exit", () => {
      if (this.modelPid === proc.pid) this.modelPid = null;
    });
    return pid;
  }

  async modelStop(): Promise<boolean> {
    if (!this.modelPid) return false;
    const pid = this.modelPid;
    this.modelPid = null;
    killTree(pid);
    return true;
  }

  async modelLogTail(lines = 100): Promise<string> {
    if (!this.logging) return "";
    const logPath = path.join(await this.getAppDataDir(), "logs", "model.log");
    if (!fs.existsSync(logPath)) return "";
    const text = await fsp.readFile(logPath, "utf8");
    const all = text.split(/\r?\n/);
    return all.slice(Math.max(0, all.length - lines)).join("\n");
  }

  fetch(input: string, init?: RequestInit): Promise<Response> {
    return globalThis.fetch(input, init);
  }
}
