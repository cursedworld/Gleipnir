use ignore::WalkBuilder;
use regex::Regex;
use serde::Serialize;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
    time::SystemTime,
};

const FILE_LIMIT: usize = 5000;
const SYMBOL_LIMIT: usize = 96;
const BYTE_LIMIT: u64 = 64 * 1024 * 1024;
const FILE_BYTES: u64 = 192 * 1024;

#[derive(Clone, Serialize)]
struct Symbol {
    name: String,
    #[serde(skip)]
    folded: Option<String>,
    line: usize,
    dependency: bool,
}

struct Entry {
    seen: bool,
    calls: BTreeSet<String>,
    lower_path: String,
    modified: Option<SystemTime>,
    size: u64,
    symbols: Vec<Symbol>,
    truncated: bool,
    package: Option<PackageHints>,
}

#[derive(Default)]
struct Index {
    root: PathBuf,
    files: BTreeMap<String, Entry>,
    graph: BTreeMap<String, Links>,
    definitions: BTreeMap<String, BTreeSet<String>>,
    references: BTreeMap<String, BTreeSet<String>>,
    #[cfg(test)]
    baseline: bool,
}

#[derive(Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Links {
    imports: Vec<String>,
    imported_by: Vec<String>,
    callers: Vec<String>,
    calls: Vec<String>,
    tests: Vec<String>,
}

#[derive(Serialize)]
pub struct Report {
    files: usize,
    symbols: usize,
    scanned: usize,
    partial: bool,
    hits: Vec<Hit>,
    environment: Vec<String>,
}

#[derive(Serialize)]
struct Hit {
    reason: &'static str,
    path: String,
    links: Links,
    symbols: Vec<Symbol>,
}

static CACHE: LazyLock<Mutex<Index>> = LazyLock::new(Default::default);
static DECL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"^\s*(?:(?:export|default|declare|public|private|protected|static|partial|abstract|async|pub(?:\(crate\))?|unsafe|sealed|final|readonly|internal)\s+)*(?:class|interface|enum|record|struct|trait|type|function\*?|fn|def|func|const|let|var|mod|impl|namespace)\s+([\w$]+)"
).unwrap()
});
static METHOD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"^\s*(?:(?:public|private|protected|static|virtual|override|async|internal|final)\s+)+[\w<>,.?\[\]]+\s+(\w+)\s*\("
).unwrap()
});
static IMPORT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r#"^\s*(?:import\s+(?:.*?\s+from\s+)?|from\s+|use\s+|using\s+|#include\s*|(?:const|let|var)\s+.*?=\s*require\(\s*)['"<]?([@\w./:-]+)"#
).unwrap()
});

fn extract(text: &str) -> Vec<Symbol> {
    let mut result = Vec::new();
    for (i, line) in text.lines().enumerate() {
        if line.len() > 2048 {
            continue;
        }
        // Do not fill the index with local variables from long functions.
        if line.starts_with(char::is_whitespace)
            && ["const ", "let ", "var "]
                .iter()
                .any(|p| line.trim_start().starts_with(p))
            && !line.contains("require(")
        {
            continue;
        }
        let dep = IMPORT.captures(line);
        let dependency = dep.is_some();
        if let Some(m) = dep
            .or_else(|| DECL.captures(line))
            .or_else(|| METHOD.captures(line))
        {
            let name = &m[1];
            if name.len() <= 120 {
                result.push(Symbol {
                    name: name.to_owned(),
                    folded: name
                        .chars()
                        .any(char::is_uppercase)
                        .then(|| name.to_lowercase()),
                    line: i + 1,
                    dependency,
                });
            }
            if result.len() > SYMBOL_LIMIT {
                break;
            }
        }
    }
    result
}

fn allowed(path: &Path) -> bool {
    let name = path
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase();
    if name.starts_with('.')
        || name.contains(".min.")
        || name.contains("secret")
        || name.contains("credential")
        || matches!(name.as_str(), "package-lock.json" | "composer.lock.json")
        || name.contains(".env.")
    {
        return false;
    }
    matches!(name.as_str(), "dockerfile" | "makefile" | "cmakelists.txt")
        || matches!(
            path.extension()
                .unwrap_or_default()
                .to_string_lossy()
                .to_lowercase()
                .as_str(),
            "ts" | "tsx"
                | "js"
                | "jsx"
                | "mjs"
                | "cjs"
                | "rs"
                | "py"
                | "cs"
                | "cpp"
                | "c"
                | "h"
                | "hpp"
                | "java"
                | "kt"
                | "go"
                | "rb"
                | "php"
                | "swift"
                | "vue"
                | "svelte"
                | "css"
                | "scss"
                | "html"
                | "md"
                | "toml"
                | "json"
                | "yml"
                | "yaml"
                | "csproj"
                | "lua"
                | "gd"
                | "shader"
                | "hlsl"
                | "glsl"
                | "sql"
                | "ps1"
                | "sh"
        )
}

