//! Detached, partial Git worktrees for local patch workers. The UI passes IDs,
//! never a worktree directory or Git arguments. The patch journal survives a restart.
use crate::checkpoints::{excluded, hash};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::Command,
    sync::Mutex,
    time::Duration,
};
use tauri::{AppHandle, Manager};

type Result<T> = std::result::Result<T, String>;
static LOCK: Mutex<()> = Mutex::new(());
const MAX: u64 = 128 * 1024;
const TOTAL: u64 = 64 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Action {
    Create {
        name: String,
    },
    List,
    Paths {
        id: String,
    },
    Stage {
        id: String,
        path: String,
        original: String,
        content: String,
    },
    Preview {
        id: String,
    },
    Apply {
        id: String,
        token: String,
        checkpoint: String,
    },
    Remove {
        id: String,
    },
}
#[derive(Serialize, Deserialize)]
struct Patch {
    path: String,
    original: String,
    content: String,
}
#[derive(Serialize, Deserialize)]
struct Metadata {
    id: String,
    name: String,
    base: String,
    bytes: u64,
    skipped: usize,
    files: BTreeMap<String, String>,
    registration: String,
    patch: Option<Patch>,
    staged: bool,
    applied: bool,
}
struct Store {
    root: PathBuf,
    app: PathBuf,
    dir: PathBuf,
}
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
fn link(m: &fs::Metadata) -> bool {
    // Windows name-surrogate links (including junctions), not cloud placeholders.
    m.is_symlink()
}
fn real(path: &Path) -> Result<()> {
    if link(&path.symlink_metadata().map_err(err)?) {
        return Err("Linked path rejected".into());
    }
    Ok(())
}
fn reserved_windows_name(part: &str) -> bool {
    let stem = part.split('.').next().unwrap_or(part).to_ascii_uppercase();
    matches!(
        stem.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}
fn allowed(path: &str) -> bool {
    path.len() <= 512
        && !path.contains(['\\', ':', '\n', '\r', '\0'])
        && path.split('/').all(|p| {
            let lower = p.to_ascii_lowercase();
            !p.is_empty()
                && !p.starts_with('.')
                && !p.ends_with([' ', '.'])
                && !excluded(p)
                && !matches!(lower.as_str(), "coverage" | "dist-ssr" | "obj")
                && !reserved_windows_name(p)
                && ![
                    "credentials",
                    "secret",
                    "private_key",
                    "id_rsa",
                    "id_ed25519",
                    ".pem",
                    ".key",
                    ".pfx",
                    ".p12",
                ]
                .iter()
                .any(|s| lower.contains(s))
        })
}
fn target(root: &Path, name: &str) -> Result<PathBuf> {
    if !allowed(name) {
        return Err("Invalid path".into());
    }
    let mut path = root.to_owned();
    for part in name.split('/') {
        path.push(part);
        real(&path)?;
    }
    #[cfg(windows)]
    {
        let canonical = dunce::canonicalize(&path).map_err(err)?;
        let base = dunce::canonicalize(root).map_err(err)?;
        let rel = canonical
            .strip_prefix(&base)
            .map_err(|_| "Path outside root".to_string())?
            .to_string_lossy()
            .replace('\\', "/");
        if rel != name {
            return Err("Case-only rename: restore the original spelling manually first".into());
        }
    }
    Ok(path)
}
fn read(path: &Path) -> Result<String> {
    real(path)?;
    let m = path.metadata().map_err(err)?;
    if !m.is_file() || m.len() > MAX {
        return Err("Not a small text file".into());
    }
    let mut s = String::new();
    fs::File::open(path)
        .map_err(err)?
        .take(MAX + 1)
        .read_to_string(&mut s)
        .map_err(err)?;
    if s.contains('\0') || s.len() as u64 > MAX {
        return Err("Binary or oversized file".into());
    }
    Ok(s)
}
fn git(dir: &Path, args: &[&str]) -> Result<Vec<u8>> {
    let mut cmd = Command::new("git");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    for (name, _) in std::env::vars_os() {
        if name
            .to_string_lossy()
            .to_ascii_uppercase()
            .starts_with("GIT_")
        {
            cmd.env_remove(name);
        }
    }
    #[cfg(windows)]
    let hooks_path = "core.hooksPath=NUL";
    #[cfg(not(windows))]
    let hooks_path = "core.hooksPath=/dev/null";
    let output = cmd
        .current_dir(dir)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_ALLOW_PROTOCOL", "")
        .args([
            "-c",
            hooks_path,
            "-c",
            "core.sshCommand=false",
            "-c",
            "credential.helper=",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.sparseCheckout=false",
            "-c",
            "submodule.recurse=false",
            "-c",
            "gc.auto=0",
            "-c",
            "maintenance.auto=false",
        ])
        .args(args)
        .output()
        .map_err(err)?;
    if !output.status.success() {
        return Err(format!(
            "git {} failed: {}",
            args.first().copied().unwrap_or(""),
            String::from_utf8_lossy(&output.stderr)
                .chars()
                .take(300)
                .collect::<String>()
        ));
    }
    Ok(output.stdout)
}
fn line(dir: &Path, args: &[&str]) -> Result<String> {
    Ok(String::from_utf8(git(dir, args)?)
        .map_err(err)?
        .trim_end()
        .to_string())
}
fn text(path: &Path) -> Result<&str> {
    path.to_str().ok_or_else(|| "Invalid path encoding".into())
}
fn directory(path: &Path) -> Result<()> {
    if !path.try_exists().map_err(err)? {
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            fs::DirBuilder::new()
                .mode(0o700)
                .create(path)
                .map_err(err)?;
        }
        #[cfg(not(unix))]
        fs::create_dir(path).map_err(err)?;
    }
    real(path)
}
fn enough(bytes: u64, free: u64) -> Result<()> {
    if free < bytes + 64 * 1024 * 1024 {
        return Err("Not enough free disk space for a worktree".into());
    }
    Ok(())
}
#[cfg(unix)]
fn space(path: &Path) -> Result<u64> {
    use std::os::unix::ffi::OsStrExt;
    let p = std::ffi::CString::new(path.as_os_str().as_bytes()).map_err(err)?;
    let mut stat = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: statvfs fills the structure on success, and p is null terminated.
    let s = unsafe {
        if libc::statvfs(p.as_ptr(), stat.as_mut_ptr()) != 0 {
            return Err(err(std::io::Error::last_os_error()));
        }
        stat.assume_init()
    };
    Ok((s.f_bavail as u64).saturating_mul(s.f_frsize as u64))
}
#[cfg(windows)]
fn space(path: &Path) -> Result<u64> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetDiskFreeSpaceExW(
            path: *const u16,
            free: *mut u64,
            total: *mut u64,
            unused: *mut u64,
        ) -> i32;
    }
    let p: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let mut free = 0;
    // SAFETY: p has a trailing NUL, only free is requested.
    if unsafe {
        GetDiskFreeSpaceExW(
            p.as_ptr(),
            &mut free,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    } == 0
    {
        return Err(err(std::io::Error::last_os_error()));
    }
    Ok(free)
}
impl Store {
    fn open(workspace: &Path, app: &Path) -> Result<Self> {
        let root = dunce::canonicalize(workspace).map_err(err)?;
        let app = dunce::canonicalize(app).map_err(err)?;
        let parent = app.join("worker-trees");
        if parent.starts_with(&root) || root.starts_with(&parent) {
            return Err("Choose a separate project directory".into());
        }
        directory(&parent)?;
        let dir = parent.join(hash(text(&root)?.as_bytes()));
        directory(&dir)?;
        Ok(Self { root, app, dir })
    }
    fn tree(&self, id: &str) -> PathBuf {
        self.dir.join(id)
    }
    fn record(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}.json"))
    }
    fn load(&self, id: &str) -> Result<Metadata> {
        if uuid::Uuid::parse_str(id).map_err(err)?.to_string() != id {
            return Err("Invalid worker ID".into());
        }
        let path = self.record(id);
        real(&path)?;
        let m: Metadata = serde_json::from_slice(&fs::read(path).map_err(err)?).map_err(err)?;
        if m.id != id {
            return Err("Worker identity mismatch".into());
        }
        let tree = self.tree(id);
        real(&tree)?;
        if read(&tree.join(".git"))? != m.registration {
            return Err("Worktree registration changed".into());
        }
        Ok(m)
    }
    fn save(&self, m: &Metadata) -> Result<()> {
        let data = serde_json::to_vec(m).map_err(err)?;
        crate::fs::write_revision(&self.record(&m.id), &data, None)
    }
    fn info(&self, m: &Metadata) -> Value {
        json!({"id":m.id,"name":m.name,"base":m.base,"root":self.tree(&m.id),"bytes":m.bytes,
      "files":m.files.len(),"skipped":m.skipped,"applied":m.applied,"path":m.patch.as_ref().map(|p|&p.path)})
    }
    fn create(&self, name: String) -> Result<Value> {
        let top = line(&self.root, &["rev-parse", "--show-toplevel"])?;
        if dunce::canonicalize(top).map_err(err)? != self.root {
            return Err("Select the Git repository root".into());
        }
        let base = line(&self.root, &["rev-parse", "--verify", "HEAD^{commit}"])?;
        let data = git(&self.root, &["ls-tree", "-rz", "--full-tree", &base])?;
        let mut paths = vec![];
        #[cfg(windows)]
        let mut seen_lower = BTreeSet::new();
        let (mut bytes, mut skipped) = (0, 0);
        for row in data.split(|b| *b == 0).filter(|r| !r.is_empty()) {
            let Some((mode, path)) = std::str::from_utf8(row)
                .ok()
                .and_then(|s| s.split_once('\t'))
            else {
                skipped += 1;
                continue;
            };
            if !mode.starts_with("100") || !allowed(path) {
                skipped += 1;
                continue;
            }
            #[cfg(windows)]
            if !seen_lower.insert(path.to_ascii_lowercase()) {
                skipped += 1;
                continue;
            }
            let Ok(file) = target(&self.root, path) else {
                skipped += 1;
                continue;
            };
            let Ok(meta) = file.metadata() else {
                skipped += 1;
                continue;
            };
            if !meta.is_file() || meta.len() > MAX {
                skipped += 1;
                continue;
            }
            bytes += meta.len();
            if bytes > TOTAL || paths.len() >= 8000 {
                return Err("Worktree budget exceeded (64 MiB / 8000 files)".into());
            }
            paths.push(path);
        }
        if paths.is_empty() {
            return Err("No eligible tracked files".into());
        }
        enough(bytes + paths.len() as u64 * 4096, space(&self.dir)?)?;
        let id = uuid::Uuid::new_v4().to_string();
        let tree = self.tree(&id);
        let tree_str = text(&tree)?;
        git(
            &self.root,
            &["worktree", "add", "--detach", "--no-checkout", "--", tree_str, &base],
        )?;
        let cleanup = || {
            let _ = git(&self.root, &["worktree", "remove", "--force", "--", tree_str]);
            let _ = fs::remove_dir_all(&tree);
            let _ = fs::remove_file(self.record(&id));
        };
        let populated = (|| -> Result<Metadata> {
            let mut m = Metadata {
                id: id.clone(),
                name: name.chars().take(96).collect(),
                base,
                bytes: 0,
                skipped,
                files: BTreeMap::new(),
                registration: read(&tree.join(".git"))?,
                patch: None,
                staged: false,
                applied: false,
            };
            // No checkout filters or executable hooks. Mirror current tracked text including unsaved-to-Git edits.
            self.save(&m)?;
            git(&tree, &["read-tree", &m.base])?;
            for name in paths {
                let Ok(s) = read(&target(&self.root, name)?) else {
                    m.skipped += 1;
                    continue;
                };
                let path = tree.join(name);
                if let Some(parent) = path.parent() {
                    fs::create_dir_all(parent).map_err(err)?;
                }
                fs::File::create_new(path)
                    .map_err(err)?
                    .write_all(s.as_bytes())
                    .map_err(err)?;
                m.bytes += s.len() as u64;
                m.files.insert(name.into(), hash(s.as_bytes()));
            }
            self.save(&m)?;
            if m.files.is_empty() {
                return Err("No eligible tracked text files".into());
            }
            Ok(m)
        })();
        match populated {
            Ok(m) => Ok(self.info(&m)),
            Err(e) => {
                cleanup();
                Err(e)
            }
        }
    }
    fn list(&self) -> Result<Vec<Metadata>> {
        let mut result = vec![];
        for file in fs::read_dir(&self.dir).map_err(err)?.flatten() {
            if let Some(id) = file
                .file_name()
                .to_str()
                .and_then(|s| s.strip_suffix(".json"))
                && let Ok(row) = self.load(id)
            {
                result.push(row);
            }
        }
        result.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(result)
    }
    fn remove(&self, m: &Metadata) -> Result<()> {
        let tree = self.tree(&m.id);
        let admin = line(&tree, &["rev-parse", "--absolute-git-dir"])?;
        let common = line(
            &self.root,
            &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        )?;
        if dunce::canonicalize(&admin).map_err(err)?
            != dunce::canonicalize(Path::new(&common).join("worktrees").join(&m.id)).map_err(err)?
            || line(&tree, &["rev-parse", "HEAD"])? != m.base
            || line(&tree, &["rev-parse", "--abbrev-ref", "HEAD"])? != "HEAD"
            || line(&tree, &["write-tree"])? != line(&tree, &["rev-parse", "HEAD^{tree}"])?
        {
            return Err("Git state changed. Worktree retained.".into());
        }
        let mut files = m.files.clone();
        files.insert(".git".into(), hash(m.registration.as_bytes()));
        let mut dirs = BTreeSet::new();
        for path in files.keys() {
            for p in Path::new(path).ancestors().skip(1) {
                dirs.insert(tree.join(p));
            }
        }
        let mut seen = 0;
        for dir in dirs.iter() {
            real(dir)?;
            for entry in fs::read_dir(dir).map_err(err)? {
                let file = entry.map_err(err)?.path();
                real(&file)?;
                if dirs.contains(&file) {
                    continue;
                }
                let name = text(file.strip_prefix(&tree).map_err(err)?)?.replace('\\', "/");
                let content = read(&file)?;
                seen += 1;
                let staged = m
                    .patch
                    .as_ref()
                    .is_some_and(|p| p.path == name && p.content == content);
                if !staged && files.get(&name) != Some(&hash(content.as_bytes())) {
                    return Err(format!(
                        "Unrecognized file or external edits: {name}. Worktree retained."
                    ));
                }
            }
        }
        if seen != files.len() {
            return Err("Missing files. Worktree retained.".into());
        }
        // Only this exact registered detached worktree, after checking even ignored files.
        git(
            &self.root,
            &["worktree", "remove", "--force", "--", text(&tree)?],
        )?;
        fs::remove_file(self.record(&m.id)).map_err(err)
    }
    fn run(&self, action: Action) -> Result<Value> {
        match action {
            Action::Create { name } => self.create(name),
            Action::Paths { id } => Ok(json!(self.load(&id)?.files.keys().collect::<Vec<_>>())),
            Action::List => Ok(Value::Array(
                self.list()?.iter().map(|m| self.info(m)).collect(),
            )),
            Action::Stage {
                id,
                path,
                original,
                content,
            } => {
                let mut m = self.load(&id)?;
                if m.patch.is_some()
                    || content == original
                    || content.len() as u64 > MAX
                    || content.contains('\0')
                    || m.files.get(&path) != Some(&hash(original.as_bytes()))
                {
                    return Err("Invalid or stale worker edit".into());
                }
                let file = target(&self.tree(&id), &path)?;
                if read(&file)? != original {
                    return Err("Worker file changed".into());
                }
                m.patch = Some(Patch {
                    path,
                    original,
                    content,
                });
                self.save(&m)?;
                let write_res = {
                    let p = m.patch.as_ref().unwrap();
                    crate::fs::write_revision(&file, p.content.as_bytes(), Some(&p.original))
                };
                if let Err(e) = write_res {
                    m.patch = None;
                    let _ = self.save(&m);
                    return Err(e);
                }
                m.staged = true;
                self.save(&m)?;
                Ok(self.info(&m))
            }
            Action::Preview { id } => {
                let m = self.load(&id)?;
                let p = m.patch.as_ref().ok_or("No patch")?;
                let live = read(&target(&self.root, &p.path)?)?;
                let (start, end) = span(&p.original, &p.content);
                let mut peers = vec![];
                for other in self.list()? {
                    if other.id == id || other.applied {
                        continue;
                    }
                    if let Some(q) = other.patch
                        && q.path == p.path
                    {
                        let (a, b) = span(&q.original, &q.content);
                        peers.push(
                            json!({"name":other.name,"id":other.id,"start":a+1,"end":b.max(a+1),
                    "conflict":q.original!=p.original||overlap(start,end,a,b)}),
                        );
                    }
                }
                let merged = merge(&p.original, &p.content, &live);
                let token = merged.as_ref().ok().map(|v| approval(&live, v));
                let diff = similar::TextDiff::configure()
                    .timeout(Duration::from_millis(100))
                    .diff_lines(&p.original, &p.content)
                    .unified_diff()
                    .context_radius(3)
                    .to_string();
                let working = if live != p.original {
                    similar::TextDiff::configure()
                        .timeout(Duration::from_millis(100))
                        .diff_lines(&p.original, &live)
                        .unified_diff()
                        .context_radius(2)
                        .to_string()
                } else {
                    String::new()
                };
                Ok(
                    json!({"start":start+1,"end":end.max(start+1),"peers":peers,"token":token,"diff":diff,"working":working,"conflict":merged.err()}),
                )
            }
            Action::Apply {
                id,
                token,
                checkpoint,
            } => {
                let mut m = self.load(&id)?;
                let p = m.patch.as_ref().ok_or("No proposal")?;
                // A crash can leave the durable journal ahead of the file write.
                let worker_file = target(&self.tree(&id), &p.path)?;
                let worker_content = read(&worker_file)?;
                if m.applied
                    || (worker_content != p.content && (m.staged || worker_content != p.original))
                {
                    return Err("Worker edit changed or already applied".into());
                }
                let live = read(&target(&self.root, &p.path)?)?;
                let merged = merge(&p.original, &p.content, &live)?;
                if approval(&live, &merged) != token {
                    return Err("Files changed after preview. Review again.".into());
                }
                if worker_content != p.content {
                    crate::fs::write_revision(
                        &worker_file,
                        p.content.as_bytes(),
                        Some(&p.original),
                    )?;
                }
                crate::checkpoints::install_patch(
                    &self.root,
                    &self.app,
                    &checkpoint,
                    &p.path,
                    &live,
                    &merged,
                )?;
                m.applied = true;
                self.save(&m)?;
                Ok(self.info(&m))
            }
            Action::Remove { id } => {
                self.remove(&self.load(&id)?)?;
                Ok(Value::Null)
            }
        }
    }
}

