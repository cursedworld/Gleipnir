use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use serde::Serialize;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;
use std::time::UNIX_EPOCH;

#[derive(Debug, Serialize, Clone)]
pub struct ReadTextResult {
    pub content: String,
    pub total_lines: usize,
    pub has_bom: bool,
}

#[derive(Debug, Serialize, Clone)]
pub struct DirEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified_ms: u64,
}

#[derive(Debug, Serialize, Clone)]
pub struct FileStat {
    pub exists: bool,
    pub is_dir: bool,
    pub is_file: bool,
    pub size: u64,
    pub modified_ms: u64,
}

pub fn is_binary_bytes(bytes: &[u8]) -> bool {
    let check_len = bytes.len().min(8192);
    bytes[..check_len].contains(&0)
}

pub fn read_text_impl(
    path: &str,
    start_line: Option<usize>,
    end_line: Option<usize>,
) -> Result<ReadTextResult, String> {
    use std::io::Read;
    const LIMIT: u64 = 32 * 1024 * 1024;
    let mut bytes = Vec::new();
    fs::File::open(path)
        .and_then(|f| f.take(LIMIT + 1).read_to_end(&mut bytes))
        .map_err(|e| format!("{path}: {e}"))?;
    if bytes.len() as u64 > LIMIT {
        return Err("Text file exceeds 32 MiB".into());
    }
    if is_binary_bytes(&bytes) {
        return Err(format!(
            "Cannot read '{}': file appears to be binary (contains NUL byte)",
            path
        ));
    }

    let decoded =
        std::str::from_utf8(&bytes).map_err(|e| format!("Invalid UTF-8 in '{}': {}", path, e))?;
    let has_bom = decoded.starts_with('\u{feff}');
    let text = decoded.strip_prefix('\u{feff}').unwrap_or(decoded);
    if start_line.is_none() && end_line.is_none() {
        return Ok(ReadTextResult {
            content: text.to_owned(),
            total_lines: text.lines().count(),
            has_bom,
        });
    }

    let lines = text.lines();
    let total_lines = lines.clone().count();
    let start = start_line.unwrap_or(1).max(1);
    let end = end_line.unwrap_or(total_lines).min(total_lines);

    if start > end || total_lines == 0 {
        return Ok(ReadTextResult {
            content: String::new(),
            total_lines,
            has_bom,
        });
    }

    let content =
        lines
            .skip(start - 1)
            .take(end - start + 1)
            .fold(String::new(), |mut out, line| {
                out.push_str(line);
                out.push('\n');
                out
            });
    let content = content.strip_suffix('\n').unwrap_or(&content).to_owned();
    Ok(ReadTextResult {
        content,
        total_lines,
        has_bom,
    })
}

// Keep the previous revision readable until the entire new file is on disk.
pub(crate) fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    write_revision(path, bytes, None)
}

pub(crate) fn write_revision(path: &Path, bytes: &[u8], expected: Option<&str>) -> Result<(), String> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let temp = parent.join(format!(".gleipnir-{}.tmp", uuid::Uuid::new_v4()));
    let mut opts = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts
        .create_new(true)
        .write(true)
        .open(&temp)
        .map_err(|e| format!("{} — {e}", temp.display()))?;
    let result = file.write_all(bytes).and_then(|_| file.sync_all());
    drop(file);
    if let Err(e) = result.and_then(|_| {
        if let Some(old) = expected
            && (fs::metadata(path)?.len() != old.len() as u64 || fs::read(path)? != old.as_bytes())
        {
            return Err(std::io::Error::other(
                "Patch conflict. Re-analyze the file.",
            ));
        }
        #[cfg(unix)]
        if let Ok(meta) = fs::symlink_metadata(path)
            && meta.is_file()
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(
                &temp,
                fs::Permissions::from_mode(meta.permissions().mode() & 0o777),
            )?;
        }
        fs::rename(&temp, path)
    }) {
        let _ = fs::remove_file(temp);
        return Err(format!("{} — {e}", path.display()));
    }
    Ok(())
}