fn link(meta: &fs::Metadata) -> bool {
    // Windows name-surrogate links (including junctions), not cloud placeholders.
    meta.is_symlink()
}

// Cache only known labels, never script bodies, dependency URLs or arbitrary
// manifest text. These hints may be sent with an ordinary model request.
struct PackageHints {
    manager: Option<&'static str>,
    checks: Vec<&'static str>,
    libraries: Vec<&'static str>,
}

fn package_hints(text: &str) -> Option<PackageHints> {
    let json: serde_json::Value = serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()?;
    let manager = json["packageManager"].as_str().and_then(|raw| {
        ["npm", "pnpm", "yarn", "bun"]
            .into_iter()
            .find(|m| raw.split('@').next() == Some(*m))
    });
    let checks = [
        "test",
        "test:unit",
        "typecheck",
        "type-check",
        "lint",
        "check",
        "build",
    ]
    .into_iter()
    .filter(|k| json["scripts"][*k].is_string())
    .collect();
    let libraries = [
        "typescript",
        "react",
        "vue",
        "svelte",
        "next",
        "vite",
        "three",
        "@tauri-apps/api",
        "vitest",
        "jest",
    ]
    .into_iter()
    .filter(|k| json["dependencies"][*k].is_string() || json["devDependencies"][*k].is_string())
    .collect();
    Some(PackageHints {
        manager,
        checks,
        libraries,
    })
}

static CALL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"([\w$]+)\s*\(").unwrap());

fn call_names(text: &str, symbols: &[Symbol]) -> BTreeSet<String> {
    let mut names = BTreeSet::new();
    for (i, line) in text.lines().enumerate() {
        if line.len() > 2048
            || ["//", "#", "/*"]
                .iter()
                .any(|s| line.trim_start().starts_with(s))
        {
            continue;
        }
        for m in CALL.captures_iter(line) {
            let n = &m[1];
            if n.len() > 120
                || matches!(
                    n,
                    "if" | "while"
                        | "for"
                        | "catch"
                        | "function"
                        | "switch"
                        | "return"
                        | "match"
                        | "assert"
                        | "test"
                        | "it"
                )
                || symbols.iter().any(|s| s.line == i + 1 && s.name == n)
            {
                continue;
            }
            names.insert(n.to_lowercase());
            if names.len() > 128 {
                return names;
            }
        }
    }
    names
}

fn is_test(path: &str) -> bool {
    let p = path.to_lowercase();
    p.split('/').any(|s| {
        matches!(s, "tests" | "test" | "__tests__")
            || s.starts_with("test_")
            || [".spec.", ".test.", "_test.", "tests.", "test.java"]
                .iter()
                .any(|part| s.contains(part))
    })
}

fn update_names(
    map: &mut BTreeMap<String, BTreeSet<String>>,
    names: impl Iterator<Item = String>,
    file: &str,
    add: bool,
) {
    for name in names {
        if add {
            map.entry(name).or_default().insert(file.to_owned());
        } else if let Some(paths) = map.get_mut(&name) {
            paths.remove(file);
            if paths.is_empty() {
                map.remove(&name);
            }
        }
    }
}

impl Index {
    fn environment(&self) -> Vec<String> {
        let mut hints = Vec::new();
        for name in [
            "AGENTS.md",
            "README.md",
            "package.json",
            "tsconfig.json",
            "Cargo.toml",
            "src-tauri/Cargo.toml",
            "src-tauri/tauri.conf.json",
            "pyproject.toml",
            "requirements.txt",
            "go.mod",
            "CMakeLists.txt",
            "Packages/manifest.json",
            "project.godot",
            "Makefile",
            "pom.xml",
            "build.gradle",
        ] {
            // Some marker extensions are intentionally not indexed as source.
            if self.files.contains_key(name)
                || (matches!(
                    name,
                    "requirements.txt" | "go.mod" | "project.godot" | "pom.xml" | "build.gradle"
                ) && self.marker(name))
            {
                hints.push(name.to_owned());
            }
        }
        if self.files.contains_key("Packages/manifest.json")
            && fs::symlink_metadata(self.root.join("ProjectSettings"))
                .is_ok_and(|m| m.is_dir() && !link(&m))
            && self.marker("ProjectSettings/ProjectVersion.txt")
        {
            hints.push("Unity (ProjectSettings/ProjectVersion.txt)".into());
        }
        if let Some(pkg) = self
            .files
            .get("package.json")
            .and_then(|entry| entry.package.as_ref())
        {
            if let Some(manager) = pkg.manager {
                hints.push(format!("packageManager={manager}"));
            } else {
                for lock in [
                    "pnpm-lock.yaml",
                    "yarn.lock",
                    "package-lock.json",
                    "bun.lock",
                    "bun.lockb",
                ] {
                    if self.marker(lock) {
                        hints.push(lock.into());
                    }
                }
            }
            if !pkg.libraries.is_empty() {
                hints.push(format!("packages={}", pkg.libraries.join(",")));
            }
            if !pkg.checks.is_empty() {
                hints.push(format!("scripts={}", pkg.checks.join(",")));
            }
        }
        hints
    }

