use serde::Serialize;
use std::collections::{HashMap, VecDeque};
use std::process::Stdio;
use std::sync::{Arc, Mutex as StdMutex};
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
    stdin: Option<Arc<Mutex<ChildStdin>>>,
    #[cfg(windows)]
    job: Option<std::os::windows::io::OwnedHandle>,
    started: std::time::Instant,
}

fn decode_chunk(tail: &mut Vec<u8>, bytes: &[u8]) -> String {
    tail.extend_from_slice(bytes);
    let end = match std::str::from_utf8(tail) {
        Err(e) if e.error_len().is_none() => e.valid_up_to(),
        _ => tail.len(),
    };
    let out = String::from_utf8_lossy(&tail[..end]).into_owned();
    tail.drain(..end);
    out
}
#[test]
fn chunked_unicode() {
    let mut tail = vec![];
    let bytes = "Я".as_bytes();
    assert_eq!(decode_chunk(&mut tail, &bytes[..1]), "");
    assert_eq!(decode_chunk(&mut tail, &bytes[1..]), "Я");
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
    tasks: Arc<StdMutex<HashMap<String, ShellTask>>>,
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
    // Each managed Unix child starts its own process group.
    if let Ok(id) = i32::try_from(pid)
        && id > 1
    {
        unsafe {
            libc::kill(-id, libc::SIGKILL);
        }
    }
}

#[tauri::command]
pub async fn shell_start(
    app: AppHandle,
    state: State<'_, ShellManager>,
    command: String,
    cwd: String,
) -> Result<String, String> {
    let task_id = uuid::Uuid::new_v4().to_string();
    #[cfg(windows)]
    let wrapped = format!(
        "[Console]::InputEncoding=[Text.Encoding]::UTF8; [Console]::OutputEncoding=[Text.Encoding]::UTF8; $OutputEncoding=[Text.Encoding]::UTF8; {}",
        command
    );

    #[cfg(windows)]
    let mut cmd = Command::new("powershell.exe");
    #[cfg(windows)]
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", &wrapped]);
    #[cfg(unix)]
    let mut cmd = {
        let mut c = Command::new("/bin/bash");
        c.process_group(0)
            .args(["--noprofile", "--norc", "-c", &command]);
        c
    };
    cmd.current_dir(&cwd)
        .env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn shell: {}", e))?;

    let pid = child.id();
    #[cfg(windows)]
    let job = crate::model::track_process(&child).map_err(|e| {
        let _ = child.start_kill();
        e.to_string()
    })?;
    let stdin = child.stdin.take().map(|s| Arc::new(Mutex::new(s)));
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    {
        let mut guard = state.tasks.lock().unwrap_or_else(|e| e.into_inner());
        while guard.len() >= 256 {
            if let Some(id) = guard
                .iter()
                .filter(|(_, t)| !t.running)
                .min_by_key(|(_, t)| t.started)
                .map(|(id, _)| id.clone())
            {
                guard.remove(&id);
            } else {
                break;
            }
        }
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
                started: std::time::Instant::now(),
                #[cfg(windows)]
                job: Some(job),
            },
        );
    }

    let tasks_arc = state.tasks.clone();
    let tid_out = task_id.clone();
    let app_out = app.clone();
    let stdout_handle = tokio::spawn(async move {
        if let Some(mut reader) = stdout {
            let mut buf = [0u8; 4096];
            let mut tail = Vec::new();
            loop {
                match reader.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let slice = &buf[..n];
                        let chunk = decode_chunk(&mut tail, slice);
                        {
                            let mut guard = tasks_arc.lock().unwrap_or_else(|e| e.into_inner());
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
            let mut tail = Vec::new();
            loop {
                match reader.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let slice = &buf[..n];
                        let chunk = decode_chunk(&mut tail, slice);
                        {
                            let mut guard = tasks_arc_err.lock().unwrap_or_else(|e| e.into_inner());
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
        if let Some(t) = tasks_arc_wait
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get_mut(&tid_wait)
        {
            #[cfg(unix)]
            if let Some(pid) = t.pid {
                kill_process_tree(pid);
            }
            t.pid = None;
            #[cfg(windows)]
            t.job.take();
        }
        let _ = stdout_handle.await;
        let _ = stderr_handle.await;
        let code = status.ok().and_then(|s| s.code()).unwrap_or(-1);
        {
            let mut guard = tasks_arc_wait.lock().unwrap_or_else(|e| e.into_inner());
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
    let pipe = state
        .tasks
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&task_id)
        .and_then(|t| t.stdin.clone())
        .ok_or("Task stdin closed")?;
    write_pipe(pipe, input.as_bytes()).await
}

pub(crate) async fn write_pipe(pipe: Arc<Mutex<ChildStdin>>, bytes: &[u8]) -> Result<(), String> {
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        let mut stream = pipe.lock().await;
        stream.write_all(bytes).await?;
        stream.flush().await
    })
    .await
    .map_err(|_| "stdin timed out")?
    .map_err(|e| e.to_string())
}

impl ShellManager {
    pub fn stop_all_sync(&self) {
        let mut tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        #[cfg(unix)]
        for task in tasks.values_mut() {
            if let Some(pid) = task.pid.take() {
                kill_process_tree(pid);
            }
        }
        tasks.clear();
    }
}

#[tauri::command]
pub async fn shell_kill(state: State<'_, ShellManager>, task_id: String) -> Result<(), String> {
    let mut guard = state.tasks.lock().unwrap_or_else(|e| e.into_inner());
    let task = guard.get_mut(&task_id).ok_or("Unknown task")?;
    if task.running {
        #[cfg(windows)]
        task.job.take();
        #[cfg(not(windows))]
        if let Some(pid) = task.pid.take() {
            kill_process_tree(pid);
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn shell_status(
    state: State<'_, ShellManager>,
    task_id: String,
) -> Result<ShellTaskStatus, String> {
    let guard = state.tasks.lock().unwrap_or_else(|e| e.into_inner());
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
    let guard = state.tasks.lock().unwrap_or_else(|e| e.into_inner());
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

#[cfg(all(test, unix))]
#[tokio::test]
async fn bash_group_closes_inherited_pipes() {
    use tokio::io::AsyncBufReadExt;
    let mut child = Command::new("/bin/bash")
        .process_group(0)
        .args(["-c", "sleep 30 & echo ready; wait"])
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut lines = tokio::io::BufReader::new(child.stdout.take().unwrap()).lines();
    assert_eq!(lines.next_line().await.unwrap().as_deref(), Some("ready"));
    kill_process_tree(child.id().unwrap());
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        assert!(!child.wait().await.unwrap().success());
        assert!(lines.next_line().await.unwrap().is_none());
    })
    .await
    .unwrap();
}