fn approval(live: &str, merged: &str) -> String {
    hash(format!("{live}\0{merged}").as_bytes())
}
fn span(base: &str, other: &str) -> (usize, usize) {
    let a: Vec<_> = base.split_inclusive('\n').collect();
    let b: Vec<_> = other.split_inclusive('\n').collect();
    let start = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let tail = a[start..]
        .iter()
        .rev()
        .zip(b[start..].iter().rev())
        .take_while(|(x, y)| x == y)
        .count();
    (start, a.len() - tail)
}
fn overlap(a: usize, b: usize, x: usize, y: usize) -> bool {
    if a == b || x == y {
        a <= y && x <= b
    } else {
        a < y && x < b
    }
}
fn merge(base: &str, proposal: &str, live: &str) -> Result<String> {
    if live == proposal {
        return Err("Already present".into());
    }
    if live == base {
        return Ok(proposal.into());
    }
    let a: Vec<_> = base.split_inclusive('\n').collect();
    let b: Vec<_> = proposal.split_inclusive('\n').collect();
    let mut current: Vec<_> = live.split_inclusive('\n').collect();
    let (start, end) = span(base, proposal);
    let mut shift = 0isize;
    // Diff the same '\n'-delimited slices as span() so standalone '\r' cannot shift line indices.
    let changes = similar::TextDiff::configure()
        .timeout(Duration::from_millis(100))
        .diff_slices(&a, &current);
    for op in changes.ops() {
        if op.tag() == similar::DiffTag::Equal {
            continue;
        }
        let r = op.old_range();
        if overlap(start, end, r.start, r.end) {
            return Err(format!("Conflict L{}–{}", start + 1, end.max(start + 1)));
        }
        if r.end <= start {
            shift += op.new_range().len() as isize - r.len() as isize;
        }
    }
    let s = start.checked_add_signed(shift).ok_or("Invalid line")?;
    let e = s + end - start;
    if current.get(s..e) != Some(&a[start..end]) {
        return Err("Line conflict".into());
    }
    current.splice(s..e, b[start..b.len() - (a.len() - end)].iter().copied());
    let result = current.concat();
    if result == live {
        return Err("No change".into());
    }
    Ok(result)
}