    fn marker(&self, name: &str) -> bool {
        fs::symlink_metadata(self.root.join(name)).is_ok_and(|m| m.is_file() && !link(&m))
    }

    fn resolve_key(&self, name: &str) -> Option<String> {
        if self.files.contains_key(name) {
            return Some(name.to_owned());
        }
        #[cfg(windows)]
        {
            let lower = name.to_lowercase();
            if let Some((k, _)) = self.files.iter().find(|(_, e)| e.lower_path == lower) {
                return Some(k.clone());
            }
        }
        None
    }

    fn dependency(&self, file: &str, spec: &str) -> Option<String> {
        let (dir, filename) = file.rsplit_once('/').unwrap_or(("", file));
        let mut base = dir.split('/').filter(|p| !p.is_empty()).collect::<Vec<_>>();
        let mut spec = spec.to_owned();
        if file.ends_with(".rs") {
            if let Some(tail) = spec.strip_prefix("crate::") {
                let src = base.iter().rposition(|p| *p == "src")?;
                base.truncate(src + 1);
                spec = tail.to_owned();
            } else if let Some(tail) = spec.strip_prefix("self::") {
                spec = tail.to_owned()
            } else if let Some(tail) = spec.strip_prefix("super::") {
                // In non-mod.rs files (e.g. src/a/b.rs), the first super:: refers to src/a/.
                let is_mod = matches!(filename, "mod.rs" | "lib.rs" | "main.rs");
                spec = if is_mod {
                    format!("../{}", tail.replace("super::", "../"))
                } else {
                    tail.replace("super::", "../")
                };
            } else {
                return None;
            }
            spec = spec.replace("::", "/");
        } else if file.ends_with(".py") {
            let dots = spec.chars().take_while(|c| *c == '.').count();
            if dots == 0 {
                base.clear()
            }
            spec = "../".repeat(dots.saturating_sub(1)) + &spec[dots..].replace('.', "/");
        } else if !(spec.starts_with('.')
            || file.ends_with(".cpp")
            || file.ends_with(".h")
            || file.ends_with(".hpp"))
        {
            return None;
        }
        for part in spec.split('/') {
            match part {
                "" | "." => (),
                ".." => {
                    base.pop()?;
                }
                _ => base.push(part),
            }
        }
        let mut name = base.join("/");
        loop {
            if let Some(found) = self.resolve_key(&name) {
                return Some(found);
            }
            let suffixes: &[&str] = if file.ends_with(".rs") {
                &[".rs", "/mod.rs"]
            } else if file.ends_with(".py") {
                &[".py", "/__init__.py"]
            } else {
                &[
                    ".ts",
                    ".tsx",
                    ".js",
                    ".jsx",
                    ".mjs",
                    ".cjs",
                    "/index.ts",
                    "/index.tsx",
                    "/index.js",
                    "/index.jsx",
                ]
            };
            for suffix in suffixes {
                let candidate = format!("{}{}", name.strip_suffix(".js").unwrap_or(&name), suffix);
                if let Some(found) = self.resolve_key(&candidate) {
                    return Some(found);
                }
            }
            if !file.ends_with(".rs") {
                break;
            }
            name.truncate(name.rfind('/')?);
        }
        None
    }

    fn index_names(&mut self, path: &str, add: bool) {
        if let Some(file) = self.files.get(path) {
            update_names(
                &mut self.definitions,
                file.symbols
                    .iter()
                    .filter(|s| !s.dependency)
                    .map(|s| s.name.to_lowercase()),
                path,
                add,
            );
            update_names(&mut self.references, file.calls.iter().cloned(), path, add);
        }
    }