pub fn write_text_impl(
    path: &str,
    content: &str,
    overwrite: bool,
    append: bool,
) -> Result<(), String> {
    if overwrite && append {
        return Err("Cannot set both overwrite and append".to_string());
    }
    let p = Path::new(path);
    if p.exists() && !overwrite && !append {
        return Err(format!(
            "File '{}' already exists and neither overwrite nor append is true",
            path
        ));
    }
    if let Some(parent) = p.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create parent dirs for '{}': {}", path, e))?;
        }
    }

    if append {
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(p)
            .map_err(|e| format!("Failed to open '{}' for append: {}", path, e))?;
        file.write_all(content.as_bytes())
            .map_err(|e| format!("Failed to append to '{}': {}", path, e))?;
    } else {
        OpenOptions::new()
            .write(true)
            .create(true)
            .create_new(!overwrite)
            .truncate(true)
            .open(p)
            .and_then(|mut f| f.write_all(content.as_bytes()))
            .map_err(|e| format!("Failed to write '{}': {}", path, e))?;
    }

    Ok(())
}

pub fn list_dir_impl(path: &str) -> Result<Vec<DirEntry>, String> {
    let entries =
        fs::read_dir(path).map_err(|e| format!("Failed to list directory '{}': {}", path, e))?;
    let mut result = Vec::new();
    for entry in entries.flatten() {
        let meta = entry.metadata().ok();
        let is_dir = meta.as_ref().map(|m| m.is_dir()).unwrap_or(false);
        let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
        let modified_ms = meta
            .as_ref()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let name = entry.file_name().to_string_lossy().to_string();
        let full_path = entry.path().to_string_lossy().to_string();
        result.push(DirEntry {
            name,
            path: full_path,
            is_dir,
            size,
            modified_ms,
        });
    }
    result.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(result)
}

pub fn stat_impl(path: &str) -> Result<FileStat, String> {
    let p = Path::new(path);
    match fs::metadata(p) {
        Ok(meta) => {
            let modified_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            Ok(FileStat {
                exists: true,
                is_dir: meta.is_dir(),
                is_file: meta.is_file(),
                size: meta.len(),
                modified_ms,
            })
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(FileStat {
            exists: false,
            is_dir: false,
            is_file: false,
            size: 0,
            modified_ms: 0,
        }),
        Err(e) => Err(format!("Failed to stat '{}': {}", path, e)),
    }
}

#[tauri::command]
pub async fn fs_read_text(
    path: String,
    start_line: Option<usize>,
    end_line: Option<usize>,
) -> Result<ReadTextResult, String> {
    tokio::task::spawn_blocking(move || read_text_impl(&path, start_line, end_line))
        .await
        .map_err(|e| format!("Task join error: {}", e))?
}

#[tauri::command]
pub async fn fs_write_text(
    path: String,
    content: String,
    overwrite: Option<bool>,
    append: Option<bool>,
    atomic: Option<bool>,
    track: Option<bool>,
    expected: Option<String>,
) -> Result<Option<crate::checkpoints::LineStats>, String> {
    let ow = overwrite.unwrap_or(false);
    let ap = append.unwrap_or(false);
    tokio::task::spawn_blocking(move || {
        let stats = track
            .unwrap_or(false)
            .then(|| crate::checkpoints::LineStats::for_write(Path::new(&path), &content, ap));
        if atomic.unwrap_or(false) {
            if !ow || ap {
                return Err("Atomic writes require overwrite without append".into());
            }
            write_revision(Path::new(&path), content.as_bytes(), expected.as_deref())
        } else {
            write_text_impl(&path, &content, ow, ap)
        }?;
        Ok(stats)
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?
}

#[tauri::command]
pub async fn fs_list_dir(path: String) -> Result<Vec<DirEntry>, String> {
    tokio::task::spawn_blocking(move || list_dir_impl(&path))
        .await
        .map_err(|e| format!("Task join error: {}", e))?
}

#[tauri::command]
pub async fn fs_stat(path: String) -> Result<FileStat, String> {
    tokio::task::spawn_blocking(move || stat_impl(&path))
        .await
        .map_err(|e| format!("Task join error: {}", e))?
}

#[tauri::command]
pub async fn fs_remove_file(path: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        fs::remove_file(&path).map_err(|e| format!("Failed to remove '{}': {}", path, e))
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?
}

pub fn write_binary_impl(path: &str, base64_data: &str) -> Result<(), String> {
    let bytes = BASE64
        .decode(base64_data.trim())
        .map_err(|e| format!("Invalid base64 payload: {}", e))?;
    let p = Path::new(path);
    if let Some(parent) = p.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create parent dirs for '{}': {}", path, e))?;
        }
    }
    fs::write(p, &bytes).map_err(|e| format!("Failed to write binary '{}': {}", path, e))
}

pub fn read_binary_base64_impl(path: &str, max_bytes: usize) -> Result<String, String> {
    let meta = fs::metadata(path).map_err(|e| format!("Failed to stat '{}': {}", path, e))?;
    if meta.len() as usize > max_bytes {
        return Err(format!(
            "File '{}' ({} bytes) exceeds max limit of {} bytes",
            path,
            meta.len(),
            max_bytes
        ));
    }
    let bytes = fs::read(path).map_err(|e| format!("Failed to read '{}': {}", path, e))?;
    Ok(BASE64.encode(bytes))
}

#[tauri::command]
pub async fn fs_write_binary(path: String, base64_data: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || write_binary_impl(&path, &base64_data))
        .await
        .map_err(|e| format!("Task join error: {}", e))?
}

