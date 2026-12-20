use crate::checkpoints::{LineStats, excluded, hash, link};
use crate::fs::atomic_write;
use serde_json::{Value, json};
use std::{
    fs,
    path::{Component, Path, PathBuf},
    sync::Mutex,
};
use tree_sitter::{Language, Node, Parser, Tree};

const LIMIT: usize = 1024 * 1024;
static EDIT: Mutex<()> = Mutex::new(());

// Both code tools and LSP use workspace-relative paths and never follow links.
pub(crate) fn source(workspace: &str, path: &str) -> Result<(PathBuf, PathBuf, String), String> {
    let root = fs::canonicalize(workspace).map_err(|e| e.to_string())?;
    if root.parent().is_none() || path.is_empty() || path.contains(':') {
        return Err("Expected a workspace-relative source file".into());
    }
    let mut target = root.clone();
    for part in Path::new(path).components() {
        let Component::Normal(name) = part else {
            return Err("Invalid relative path".into());
        };
        if excluded(&name.to_string_lossy()) {
            return Err("Excluded source path".into());
        }
        target.push(name);
        if link(&fs::symlink_metadata(&target).map_err(|e| e.to_string())?) {
            return Err("Links are not supported".into());
        }
    }
    let meta = fs::metadata(&target).map_err(|e| e.to_string())?;
    if !meta.is_file() || meta.len() > LIMIT as u64 {
        return Err("Expected a source file up to 1 MiB".into());
    }
    let text = fs::read_to_string(&target).map_err(|e| e.to_string())?;
    if text.contains('\0') || text.len() > LIMIT {
        return Err("Invalid source".into());
    }
    Ok((root, target, text))
}

fn grammar(ext: &str) -> Result<Language, String> {
    Ok(match ext {
        "ts" | "cts" | "mts" => tree_sitter_typescript::LANGUAGE_TYPESCRIPT,
        "tsx" => tree_sitter_typescript::LANGUAGE_TSX,
        "js" | "jsx" | "cjs" | "mjs" => tree_sitter_javascript::LANGUAGE,
        "py" => tree_sitter_python::LANGUAGE,
        "rs" => tree_sitter_rust::LANGUAGE,
        "cs" => tree_sitter_c_sharp::LANGUAGE,
        "cpp" | "cc" | "hpp" | "h" => tree_sitter_cpp::LANGUAGE,
        _ => return Err("Unsupported syntax. Use read_file and edit_file.".into()),
    }
    .into())
}

fn parse(parser: &mut Parser, text: &str) -> Result<Tree, String> {
    let tree = parser.parse(text, None).ok_or("Parser stopped")?;
    if tree.root_node().has_error() {
        return Err("Syntax error or unsupported grammar. File not changed.".into());
    }
    Ok(tree)
}

fn declarations<'a>(tree: &'a Tree, text: &str, name: &str, line: Option<usize>) -> Vec<Node<'a>> {
    let mut cursor = tree.walk();
    let mut result = Vec::new();
    loop {
        let node = cursor.node();
        if matches!(
            node.kind(),
            "function_declaration"
                | "function_definition"
                | "function_item"
                | "method_definition"
                | "method_declaration"
                | "class_declaration"
                | "class_definition"
                | "class_specifier"
                | "struct_item"
                | "struct_declaration"
                | "interface_declaration"
                | "enum_item"
                | "trait_item"
                | "variable_declarator"
        ) && line.is_none_or(|n| n == node.start_position().row + 1)
        {
            let mut id = node
                .child_by_field_name("name")
                .or_else(|| node.child_by_field_name("declarator"));
            for _ in 0..8 {
                let Some(current) = id else { break };
                if let Some(child) = current
                    .child_by_field_name("declarator")
                    .or_else(|| current.child_by_field_name("name"))
                {
                    id = Some(child);
                } else {
                    break;
                }
            }
            if id.is_some_and(|n| &text[n.byte_range()] == name) {
                result.push(node);
            }
        }
        if cursor.goto_first_child() {
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                return result;
            }
        }
    }
}