    fn refresh_links(&mut self, mut changed: BTreeSet<String>, topology: &BTreeSet<String>) {
        // A new or removed module may change resolution of unchanged imports.
        // Re-evaluate those specifiers, including directory indexes and Rust parents.
        if !topology.is_empty() {
            let names: BTreeSet<_> = topology
                .iter()
                .flat_map(|p| p.split('/'))
                .flat_map(|p| p.split('.'))
                .collect();
            for (path, entry) in &self.files {
                if !changed.contains(path)
                    && entry.symbols.iter().any(|s| {
                        s.dependency
                            && (s.name.starts_with("super::")
                                || s.name.chars().all(|c| c == '.' || c == '/')
                                || s.name
                                    .split(['/', ':', '.'])
                                    .any(|n| !n.is_empty() && names.contains(n)))
                    })
                {
                    changed.insert(path.clone());
                }
            }
        }
        for path in changed {
            let previous = self
                .graph
                .get_mut(&path)
                .map(|l| std::mem::take(&mut l.imports))
                .unwrap_or_default();
            for dest in previous {
                if let Some(l) = self.graph.get_mut(&dest) {
                    l.imported_by.retain(|p| p != &path);
                }
            }
            let Some(entry) = self.files.get(&path) else {
                if let Some(removed) = self.graph.remove(&path) {
                    for importer in removed.imported_by {
                        if let Some(l) = self.graph.get_mut(&importer) {
                            l.imports.retain(|p| p != &path);
                        }
                    }
                }
                continue;
            };
            for import in entry.symbols.iter().filter(|s| s.dependency).take(48) {
                let Some(target) = self.dependency(&path, &import.name) else {
                    continue;
                };
                if target == path {
                    continue;
                }
                let imports = &mut self.graph.entry(path.clone()).or_default().imports;
                if !imports.contains(&target) {
                    imports.push(target.clone());
                    self.graph
                        .entry(target)
                        .or_default()
                        .imported_by
                        .push(path.clone());
                }
            }
        }
        self.graph
            .retain(|_, v| !v.imports.is_empty() || !v.imported_by.is_empty());
    }

    fn impact(&self, path: &str, file: &Entry) -> Links {
        let mut links = Links::default();
        let base = self.graph.get(path);
        if let Some(base) = base {
            links.imports.extend(base.imports.iter().take(24).cloned());
            links
                .imported_by
                .extend(base.imported_by.iter().take(24).cloned());
        }
        // Only resolve ambiguous names when the caller actually imports the module.
        let mut all_tests = BTreeSet::new();
        for symbol in file.symbols.iter().filter(|s| !s.dependency) {
            let name = symbol.name.to_lowercase();
            let unique = self.definitions.get(&name).is_some_and(|p| p.len() == 1);
            for p in self.references.get(&name).into_iter().flatten().take(256) {
                if p != path
                    && (unique
                        || self
                            .graph
                            .get(p)
                            .is_some_and(|l| l.imports.iter().any(|d| d == path)))
                {
                    if is_test(p) {
                        all_tests.insert(p.clone());
                    }
                    if !links.callers.contains(p) && links.callers.len() < 24 {
                        links.callers.push(p.clone());
                    }
                }
            }
        }
        for name in &file.calls {
            if let Some(defs) = self.definitions.get(name) {
                for p in defs.iter().take(64) {
                    if p != path
                        && (defs.len() == 1
                            || base.is_some_and(|b| b.imports.contains(p)))
                        && links.calls.len() < 24
                        && !links.calls.contains(p)
                    {
                        links.calls.push(p.clone());
                    }
                }
            }
        }
        if let Some(base) = base {
            for p in &base.imported_by {
                if is_test(p) {
                    all_tests.insert(p.clone());
                }
            }
        }
        links.tests = all_tests.into_iter().take(12).collect();
        links
    }

