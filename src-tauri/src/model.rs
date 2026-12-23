use serde::Serialize;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::process::Command;

#[derive(Debug, Serialize, Clone)]
pub struct ModelExitEvent {
    pub pid: u32,
    pub code: Option<i32>,
}

#[cfg(not(windows))]
use crate::shell::kill_process_tree;

#[cfg(windows)]
use std::os::windows::io::{FromRawHandle, OwnedHandle};

#[cfg(windows)]
pub(crate) fn track_process(child: &tokio::process::Child) -> std::io::Result<OwnedHandle> {
    use windows_sys::Win32::System::JobObjects::*;
    let process = child
        .raw_handle()
        .ok_or_else(|| std::io::Error::other("Missing process handle"))?;
    // The job is private and non-inheritable. Closing its last handle stops only our tree.
    unsafe {
        let raw = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if raw.is_null() {
            return Err(std::io::Error::last_os_error());
        }
        let job = OwnedHandle::from_raw_handle(raw);
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            raw,
            JobObjectExtendedLimitInformation,
            (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            std::mem::size_of_val(&info) as u32,
        ) == 0
            || AssignProcessToJobObject(raw, process) == 0
        {
            return Err(std::io::Error::last_os_error());
        }
        Ok(job)
    }
}

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;
#[cfg(windows)]
const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x00004000;

#[derive(Default)]
struct ModelProcessState {
    pid: Option<u32>,
    #[cfg(windows)]
    job: Option<OwnedHandle>,
    log_path: Option<PathBuf>,
}

#[derive(Default)]
pub struct ModelManager {
    inner: Arc<Mutex<ModelProcessState>>,
}

impl ModelProcessState {
    fn stop(&mut self) -> bool {
        #[cfg(windows)]
        {
            self.pid = None;
            self.job.take().is_some()
        }
        #[cfg(not(windows))]
        {
            if let Some(pid) = self.pid.take() {
                kill_process_tree(pid);
                return true;
            }
            false
        }
    }
}

impl ModelManager {
    pub fn stop_sync(&self) {
        let mut state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        state.stop();
    }
}

fn resolve_log_path(app: &AppHandle) -> Result<PathBuf, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app_data_dir: {}", e))?;
    let logs_dir = data_dir.join("logs");
    fs::create_dir_all(&logs_dir).map_err(|e| format!("Failed to create logs directory: {}", e))?;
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
        c.args([
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            script_path,
        ])
        .args(args);
        c
    } else {
        let mut c = Command::new(script_path);
        c.args(args);
        c
    };

    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = if ext == "sh" {
            let mut bash = Command::new("/bin/bash");
            bash.arg(script_path);
            bash
        } else {
            Command::new(script_path)
        };
        c.process_group(0);
        if script
            .file_name()
            .is_some_and(|name| name == "llama-server")
            && let Some(dir) = script.parent()
        {
            let mut paths = vec![dir.to_path_buf()];
            if let Some(existing) = std::env::var_os("LD_LIBRARY_PATH") {
                paths.extend(
                    std::env::split_paths(&existing).filter(|p| !p.as_os_str().is_empty()),
                );
            }
            if let Ok(joined) = std::env::join_paths(&paths) {
                c.env("LD_LIBRARY_PATH", joined);
            } else {
                c.env("LD_LIBRARY_PATH", dir);
            }
        }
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
    write_logs: Option<bool>,
) -> Result<u32, String> {
    let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
    if guard.pid.is_some() {
        return Err("A managed model is still running. Stop it before starting another.".into());
    }

    let script = Path::new(&script_path);
    if !script.exists() {
        return Err(format!("Model launch script not found: {}", script_path));
    }

    if matches!(
        script
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str(),
        "cmd" | "bat"
    ) && std::iter::once(&script_path)
        .chain(&args)
        .any(|v| v.contains(['&', '|', '<', '>', '^', '%', '!', '"', '\r', '\n']))
    {
        return Err("Unsafe batch launcher argument".into());
    }
    let mut cmd = build_model_command(&script_path, &args);
    cmd.stdin(Stdio::null());
    let log_path = if write_logs == Some(true) {
        let path = resolve_log_path(&app)?;
        let file = fs::File::create(&path)
            .map_err(|e| format!("Failed to open model log '{}': {}", path.display(), e))?;
        cmd.stdout(Stdio::from(file.try_clone().map_err(|e| e.to_string())?))
            .stderr(Stdio::from(file));
        Some(path)
    } else {
        cmd.stdout(Stdio::null()).stderr(Stdio::null());
        None
    };

    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to launch model script: {}", e))?;

    let pid = child.id().ok_or("Model exited during launch")?;
    #[cfg(windows)]
    {
        guard.job = Some(track_process(&child).map_err(|err| {
            let _ = child.start_kill();
            format!("Failed to track model process: {err}")
        })?);
    }
    let log_path_wait = log_path.clone();
    guard.pid = Some(pid);
    guard.log_path = log_path;
    drop(guard);

    let inner_arc = state.inner.clone();
    let app_wait = app.clone();
    tokio::spawn(async move {
        let status = child.wait().await;
        let exit_code = status.as_ref().ok().and_then(|s| s.code());
        let exit_desc = match status {
            Ok(s) => format!("{:?}", s.code()),
            Err(e) => format!("wait error: {}", e),
        };
        let was_active = {
            let mut guard = inner_arc.lock().unwrap_or_else(|e| e.into_inner());
            if guard.pid == Some(pid) {
                #[cfg(unix)]
                kill_process_tree(pid);
                guard.pid = None;
                #[cfg(windows)]
                guard.job.take();
                true
            } else {
                false
            }
        };
        if let Some(mut f) =
            log_path_wait.and_then(|path| OpenOptions::new().append(true).open(path).ok())
        {
            let _ = writeln!(f, "\n=== Model process exited (code: {}) ===", exit_desc);
        }
        if was_active {
            let _ = app_wait.emit("model-exit", ModelExitEvent { pid, code: exit_code });
        }
    });

    Ok(pid)
}

