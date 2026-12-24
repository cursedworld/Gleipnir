use std::{fs, io, path::Path};

pub(crate) const LEGACY_ID: &str = "com.denis.gleipnir";

// Run before WebKit/WebView creates or opens its profile. Rename in place so
// permissions, SQLite sidecars, hidden files and large workspaces move together.
fn migrate(parent: &Path, id: &str) -> io::Result<()> {
    let old = parent.join(LEGACY_ID);
    let new = parent.join(id);
    if old == new {
        return Ok(());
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
    match new.symlink_metadata() {
        Ok(m) if !m.is_dir() || linked(&m) => {
            return Err(io::Error::other("Unsafe data directory"));
        }
        Ok(_) => {
            // Never merge two profiles, even if the old app was reopened.
            if fs::read_dir(&new)?.next().transpose()?.is_some() {
                return Ok(());
            }
            fs::remove_dir(&new)?;
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => (),
        Err(e) => return Err(e),
    }
    fs::rename(old, new)
}

fn linked(m: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        m.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    m.is_symlink()
}

pub fn before_start(id: &str) -> io::Result<()> {
    let dir = dirs::data_dir().ok_or_else(|| io::Error::other("Missing data directory"))?;
    migrate(&dir, id)?;
    // Secondary webview/cache locations are optional and can be read-only.
    for other in [
        dirs::data_local_dir(),
        dirs::config_dir(),
        dirs::cache_dir(),
    ]
    .into_iter()
    .flatten()
    {
        if other != dir && migrate(&other, id).is_err() {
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
}