fn run(
    workspace: &str,
    path: &str,
    name: &str,
    line: Option<usize>,
    expected: Option<String>,
    replacement: Option<String>,
) -> Result<Value, String> {
    let _guard = EDIT.lock().map_err(|e| e.to_string())?;
    let (_, file, text) = source(workspace, path)?;
    let mut parser = Parser::new();
    parser
        .set_language(&grammar(
            &file
                .extension()
                .unwrap_or_default()
                .to_string_lossy()
                .to_lowercase(),
        )?)
        .map_err(|e| e.to_string())?;
    let tree = parse(&mut parser, &text)?;
    let found = declarations(&tree, &text, name, line);
    let [node] = found.as_slice() else {
        let lines: Vec<_> = found
            .iter()
            .take(16)
            .map(|n| n.start_position().row + 1)
            .collect();
        return Err(format!(
            "Expected one declaration of {name}. Found {} at lines {lines:?}. Specify Line or use read_file.",
            found.len()
        ));
    };
    let digest = hash(text.as_bytes());
    let start = node.start_position().row + 1;
    let Some(replacement) = replacement else {
        return Ok(
            json!({"kind":node.kind(),"line":start,"end":node.end_position().row+1,"revision":digest,"code":&text[node.byte_range()]}),
        );
    };
    if expected.as_ref() != Some(&digest) {
        return Err("Stale revision. Run inspect_symbol again.".into());
    }
    let mut part = replacement.trim().replace("\r\n", "\n");
    if text.contains("\r\n") {
        part = part.replace('\n', "\r\n")
    }
    let mut next = text.clone();
    next.replace_range(node.byte_range(), &part);
    if next.len() > LIMIT || part.contains('\0') || next == text {
        return Err("No change, invalid or oversized replacement".into());
    }
    let candidate = parse(&mut parser, &next)?;
    let matches = declarations(&candidate, &next, name, Some(start));
    if !matches.iter().any(|n| {
        n.kind() == node.kind()
            && n.start_byte() == node.start_byte()
            && n.end_byte() == node.start_byte() + part.len()
    }) {
        return Err("Replace exactly the selected node, keeping its kind and name. Do not add sibling declarations.".into());
    }
    let lines = LineStats::for_write(&file, &next, false);
    if source(workspace, path)?.2 != text {
        return Err("File changed while editing".into());
    }
    atomic_write(&file, next.as_bytes())?;
    Ok(json!({"line":start,"lines":lines,"revision":hash(next.as_bytes())}))
}

#[tauri::command]
pub async fn code_symbol(
    workspace: String,
    path: String,
    name: String,
    line: Option<usize>,
    expected: Option<String>,
    replacement: Option<String>,
) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || run(&workspace, &path, &name, line, expected, replacement))
        .await
        .map_err(|e| e.to_string())?
}

// Read only named rule files, never links. An empty path selects the root.
// Otherwise the caller already has root rules and needs the target's ancestors.
fn rules(workspace: &str, path: &str) -> Result<Vec<(String, String)>, String> {
    let root = fs::canonicalize(workspace).map_err(|e| e.to_string())?;
    if root.parent().is_none() {
        return Err("Invalid workspace".into());
    }
    let mut current = root.clone();
    let mut dirs = Vec::new();
    if path.is_empty() {
        dirs.push(current.clone());
    } else {
        for part in Path::new(path).parent().ok_or("Invalid path")?.components() {
            let Component::Normal(name) = part else {
                return Err("Invalid path".into());
            };
            if name.to_string_lossy().contains(':') || excluded(&name.to_string_lossy()) {
                break;
            }
            current.push(name);
            let Ok(meta) = fs::symlink_metadata(&current) else {
                break;
            };
            if !meta.is_dir() || link(&meta) {
                break;
            }
            dirs.push(current.clone());
            if dirs.len() >= 32 {
                break;
            }
        }
    }
    let mut out = Vec::new();
    for dir in dirs.iter().rev() {
        for name in ["GLEIPNIR.md", "AGENTS.md", "CLAUDE.md"] {
            let p = dir.join(name);
            let required = path.is_empty() && name == "GLEIPNIR.md";
            let meta = match fs::symlink_metadata(&p) {
                Ok(meta) => meta,
                Err(e) if required && e.kind() != std::io::ErrorKind::NotFound => {
                    return Err(e.to_string());
                }
                Err(_) => continue,
            };
            if !meta.is_file() || link(&meta) || meta.len() > 256 * 1024 {
                if required {
                    return Err("Unsafe or oversized GLEIPNIR.md".into());
                }
                continue;
            }
            let raw = match fs::read_to_string(&p) {
                Ok(s) if required && s.contains('\0') => return Err("Invalid GLEIPNIR.md".into()),
                Ok(s) => s,
                Err(e) if required => return Err(e.to_string()),
                Err(_) => continue,
            };
            let text = raw.trim_start_matches('\u{feff}').trim();
            if text.is_empty() || text.contains('\0') {
                continue;
            }
            let limit = if path.is_empty() { 262144 } else { 900 };
            out.push((
                p.strip_prefix(&root)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/"),
                text.chars().take(limit).collect(),
            ));
            if out.len() == 6 {
                return Ok(out);
            }
        }
    }
    Ok(out)
}

