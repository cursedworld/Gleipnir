use globset::{Glob, GlobMatcher};
use ignore::WalkBuilder;
use regex::Regex;
use serde::Serialize;
use std::fs;
use std::path::Path;

use crate::fs::is_binary_bytes;

#[derive(Debug, Serialize, Clone)]
pub struct SearchMatch {
    pub path: String,
    pub line: usize,
    pub text: String,
}

fn compile_glob(pattern: &str) -> Result<GlobMatcher, String> {
    Glob::new(pattern)
        .map(|g| g.compile_matcher())
        .map_err(|e| format!("Invalid glob '{}': {}", pattern, e))
}

fn matches_glob(matcher: &GlobMatcher, rel_path: &str, file_name: &str, raw_glob: &str) -> bool {
    if matcher.is_match(rel_path) {
        return true;
    }
    if !raw_glob.contains('/') && !raw_glob.contains('\\') && matcher.is_match(file_name) {
        return true;
    }
    false
}

pub fn search_text_impl(
    root: &str,
    pattern: &str,
    is_regex: bool,
    glob: Option<&str>,
    max_results: usize,
) -> Result<Vec<SearchMatch>, String> {
    let re = if is_regex {
        Regex::new(pattern).map_err(|e| format!("Invalid regex '{}': {}", pattern, e))?
    } else {
        Regex::new(&regex::escape(pattern))
            .map_err(|e| format!("Failed to compile literal pattern: {}", e))?
    };

    let glob_matcher = match glob {
        Some(g) if !g.trim().is_empty() => Some((compile_glob(g)?, g.to_string())),
        _ => None,
    };

    let root_path = Path::new(root);
    let mut results = Vec::new();
    let max_file_size: u64 = 5 * 1024 * 1024;

    let walker = WalkBuilder::new(root_path)
        .hidden(false)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .filter_entry(|entry| {
            let name = entry.file_name().to_string_lossy();
            if name == ".git" {
                return false;
            }
            !(entry.file_type().map(|t| t.is_dir()).unwrap_or(false) && name == "node_modules")
        })
        .build();

    for entry in walker.flatten() {
        if results.len() >= max_results {
            break;
        }
        let path = entry.path();
        if !path.is_file() {
            continue;
        }

        if let Some((ref matcher, ref raw)) = glob_matcher {
            let rel = path
                .strip_prefix(root_path)
                .unwrap_or(path)
                .to_string_lossy()
                .replace('\\', "/");
            let fname = path
                .file_name()
                .map(|f| f.to_string_lossy().to_string())
                .unwrap_or_default();
            if !matches_glob(matcher, &rel, &fname, raw) {
                continue;
            }
        }

        if let Ok(meta) = entry.metadata() {
            if meta.len() > max_file_size {
                continue;
            }
        }

        let Ok(bytes) = fs::read(path) else {
            continue;
        };
        if is_binary_bytes(&bytes) {
            continue;
        }

        let text = String::from_utf8_lossy(&bytes);
        let path_str = path.to_string_lossy().to_string();
        for (idx, line) in text.lines().enumerate() {
            if re.is_match(line) {
                results.push(SearchMatch {
                    path: path_str.clone(),
                    line: idx + 1,
                    text: line.chars().take(400).collect(),
                });
                if results.len() >= max_results {
                    break;
                }
            }
        }
    }

    Ok(results)
}

pub fn find_files_impl(root: &str, glob: &str, max_results: usize) -> Result<Vec<String>, String> {
    let matcher = compile_glob(glob)?;
    let root_path = Path::new(root);
    let mut results = Vec::new();

    let walker = WalkBuilder::new(root_path)
        .hidden(false)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .filter_entry(|entry| {
            let name = entry.file_name().to_string_lossy();
            if name == ".git" {
                return false;
            }
            !(entry.file_type().map(|t| t.is_dir()).unwrap_or(false) && name == "node_modules")
        })
        .build();

    for entry in walker.flatten() {
        if results.len() >= max_results {
            break;
        }
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let rel = path
            .strip_prefix(root_path)
            .unwrap_or(path)
            .to_string_lossy()
            .replace('\\', "/");
        let fname = path
            .file_name()
            .map(|f| f.to_string_lossy().to_string())
            .unwrap_or_default();
        if matches_glob(&matcher, &rel, &fname, glob) {
            results.push(path.to_string_lossy().to_string());
        }
    }

    Ok(results)
}

#[tauri::command]
pub async fn search_text(
    root: String,
    pattern: String,
    is_regex: Option<bool>,
    glob: Option<String>,
    max_results: Option<usize>,
) -> Result<Vec<SearchMatch>, String> {
    let regex_flag = is_regex.unwrap_or(false);
    let max = max_results.unwrap_or(200).min(1000);
    tokio::task::spawn_blocking(move || {
        search_text_impl(&root, &pattern, regex_flag, glob.as_deref(), max)
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?
}

#[tauri::command]
pub async fn find_files(
    root: String,
    glob: String,
    max_results: Option<usize>,
) -> Result<Vec<String>, String> {
    let max = max_results.unwrap_or(500).min(2000);
    tokio::task::spawn_blocking(move || find_files_impl(&root, &glob, max))
        .await
        .map_err(|e| format!("Task join error: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir =
            env::temp_dir().join(format!("gleipnir_search_{}_{}", name, uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn test_search_respects_gitignore_and_skips_binaries() {
        let dir = temp_dir("gitignore");
        // Initialize .git dir so `ignore` recognizes .gitignore
        fs::create_dir_all(dir.join(".git")).unwrap();
        fs::write(dir.join(".gitignore"), "ignored.txt\n").unwrap();
        fs::write(dir.join("ignored.txt"), "needle here\n").unwrap();
        fs::write(dir.join("keep.rs"), "fn main() { /* needle */ }\n").unwrap();
        fs::write(dir.join("keep.txt"), "another needle\n").unwrap();
        fs::write(dir.join("bin.dat"), b"needle\x00binary").unwrap();

        let root = dir.to_string_lossy().to_string();
        let all = search_text_impl(&root, "needle", false, None, 200).unwrap();
        assert_eq!(all.len(), 2);
        assert!(all.iter().all(|m| !m.path.ends_with("ignored.txt")));
        assert!(all.iter().all(|m| !m.path.ends_with("bin.dat")));

        let only_rs = search_text_impl(&root, r"fn\s+main", true, Some("*.rs"), 200).unwrap();
        assert_eq!(only_rs.len(), 1);
        assert!(only_rs[0].path.ends_with("keep.rs"));
        assert_eq!(only_rs[0].line, 1);

        let found = find_files_impl(&root, "*.rs", 500).unwrap();
        assert_eq!(found.len(), 1);
        assert!(found[0].ends_with("keep.rs"));

        let _ = fs::remove_dir_all(&dir);
    }
}
