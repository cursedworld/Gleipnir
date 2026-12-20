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

#[cfg(test)]
mod tests {
    use super::*;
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
