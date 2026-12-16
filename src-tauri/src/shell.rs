use serde::Serialize;
use std::collections::{HashMap, VecDeque};
use std::process::Stdio;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{ChildStdin, Command};
use tokio::sync::Mutex;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;
const RING_BUFFER_LIMIT: usize = 64 * 1024;

#[derive(Debug, Serialize, Clone)]
pub struct ShellOutputEvent {
    pub task_id: String,
    pub stream: String,
    pub chunk: String,
}

#[derive(Debug, Serialize, Clone)]
pub struct ShellExitEvent {
    pub task_id: String,
    pub code: i32,
}

#[derive(Debug, Serialize, Clone)]
pub struct ShellTaskStatus {
    pub task_id: String,
    pub command: String,
    pub cwd: String,
    pub running: bool,
    pub exit_code: Option<i32>,
    pub output: String,
}

struct ShellTask {
    command: String,
    cwd: String,
    pid: Option<u32>,
    running: bool,
    exit_code: Option<i32>,
    buffer: VecDeque<u8>,
    stdin: Option<ChildStdin>,
}

impl ShellTask {
    fn append_output(&mut self, bytes: &[u8]) {
        for &b in bytes {
            if self.buffer.len() >= RING_BUFFER_LIMIT {
                self.buffer.pop_front();
            }
            self.buffer.push_back(b);
        }
    }

    fn output_string(&self) -> String {
        let bytes: Vec<u8> = self.buffer.iter().copied().collect();
        String::from_utf8_lossy(&bytes).to_string()
    }
}

#[derive(Default)]
pub struct ShellManager {
    tasks: Arc<Mutex<HashMap<String, ShellTask>>>,
}

#[cfg(windows)]
pub fn kill_process_tree(pid: u32) {
    let mut cmd = std::process::Command::new("taskkill");
    cmd.args(["/T", "/F", "/PID", &pid.to_string()]);
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(CREATE_NO_WINDOW);
    let _ = cmd.output();
}

#[cfg(not(windows))]
pub fn kill_process_tree(pid: u32) {
    let _ = std::process::Command::new("kill")
        .args(["-9", &pid.to_string()])
        .output();
}

#[tauri::command]
pub async fn shell_start(
    app: AppHandle,
    state: State<'_, ShellManager>,
    command: String,
    cwd: String,
) -> Result<String, String> {
    let task_id = uuid::Uuid::new_v4().to_string();
    let wrapped = format!(
        "[Console]::InputEncoding=[Text.Encoding]::UTF8; [Console]::OutputEncoding=[Text.Encoding]::UTF8; $OutputEncoding=[Text.Encoding]::UTF8; {}",
        command
    );

    let mut cmd = Command::new("powershell.exe");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", &wrapped])
        .current_dir(&cwd)
        .env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn powershell.exe: {}", e))?;

    let pid = child.id();
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    {
        let mut guard = state.tasks.lock().await;
        guard.insert(
            task_id.clone(),
            ShellTask {
                command: command.clone(),
                cwd: cwd.clone(),
                pid,
                running: true,
                exit_code: None,
                buffer: VecDeque::new(),
                stdin,
            },
        );
    }

    let tasks_arc = state.tasks.clone();
    let tid_out = task_id.clone();
    let app_out = app.clone();
    let stdout_handle = tokio::spawn(async move {
        if let Some(mut reader) = stdout {
            let mut buf = [0u8; 4096];
            loop {
                match reader.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let slice = &buf[..n];
                        let chunk = String::from_utf8_lossy(slice).to_string();
                        {
                            let mut guard = tasks_arc.lock().await;
                            if let Some(t) = guard.get_mut(&tid_out) {
                                t.append_output(slice);
                            }
                        }
                        let _ = app_out.emit(
                            "shell-output",
                            ShellOutputEvent {
                                task_id: tid_out.clone(),
                                stream: "stdout".to_string(),
                                chunk,
                            },
                        );
                    }
                }
            }
        }
    });

    let tasks_arc_err = state.tasks.clone();
    let tid_err = task_id.clone();
    let app_err = app.clone();
    let stderr_handle = tokio::spawn(async move {
        if let Some(mut reader) = stderr {
            let mut buf = [0u8; 4096];
            loop {
                match reader.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let slice = &buf[..n];
                        let chunk = String::from_utf8_lossy(slice).to_string();
                        {
                            let mut guard = tasks_arc_err.lock().await;
                            if let Some(t) = guard.get_mut(&tid_err) {
                                t.append_output(slice);
                            }
                        }
                        let _ = app_err.emit(
                            "shell-output",
                            ShellOutputEvent {
                                task_id: tid_err.clone(),
                                stream: "stderr".to_string(),
                                chunk,
                            },
                        );
                    }
                }
            }
        }
    });

    let tasks_arc_wait = state.tasks.clone();
    let tid_wait = task_id.clone();
    let app_wait = app.clone();
    tokio::spawn(async move {
        let status = child.wait().await;
        let _ = stdout_handle.await;
        let _ = stderr_handle.await;
        let code = status.ok().and_then(|s| s.code()).unwrap_or(-1);
        {
            let mut guard = tasks_arc_wait.lock().await;
            if let Some(t) = guard.get_mut(&tid_wait) {
                t.running = false;
                t.exit_code = Some(code);
                t.stdin = None;
            }
        }
        let _ = app_wait.emit(
            "shell-exit",
            ShellExitEvent {
                task_id: tid_wait,
                code,
            },
        );
    });

    Ok(task_id)
}

