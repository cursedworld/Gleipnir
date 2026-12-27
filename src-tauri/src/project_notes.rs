//! Local, workspace-scoped notes. The webview never chooses the database path.
use crate::checkpoints::{excluded, hash};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{AppHandle, Manager};

static LOCK: Mutex<()> = Mutex::new(());
const MAX_DB: u64 = 256 * 1024;
const MAX_FILE: u64 = 512 * 1024;
type Result<T> = std::result::Result<T, String>;

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Action {
    Load,
    Store {
        revision: String,
        data: Option<String>,
    },
    Check {
        paths: Vec<String>,
    },
}
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
fn real(p: &Path) -> Result<fs::Metadata> {
    let m = fs::symlink_metadata(p).map_err(err)?;
    // Reject symlinks and NTFS junctions, while allowing OneDrive/CompactOS reparse points.
    if m.is_symlink() {
        return Err("Linked path".into());
    }
    Ok(m)
}
fn read(path: &Path, limit: u64) -> Result<Vec<u8>> {
    let m = real(path)?;
    if !m.is_file() || m.len() > limit {
        return Err("Invalid file size or type".into());
    }
    let mut data = Vec::new();
    fs::File::open(path)
        .map_err(err)?
        .take(limit + 1)
        .read_to_end(&mut data)
        .map_err(err)?;
    if data.len() as u64 > limit || data.contains(&0) || std::str::from_utf8(&data).is_err() {
        return Err("Not a text file".into());
    }
    Ok(data)
}
fn source(root: &Path, relative: &str) -> Result<String> {
    if relative.len() > 320
        || relative.contains(['\\', ':'])
        || relative.chars().any(char::is_control)
    {
        return Err("Invalid path".into());
    }
    let mut p = root.to_owned();
    for part in relative.split('/') {
        let lower = part.to_lowercase();
        if part.is_empty()
            || part.starts_with('.')
            || part.ends_with([' ', '.'])
            || excluded(part)
            || [
                "secret",
                "credential",
                "password",
                "id_rsa",
                "id_ed25519",
                ".pem",
                ".key",
                ".p12",
                ".pfx",
                ".env",
                ".jks",
                ".log",
            ]
            .iter()
            .any(|s| lower.contains(s))
        {
            return Err("Unavailable file".into());
        }
        p.push(part);
        real(&p)?;
    }
    Ok(hash(&read(&p, MAX_FILE)?))
}
fn store_path(app: &Path, root: &Path) -> Result<PathBuf> {
    let name = root.to_str().ok_or("Invalid workspace")?;
    let dir = app.join("project-notes");
    if !dir.try_exists().map_err(err)? {
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&dir).map_err(err)?;
    }
    if !real(&dir)?.is_dir() {
        return Err("Invalid project notes directory".into());
    }
    Ok(dir.join(format!("{}.json", hash(name.as_bytes()))))
}
fn run(app: &Path, workspace: &Path, action: Action) -> Result<Value> {
    if !workspace.is_absolute() {
        return Err("Select project".into());
    }
    let root = dunce::canonicalize(workspace).map_err(err)?;
    if !root.is_dir() || root.parent().is_none() {
        return Err("Select project directory".into());
    }
    if let Action::Check { paths } = action {
        if paths.len() > 64 {
            return Err("Too many sources".into());
        }
        return Ok(json!(
            paths
                .iter()
                .map(|p| source(&root, p).ok())
                .collect::<Vec<_>>()
        ));
    }
    let _guard = LOCK.lock().map_err(err)?;
    let file = store_path(app, &root)?;
    let current = match fs::symlink_metadata(&file) {
        Ok(_) => Some(String::from_utf8(read(&file, MAX_DB)?).map_err(err)?),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(err(e)),
    };
    let actual = current
        .as_ref()
        .map(|s| hash(s.as_bytes()))
        .unwrap_or_default();
    if let Action::Store { revision, data } = action {
        if actual != revision {
            return Err("STALE".into());
        }
        if let Some(s) = data {
            if s.len() as u64 > MAX_DB
                || !serde_json::from_str::<Value>(&s).map_err(err)?.is_object()
            {
                return Err("Invalid project notes".into());
            }
            crate::fs::write_revision(&file, s.as_bytes(), current.as_deref()).map_err(|e| {
                if e.contains("Patch conflict") {
                    "STALE".into()
                } else {
                    e
                }
            })?;
            return Ok(json!({"revision":hash(s.as_bytes()),"data":s}));
        }
        if current.is_some() {
            fs::remove_file(file).map_err(err)?;
        }
        return Ok(json!({"revision":"","data":null}));
    }
    Ok(json!({"revision":actual,"data":current}))
}

#[tauri::command]
pub async fn project_notes(app: AppHandle, workspace: String, action: Action) -> Result<Value> {
    let dir = app.path().app_data_dir().map_err(err)?;
    tokio::task::spawn_blocking(move || run(&dir, Path::new(&workspace), action))
        .await
        .map_err(err)?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn project_scoped_atomic_notes() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let project = dir.join("test project");
        let app = dir.join("data");
        fs::create_dir_all(&project).unwrap();
        let save = || Action::Store {
            revision: String::new(),
            data: Some("{\"schema\":1}".into()),
        };
        let first = run(&app, &project, save()).unwrap();
        assert_eq!(first, run(&app, &project.join("."), Action::Load).unwrap());
        assert!(run(&app, &dir, Action::Load).unwrap()["data"].is_null());
        assert_eq!(run(&app, &project, save()).unwrap_err(), "STALE");
        assert_eq!(fs::read_dir(&project).unwrap().count(), 0);
        run(
            &app,
            &project,
            Action::Store {
                revision: first["revision"].as_str().unwrap().into(),
                data: None,
            },
        )
        .unwrap();
        assert!(run(&app, &project, Action::Load).unwrap()["data"].is_null());
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn evidence_rejects_traversal_links_and_unavailable_text() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("a.ts"), "before").unwrap();
        let before = source(&dir, "a.ts").unwrap();
        fs::write(dir.join("a.ts"), "after").unwrap();
        assert_ne!(source(&dir, "a.ts").unwrap(), before);
        for name in [".env", "test.pem", "private.key", "my.log"] {
            fs::write(dir.join(name), "data").unwrap();
            assert!(source(&dir, name).is_err());
        }
        for invalid in [
            "../a.ts",
            "/a.ts",
            "./a.ts",
            "file:stream",
            "missing",
            "dir\\a",
        ] {
            assert!(source(&dir, invalid).is_err());
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(dir.join("a.ts"), dir.join("alias")).unwrap();
            assert!(source(&dir, "alias").is_err());
        }
        fs::write(dir.join("a.ts"), [0, 42]).unwrap();
        assert!(source(&dir, "a.ts").is_err());
        fs::remove_dir_all(dir).unwrap();
    }
}
