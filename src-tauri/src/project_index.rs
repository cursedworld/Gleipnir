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
    line: usize,
    dependency: bool,
}

struct Entry {
    modified: Option<SystemTime>,
    size: u64,
    symbols: Vec<Symbol>,
    truncated: bool,
}

#[derive(Default)]
struct Index {
    root: PathBuf,
    files: BTreeMap<String, Entry>,
}

#[derive(Serialize)]
pub struct Report {
    files: usize,
    symbols: usize,
    scanned: usize,
    partial: bool,
    hits: Vec<Hit>,
}

#[derive(Serialize)]
struct Hit {
    path: String,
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

impl Index {
    fn query(&mut self, workspace: &Path, query: &str, rebuild: bool) -> Result<Report, String> {
        let root = workspace.canonicalize().map_err(|e| e.to_string())?;
        if !root.is_dir() || root.parent().is_none() {
            return Err("Select a project folder".into());
        }
        if rebuild || self.root != root {
            self.files.clear();
            self.root = root.clone();
        }
        let mut next = BTreeMap::new();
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
            if next.len() >= FILE_LIMIT {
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
            if let Some(old) = self.files.remove(&path) {
                if modified.is_some() && old.modified == modified && old.size == size {
                    next.insert(path, old);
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
            next.insert(
                path,
                Entry {
                    truncated,
                    modified,
                    size,
                    symbols,
                },
            );
        }
        self.files = next;
        let mut terms = Vec::new();
        let input = query.chars().take(4096).collect::<String>().to_lowercase();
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
        let mut ranked = Vec::new();
        let mut symbols = 0;
        for (path, file) in &self.files {
            partial |= file.truncated;
            symbols += file.symbols.len();
            if terms.is_empty() {
                continue;
            }
            let lower = path.to_lowercase();
            let stem = Path::new(&lower)
                .file_stem()
                .unwrap_or_default()
                .to_string_lossy();
            let mut score = 0;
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
                let name = symbol.name.to_lowercase();
                let weight = if terms.contains(&name.as_str()) {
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
                    symbols: selected,
                },
            ));
        }
        ranked.sort_by_key(|(s, _)| std::cmp::Reverse(*s));
        Ok(Report {
            files: self.files.len(),
            symbols,
            scanned,
            partial,
            hits: ranked.into_iter().take(20).map(|(_, h)| h).collect(),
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
