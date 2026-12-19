use base64::Engine;
use serde::{Deserialize, Serialize};
use std::process::Stdio;
use std::sync::Mutex;
use tauri::{State, ipc::Channel};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::Command,
    sync::oneshot,
};

#[derive(Default)]
pub struct Setup(Mutex<Option<oneshot::Sender<()>>>);

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    Install,
    Pack,
    Convert,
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

#[tauri::command]
pub fn basalt_cancel(state: State<'_, Setup>) {
    if let Some(tx) = state.0.lock().unwrap().take() {
        let _ = tx.send(());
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
        *active = Some(tx);
    }
    let result = tokio::select! {
        result = run(action, root, gguf, donor, progress) => result,
        _ = &mut rx => Err("Cancelled".into()),
    };
    drop(rx);
    // A cancellation already took the sender. Never clear a newer task.
    let mut active = state.0.lock().unwrap();
    if active.as_ref().is_some_and(|tx| tx.is_closed()) {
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
    };
    let mut cmd = Command::new("powershell.exe");
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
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
    }
}