#[tauri::command]
pub async fn model_stop(state: State<'_, ModelManager>) -> Result<bool, String> {
    Ok(state.inner.lock().unwrap_or_else(|e| e.into_inner()).stop())
}

#[tauri::command]
pub async fn model_log_tail(
    state: State<'_, ModelManager>,
    lines: Option<usize>,
) -> Result<String, String> {
    let path = {
        let guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.log_path.clone()
    };
    let log_path = match path {
        Some(p) => p,
        None => return Ok(String::new()),
    };
    let n = lines.unwrap_or(100);
    tokio::task::spawn_blocking(move || {
        if !log_path.exists() {
            return Ok(String::new());
        }
        let bytes = fs::read(&log_path).map_err(|e| format!("Failed to read model log: {}", e))?;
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
        let dir =
            std::env::temp_dir().join(format!("gleipnir model test {}", uuid::Uuid::new_v4()));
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
            &[
                "--server-only".to_string(),
                "--port".to_string(),
                "8088".to_string(),
            ],
        );
        cmd.creation_flags(CREATE_NO_WINDOW);
        let status = cmd.status().await.unwrap();
        assert!(status.success());

        let echoed = fs::read_to_string(&out_file).unwrap();
        assert!(echoed.contains("--server-only"));
        assert!(echoed.contains("--port 8088"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn stopping_job_only_terminates_the_owned_child() {
        let idle = || {
            Command::new("cmd.exe")
                .args(["/d", "/q", "/k"])
                .creation_flags(CREATE_NO_WINDOW)
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .spawn()
                .unwrap()
        };
        let mut owned = idle();
        let mut unrelated = idle();
        let mut state = ModelProcessState {
            pid: owned.id(),
            job: Some(track_process(&owned).unwrap()),
            log_path: None,
        };
        assert!(state.stop());
        assert!(!state.stop());
        tokio::time::timeout(std::time::Duration::from_secs(5), owned.wait())
            .await
            .unwrap()
            .unwrap();
        assert!(unrelated.try_wait().unwrap().is_none());
        unrelated.kill().await.unwrap();
    }

    #[test]
    fn stopping_without_a_managed_process_is_a_noop() {
        assert!(!ModelProcessState::default().stop());
    }
}

#[cfg(all(test, unix))]
#[tokio::test]
async fn linux_launcher_keeps_argv_and_library_directory() {
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::PermissionsExt;
    let dir = std::env::temp_dir().join(format!("gleipnir тест {}", uuid::Uuid::new_v4()));
    fs::create_dir(&dir).unwrap();
    // A shell fixture, never the application binary or the packaged server.
    let fixture = dir.join("llama-server");
    fs::write(
        &fixture,
        "#!/bin/bash\nprintf '%s\\n' \"$LD_LIBRARY_PATH\" \"$PWD\" \"$#\" \"$1\" \"$2\"\n",
    )
    .unwrap();
    fs::set_permissions(&fixture, fs::Permissions::from_mode(0o700)).unwrap();
    let path = "/tmp/тест с пробелами/$HOME.gguf";
    let result = build_model_command(fixture.to_str().unwrap(), &["--model".into(), path.into()])
        .output()
        .await
        .unwrap();
    fs::remove_dir_all(&dir).unwrap();
    assert!(result.status.success());
    // Cargo supplies its own search paths. The bundled libraries take precedence
    // while the nonempty inherited entries retain their original order.
    let mut output = result.stdout.splitn(2, |&byte| byte == b'\n');
    let libraries = output.next().unwrap();
    let mut actual = std::env::split_paths(std::ffi::OsStr::from_bytes(libraries));
    assert_eq!(actual.next().as_ref(), Some(&dir));
    let inherited = std::env::var_os("LD_LIBRARY_PATH").unwrap_or_default();
    assert!(actual.eq(std::env::split_paths(&inherited).filter(|p| !p.as_os_str().is_empty())));
    assert_eq!(
        output.next().unwrap(),
        format!("{}\n2\n--model\n{path}\n", dir.display()).as_bytes()
    );
}