#[tauri::command]
pub async fn worktree(app: AppHandle, workspace: String, action: Action) -> Result<Value> {
    let dir = app.path().app_data_dir().map_err(err)?;
    tokio::task::spawn_blocking(move || {
        let _guard = LOCK.lock().map_err(err)?;
        Store::open(Path::new(&workspace), &dir)?.run(action)
    })
    .await
    .map_err(err)?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn overlaps_preserve_other_lines() {
        assert_eq!(
            merge("a\nb\nc\n", "a\nx\nc\n", "new\na\nb\nd\n").unwrap(),
            "new\na\nx\nd\n"
        );
        assert_eq!(
            merge(
                "a\rb\rc\nd\ne\n",
                "a\rb\rc\nd\nINSERT\ne\n",
                "a\rb\rc\nNEW1\nNEW2\nd\ne\n"
            )
            .unwrap(),
            "a\rb\rc\nNEW1\nNEW2\nd\nINSERT\ne\n"
        );
        assert!(merge("a\nb", "a\nc", "a\nd").is_err());
        assert!(merge("a\n", "a\nb\n", "a\nc\n").is_err());
        assert!(enough(42, 0).is_err());
        for path in [
            "../a",
            "a/.git/hooks/foo",
            "/root",
            "C:/test",
            ".env",
            "a\\b",
            "src/CON.txt",
            "coverage/report.json",
        ] {
            assert!(!allowed(path));
        }
    }
    #[test]
    fn real_git_two_workers_conflict_recovery_and_owned_cleanup() {
        let base = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let root = base.join("project space");
        let app = base.join("app");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir(&app).unwrap();
        let store = Store::open(&root, &app).unwrap();
        assert!(store.create("no git".into()).is_err());
        git(&root, &["init"]).unwrap();
        fs::write(root.join("a.ts"), "one\ntwo\n").unwrap();
        fs::write(root.join("b.ts"), "keep").unwrap();
        fs::write(root.join(".env"), "private").unwrap();
        git(&root, &["add", "."]).unwrap();
        git(
            &root,
            &[
                "-c",
                "user.name=Tester",
                "-c",
                "user.email=tests@example.invalid",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-m",
                "fixture",
            ],
        )
        .unwrap();
        fs::write(root.join("a.ts"), "one\nlocal\n").unwrap();
        let mut ids = vec![];
        for who in ["left", "right"] {
            let a = store.create(who.into()).unwrap();
            let id = a["id"].as_str().unwrap().to_owned();
            assert!(!store.tree(&id).join(".env").exists());
            store
                .run(Action::Stage {
                    id: id.clone(),
                    path: "a.ts".into(),
                    original: "one\nlocal\n".into(),
                    content: format!("{who}\nlocal\n"),
                })
                .unwrap();
            ids.push(id);
        }
        // Simulate power loss immediately after journaling a proposal.
        let mut interrupted = store.load(&ids[0]).unwrap();
        interrupted.staged = false;
        store.save(&interrupted).unwrap();
        fs::write(store.tree(&ids[0]).join("a.ts"), "one\nlocal\n").unwrap();
        let store = Store::open(&root, &app).unwrap();
        assert_eq!(store.list().unwrap().len(), 2);
        let view = store.run(Action::Preview { id: ids[0].clone() }).unwrap();
        assert_eq!(view["peers"][0]["conflict"], true);
        let token = view["token"].as_str().unwrap().to_owned();
        assert!(
            store
                .run(Action::Apply {
                    id: ids[0].clone(),
                    token: token.clone(),
                    checkpoint: "bad".into()
                })
                .is_err()
        );
        fs::write(root.join("b.ts"), "user update").unwrap();
        let checkpoint = crate::checkpoints::test_worker_checkpoint(&root, &app);
        fs::write(root.join("a.ts"), "one\nnew\n").unwrap();
        assert!(
            store
                .run(Action::Apply {
                    id: ids[0].clone(),
                    token,
                    checkpoint: checkpoint.clone()
                })
                .is_err()
        );
        let view = store.run(Action::Preview { id: ids[0].clone() }).unwrap();
        store
            .run(Action::Apply {
                id: ids[0].clone(),
                token: view["token"].as_str().unwrap().into(),
                checkpoint,
            })
            .unwrap();
        assert_eq!(read(&root.join("a.ts")).unwrap(), "left\nnew\n");
        assert_eq!(read(&root.join("b.ts")).unwrap(), "user update");
        assert!(store.run(Action::Preview { id: ids[1].clone() }).unwrap()["token"].is_null());
        let extra = store.tree(&ids[1]).join("extra");
        fs::write(&extra, "retain").unwrap();
        assert!(store.run(Action::Remove { id: ids[1].clone() }).is_err());
        assert!(extra.exists());
        fs::remove_file(extra).unwrap();
        for id in ids {
            store.run(Action::Remove { id }).unwrap();
        }
        assert!(root.join(".git").is_dir());
        fs::remove_dir_all(base).unwrap();
    }
}
