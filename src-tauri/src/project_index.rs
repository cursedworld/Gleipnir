use ignore::WalkBuilder;
use regex::Regex;
use serde::Serialize;
use std::{
    collections::BTreeMap,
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
}

#[derive(Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Links {
    imports: Vec<String>,
    imported_by: Vec<String>,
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
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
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

    fn dependency(&self, file: &str, spec: &str) -> Option<String> {
        let (dir, _) = file.rsplit_once('/').unwrap_or(("", file));
        let mut base = dir.split('/').filter(|p| !p.is_empty()).collect::<Vec<_>>();
        let mut spec = spec.to_owned();
        if file.ends_with(".rs") {
            if let Some(tail) = spec.strip_prefix("crate::") {
                let src = base.iter().rposition(|p| *p == "src")?;
                base.truncate(src + 1);
                spec = tail.to_owned();
            } else if let Some(tail) = spec.strip_prefix("self::") {
                spec = tail.to_owned()
            } else if !spec.starts_with("super::") {
                return None;
            }
            spec = spec.replace("super::", "../").replace("::", "/");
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
            if self.files.contains_key(&name) {
                return Some(name);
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
                if self.files.contains_key(&candidate) {
                    return Some(candidate);
                }
            }
            if !file.ends_with(".rs") {
                break;
            }
            name.truncate(name.rfind('/')?);
        }
        None
    }

    fn refresh_links(&mut self) {
        let mut graph = BTreeMap::<String, Links>::new();
        for (path, entry) in &self.files {
            for import in entry.symbols.iter().filter(|s| s.dependency).take(48) {
                let Some(target) = self.dependency(path, &import.name) else {
                    continue;
                };
                if target == *path {
                    continue;
                }
                let imports = &mut graph.entry(path.clone()).or_default().imports;
                if !imports.contains(&target) {
                    imports.push(target.clone());
                    graph
                        .entry(target)
                        .or_default()
                        .imported_by
                        .push(path.clone());
                }
            }
        }
        self.graph = graph;
    }

    fn query(&mut self, workspace: &Path, query: &str, rebuild: bool) -> Result<Report, String> {
        let root = workspace.canonicalize().map_err(|e| e.to_string())?;
        if !root.is_dir() || root.parent().is_none() {
            return Err("Select a project folder".into());
        }
        if rebuild || self.root != root {
            self.files.clear();
            self.graph.clear();
            self.root = root.clone();
        }
        // Keep the tree and normalized search keys across queries. Always walk
        // the workspace so removals and updated ignore rules take effect at once.
        for entry in self.files.values_mut() {
            entry.seen = false;
        }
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
            let truncated = symbols.len() > SYMBOL_LIMIT;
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
                    lower_path,
                    package,
                    truncated,
                    modified,
                    size,
                    symbols,
                },
            );
        }
        let previous = self.files.len();
        self.files.retain(|_, file| file.seen);
        if scanned > 0 || previous != self.files.len() {
            self.refresh_links();
        }
        let mut terms = Vec::new();
        let input = query
            .trim()
            .chars()
            .take(4096)
            .collect::<String>()
            .replace('\\', "/")
            .to_lowercase();
        let input = input.strip_prefix("./").unwrap_or(&input);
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
        let mut ranked = Vec::new();
        let mut symbols = 0;
        for (path, file) in &self.files {
            partial |= file.truncated;
            symbols += file.symbols.len();
            let links = self.graph.get(path);
            let lower = &file.lower_path;
            // A literal path can consist entirely of ignored terms (src/a.ts).
            if terms.is_empty() && lower != input && (!input.is_empty() || links.is_none()) {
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
                    if let Some(links) = self.graph.get(&h.path) {
                        h.links.imports = links.imports.iter().take(24).cloned().collect();
                        h.links.imported_by = links.imported_by.iter().take(24).cloned().collect();
                    }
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
}
