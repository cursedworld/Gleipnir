use base64::Engine as _;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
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

#[derive(Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Engine {
    #[default]
    Ada,
    Ampere,
}

const PACKS: &str = include_str!("basalt_packs.json");

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Pack {
    size: u64,
    header: String,
    draft_size: u64,
    draft_header: String,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Variant {
    #[default]
    Q5,
    Swift,
}

impl Variant {
    fn key(&self) -> &'static str {
        match self {
            Self::Q5 => "q5",
            Self::Swift => "swift",
        }
    }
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
    let catalog: HashMap<String, Pack> = serde_json::from_str(PACKS).expect("embedded packs");
    let size = info.len();
    if !info.is_file()
        || !catalog
            .values()
            .any(|p| p.size == size || p.draft_size == size)
    {
        return "other";
    }
    let mut header = vec![0; 65536];
    if f.read_exact(&mut header).is_err() {
        return "other";
    }
    let hash = hex::encode(Sha256::digest(header));
    for p in catalog.values() {
        if size == p.size && hash == p.header {
            return "original";
        }
        if size == p.draft_size && hash == p.draft_header {
            return "draft";
        }
    }
    "other"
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
    variant: Option<Variant>,
    engine: Option<Engine>,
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
        result = run(action, variant.unwrap_or_default(), engine.unwrap_or_default(), root, gguf, donor, progress) => result,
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
    variant: Variant,
    engine: Engine,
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
    if !cfg!(target_arch = "x86_64") {
        return Err("Basalt setup requires x86-64".into());
    }
    let mut cmd = if cfg!(target_os = "linux") {
        if !matches!(action, Action::Install) {
            return Err("Linux: select an existing .basalt model".into());
        }
        let mut c = Command::new("/bin/bash");
        c.env(
            "GLEIPNIR_LINUX_ADA_SHA256",
            option_env!("GLEIPNIR_LINUX_ADA_SHA256").unwrap_or(""),
        );
        c.env_remove("BASH_ENV").args([
            "--noprofile",
            "--norc",
            "-c",
            &include_str!("basalt_setup.sh").replace("\r\n", "\n"),
        ]);
        c
    } else {
        let mut c = Command::new("powershell.exe");
        c.args([
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
            &script(),
        ]);
        c
    };
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    if matches!(action, Action::Pack | Action::Draft | Action::Restore) {
        cmd.env("GLEIPNIR_DRAFT_CODE", include_str!("basalt_draft.py"));
    }
    cmd.env_remove("GLEIPNIR_ADA_SOURCE")
        .env_remove("GLEIPNIR_ADA_SHA256");
    if let Some(digest) = option_env!("GLEIPNIR_ADA_SHA256") {
        let payload = std::env::current_exe()
            .map_err(|e| e.to_string())?
            .with_file_name("ada")
            .join("basalt-gleipnir-sm89-026.exe");
        cmd.env("GLEIPNIR_ADA_SOURCE", payload)
            .env("GLEIPNIR_ADA_SHA256", digest);
    }
    let mut child = cmd
        .kill_on_drop(true)
        .env(
            "GLEIPNIR_ENGINE",
            match engine {
                Engine::Ada => "ada",
                Engine::Ampere => "ampere",
            },
        )
        .env("GLEIPNIR_ACTION", op)
        .env("GLEIPNIR_PACKS", PACKS)
        .env("GLEIPNIR_VARIANT", variant.key())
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

    let mut lines = BufReader::new(child.stdout.take().unwrap());
    let mut errors = BufReader::new(child.stderr.take().unwrap());
    let mut output = Installation::default();
    let mut last = String::new();
    let (mut out, mut err) = (true, true);
    let (mut stdout_buf, mut stderr_buf) = (Vec::new(), Vec::new());
    while out || err {
        let (line, stdout) = tokio::select! {
            line = lines.read_until(b'\n',&mut stdout_buf), if out => (line, true),
            line = errors.read_until(b'\n',&mut stderr_buf), if err => (line, false),
        };
        if line.map_err(|e| e.to_string())? == 0 {
            if stdout {
                out = false
            } else {
                err = false
            }
            continue;
        };
        let buf = if stdout {
            &mut stdout_buf
        } else {
            &mut stderr_buf
        };
        let line = String::from_utf8_lossy(buf).trim_end().to_owned();
        buf.clear();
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
    fn both_pinned_q5_variants_have_distinct_headers() {
        let catalog: super::HashMap<String, super::Pack> =
            serde_json::from_str(super::PACKS).unwrap();
        let stock = &catalog[super::Variant::default().key()];
        let swift = &catalog[super::Variant::Swift.key()];
        assert_ne!(stock.header, swift.header);
        assert_ne!(stock.draft_header, swift.draft_header);
        for p in catalog.values() {
            assert!(p.draft_size > p.size);
            assert_eq!(hex::decode(&p.draft_header).unwrap().len(), 32);
        }
    }

    #[test]
    fn embedded_setup_fits_windows_command_line() {
        assert!(super::script().len() < 32000);
        let draft = include_str!("basalt_draft.py");
        assert!(draft.is_ascii() && draft.len() < 32000);
    }
}
