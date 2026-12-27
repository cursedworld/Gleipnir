use crate::fs::atomic_write;
use ignore::WalkBuilder;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs, io,
    path::{Component, Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

const MAX_BYTES: u64 = 2 * 1024 * 1024;
const MAX_TOTAL: u64 = 128 * 1024 * 1024;
const LIMIT: usize = 20;
static LOCK: Mutex<()> = Mutex::new(());
type Result<T> = std::result::Result<T, String>;
type Files = BTreeMap<String, String>;

// A missing key means absent. An empty hash means deliberately skipped, never absent.
#[derive(Serialize, Deserialize)]
struct Snapshot {
    id: String,
    stamp: u64,
    label: String,
    kind: String,
    skipped: usize,
    before: Files,
    after: Option<Files>,
}

#[derive(Deserialize)]
pub struct Selection {
    path: String,
    expected: Option<String>,
    replacement: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Action {
    List,
    Create {
        label: String,
        automatic: bool,
    },
    Finish {
        id: String,
    },
    #[serde(rename = "fileStats")]
    FileStats {
        id: String,
        path: String,
    },
    Changes {
        id: String,
    },
    Preview {
        id: String,
        path: String,
        expected: Option<String>,
    },
    Restore {
        id: String,
        files: Vec<Selection>,
    },
    Delete {
        id: String,
    },
}

pub(crate) fn hash(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

pub(crate) fn link(meta: &fs::Metadata) -> bool {
    // Windows name-surrogate links (including junctions), not cloud placeholders.
    meta.is_symlink()
}

pub(crate) fn excluded(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        ".git"
            | ".hg"
            | ".svn"
            | "node_modules"
            | "target"
            | "dist"
            | ".venv"
            | "__pycache__"
            | ".next"
            | ".cache"
    )
}

#[derive(Default, Serialize)]
pub struct LineStats {
    added: usize,
    removed: usize,
    partial: bool,
}

impl LineStats {
    // Count this write independently from the net checkpoint difference.
    // Unavailable or oversized inputs must never block the write.
    pub fn for_write(path: &Path, content: &str, append: bool) -> Self {
        let unknown = Self {
            partial: true,
            ..Self::default()
        };
        if content.len() as u64 > MAX_BYTES {
            return unknown;
        }
        let mut old = match fs::metadata(path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => Vec::new(),
            Ok(m) if m.is_file() && m.len() <= MAX_BYTES => match fs::read(path) {
                Ok(data) if data.len() as u64 <= MAX_BYTES => data,
                _ => return unknown,
            },
            _ => return unknown,
        };
        let mut stats = Self::default();
        let deadline = Instant::now() + Duration::from_millis(80);
        if append {
            let len = old.len();
            old.extend_from_slice(content.as_bytes());
            stats.include(&old[..len], &old, deadline);
        } else {
            stats.include(&old, content.as_bytes(), deadline);
        }
        stats
    }

    fn include(&mut self, old: &[u8], new: &[u8], deadline: Instant) {
        let (Ok(old), Ok(new)) = (std::str::from_utf8(old), std::str::from_utf8(new)) else {
            self.partial = true;
            return;
        };
        if old.contains('\0') || new.contains('\0') {
            self.partial = true;
            return;
        }
        if old.is_empty() || new.is_empty() {
            self.added += new.lines().count();
            self.removed += old.lines().count();
            return;
        }
        // Bound memory for generated files with millions of tiny lines.
        if old.lines().chain(new.lines()).take(100_001).count() > 100_000 {
            self.partial = true;
            return;
        }
        let end = deadline.min(Instant::now() + Duration::from_millis(80));
        let old = old.replace("\r\n", "\n");
        let new = new.replace("\r\n", "\n");
        let diff = similar::TextDiff::configure()
            .deadline(end)
            .diff_lines(&old, &new);
        if Instant::now() >= end {
            self.partial = true;
            return;
        }
        for op in diff.ops() {
            if op.tag() != similar::DiffTag::Equal {
                self.added += op.new_range().len();
                self.removed += op.old_range().len();
            }
        }
    }
}

struct Store {
    root: PathBuf,
    dir: PathBuf,
}

impl Store {
    fn open(root: &Path, app: &Path) -> Result<Self> {
        let root = root.canonicalize().map_err(|e| e.to_string())?;
        if !root.is_dir() || root.parent().is_none() {
            return Err("Select a project folder".into());
        }
        let key = hash(root.to_string_lossy().as_bytes());
        let dir = app.join("checkpoints").join(key);
        // The checkpoint key uses the canonical absolute workspace path.
        if !dir.try_exists().map_err(|e| e.to_string())?
            && let Ok(base) = app.canonicalize()
            && let (Some(parent), Ok(suffix)) = (base.parent(), root.strip_prefix(&base))
        {
            let prior = parent.join(crate::data_migration::LEGACY_ID).join(suffix);
            let saved = app.join("checkpoints").join(hash(prior.to_string_lossy().as_bytes()));
            if saved.symlink_metadata().is_ok_and(|m| m.is_dir() && !link(&m)) {
                fs::rename(saved, &dir).map_err(|e| e.to_string())?;
            }
        }
        fs::create_dir_all(dir.join("objects")).map_err(|e| e.to_string())?;
        let dir = dir.canonicalize().map_err(|e| e.to_string())?;
        if dir.starts_with(&root) || root.starts_with(&dir) {
            return Err("Checkpoint storage overlaps the project".into());
        }
        Ok(Self { root, dir })
    }

    fn target(&self, relative: &str) -> Result<PathBuf> {
        let mut path = self.root.clone();
        #[cfg(windows)]
        let invalid = relative.is_empty() || relative.contains([':', '\\']);
        #[cfg(not(windows))]
        let invalid = relative.is_empty() || relative.contains('\\');
        if invalid {
            return Err("Invalid project path".into());
        }
        for part in Path::new(relative).components() {
            let Component::Normal(name) = part else {
                return Err("Invalid project path".into());
            };
            if excluded(&name.to_string_lossy()) {
                return Err("Excluded project path".into());
            }
            path.push(name);
            match fs::symlink_metadata(&path) {
                Ok(m) if link(&m) => return Err(format!("Link skipped — {relative}")),
                Ok(_) => (),
                Err(e) if e.kind() == io::ErrorKind::NotFound => (),
                Err(e) => return Err(e.to_string()),
            }
        }
        Ok(path)
    }

    fn read_file(&self, name: &str) -> Result<Option<Vec<u8>>> {
        let path = self.target(name)?;
        match fs::metadata(&path) {
            Ok(m) if m.is_file() && m.len() <= MAX_BYTES => {
                fs::read(path).map(Some).map_err(|e| e.to_string())
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            _ => Err(format!("File unavailable or too large — {name}")),
        }
    }

    fn put(&self, data: &[u8]) -> Result<String> {
        let digest = hash(data);
        let dst = self.dir.join("objects").join(&digest);
        if !dst.is_file() {
            atomic_write(&dst, data)?;
        }
        Ok(digest)
    }

    fn blob(&self, digest: Option<&String>) -> Result<Option<Vec<u8>>> {
        let Some(digest) = digest else {
            return Ok(None);
        };
        if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("Invalid checkpoint hash".into());
        }
        let bytes = fs::read(self.dir.join("objects").join(digest)).map_err(|e| e.to_string())?;
        if hash(&bytes) != *digest {
            return Err("Damaged checkpoint".into());
        }
        Ok(Some(bytes))
    }

    fn scan(&self, persist: bool) -> Result<Files> {
        let mut files = Files::new();
        let mut total = 0;
        let walk = WalkBuilder::new(&self.root)
            .standard_filters(false)
            .follow_links(false)
            .sort_by_file_name(|a, b| a.cmp(b))
            .filter_entry(|e| {
                e.depth() == 0
                    || (!excluded(&e.file_name().to_string_lossy())
                        // Ignore generated directories on new scans only. Older
                        // completed snapshots may still need to restore these.
                        && !(e.file_type().is_some_and(|t| t.is_dir()) && matches!(
                            e.file_name().to_string_lossy().to_ascii_lowercase().as_str(),
                            ".vite" | ".pytest_cache" | "coverage" | "dist-ssr" | "obj"
                        ))
                        && fs::symlink_metadata(e.path()).is_ok_and(|m| !link(&m)))
            })
            .build();
        for entry in walk {
            let entry = entry.map_err(|e| e.to_string())?;
            if !entry.file_type().is_some_and(|t| t.is_file()) {
                continue;
            }
            if files.len() >= 20_000 {
                return Err("Checkpoint limit — 20,000 files".into());
            }
            let raw_name = entry
                .path()
                .strip_prefix(&self.root)
                .map_err(|e| e.to_string())?
                .to_str()
                .ok_or("Unsupported file name")?;
            #[cfg(unix)]
            if raw_name.contains('\\') {
                return Err("Backslash in Unix filename is unsupported for snapshots".into());
            }
            let name = raw_name.replace('\\', "/");
            let size = entry.metadata().map_err(|e| e.to_string())?.len();
            if size > MAX_BYTES || total + size > MAX_TOTAL {
                files.insert(name, String::new());
                continue;
            }
            total += size;
            let data = fs::read(entry.path()).map_err(|e| format!("{name} — {e}"))?;
            if data.len() as u64 != size {
                return Err(format!("File changed during snapshot — {name}"));
            }
            files.insert(
                name,
                if persist {
                    self.put(&data)?
                } else {
                    hash(&data)
                },
            );
        }
        Ok(files)
    }

    fn manifest(&self, id: &str) -> Result<PathBuf> {
        let uuid = Uuid::parse_str(id).map_err(|e| e.to_string())?;
        Ok(self.dir.join(format!("{uuid}.json")))
    }

    fn save(&self, item: &Snapshot) -> Result<()> {
        atomic_write(
            &self.manifest(&item.id)?,
            &serde_json::to_vec(item).map_err(|e| e.to_string())?,
        )
    }

    fn load(&self, id: &str) -> Result<Snapshot> {
        let raw = fs::read(self.manifest(id)?).map_err(|e| e.to_string())?;
        serde_json::from_slice(&raw).map_err(|e| e.to_string())
    }

    fn list(&self) -> Result<Vec<Snapshot>> {
        let mut result = Vec::new();
        for entry in fs::read_dir(&self.dir).map_err(|e| e.to_string())? {
            let path = entry.map_err(|e| e.to_string())?.path();
            if path.extension().is_some_and(|ext| ext == "json") {
                result.push(self.load(&path.file_stem().unwrap().to_string_lossy())?);
            }
        }
        result.sort_by_key(|s| std::cmp::Reverse(s.stamp));
        Ok(result)
    }

    fn prune(&self) -> Result<()> {
        let mut keep = BTreeSet::new();
        for (i, item) in self.list()?.into_iter().enumerate() {
            if i >= LIMIT {
                fs::remove_file(self.manifest(&item.id)?).map_err(|e| e.to_string())?;
            } else {
                keep.extend(item.before.into_values());
                if let Some(after) = item.after {
                    keep.extend(after.into_values());
                }
            }
        }
        for entry in fs::read_dir(self.dir.join("objects"))
            .map_err(|e| e.to_string())?
            .flatten()
        {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.len() == 64 && !keep.contains(&name) {
                fs::remove_file(entry.path()).map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    }

    fn restore(&self, item: Snapshot, files: Vec<Selection>) -> Result<Value> {
        if files.is_empty() {
            return Err("Select files to restore".into());
        }
        let mut undo = Snapshot::new("rollback", item.label.clone(), Files::new());
        // Only allow paths present in the compared versions, even for a manual snapshot.
        let live = if item.after.is_none() {
            Some(self.scan(false)?)
        } else {
            None
        };
        let reference = item
            .after
            .as_ref()
            .or(live.as_ref())
            .ok_or("Missing file list")?;
        #[cfg(windows)]
        {
            // Never treat a case-only rename as an independent creation/deletion.
            let mut names = std::collections::HashMap::new();
            let mut ambiguous = BTreeSet::new();
            for name in item.before.keys().chain(reference.keys()) {
                let key = name.to_uppercase();
                if names
                    .insert(key.clone(), name)
                    .is_some_and(|prev| prev != name)
                {
                    ambiguous.insert(key);
                }
            }
            if files
                .iter()
                .any(|f| ambiguous.contains(&f.path.to_uppercase()))
            {
                return Err(
                    "Case-only rename: restore the original spelling manually first".into(),
                );
            }
        }
        let mut after = Files::new();
        let mut selected = BTreeSet::new();
        for file in &files {
            let name = &file.path;
            if !selected.insert(name) || item.before.get(name).is_some_and(String::is_empty) {
                return Err(format!("Invalid selection — {name}"));
            }
            let current = self.read_file(name)?;
            let expected = current.as_deref().map(hash);
            if expected != file.expected
                || (!reference.contains_key(name) && !item.before.contains_key(name))
                || reference.get(name) != expected.as_ref()
            {
                return Err(format!("File has changed — {name}"));
            }
            if let Some(data) = current {
                let digest = self.put(&data)?;
                self.blob(Some(&digest))?;
                undo.before.insert(name.clone(), digest);
            }
            if let Some(text) = &file.replacement {
                if files.len() != 1
                    || text.len() as u64 > MAX_BYTES
                    || !item.before.contains_key(name)
                    || expected.is_none()
                {
                    return Err("Invalid partial restore".into());
                }
                after.insert(name.clone(), self.put(text.as_bytes())?);
            } else if let Some(digest) = item.before.get(name) {
                self.blob(Some(digest))?;
                after.insert(name.clone(), digest.clone());
            }
        }
        undo.after = Some(after);
        let after = undo.after.as_ref().unwrap();
        let apply =
            |name: &str, expected: Option<&String>, target: Option<&String>| -> Result<()> {
                let path = self.target(name)?;
                if self.read_file(name)?.as_deref().map(hash).as_ref() != expected {
                    return Err(format!("File has changed — {name}"));
                }
                match self.blob(target)? {
                    Some(data) => atomic_write(&path, &data),
                    None if expected.is_none() => Ok(()),
                    None => fs::remove_file(path).map_err(|e| format!("{name} — {e}")),
                }
            };
        let mut done = Vec::new();
        let result = (|| -> Result<()> {
            for file in &files {
                let name = &file.path;
                apply(name, file.expected.as_ref(), after.get(name))?;
                done.push(name.clone());
            }
            self.save(&undo)
        })();
        if let Err(err) = result {
            let mut failed = Vec::new();
            for name in done.into_iter().rev() {
                if apply(&name, after.get(&name), undo.before.get(&name)).is_err() {
                    failed.push(name);
                }
            }
            if failed.is_empty() {
                return Err(err);
            }
            undo.before.retain(|name, _| failed.contains(name));
            undo.after
                .as_mut()
                .unwrap()
                .retain(|name, _| failed.contains(name));
            let saved = self.save(&undo);
            return Err(format!(
                "{err}. Partial restore, check {failed:?}. Recovery checkpoint: {saved:?}"
            ));
        }
        self.prune()?;
        Ok(json!(undo.id))
    }

    fn line_stats(
        &self,
        before: &Files,
        after: &Files,
        names: &BTreeSet<String>,
    ) -> (LineStats, Vec<Value>) {
        let mut stats = LineStats::default();
        let mut files = Vec::with_capacity(names.len());
        let deadline = Instant::now() + Duration::from_millis(600);
        for path in names {
            let mut lines = LineStats::default();
            if Instant::now() >= deadline {
                lines.partial = true;
            } else {
                match (self.blob(before.get(path)), self.blob(after.get(path))) {
                    (Ok(old), Ok(new)) => {
                        lines.include(&old.unwrap_or_default(), &new.unwrap_or_default(), deadline)
                    }
                    _ => lines.partial = true,
                }
            }
            stats.added += lines.added;
            stats.removed += lines.removed;
            stats.partial |= lines.partial;
            files.push(json!({"path": path, "lines": lines}));
        }
        (stats, files)
    }

    fn run(&self, action: Action) -> Result<Value> {
        match action {
            Action::Create {label, automatic} => {
                let item = Snapshot::new(if automatic {"agent"} else {"manual"}, label, self.scan(true)?);
                self.save(&item)?;
                if !automatic {self.prune()?;}
                Ok(json!({"id":item.id,"skipped":item.skipped}))
            }
            Action::Finish{id} => {
                let mut item = self.load(&id)?;
                if item.kind!="agent" || item.after.is_some() {return Err("Not an open checkpoint".into())}
                let mut after = self.scan(true)?;
                let names = changed(&item.before, &after);
                let count = names.len();
                let (lines, files) = self.line_stats(&item.before, &after, &names);
                item.skipped = item.skipped.max(after.values().filter(|s|s.is_empty()).count());
                if count==0 {
                    fs::remove_file(self.manifest(&id)?).map_err(|e|e.to_string())?;
                } else {
                    item.before.retain(|path,_|names.contains(path));
                    after.retain(|path,_|names.contains(path));
                    item.after = Some(after);
                    self.save(&item)?;
                }
                self.prune()?;
                Ok(json!({"count":count,"skipped":item.skipped,"lines":lines,"files":files}))
            }
            Action::FileStats { id, path } => {
                let item = self.load(&id)?;
                if item.kind != "agent" || item.after.is_some() {
                    return Err("Not an open checkpoint".into());
                }
                // Compare just this file against its original, even on repeated edits.
                let new = self.read_file(&path)?;
                let key = item.before.get_key_value(&path).or_else(|| {
                    item.before.iter().find(|(name, _)| cfg!(windows) && name.eq_ignore_ascii_case(&path))
                });
                let old = self.blob(key.map(|(_, digest)| digest))?;
                if old == new { return Ok(Value::Null); }
                let mut lines = LineStats::default();
                lines.include(&old.unwrap_or_default(), &new.unwrap_or_default(), Instant::now() + Duration::from_millis(80));
                Ok(json!(lines))
            }
            Action::List => Ok(Value::Array(self.list()?.iter().map(|s|json!({
                "id":s.id,"stamp":s.stamp,"label":s.label,"kind":s.kind,"skipped":s.skipped,
                "count":s.after.as_ref().map(|after|changed(&s.before,after).len())
            })).collect())),
            Action::Changes{id} => {
                let item = self.load(&id)?;
                let live;
                let after = match &item.after {
                    Some(after) => after,
                    None => {live=self.scan(false)?; &live}
                };
                let mut result = Vec::new();
                for name in changed(&item.before,after) {
                    let before = item.before.get(&name);
                    let expected = after.get(&name);
                    let status = if item.after.is_none() {"ready"} else {
                        match self.read_file(&name).map(|v|v.as_deref().map(hash)) {
                            Ok(h) if h.as_ref()==expected => "ready",
                            Ok(h) if h.as_ref()==before => "restored",
                            _ => "conflict",
                        }
                    };
                    result.push(json!({"path":name,"expected":expected,"status":status,
                        "type":if before.is_none() {"added"} else if expected.is_none() {"deleted"} else {"modified"}}));
                }
                Ok(Value::Array(result))
            }
            Action::Preview{id,path,expected} => {
                let item = self.load(&id)?;
                let before = self.blob(item.before.get(&path))?.unwrap_or_default();
                let after = if let Some(after) = &item.after {self.blob(after.get(&path))?} else {
                    let data = self.read_file(&path)?;
                    if data.as_deref().map(hash)!=expected {return Err(format!("File has changed — {path}"))}
                    data
                }.unwrap_or_default();
                if before.contains(&0) || after.contains(&0) {return Ok(Value::Null)}
                match (String::from_utf8(before),String::from_utf8(after)) {
                    (Ok(before),Ok(after)) => Ok(json!({"before":before,"after":after})),
                    _ => Ok(Value::Null),
                }
            }
            Action::Restore{id, files} => self.restore(self.load(&id)?, files),
            Action::Delete{id} => {
                fs::remove_file(self.manifest(&id)?).map_err(|e|e.to_string())?;
                self.prune()?;
                Ok(Value::Null)
            }
        }
    }
}

impl Snapshot {
    fn new(kind: &str, label: String, before: Files) -> Self {
        Self {
            id: Uuid::new_v4().to_string(),
            stamp: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
            label: label.chars().take(100).collect(),
            kind: kind.into(),
            skipped: before.values().filter(|s| s.is_empty()).count(),
            before,
            after: None,
        }
    }
}

fn changed(before: &Files, after: &Files) -> BTreeSet<String> {
    before
        .keys()
        .chain(after.keys())
        .filter(|k| {
            let a = before.get(*k);
            let b = after.get(*k);
            a != b && !a.is_some_and(String::is_empty) && !b.is_some_and(String::is_empty)
        })
        .cloned()
        .collect()
}

#[cfg(test)]
pub(crate) fn test_worker_checkpoint(root: &Path, app: &Path) -> String {
    Store::open(root, app).unwrap().run(Action::Create {label:"test".into(),automatic:true}).unwrap()["id"].as_str().unwrap().into()
}

// The coordinator can only install a reviewed patch under an open task
// checkpoint which actually retained the original file for rollback.
pub(crate) fn install_patch(root:&Path,app:&Path,id:&str,path:&str,old:&str,new:&str)->Result<()> {
    let _guard=LOCK.lock().map_err(|e|e.to_string())?;
    let store=Store::open(root,app)?;
    let item=store.load(id)?;
    if item.kind!="agent" || item.after.is_some() || item.before.get(path).is_none_or(|s|s.is_empty()) {
        return Err("A restorable checkpoint is required for this file".into());
    }
    store.blob(item.before.get(path))?.ok_or("Missing checkpoint content")?;
    let target = store.target(path)?;
    #[cfg(windows)]
    {
        let canonical = target.canonicalize().map_err(|e| e.to_string())?;
        let rel = canonical
            .strip_prefix(&store.root)
            .map_err(|_| "Case-only rename: restore the original spelling manually first".to_string())?
            .to_string_lossy()
            .replace('\\', "/");
        if rel != path {
            return Err("Case-only rename: restore the original spelling manually first".into());
        }
    }
    crate::fs::write_revision(&target,new.as_bytes(),Some(old))
}

#[tauri::command]
pub async fn checkpoint(app: AppHandle, workspace: String, action: Action) -> Result<Value> {
    let app_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || {
        let _guard = LOCK.lock().map_err(|e| e.to_string())?;
        Store::open(Path::new(&workspace), &app_dir)?.run(action)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Project {
        base: PathBuf,
        store: Store,
    }
    impl Project {
        fn new() -> Self {
            let base = std::env::temp_dir().join(format!("gleipnir-test-{}", Uuid::new_v4()));
            let root = base.join("workspace");
            fs::create_dir_all(&root).unwrap();
            let store = Store::open(&root, &base.join("data")).unwrap();
            Self { base, store }
        }
        fn write(&self, name: &str, text: &[u8]) {
            atomic_write(&self.store.root.join(name), text).unwrap();
        }
        fn create(&self, auto: bool) -> String {
            self.store
                .run(Action::Create {
                    label: "test".into(),
                    automatic: auto,
                })
                .unwrap()["id"]
                .as_str()
                .unwrap()
                .to_owned()
        }
        fn changes(&self, id: &str) -> Value {
            self.store.run(Action::Changes { id: id.into() }).unwrap()
        }
        fn revert(&self, id: &str, changes: Value) -> Result<Value> {
            self.store.run(
                serde_json::from_value(json!({"kind":"restore","id":id,"files":changes})).unwrap(),
            )
        }
    }
    #[test]
    fn checkpoint_survives_internal_workspace_rename() {
        let p = Project::new();
        let old = p.base.join(crate::data_migration::LEGACY_ID);
        let new = p.base.join("new");
        fs::create_dir_all(old.join("workspace")).unwrap();
        let prior = Store::open(&old.join("workspace"), &old).unwrap();
        fs::write(prior.dir.join("probe"), b"snapshot").unwrap();
        fs::rename(old, &new).unwrap();
        let moved = Store::open(&new.join("workspace"), &new).unwrap();
        assert_eq!(fs::read(moved.dir.join("probe")).unwrap(), b"snapshot");
    }

    impl Drop for Project {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.base);
        }
    }

    #[test]
    fn verification_output_does_not_pollute_live_changes() {
        let p = Project::new();
        let id = p.create(true);
        p.write("src/obj/debug/generated.cs", b"generated");
        p.write("coverage/index.html", b"generated");
        p.write("src/main.cs", b"change");
        assert_eq!(p.changes(&id).as_array().unwrap().len(), 1);
        assert_eq!(p.changes(&id)[0]["path"], "src/main.cs");
        assert!(p.store.target("coverage/index.html").is_ok());
    }

    #[test]
    fn snapshot_round_trip_and_undo_preserve_bytes() {
        let p = Project::new();
        let original = b"\xef\xbb\xbfhello\r\n";
        p.write("src/main.rs", original);
        p.write("deleted.bin", &[0, 255, 10]);
        let id = p.create(true);
        p.write("src/main.rs", b"later");
        p.write("created", b"");
        fs::remove_file(p.store.root.join("deleted.bin")).unwrap();
        let result = p.store.run(Action::Finish { id: id.clone() }).unwrap();
        assert_eq!(result["count"], 3);
        assert_eq!(result["files"][0]["path"], "created");
        assert_eq!(result["files"][1]["lines"]["partial"], true);
        assert_eq!(
            result["lines"],
            json!({"added":1,"removed":1,"partial":true})
        );
        let changes = p.changes(&id);
        let preview = p
            .store
            .run(Action::Preview {
                id: id.clone(),
                path: "src/main.rs".into(),
                expected: Some(hash(b"later")),
            })
            .unwrap();
        assert_eq!(preview["before"], "\u{feff}hello\r\n");
        assert_eq!(preview["after"], "later");
        let undo = p.revert(&id, changes).unwrap();
        assert_eq!(
            fs::read(p.store.root.join("src/main.rs")).unwrap(),
            original
        );
        assert_eq!(
            fs::read(p.store.root.join("deleted.bin")).unwrap(),
            [0, 255, 10]
        );
        assert!(!p.store.root.join("created").exists());
        assert_eq!(p.changes(&id)[0]["status"], "restored");
        let inverse = undo.as_str().unwrap();
        p.revert(inverse, p.changes(inverse)).unwrap();
        assert_eq!(
            fs::read(p.store.root.join("src/main.rs")).unwrap(),
            b"later"
        );
        assert!(!p.store.root.join("deleted.bin").exists());
        assert!(p.store.root.join("created").exists());
    }

    #[test]
    fn each_write_compares_with_the_current_version() {
        let p = Project::new();
        let path = p.store.root.join("file");
        let count = |content, append| json!(LineStats::for_write(&path, content, append));
        assert_eq!(count("a\nb\n", false)["added"], 2);
        p.write("file", b"a\nb\n");
        assert_eq!(count("c\n", true)["added"], 1);
        assert_eq!(
            count("a\nx\n", false),
            json!({"added":1,"removed":1,"partial":false})
        );
    }

    #[test]
    fn live_stats_compare_to_original_and_finish_includes_indirect_edits() {
        let p = Project::new();
        p.write("src/a", b"a\r\nb\r\nc\r\n");
        p.write("removed", b"one\ntwo");
        let id = p.create(true);
        let live = || {
            p.store
                .run(Action::FileStats {
                    id: id.clone(),
                    path: "src/a".into(),
                })
                .unwrap()
        };
        p.write("src/a", b"a\nchanged\nc\nextra\n");
        assert_eq!(live(), json!({"added":2,"removed":1,"partial":false}));
        p.write("src/a", b"a\r\nb\r\nc\r\n");
        assert!(live().is_null());
        p.write("src/a", b"a\nb\nc\nextra\n");
        assert_eq!(live(), json!({"added":1,"removed":0,"partial":false}));
        p.write("new", b"new\nfile\n");
        fs::remove_file(p.store.root.join("removed")).unwrap();
        let result = p.store.run(Action::Finish { id }).unwrap();
        assert_eq!(result["count"], 3);
        assert_eq!(result["files"][0]["path"], "new");
        assert_eq!(result["files"][0]["lines"]["added"], 2);
        assert_eq!(result["files"][1]["lines"]["removed"], 2);
        assert_eq!(result["files"][2]["lines"]["added"], 1);
        assert_eq!(
            result["lines"],
            json!({"added":3,"removed":2,"partial":false})
        );
    }

    #[test]
    #[cfg(windows)]
    fn case_only_restore_cannot_delete_a_file() {
        let p = Project::new();
        p.write("Foo.ts", b"old");
        let id = p.create(true);
        fs::rename(p.store.root.join("Foo.ts"), p.store.root.join("foo.ts")).unwrap();
        p.store.run(Action::Finish { id: id.clone() }).unwrap();
        let changes = p.changes(&id);
        let added = changes
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["path"] == "foo.ts")
            .unwrap();
        assert!(p.revert(&id, json!([added])).is_err());
        assert_eq!(fs::read(p.store.root.join("foo.ts")).unwrap(), b"old");
    }

    #[cfg(windows)]
    #[test]
    fn rollback_recovers_earlier_files_when_last_is_locked() {
        use std::os::windows::fs::OpenOptionsExt;
        let p = Project::new();
        p.write("a", b"old");
        let id = p.create(true);
        p.write("a", b"after");
        p.write("z", b"after");
        p.store.run(Action::Finish { id: id.clone() }).unwrap();
        let changes = p.changes(&id);
        let _lock = fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(p.store.root.join("z"))
            .unwrap();
        assert!(p.revert(&id, changes).is_err());
        assert_eq!(fs::read(p.store.root.join("a")).unwrap(), b"after");
        assert_eq!(p.store.list().unwrap().len(), 1);
    }

    #[test]
    fn conflicts_prevent_the_entire_restore_before_writes() {
        let p = Project::new();
        p.write("a", b"old");
        let id = p.create(true);
        p.write("a", b"new");
        p.write("z", b"agent");
        p.store.run(Action::Finish { id: id.clone() }).unwrap();
        let changes = p.changes(&id);
        p.write("z", b"newer user work");
        assert!(p.revert(&id, changes).is_err());
        assert_eq!(p.changes(&id)[1]["status"], "conflict");
        assert_eq!(fs::read(p.store.root.join("a")).unwrap(), b"new");
        assert_eq!(
            fs::read(p.store.root.join("z")).unwrap(),
            b"newer user work"
        );
    }

    #[test]
    fn manual_preview_staleness_and_partial_restore() {
        let p = Project::new();
        p.write("notes", b"1\n2");
        let id = p.create(false);
        p.write("notes", b"A\nB");
        let mut changes = p.changes(&id);
        changes[0]["replacement"] = json!("1\nB");
        p.revert(&id, changes.clone()).unwrap();
        assert_eq!(fs::read(p.store.root.join("notes")).unwrap(), b"1\nB");
        assert!(p.revert(&id, changes).is_err());
        assert!(p.store.target("../escape").is_err());
        assert!(p.store.target("dir/.git/config").is_err());
    }

    #[test]
    fn limits_deduplication_retention_and_empty_runs() {
        let p = Project::new();
        p.write("src/a", b"same");
        p.write("src/b", b"same");
        p.write("node_modules/vendor.js", b"dependency");
        p.write(".git/index", b"ignored");
        p.write("large", &vec![0; MAX_BYTES as usize + 1]);
        let empty = p.create(true);
        assert_eq!(p.store.load(&empty).unwrap().skipped, 1);
        assert_eq!(p.store.load(&empty).unwrap().before.len(), 3);
        p.store.run(Action::Finish { id: empty }).unwrap();
        assert!(p.store.list().unwrap().is_empty());
        for _ in 0..LIMIT + 2 {
            p.create(false);
        }
        assert_eq!(p.store.list().unwrap().len(), LIMIT);
        assert_eq!(
            fs::read_dir(p.store.dir.join("objects")).unwrap().count(),
            1
        );
    }
}