#[tauri::command]
pub async fn project_rules(
    workspace: String,
    path: String,
) -> Result<Vec<(String, String)>, String> {
    tokio::task::spawn_blocking(move || rules(&workspace, &path))
        .await
        .map_err(|e| e.to_string())?
}

fn syntax(workspace: &str, path: &str) -> Result<Option<usize>, String> {
    let (_, file, text) = source(workspace, path)?;
    let lang = grammar(
        &file
            .extension()
            .unwrap_or_default()
            .to_string_lossy()
            .to_lowercase(),
    )?;
    let mut parser = Parser::new();
    parser.set_language(&lang).map_err(|e| e.to_string())?;
    let tree = parser.parse(&text, None).ok_or("Parser stopped")?;
    let mut node = tree.root_node();
    if !node.has_error() {
        return Ok(None);
    }
    while !node.is_error() && !node.is_missing() {
        let mut cursor = node.walk();
        let Some(next) = node.children(&mut cursor).find(|n| n.has_error()) else {
            break;
        };
        node = next;
    }
    Ok(Some(node.start_position().row + 1))
}

#[tauri::command]
pub async fn syntax_issue(workspace: String, path: String) -> Result<Option<usize>, String> {
    tokio::task::spawn_blocking(move || syntax(&workspace, &path))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scoped_rules_and_post_write_syntax() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let root = dir.to_str().unwrap();
        fs::create_dir_all(dir.join("src/nested")).unwrap();
        fs::write(dir.join("CLAUDE.md"), "root").unwrap();
        fs::write(dir.join("src/AGENTS.md"), "parent").unwrap();
        fs::write(dir.join("src/nested/GLEIPNIR.md"), "child").unwrap();
        assert_eq!(rules(root, "").unwrap().len(), 1);
        let scope = rules(root, "src/nested/new/a.ts").unwrap();
        assert_eq!(scope.len(), 2);
        assert_eq!(scope[0].1, "child");
        assert_eq!(scope[1].1, "parent");
        assert!(rules(root, "../a.ts").is_err());
        fs::write(dir.join("a.ts"), "const n = 1;\nlet b = ;").unwrap();
        assert_eq!(syntax(root, "a.ts").unwrap(), Some(2));
        fs::write(dir.join("a.ts"), "const n = 1;").unwrap();
        assert_eq!(syntax(root, "a.ts").unwrap(), None);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn edits_only_the_selected_declaration() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        let root = dir.to_str().unwrap();
        let text = "\u{feff}class A { f() { return 1; } }\r\nclass B { f() { return 2; } }\r\n";
        let file = dir.join("example.ts");
        fs::write(&file, text).unwrap();
        let query = |line, rev: Option<String>, new: Option<&str>| {
            run(root, "example.ts", "f", line, rev, new.map(str::to_string))
        };
        assert!(query(None, None, None).is_err());
        let rev = query(Some(2), None, None).unwrap()["revision"]
            .as_str()
            .unwrap()
            .to_owned();
        for invalid in ["f() {", "g() {}", "f(){} g(){}"] {
            assert!(query(Some(2), Some(rev.clone()), Some(invalid)).is_err())
        }
        assert_eq!(fs::read_to_string(&file).unwrap(), text);
        query(Some(2), Some(rev.clone()), Some("f() { return 3; }")).unwrap();
        assert_eq!(
            fs::read_to_string(&file).unwrap(),
            text.replace("return 2", "return 3")
        );
        assert!(query(Some(2), Some(rev), Some("f(){}")).is_err());
        assert!(source(root, "../example.ts").is_err());
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn indexes_functions_in_supported_grammars() {
        for (ext, code) in [
            ("tsx", "function f(){return <b/>}"),
            ("js", "const f = () => 1"),
            ("rs", "fn f(){}"),
            ("cs", "class A { void f(){} }"),
            ("py", "def f():\n    pass\n"),
            ("cpp", "int f(){return 1;}"),
        ] {
            let mut parser = Parser::new();
            parser.set_language(&grammar(ext).unwrap()).unwrap();
            let tree = parse(&mut parser, code).unwrap();
            assert_eq!(declarations(&tree, code, "f", None).len(), 1, "{ext}");
        }
    }
}
