use serde::Serialize;
use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, Command};
use tokio::sync::Mutex;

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
    pid: Option<u32>,
    stdin: ChildStdin,
}

#[derive(Default)]
pub struct McpManager {
    procs: Arc<Mutex<HashMap<String, McpProcess>>>,
}

impl McpManager {
    pub fn stop_all_sync(&self) {
        if let Ok(mut guard) = self.procs.try_lock() {
            let drained: Vec<McpProcess> = guard.drain().map(|(_, v)| v).collect();
            for p in drained {
                if let Some(pid) = p.pid {
                    kill_process_tree(pid);
                }
            }
        }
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
    // Kill existing server with same id if any
    if let Some(existing) = state.procs.lock().await.remove(&id) {
        if let Some(pid) = existing.pid {
            let _ = tokio::task::spawn_blocking(move || kill_process_tree(pid)).await;
        }
    }

    let is_abs_exe = {
        let p = Path::new(&command);
        p.is_absolute()
            && p.extension()
                .map(|e| e.eq_ignore_ascii_case("exe"))
                .unwrap_or(false)
    };

    #[cfg(windows)]
    let mut cmd = if is_abs_exe {
        let mut c = Command::new(&command);
        c.args(&args);
        c
    } else {
        let mut c = Command::new("cmd.exe");
        c.args(["/d", "/c", &command]).args(&args);
        c
    };

    #[cfg(not(windows))]
    let mut cmd = {
        let _ = is_abs_exe;
        let mut c = Command::new(&command);
        c.args(&args);
        c
    };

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

    let pid = child.id();
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "Failed to open MCP stdin".to_string())?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    state
        .procs
        .lock()
        .await
        .insert(id.clone(), McpProcess { pid, stdin });

    let id_out = id.clone();
    let app_out = app.clone();
    let stdout_task = tokio::spawn(async move {
        if let Some(out) = stdout {
            let mut lines = BufReader::new(out).lines();
            while let Ok(Some(line)) = lines.next_line().await {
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
        let _ = stdout_task.await;
        let _ = stderr_task.await;
        procs_wait.lock().await.remove(&id_wait);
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
    let mut guard = state.procs.lock().await;
    let proc_entry = guard
        .get_mut(&id)
        .ok_or_else(|| format!("MCP server '{}' is not running", id))?;
    let payload = if line.ends_with('\n') {
        line
    } else {
        format!("{}\n", line)
    };
    proc_entry
        .stdin
        .write_all(payload.as_bytes())
        .await
        .map_err(|e| format!("Failed to send to MCP '{}': {}", id, e))?;
    proc_entry
        .stdin
        .flush()
        .await
        .map_err(|e| format!("Failed to flush MCP '{}': {}", id, e))?;
    Ok(())
}

#[tauri::command]
pub async fn mcp_kill(state: State<'_, McpManager>, id: String) -> Result<(), String> {
    let proc_entry = state.procs.lock().await.remove(&id);
    if let Some(p) = proc_entry {
        if let Some(pid) = p.pid {
            tokio::task::spawn_blocking(move || kill_process_tree(pid))
                .await
                .map_err(|e| format!("MCP kill join error: {}", e))?;
        }
    }
    Ok(())
}
