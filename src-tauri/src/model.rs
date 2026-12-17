use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use tauri::{AppHandle, Manager, State};
use tokio::process::Command;
use tokio::sync::Mutex;

use crate::shell::kill_process_tree;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;
#[cfg(windows)]
const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x00004000;

#[derive(Default)]
struct ModelProcessState {
    pid: Option<u32>,
    log_path: Option<PathBuf>,
}

#[derive(Default)]
pub struct ModelManager {
    inner: Arc<Mutex<ModelProcessState>>,
}

impl ModelManager {
    pub fn stop_sync(&self) {
        let pid = self
            .inner
            .try_lock()
            .ok()
            .and_then(|mut guard| guard.pid.take());
        if let Some(pid) = pid {
            kill_process_tree(pid);
        }
    }
}

fn resolve_log_path(app: &AppHandle) -> Result<PathBuf, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app_data_dir: {}", e))?;
    let logs_dir = data_dir.join("logs");
    fs::create_dir_all(&logs_dir)
        .map_err(|e| format!("Failed to create logs directory: {}", e))?;
    Ok(logs_dir.join("model.log"))
}

pub fn build_model_command(script_path: &str, args: &[String]) -> Command {
    let script = Path::new(script_path);
    let ext = script
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();

    #[cfg(windows)]
    let mut cmd = if ext == "cmd" || ext == "bat" {
        let mut c = Command::new("cmd.exe");
        let joined_args = args
            .iter()
            .map(|a| {
                if a.contains(' ') {
                    format!("\"{}\"", a)
                } else {
                    a.clone()
                }
            })
            .collect::<Vec<_>>()
            .join(" ");
        let raw = if joined_args.is_empty() {
            format!("/d /s /c \"\"{}\"\"", script_path)
        } else {
            format!("/d /s /c \"\"{}\" {}\"", script_path, joined_args)
        };
        c.raw_arg(&raw);
        c
    } else if ext == "ps1" {
        let mut c = Command::new("powershell.exe");
        c.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script_path])
            .args(args);
        c
    } else {
        let mut c = Command::new(script_path);
        c.args(args);
        c
    };

    #[cfg(not(windows))]
    let mut cmd = {
        let _ = ext;
        let mut c = Command::new(script_path);
        c.args(args);
        c
    };

    if let Some(parent) = script.parent() {
        if !parent.as_os_str().is_empty() {
            cmd.current_dir(parent);
        }
    }

    cmd
}

#[tauri::command]
pub async fn model_start(
    app: AppHandle,
    state: State<'_, ModelManager>,
    script_path: String,
    args: Vec<String>,
) -> Result<u32, String> {
    {
        let guard = state.inner.lock().await;
        if let Some(pid) = guard.pid {
            return Ok(pid);
        }
    }

    let script = Path::new(&script_path);
    if !script.exists() {
        return Err(format!("Model launch script not found: {}", script_path));
    }

    let log_path = resolve_log_path(&app)?;
    let mut log_file = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&log_path)
        .map_err(|e| format!("Failed to open model log '{}': {}", log_path.display(), e))?;
    let _ = writeln!(log_file, "=== Starting model: {} {:?} ===", script_path, args);
    let _ = log_file.flush();

    let stdout_file = log_file
        .try_clone()
        .map_err(|e| format!("Failed to clone log file handle: {}", e))?;

    let mut cmd = build_model_command(&script_path, &args);

    cmd.stdin(Stdio::null())
        .stdout(Stdio::from(stdout_file))
        .stderr(Stdio::from(log_file));

    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to launch model script: {}", e))?;

    let pid = child.id().unwrap_or(0);
    let log_path_wait = log_path.clone();
    {
        let mut guard = state.inner.lock().await;
        guard.pid = Some(pid);
        guard.log_path = Some(log_path);
    }

    let inner_arc = state.inner.clone();
    tokio::spawn(async move {
        let status = child.wait().await;
        let exit_desc = match status {
            Ok(s) => format!("{:?}", s.code()),
            Err(e) => format!("wait error: {}", e),
        };
        if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&log_path_wait) {
            let _ = writeln!(f, "\n=== Model process exited (code: {}) ===", exit_desc);
        }
        let mut guard = inner_arc.lock().await;
        if guard.pid == Some(pid) {
            guard.pid = None;
        }
    });

    Ok(pid)
}

