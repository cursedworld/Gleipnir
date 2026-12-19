use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::Read;
use std::process::Stdio;
use std::sync::Mutex;
use tauri::{State, ipc::Channel};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::Command,
    sync::oneshot,
};

#[derive(Default)]
pub struct Setup(Mutex<Option<Job>>);

struct Job {
    cancel: oneshot::Sender<()>,
    protected: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    Install,
    Pack,
    Convert,
    Draft,
    Restore,
}

#[derive(Serialize, Default)]
pub struct Installation {
    exe: String,
    pack: Option<String>,
}

fn script() -> String {
    let bytes: Vec<_> = include_str!("basalt_setup.ps1")
        .encode_utf16()
        .flat_map(u16::to_le_bytes)
        .collect();
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

// Cheap UI probe. The updater independently verifies the full original before writing.
#[tauri::command]
pub fn basalt_draft_status(pack: String) -> &'static str {
    if std::path::Path::new(&format!("{pack}.draft.pending")).is_file() {
        return "pending";
    }
    let Ok(mut f) = std::fs::File::open(pack) else {
        return "other";
    };
    let Ok(info) = f.metadata() else {
        return "other";
    };
    if !info.is_file() || !matches!(info.len(), 45166188244 | 45686282066) {
        return "other";
    }
    let mut header = vec![0; 65536];
    if f.read_exact(&mut header).is_err() {
        return "other";
    }
    match (info.len(), hex::encode(Sha256::digest(header)).as_str()) {
        (45166188244, "ebbb8d72630a2f94e213cc613c8acf223964f6d37daeabae0a9b2fb057ed258a") => {
            "original"
        }
        (45686282066, "9cae1b191ea71ddd697d8381ae2ffeb8779f414221b857011b7db4e53c9e4519") => {
            "draft"
        }
        _ => "other",
    }
}

#[tauri::command]
pub fn basalt_cancel(state: State<'_, Setup>) {
    let mut active = state.0.lock().unwrap();
    if let Some(job) = active.take_if(|job| !job.protected) {
        let _ = job.cancel.send(());
    }
}

#[tauri::command]
pub async fn basalt_setup(
    state: State<'_, Setup>,
    action: Action,
    root: String,
    gguf: Option<String>,
    donor: Option<String>,
    progress: Channel<String>,
) -> Result<Installation, String> {
    let (tx, mut rx) = oneshot::channel();
    {
        let mut active = state.0.lock().unwrap();
        if active.is_some() {
            return Err("Setup already running".into());
        }
        *active = Some(Job {
            cancel: tx,
            protected: matches!(action, Action::Draft | Action::Restore),
        });
    }
    let result = tokio::select! {
        result = run(action, root, gguf, donor, progress) => result,
        _ = &mut rx => Err("Cancelled".into()),
    };
    drop(rx);
    // A cancellation already took the sender. Never clear a newer task.
    let mut active = state.0.lock().unwrap();
    if active.as_ref().is_some_and(|job| job.cancel.is_closed()) {
        active.take();
    }
    result
}

async fn run(
    action: Action,
    root: String,
    gguf: Option<String>,
    donor: Option<String>,
    progress: Channel<String>,
) -> Result<Installation, String> {
    let op = match action {
        Action::Install => "install",
        Action::Pack => "pack",
        Action::Convert => "convert",
        Action::Draft => "draft",
        Action::Restore => "restore",
    };
    let mut cmd = Command::new("powershell.exe");
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    if matches!(action, Action::Draft | Action::Restore) {
        cmd.env("GLEIPNIR_DRAFT_CODE", include_str!("basalt_draft.py"));
    }
    let mut child = cmd
        .kill_on_drop(true)
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
            &script(),
        ])
        .env("GLEIPNIR_ACTION", op)
        .env("GLEIPNIR_ROOT", root)
        .env("GLEIPNIR_GGUF", gguf.unwrap_or_default())
        .env("GLEIPNIR_DONOR", donor.unwrap_or_default())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    #[cfg(windows)]
    let _job = crate::model::track_process(&child).map_err(|e| e.to_string())?;

    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut errors = BufReader::new(child.stderr.take().unwrap()).lines();
    let mut output = Installation::default();
    let mut last = String::new();
    let (mut out, mut err) = (true, true);
    while out || err {
        let (line, stdout) = tokio::select! {
            line = lines.next_line(), if out => (line, true),
            line = errors.next_line(), if err => (line, false),
        };
        let Some(line) = line.map_err(|e| e.to_string())? else {
            if stdout {
                out = false
            } else {
                err = false
            }
            continue;
        };
        if stdout && line.starts_with("EXE=") {
            output.exe = line[4..].to_owned();
        } else if stdout && line.starts_with("PACK=") {
            output.pack = Some(line[5..].to_owned());
        } else if !line.trim().is_empty() && !line.starts_with("#< CLIXML") {
            last = line.chars().take(512).collect();
            let _ = progress.send(last.clone());
        }
    }
    let status = child.wait().await.map_err(|e| e.to_string())?;
    if !status.success() || output.exe.is_empty() || (op != "install" && output.pack.is_none()) {
        return Err(format!("Basalt ({status}): {last}"));
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    #[test]
    fn embedded_setup_fits_windows_command_line() {
        assert!(super::script().len() < 32000);
        let draft = include_str!("basalt_draft.py");
        assert!(draft.is_ascii() && draft.len() < 32000);
    }
}