#[tauri::command]
pub async fn shell_write_stdin(
    state: State<'_, ShellManager>,
    task_id: String,
    input: String,
) -> Result<(), String> {
    let mut guard = state.tasks.lock().await;
    let task = guard
        .get_mut(&task_id)
        .ok_or_else(|| format!("Unknown task_id: {}", task_id))?;
    let stdin = task
        .stdin
        .as_mut()
        .ok_or_else(|| "Task stdin is closed".to_string())?;
    stdin
        .write_all(input.as_bytes())
        .await
        .map_err(|e| format!("Failed to write stdin: {}", e))?;
    stdin
        .flush()
        .await
        .map_err(|e| format!("Failed to flush stdin: {}", e))?;
    Ok(())
}

#[tauri::command]
pub async fn shell_kill(state: State<'_, ShellManager>, task_id: String) -> Result<(), String> {
    let pid = {
        let guard = state.tasks.lock().await;
        let task = guard
            .get(&task_id)
            .ok_or_else(|| format!("Unknown task_id: {}", task_id))?;
        task.pid
    };
    if let Some(pid) = pid {
        tokio::task::spawn_blocking(move || kill_process_tree(pid))
            .await
            .map_err(|e| format!("Kill task join error: {}", e))?;
    }
    Ok(())
}

#[tauri::command]
pub async fn shell_status(
    state: State<'_, ShellManager>,
    task_id: String,
) -> Result<ShellTaskStatus, String> {
    let guard = state.tasks.lock().await;
    let task = guard
        .get(&task_id)
        .ok_or_else(|| format!("Unknown task_id: {}", task_id))?;
    Ok(ShellTaskStatus {
        task_id,
        command: task.command.clone(),
        cwd: task.cwd.clone(),
        running: task.running,
        exit_code: task.exit_code,
        output: task.output_string(),
    })
}

#[tauri::command]
pub async fn shell_list(state: State<'_, ShellManager>) -> Result<Vec<ShellTaskStatus>, String> {
    let guard = state.tasks.lock().await;
    let list = guard
        .iter()
        .map(|(id, task)| ShellTaskStatus {
            task_id: id.clone(),
            command: task.command.clone(),
            cwd: task.cwd.clone(),
            running: task.running,
            exit_code: task.exit_code,
            output: task.output_string(),
        })
        .collect();
    Ok(list)
}