#[tauri::command]
pub async fn model_stop(
    state: State<'_, ModelManager>,
    port: Option<u16>,
) -> Result<bool, String> {
    let tracked_pid = {
        let mut guard = state.inner.lock().await;
        guard.pid.take()
    };

    tokio::task::spawn_blocking(move || {
        let self_pid = std::process::id();
        let mut pids: Vec<u32> = Vec::new();
        if let Some(pid) = tracked_pid {
            if pid > 4 && pid != self_pid {
                pids.push(pid);
            }
        }
        if let Some(p) = port {
            if p > 0 {
                for listener_pid in find_listening_pids_on_port(p) {
                    if listener_pid > 4 && listener_pid != self_pid && !pids.contains(&listener_pid)
                    {
                        pids.push(listener_pid);
                    }
                }
            }
        }

        for pid in &pids {
            kill_process_tree(*pid);
        }
        !pids.is_empty()
    })
    .await
    .map_err(|e| format!("Failed to stop model process: {}", e))
}

pub fn parse_netstat_listening_pids(output: &str, target_port: u16) -> Vec<u32> {
    let self_pid = std::process::id();
    let mut pids = Vec::new();
    for line in output.lines() {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 5 {
            continue;
        }
        if !parts[0].eq_ignore_ascii_case("TCP") {
            continue;
        }
        if !parts[3].eq_ignore_ascii_case("LISTENING") {
            continue;
        }
        let local_addr = parts[1];
        let Some((_, port_str)) = local_addr.rsplit_once(':') else {
            continue;
        };
        let Ok(port) = port_str.parse::<u16>() else {
            continue;
        };
        if port != target_port {
            continue;
        }
        let Ok(pid) = parts[4].parse::<u32>() else {
            continue;
        };
        if pid <= 4 || pid == self_pid || pids.contains(&pid) {
            continue;
        }
        pids.push(pid);
    }
    pids
}

#[cfg(windows)]
fn find_listening_pids_on_port(port: u16) -> Vec<u32> {
    use std::os::windows::process::CommandExt;
    let mut cmd = std::process::Command::new("netstat");
    cmd.args(["-ano", "-p", "TCP"]);
    cmd.creation_flags(CREATE_NO_WINDOW);
    match cmd.output() {
        Ok(out) => {
            let text = String::from_utf8_lossy(&out.stdout);
            parse_netstat_listening_pids(&text, port)
        }
        Err(_) => Vec::new(),
    }
}

#[cfg(not(windows))]
fn find_listening_pids_on_port(_port: u16) -> Vec<u32> {
    Vec::new()
}

#[tauri::command]
pub async fn model_log_tail(
    app: AppHandle,
    state: State<'_, ModelManager>,
    lines: Option<usize>,
) -> Result<String, String> {
    let path = {
        let guard = state.inner.lock().await;
        guard.log_path.clone()
    };
    let log_path = match path {
        Some(p) => p,
        None => resolve_log_path(&app)?,
    };
    let n = lines.unwrap_or(100);
    tokio::task::spawn_blocking(move || {
        if !log_path.exists() {
            return Ok(String::new());
        }
        let bytes = fs::read(&log_path)
            .map_err(|e| format!("Failed to read model log: {}", e))?;
        let text = String::from_utf8_lossy(&bytes);
        let all_lines: Vec<&str> = text.lines().collect();
        let start = all_lines.len().saturating_sub(n);
        Ok(all_lines[start..].join("\n"))
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_cmd_raw_arg_with_spaces_in_path() {
        let dir = std::env::temp_dir().join(format!("gleipnir model test {}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let script = dir.join("Start Test Model.cmd");
        let out_file = dir.join("args_out.txt");
        fs::write(
            &script,
            format!("@echo off\r\necho %* > \"{}\"\r\n", out_file.display()),
        )
        .unwrap();

        let mut cmd = build_model_command(
            &script.to_string_lossy(),
            &["--server-only".to_string(), "--port".to_string(), "8088".to_string()],
        );
        cmd.creation_flags(CREATE_NO_WINDOW);
        let status = cmd.status().await.unwrap();
        assert!(status.success());

        let echoed = fs::read_to_string(&out_file).unwrap();
        assert!(echoed.contains("--server-only"));
        assert!(echoed.contains("--port 8088"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_parse_netstat_listening_pids() {
        let sample = "\
Active Connections

  Proto  Local Address          Foreign Address        State           PID
  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1120
  TCP    127.0.0.1:8088         0.0.0.0:0              LISTENING       43210
  TCP    127.0.0.1:8088         127.0.0.1:54321        ESTABLISHED     43210
  TCP    127.0.0.1:80880        0.0.0.0:0              LISTENING       99999
  TCP    [::1]:8088             [::]:0                 LISTENING       43211
  TCP    0.0.0.0:8088           0.0.0.0:0              LISTENING       0
";
        let pids = parse_netstat_listening_pids(sample, 8088);
        assert_eq!(pids, vec![43210, 43211]);
    }
}