    fn query(&mut self, workspace: &Path, query: &str, rebuild: bool) -> Result<Report, String> {
        let root = workspace.canonicalize().map_err(|e| e.to_string())?;
        if !root.is_dir() || root.parent().is_none() {
            return Err("Select a project folder".into());
        }
        if rebuild || self.root != root {
            self.files.clear();
            self.graph.clear();
            self.references.clear();
            self.definitions.clear();
            self.root = root.clone();
        }
        // Keep the tree and normalized search keys across queries. Always walk
        // the workspace so removals and updated ignore rules take effect at once.
        for entry in self.files.values_mut() {
            entry.seen = false;
        }
        let mut changed = BTreeSet::new();
        let mut topology = BTreeSet::new();
        let mut visible = 0;
        let mut bytes = 0;
        let mut scanned = 0;
        let mut partial = false;
        let walker = WalkBuilder::new(&root)
            .hidden(true)
            .require_git(false)
            .follow_links(false)
            .sort_by_file_name(|a, b| a.cmp(b))
            .filter_entry(|e| {
                if e.depth() == 0 {
                    return true;
                }
                if e.file_type().is_some_and(|t| t.is_symlink()) {
                    return false;
                }
                if e.file_type().is_some_and(|t| t.is_dir()) {
                    let name = e.file_name().to_string_lossy().to_ascii_lowercase();
                    if matches!(
                        name.as_str(),
                        "node_modules"
                            | "target"
                            | "dist"
                            | "out"
                            | "build"
                            | "bin"
                            | "obj"
                            | "vendor"
                            | "library"
                            | "temp"
                            | "logs"
                            | "coverage"
                            | "__pycache__"
                            | "venv"
                    ) || name.starts_with('.')
                    {
                        return false;
                    }
                    return e.metadata().is_ok_and(|m| !link(&m));
                }
                allowed(e.path())
            })
            .build();
        for item in walker {
            let Ok(entry) = item else {
                partial = true;
                continue;
            };
            if !entry.file_type().is_some_and(|t| t.is_file()) {
                continue;
            }
            if visible >= FILE_LIMIT {
                partial = true;
                break;
            }
            let Ok(meta) = entry.metadata() else {
                partial = true;
                continue;
            };
            if link(&meta) {
                continue;
            }
            let size = meta.len();
            if size > FILE_BYTES || bytes + size > BYTE_LIMIT {
                partial = true;
                continue;
            }
            bytes += size;
            let Ok(relative) = entry.path().strip_prefix(&root) else {
                continue;
            };
            let Some(path) = relative.to_str() else {
                continue;
            };
            let path = path.replace('\\', "/");
            let modified = meta.modified().ok();
            if let Some(old) = self.files.get_mut(&path) {
                if modified.is_some() && old.modified == modified && old.size == size {
                    old.seen = true;
                    visible += 1;
                    continue;
                }
            }
            let mut text = String::new();
            if fs::File::open(entry.path())
                .and_then(|f| f.take(FILE_BYTES + 1).read_to_string(&mut text))
                .is_err()
                || text.contains('\0')
                || text.len() as u64 > FILE_BYTES
            {
                partial = true;
                continue;
            }
            scanned += 1;
            let mut symbols = extract(text.trim_start_matches('\u{feff}'));
            let mut calls = call_names(&text, &symbols);
            let truncated = symbols.len() > SYMBOL_LIMIT || calls.len() > 128;
            if calls.len() > 128 {
                calls.pop_last();
            }
            changed.insert(path.clone());
            if !self.files.contains_key(&path) {
                topology.insert(path.clone());
            }
            self.index_names(&path, false);
            symbols.truncate(SYMBOL_LIMIT);
            let package = if path == "package.json" {
                package_hints(&text)
            } else {
                None
            };
            let lower_path = path.to_lowercase();
            visible += 1;
            self.files.insert(
                path,
                Entry {
                    seen: true,
                    calls,
                    lower_path,
                    package,
                    truncated,
                    modified,
                    size,
                    symbols,
                },
            );
        }
        for path in &changed {
            self.index_names(path, true);
        }
        for path in self
            .files
            .iter()
            .filter(|(_, f)| !f.seen)
            .map(|(p, _)| p.clone())
            .collect::<Vec<_>>()
        {
            self.index_names(&path, false);
            self.files.remove(&path);
            topology.insert(path.clone());
            changed.insert(path);
        }
        if !changed.is_empty() {
            self.refresh_links(changed, &topology);
        }
        let mut terms = Vec::new();
        let raw_input = query
            .trim()
            .chars()
            .take(4096)
            .collect::<String>()
            .replace('\\', "/");
        let raw_input = raw_input.strip_prefix("./").unwrap_or(&raw_input);
        let input = raw_input.to_lowercase();
        let input = input.as_str();
        for term in input.split(|c: char| !c.is_alphanumeric() && c != '_') {
            if term.chars().count() < 2
                || matches!(
                    term,
                    "js" | "ts"
                        | "py"
                        | "cs"
                        | "rs"
                        | "in"
                        | "on"
                        | "of"
                        | "to"
                        | "is"
                        | "по"
                        | "на"
                        | "из"
                        | "не"
                        | "and"
                        | "the"
                        | "for"
                        | "from"
                        | "this"
                        | "with"
                        | "file"
                        | "src"
                        | "как"
                        | "что"
                        | "для"
                        | "это"
                        | "tsx"
                        | "json"
                )
            {
                continue;
            }
            if !terms.contains(&term) {
                terms.push(term);
            }
            if terms.len() == 24 {
                break;
            }
        }
        // Keep the original words for localized names. Also search identifiers
        // commonly used in English-language codebases for Russian requests.
        for (prefix, alias) in [
            ("настрой", "settings"),
            ("памят", "memory"),
            ("модел", "model"),
            ("скорост", "speed"),
            ("токен", "token"),
            ("провер", "review"),
            ("кнопк", "button"),
            ("команд", "command"),
            ("чат", "chat"),
            ("поиск", "search"),
            ("индекс", "index"),
            ("ошибк", "error"),
            ("защит", "guard"),
            ("сесси", "session"),
            ("кэш", "cache"),
            ("кеш", "cache"),
            ("контекст", "context"),
            ("сцен", "scene"),
            ("камер", "camera"),
            ("игрок", "player"),
            ("тест", "test"),
        ] {
            if terms.len() < 32
                && !terms.contains(&alias)
                && terms.iter().any(|w| w.starts_with(prefix))
            {
                terms.push(alias);
            }
        }
        // Resolve the target set once. Avoid scanning every imported file's
        // declarations again for each consumer.
        let mut targets: BTreeSet<&String> = terms
            .iter()
            .filter_map(|term| self.definitions.get(*term))
            .flatten()
            .collect();
        let mut path_callers = BTreeSet::new();
        let exact_match = cfg!(not(windows)) && self.files.contains_key(raw_input);
        for (path, entry) in &self.files {
            if if exact_match {
                path == raw_input
            } else {
                entry.lower_path == input
            } {
                targets.insert(path);
                path_callers.extend(self.impact(path, entry).callers);
            }
        }
        let mut ranked = Vec::new();
        let mut symbols = 0;
        for (path, file) in &self.files {
            partial |= file.truncated;
            symbols += file.symbols.len();
            let links = self.graph.get(path);
            let lower = &file.lower_path;
            // A literal path can consist entirely of ignored terms (src/a.ts).
            if terms.is_empty()
                && lower != input
                && targets.is_empty()
                && (!input.is_empty() || links.is_none())
            {
                continue;
            }
            let stem = Path::new(lower)
                .file_stem()
                .unwrap_or_default()
                .to_string_lossy();
            let mut score = if query.trim().is_empty() {
                links.map_or(0, |l| (l.imported_by.len() * 2 + l.imports.len()) as i32)
            } else if lower == input {
                10000
            } else {
                0
            };
            for term in &terms {
                score += if stem == *term {
                    60
                } else if stem.contains(term) {
                    24
                } else if lower.contains(term) {
                    6
                } else {
                    0
                };
            }
            let mut matches = Vec::new();
            for symbol in &file.symbols {
                let name = symbol.folded.as_deref().unwrap_or(&symbol.name);
                let weight = if terms.contains(&name) {
                    48
                } else if terms.iter().any(|t| name.contains(t)) {
                    12
                } else {
                    0
                };
                if weight > 0 {
                    matches.push((
                        if symbol.dependency {
                            weight / 4
                        } else {
                            weight
                        },
                        symbol,
                    ));
                }
            }
            matches.sort_by_key(|(w, _)| std::cmp::Reverse(*w));
            score += matches.iter().take(3).map(|(w, _)| *w).sum::<i32>();
            let mut reason = if lower == input {
                "path"
            } else if !matches.is_empty() {
                "symbol"
            } else if input.is_empty() {
                "hub"
            } else {
                "name"
            };
            #[cfg(test)]
            let baseline = self.baseline;
            #[cfg(not(test))]
            let baseline = false;
            if !baseline && !input.is_empty() {
                let caller =
                    path_callers.contains(path) || terms.iter().any(|t| file.calls.contains(*t));
                let imports = links.is_some_and(|l| l.imports.iter().any(|p| targets.contains(p)));
                if (caller || imports) && lower != input {
                    let test = is_test(path);
                    score += if test {
                        38
                    } else if caller {
                        32
                    } else {
                        20
                    };
                    reason = if test {
                        "test"
                    } else if caller {
                        "caller"
                    } else {
                        "import"
                    };
                }
            }
            if score == 0 {
                continue;
            }
            let selected = matches
                .iter()
                .map(|(_, s)| *s)
                .chain(
                    file.symbols
                        .iter()
                        .filter(|s| !matches.iter().any(|(_, m)| s.line == m.line)),
                )
                .take(6)
                .cloned()
                .collect();
            ranked.push((
                score,
                Hit {
                    reason,
                    path: path.clone(),
                    links: Links::default(),
                    symbols: selected,
                },
            ));
        }
        ranked.sort_by_key(|(s, _)| std::cmp::Reverse(*s));
        Ok(Report {
            environment: self.environment(),
            files: self.files.len(),
            symbols,
            scanned,
            partial,
            hits: ranked
                .into_iter()
                .take(20)
                .map(|(_, mut h)| {
                    h.links = self.impact(&h.path, &self.files[&h.path]);
                    h
                })
                .collect(),
        })
    }
}