#[tauri::command]
pub async fn fs_read_binary_base64(
    path: String,
    max_bytes: Option<usize>,
) -> Result<String, String> {
    let limit = max_bytes.unwrap_or(10 * 1024 * 1024);
    tokio::task::spawn_blocking(move || read_binary_base64_impl(&path, limit))
        .await
        .map_err(|e| format!("Task join error: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir = env::temp_dir().join(format!("gleipnir_fs_{}_{}", name, uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn revision_conflict_preserves_external_edit() {
        let dir = temp_dir("revision");
        let path = dir.join("file");
        atomic_write(&path, b"external").unwrap();
        assert!(write_revision(&path, b"proposed", Some("original")).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"external");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn preserves_private_executable_mode() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_dir("modes");
        let path = dir.join("run.sh");
        atomic_write(&path, b"first").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
        atomic_write(&path, b"next").unwrap();
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o700
        );
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn atomic_replace_and_failed_rename_leave_no_partial_file() {
        let dir = temp_dir("atomic");
        let file = dir.join("chat.json");
        atomic_write(&file, b"previous contents").unwrap();
        atomic_write(&file, b"new").unwrap();
        assert_eq!(fs::read(&file).unwrap(), b"new");
        let blocked = dir.join("blocked");
        fs::create_dir(&blocked).unwrap();
        assert!(atomic_write(&blocked, b"partial").is_err());
        assert!(blocked.is_dir());
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn full_read_preserves_utf8_format() {
        let dir = temp_dir("format");
        let file = dir.join("format.txt");
        let path = file.to_str().unwrap();
        fs::write(&file, "\u{feff}A\r\nB\r\n").unwrap();
        let result = read_text_impl(path, None, None).unwrap();
        assert!(result.has_bom);
        assert_eq!(result.content, "A\r\nB\r\n");
        assert_eq!(result.total_lines, 2);
        fs::write(&file, [0xff]).unwrap();
        assert!(read_text_impl(path, None, None).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn test_read_line_ranges_and_utf8() {
        let dir = temp_dir("ranges");
        let file = dir.join("sample.txt");
        let path = file.to_string_lossy().to_string();
        write_text_impl(&path, "line1\nпривет\nline3\nline4\nline5", false, false).unwrap();

        let all = read_text_impl(&path, None, None).unwrap();
        assert_eq!(all.total_lines, 5);
        assert_eq!(all.content, "line1\nпривет\nline3\nline4\nline5");

        let slice = read_text_impl(&path, Some(2), Some(4)).unwrap();
        assert_eq!(slice.total_lines, 5);
        assert_eq!(slice.content, "привет\nline3\nline4");

        let clamped = read_text_impl(&path, Some(4), Some(100)).unwrap();
        assert_eq!(clamped.content, "line4\nline5");

        let out_of_range = read_text_impl(&path, Some(10), Some(20)).unwrap();
        assert_eq!(out_of_range.content, "");
        assert_eq!(out_of_range.total_lines, 5);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_rejects_binary_files() {
        let dir = temp_dir("binary");
        let file = dir.join("bin.dat");
        fs::write(&file, b"hello\x00world").unwrap();

        let err = read_text_impl(&file.to_string_lossy(), None, None).unwrap_err();
        assert!(err.contains("binary"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_write_overwrite_append_and_parents() {
        let dir = temp_dir("write");
        let file = dir.join("nested").join("deep").join("f.txt");
        let path = file.to_string_lossy().to_string();

        write_text_impl(&path, "first", false, false).unwrap();
        assert!(write_text_impl(&path, "second", false, false).is_err());

        write_text_impl(&path, "\nsecond", false, true).unwrap();
        let res = read_text_impl(&path, None, None).unwrap();
        assert_eq!(res.content, "first\nsecond");

        write_text_impl(&path, "replaced", true, false).unwrap();
        let res2 = read_text_impl(&path, None, None).unwrap();
        assert_eq!(res2.content, "replaced");

        let stat = stat_impl(&path).unwrap();
        assert!(stat.exists && stat.is_file && !stat.is_dir);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_binary_base64_roundtrip() {
        let dir = temp_dir("bin_b64");
        let file = dir.join("img.png");
        let path = file.to_string_lossy().to_string();
        let raw = vec![0x89u8, 0x50, 0x4E, 0x47, 0x00, 0xFF, 0x10];
        let encoded = BASE64.encode(&raw);

        write_binary_impl(&path, &encoded).unwrap();
        let read_back = read_binary_base64_impl(&path, 1024).unwrap();
        assert_eq!(read_back, encoded);
        assert!(read_binary_base64_impl(&path, 4).is_err());

        let _ = fs::remove_dir_all(&dir);
    }
}

#[tauri::command]
pub fn inside_workspace(root: String, path: String) -> bool {
    let Ok(base) = fs::canonicalize(root) else {
        return false;
    };
    let target = Path::new(&path);
    if target
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return false;
    }
    let mut current = target;
    loop {
        match fs::symlink_metadata(current) {
            Ok(_) => return fs::canonicalize(current).is_ok_and(|real| real.starts_with(&base)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let Some(parent) = current.parent() else {
                    return false;
                };
                current = parent;
            }
            Err(_) => return false,
        }
    }
}

#[cfg(test)]
mod workspace_tests {
    use super::*;

    #[test]
    fn inside_workspace_rejects_parent_dir_and_outside_paths() {
        let base = std::env::temp_dir().join(format!("gleipnir_ws_{}", uuid::Uuid::new_v4()));
        let ws = base.join("project");
        let outside = base.join("outside");
        fs::create_dir_all(&ws).unwrap();
        fs::create_dir_all(&outside).unwrap();

        let root_str = ws.to_string_lossy().to_string();
        assert!(inside_workspace(
            root_str.clone(),
            ws.join("nested/new_file.txt").to_string_lossy().to_string()
        ));
        assert!(!inside_workspace(
            root_str.clone(),
            outside.join("secret.txt").to_string_lossy().to_string()
        ));
        assert!(!inside_workspace(
            root_str.clone(),
            format!("{}/missing/../outside/secret.txt", root_str)
        ));
        assert!(!inside_workspace(
            root_str.clone(),
            format!("{}/missing/../../outside/secret.txt", root_str)
        ));

        let _ = fs::remove_dir_all(&base);
    }
}
