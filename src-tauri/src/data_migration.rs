use std::{
    fs, io,
    path::{Path, PathBuf},
};

pub(crate) const LEGACY_ID: &str = "com.denis.gleipnir";

fn is_populated_dir(path: &Path) -> io::Result<bool> {
    match path.symlink_metadata() {
        Ok(m) if m.is_dir() && !linked(&m) => Ok(fs::read_dir(path)?.next().transpose()?.is_some()),
        Ok(_) => Err(io::Error::other("Unsafe data directory")),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

// Run before WebKit/WebView creates or opens its profile. Rename in place so
// permissions, SQLite sidecars, hidden files and large workspaces move together.
fn migrate(parent: &Path, id: &str) -> io::Result<()> {
    let old = parent.join(LEGACY_ID);
    let new = parent.join(id);
    if old == new {
        return Ok(());
    }
    // Check target first so a migrated profile is never locked out by a stale or
    // compatibility symlink/file left at the legacy path.
    let mut new_exists = false;
    match new.symlink_metadata() {
        Ok(m) if !m.is_dir() || linked(&m) => {
            return Err(io::Error::other("Unsafe data directory"));
        }
        Ok(_) => {
            // Never merge two profiles, even if the old app was reopened.
            if fs::read_dir(&new)?.next().transpose()?.is_some() {
                return Ok(());
            }
            new_exists = true;
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => (),
        Err(e) => return Err(e),
    }
    let meta = match old.symlink_metadata() {
        Ok(m) => m,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    if !meta.is_dir() || linked(&meta) {
        return Err(io::Error::other(
            "Legacy data path is not a regular directory",
        ));
    }
    if new_exists
        && let Err(e) = fs::remove_dir(&new)
        && e.kind() != io::ErrorKind::NotFound
    {
        if is_populated_dir(&new).unwrap_or(false) {
            return Ok(());
        }
        return Err(e);
    }
    if let Err(e) = fs::rename(&old, &new) {
        // Another instance launching concurrently may have completed the rename.
        if is_populated_dir(&new).unwrap_or(false) {
            return Ok(());
        }
        return Err(e);
    }
    Ok(())
}

fn linked(m: &fs::Metadata) -> bool {
    // Reject symlinks and NTFS junctions, but allow non-link reparse points
    // such as OneDrive cloud placeholders and CompactOS WOF attributes.
    m.is_symlink()
}

pub fn report_fatal(msg: &str) {
    eprintln!("{msg}");
    #[cfg(windows)]
    {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::UI::WindowsAndMessaging::{MB_ICONERROR, MB_OK, MessageBoxW};

        let text: Vec<u16> = OsStr::new(msg).encode_wide().chain(Some(0)).collect();
        let title: Vec<u16> = OsStr::new("Gleipnir").encode_wide().chain(Some(0)).collect();
        unsafe {
            MessageBoxW(
                std::ptr::null_mut(),
                text.as_ptr(),
                title.as_ptr(),
                MB_OK | MB_ICONERROR,
            );
        }
    }
}

pub fn before_start(id: &str) -> io::Result<()> {
    let dir = dirs::data_dir().ok_or_else(|| io::Error::other("Missing data directory"))?;
    migrate(&dir, id)?;
    // Secondary webview/cache locations are optional and can be read-only.
    let mut seen: Vec<PathBuf> = vec![dir];
    for other in [
        dirs::data_local_dir(),
        dirs::config_dir(),
        dirs::cache_dir(),
    ]
    .into_iter()
    .flatten()
    {
        if seen.iter().any(|p| p == &other) {
            continue;
        }
        seen.push(other.clone());
        if migrate(&other, id).is_err() {
            eprintln!("Gleipnir: could not move a secondary cache directory");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn moves_profile_once_without_overwriting_a_second_profile() {
        let base = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let old = base.join(LEGACY_ID);
        let new = base.join("new");
        migrate(&base, "new").unwrap();
        assert!(!new.exists());
        fs::create_dir_all(old.join("conversations")).unwrap();
        fs::create_dir(&new).unwrap();
        fs::write(old.join("conversations/example.json"), b"preserve").unwrap();
        fs::write(old.join("storage-wal"), [0, 255]).unwrap();
        migrate(&base, "new").unwrap();
        assert!(!old.exists());
        migrate(&base, "new").unwrap();
        fs::create_dir(&old).unwrap();
        fs::write(old.join("storage-wal"), b"other").unwrap();
        migrate(&base, "new").unwrap();
        assert_eq!(fs::read(old.join("storage-wal")).unwrap(), b"other");
        assert_eq!(fs::read(new.join("storage-wal")).unwrap(), [0, 255]);
        assert_eq!(
            fs::read(new.join("conversations/example.json")).unwrap(),
            b"preserve"
        );
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn populated_target_is_not_locked_out_by_file_at_legacy_path() {
        let base = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let old = base.join(LEGACY_ID);
        let new = base.join("new");
        fs::create_dir_all(&new).unwrap();
        fs::write(new.join("settings.json"), b"{}").unwrap();
        fs::write(&old, b"stale-marker").unwrap();
        migrate(&base, "new").unwrap();
        assert_eq!(fs::read(new.join("settings.json")).unwrap(), b"{}");
        fs::remove_dir_all(base).unwrap();
    }
}