#[tauri::command]
pub async fn project_index(
    workspace: String,
    query: String,
    rebuild: bool,
) -> Result<Report, String> {
    tokio::task::spawn_blocking(move || {
        CACHE
            .lock()
            .map_err(|e| e.to_string())?
            .query(Path::new(&workspace), &query, rebuild)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn benchmark_30_api_changes_at_equal_path_budget() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        for dir in ["src", "tests", "client"] {
            fs::create_dir_all(root.join(dir)).unwrap();
        }
        let mut cases = Vec::new();
        for i in 10..40 {
            let name = format!("calculate{i}");
            let (ext, decl, call) = match i % 3 {
                0 => (
                    "ts",
                    format!("export function {name}() {{ return 1; }}"),
                    format!("const value = {name}();"),
                ),
                1 => (
                    "py",
                    format!("def {name}():\n    return 1"),
                    format!("value = {name}()"),
                ),
                _ => (
                    "rs",
                    format!("pub fn {name}() -> i32 {{ 1 }}"),
                    format!("fn run() {{ let _ = {name}(); }}"),
                ),
            };
            let paths = [
                format!("src/unit{i}.{ext}"),
                format!("client/user{i}.{ext}"),
                format!("tests/check{i}.{ext}"),
            ];
            for (path, text) in paths.iter().zip([&decl, &call, &call]) {
                fs::write(root.join(path), text).unwrap();
            }
            cases.push((name, paths));
        }
        let mut index = Index::default();
        let mut scores = [0, 0];
        for (score, baseline) in scores.iter_mut().zip([true, false]) {
            index.baseline = baseline;
            for (query, labels) in &cases {
                let report = index.query(&root, query, false).unwrap();
                let mut bytes = 256;
                for hit in report.hits.iter().take(8) {
                    let cost = hit.path.len() + 1;
                    if cost > bytes {
                        break;
                    }
                    bytes -= cost;
                    *score += usize::from(labels.contains(&hit.path));
                }
            }
        }
        fs::remove_dir_all(root).unwrap();
        println!(
            "Top 8 with 256 bytes of paths: 0.16 ranking {}/90, current {}/90",
            scores[0], scores[1]
        );
        assert!(scores[1] > scores[0]);
        assert_eq!(scores[1], 90);
    }

    #[test]
    fn callers_follow_rename_and_revert() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("api.ts"), "export function fetchItems() {}").unwrap();
        let file = root.join("user.ts");
        let moved = root.join("new.ts");
        fs::write(&file, "const rows = fetchItems();").unwrap();
        let mut index = Index::default();
        assert!(
            index
                .query(&root, "api.ts", false)
                .unwrap()
                .hits
                .iter()
                .any(|hit| hit.path == "user.ts" && hit.reason == "caller")
        );
        let mut callers = || {
            index
                .query(&root, "fetchItems", false)
                .unwrap()
                .hits
                .into_iter()
                .find(|h| h.path == "api.ts")
                .unwrap()
                .links
                .callers
        };
        assert_eq!(callers(), ["user.ts"]);
        fs::rename(file, &moved).unwrap();
        assert_eq!(callers(), ["new.ts"]);
        fs::write(&moved, "const rows = [];").unwrap();
        assert!(callers().is_empty());
        fs::write(&moved, "const rows = fetchItems();").unwrap();
        assert_eq!(callers(), ["new.ts"]);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn incremental_search_respects_boundaries_and_invalidates_changes() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(root.join("node_modules")).unwrap();
        fs::write(root.join(".gitignore"), "ignored.ts\n").unwrap();
        for name in [
            "ignored.ts",
            "node_modules/dep.ts",
            ".env.ts",
            "secrets.json",
        ] {
            fs::write(root.join(name), "class Widget {}").unwrap();
        }
        fs::write(root.join("app.ts"), "import { Widget } from './widget';").unwrap();
        fs::write(root.join("ui.ts"), "// definition\nexport class Widget {}").unwrap();
        let mut index = Index::default();
        let result = index.query(&root, "find Widget", false).unwrap();
        assert_eq!(result.files, 2);
        assert_eq!(result.hits[0].path, "ui.ts");
        assert_eq!(result.hits[0].symbols[0].line, 2);
        assert!(result.hits[1].symbols[0].dependency);
        assert_eq!(index.query(&root, "Widget", false).unwrap().scanned, 0);
        fs::remove_file(root.join("ui.ts")).unwrap();
        fs::write(root.join("app.ts"), "export function render() {}").unwrap();
        let next = index.query(&root, "render", false).unwrap();
        assert_eq!((next.files, next.scanned, next.hits.len()), (1, 1, 1));
        assert_eq!(index.query(&root, "render", true).unwrap().scanned, 1);
        assert_eq!(
            index
                .query(&root.join("node_modules"), "render", false)
                .unwrap()
                .hits
                .len(),
            0
        );
        fs::remove_dir_all(&root).unwrap();
    }
    #[test]
    fn dependency_map_invalidates_on_addition_and_removal() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/ui.ts"), "import { calc } from '../calc';").unwrap();
        let mut index = Index::default();
        assert!(index.query(&root, "", false).unwrap().hits.is_empty());
        fs::write(root.join("calc.ts"), "export function calc(){}").unwrap();
        let result = index.query(&root, "", false).unwrap();
        assert_eq!(result.scanned, 1);
        assert_eq!(result.hits[0].links.imported_by, ["src/ui.ts"]);
        assert_eq!(result.hits[1].links.imports, ["calc.ts"]);
        fs::remove_file(root.join("calc.ts")).unwrap();
        assert!(index.query(&root, "", false).unwrap().hits.is_empty());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn map_links_with_short_or_ignored_names_are_navigable() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/a.ts"), "import './b';").unwrap();
        fs::write(root.join("src/b.ts"), "export const b = 1;").unwrap();
        let mut index = Index::default();
        let result = index.query(&root, r".\src\a.ts", false).unwrap();
        assert_eq!(result.hits.len(), 1);
        let link = &result.hits[0].links.imports[0];
        let target = index.query(&root, link, false).unwrap();
        assert_eq!(target.hits[0].path, "src/b.ts");
        assert_eq!(target.hits[0].links.imported_by, ["src/a.ts"]);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn reports_truncation_on_cached_queries_and_matches_short_names() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("clock.json"), "{}").unwrap();
        fs::write(
            root.join("many.ts"),
            "class UI {}\n".repeat(SYMBOL_LIMIT + 1),
        )
        .unwrap();
        let mut index = Index::default();
        for _ in 0..2 {
            let report = index.query(&root, "UI", false).unwrap();
            assert!(report.partial);
            assert_eq!(report.symbols, SYMBOL_LIMIT);
            assert_eq!(report.files, 2);
            assert_eq!(report.hits[0].path, "many.ts");
        }
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn project_hints_are_bounded_cached_and_do_not_copy_commands() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("package.json"), r#"{"packageManager":"pnpm@10","scripts":{"test":"echo private","evil":"secret"},"devDependencies":{"vitest":"private"}}"#).unwrap();
        fs::write(
            root.join("MemorySettings.tsx"),
            "export function MemorySettings() {}",
        )
        .unwrap();
        let mut index = Index::default();
        let report = index
            .query(&root, "измени настройки памяти", false)
            .unwrap();
        assert_eq!(report.hits[0].path, "MemorySettings.tsx");
        assert_eq!(
            report.environment,
            [
                "package.json",
                "packageManager=pnpm",
                "packages=vitest",
                "scripts=test"
            ]
        );
        let again = index.query(&root, "память", false).unwrap();
        assert_eq!(again.scanned, 0);
        assert_eq!(again.environment, report.environment);
        fs::remove_file(root.join("package.json")).unwrap();
        assert!(
            index
                .query(&root, "", false)
                .unwrap()
                .environment
                .is_empty()
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn common_declarations() {
        let syms = extract(
            "pub fn foo() {}\nasync def bar():\npublic void OnEnable() {}\nfrom package import xyz",
        );
        assert_eq!(
            syms.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(),
            ["foo", "bar", "OnEnable", "package"]
        );
    }

    #[test]
    fn rust_super_and_dot_import_deletion_keep_graph_consistent() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(root.join("src/a")).unwrap();
        fs::write(root.join("src/d.rs"), "pub fn d() {}").unwrap();
        fs::write(root.join("src/a/c.rs"), "pub fn c() {}").unwrap();
        fs::write(
            root.join("src/a/b.rs"),
            "use super::c;\nuse super::super::d;\npub fn b() { c(); d(); }",
        )
        .unwrap();
        fs::write(root.join("src/index.ts"), "export const x = 1;").unwrap();
        fs::write(root.join("src/use.ts"), "import { x } from '.';\nconsole.log(x);").unwrap();
        let mut index = Index::default();
        let report = index.query(&root, "src/a/b.rs", false).unwrap();
        let b = report.hits.iter().find(|h| h.path == "src/a/b.rs").unwrap();
        assert!(b.links.imports.contains(&"src/a/c.rs".to_string()));
        assert!(b.links.imports.contains(&"src/d.rs".to_string()));
        let before = index.query(&root, "src/use.ts", false).unwrap();
        let u = before.hits.iter().find(|h| h.path == "src/use.ts").unwrap();
        assert_eq!(u.links.imports, ["src/index.ts"]);
        fs::remove_file(root.join("src/index.ts")).unwrap();
        let after = index.query(&root, "src/use.ts", false).unwrap();
        let u2 = after.hits.iter().find(|h| h.path == "src/use.ts").unwrap();
        assert!(u2.links.imports.is_empty());
        fs::remove_dir_all(&root).unwrap();
    }
}
