use serde::Serialize;
use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex as StdMutex};
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::process::{ChildStdin, Command};
use tokio::sync::Mutex;

#[cfg(not(windows))]
use crate::shell::kill_process_tree;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[derive(Debug, Serialize, Clone)]
pub struct McpMessageEvent {
    pub id: String,
    pub line: String,
}

#[derive(Debug, Serialize, Clone)]
pub struct McpExitEvent {
    pub id: String,
    pub code: i32,
    pub stderr: Option<String>,
}

struct McpProcess {
    #[cfg(windows)]
    _job: std::os::windows::io::OwnedHandle,
    #[cfg(not(windows))]
    pid: Option<u32>,
    stdin: Arc<Mutex<ChildStdin>>,
    generation: uuid::Uuid,
}
#[cfg(not(windows))]
impl Drop for McpProcess {
    fn drop(&mut self) {
        if let Some(pid) = self.pid.take() {
            kill_process_tree(pid)
        }
    }
}

#[derive(Default)]
pub struct McpManager {
    procs: Arc<StdMutex<HashMap<String, McpProcess>>>,
}

impl McpManager {
    pub fn stop_all_sync(&self) {
        let mut guard = self.procs.lock().unwrap_or_else(|e| e.into_inner());
        guard.clear();
    }
}

#[tauri::command]
pub async fn mcp_spawn(
    app: AppHandle,
    state: State<'_, McpManager>,
    id: String,
    command: String,
    args: Vec<String>,
    env: Option<HashMap<String, String>>,
    cwd: Option<String>,
) -> Result<(), String> {
    state.procs.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
    let generation = uuid::Uuid::new_v4();
    let mut exe = Path::new(&command).to_path_buf();
    #[cfg(windows)]
    if exe.extension().is_none() {
        let dirs = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
            .filter(|p| p.is_absolute())
            .collect::<Vec<_>>();
        exe = dirs
            .iter()
            .flat_map(|d| ["exe", "cmd", "bat"].map(|ext| d.join(&command).with_extension(ext)))
            .find(|p| p.is_file())
            .ok_or_else(|| format!("MCP executable not found: {command}"))?;
    }
    if exe
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat"))
        && args
            .iter()
            .any(|s| s.contains(['%', '!', '&', '|', '<', '>', '^', '"', '\r', '\n']))
    {
        return Err("Unsafe MCP batch argument".into());
    }
    let mut cmd = Command::new(exe);
    #[cfg(unix)]
    cmd.process_group(0);
    cmd.args(&args).kill_on_drop(true);

    if let Some(env_map) = env {
        cmd.envs(env_map);
    }
    if let Some(dir) = cwd {
        if !dir.trim().is_empty() {
            cmd.current_dir(dir);
        }
    }

    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn MCP server '{}': {}", id, e))?;

    #[cfg(not(windows))]
    let pid = child.id();
    #[cfg(windows)]
    let job = crate::model::track_process(&child).map_err(|e| e.to_string())?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "Failed to open MCP stdin".to_string())?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    state.procs.lock().unwrap_or_else(|e| e.into_inner()).insert(
        id.clone(),
        McpProcess {
            #[cfg(not(windows))]
            pid,
            #[cfg(windows)]
            _job: job,
            stdin: Arc::new(Mutex::new(stdin)),
            generation,
        },
    );

    let current = state.procs.clone();
    let id_out = id.clone();
    let app_out = app.clone();
    let stdout_task = tokio::spawn(async move {
        if let Some(out) = stdout {
            let mut reader = BufReader::new(out);
            loop {
                let mut line = String::new();
                const MAX: u64 = 16 * 1024 * 1024;
                match (&mut reader).take(MAX).read_line(&mut line).await {
                    Ok(n) if n > 0 && n < MAX as usize => {}
                    _ => break,
                }
                let active = {
                    let guard = current.lock().unwrap_or_else(|e| e.into_inner());
                    guard
                        .get(&id_out)
                        .is_some_and(|p| p.generation == generation)
                };
                if !active {
                    break;
                }
                let line = line.trim_end().to_owned();
                let _ = app_out.emit(
                    "mcp-message",
                    McpMessageEvent {
                        id: id_out.clone(),
                        line,
                    },
                );
            }
        }
    });

    // Capture trailing stderr (capped at 2048 bytes) so errors are surfaced in UI
    let stderr_buf = Arc::new(Mutex::new(Vec::<u8>::new()));
    let stderr_buf_task = stderr_buf.clone();
    let stderr_task = tokio::spawn(async move {
        if let Some(mut err) = stderr {
            let mut buf = [0u8; 4096];
            while let Ok(n) = err.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                let mut guard = stderr_buf_task.lock().await;
                guard.extend_from_slice(&buf[..n]);
                if guard.len() > 2048 {
                    let excess = guard.len() - 2048;
                    guard.drain(0..excess);
                }
            }
        }
    });

    let procs_wait = state.procs.clone();
    let id_wait = id.clone();
    let app_wait = app.clone();
    tokio::spawn(async move {
        let status = child.wait().await;
        #[cfg(unix)]
        if let Some(proc) = procs_wait
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get_mut(&id_wait)
            && proc.generation == generation
            && let Some(pid) = proc.pid.take()
        {
            kill_process_tree(pid);
        }
        let _ = stdout_task.await;
        let _ = stderr_task.await;

        let code = status.ok().and_then(|s| s.code()).unwrap_or(-1);
        let err_text = {
            let guard = stderr_buf.lock().await;
            let trimmed = String::from_utf8_lossy(&guard).trim().to_string();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            }
        };
        let removed = {
            let mut guard = procs_wait.lock().unwrap_or_else(|e| e.into_inner());
            if guard
                .get(&id_wait)
                .is_none_or(|p| p.generation != generation)
            {
                false
            } else {
                #[cfg(not(windows))]
                if let Some(p) = guard.get_mut(&id_wait) {
                    p.pid = None;
                }
                guard.remove(&id_wait);
                true
            }
        };
        if !removed {
            return;
        }
        let _ = app_wait.emit(
            "mcp-exit",
            McpExitEvent {
                id: id_wait,
                code,
                stderr: err_text,
            },
        );
    });

    Ok(())
}

#[tauri::command]
pub async fn mcp_send(
    state: State<'_, McpManager>,
    id: String,
    line: String,
) -> Result<(), String> {
    let pipe = state
        .procs
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&id)
        .ok_or("MCP server stopped")?
        .stdin
        .clone();
    let payload = if line.ends_with('\n') {
        line
    } else {
        format!("{}\n", line)
    };
    crate::shell::write_pipe(pipe, payload.as_bytes()).await
}

#[tauri::command]
pub async fn mcp_kill(state: State<'_, McpManager>, id: String) -> Result<(), String> {
    state.procs.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
    Ok(())
}
