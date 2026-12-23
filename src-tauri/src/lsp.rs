//! One bounded, isolated stdio session per query. No workspace-selected commands.
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    sync::Mutex,
    time::Duration,
};
use tauri::{AppHandle, Manager, Url};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{ChildStdin, ChildStdout, Command},
    sync::oneshot,
    time::timeout,
};

type Result<T> = std::result::Result<T, String>;
static CURRENT: Mutex<Option<(String, oneshot::Sender<()>)>> = Mutex::new(None);
#[cfg(unix)]
static ACTIVE_PID: Mutex<Option<u32>> = Mutex::new(None);

pub fn stop_sync() {
    if let Some((_, tx)) = CURRENT.lock().unwrap_or_else(|e| e.into_inner()).take() {
        let _ = tx.send(());
    }
    #[cfg(unix)]
    if let Some(pid) = ACTIVE_PID.lock().unwrap_or_else(|e| e.into_inner()).take() {
        crate::shell::kill_process_tree(pid);
    }
}

#[derive(Deserialize)]
pub struct Query {
    workspace: String,
    path: String,
    operation: String,
    line: Option<u32>,
    character: Option<u32>,
}

async fn send(out: &mut ChildStdin, v: Value) -> Result<()> {
    let data = serde_json::to_vec(&v).map_err(|e| e.to_string())?;
    let header = format!("Content-Length: {}\r\n\r\n", data.len());
    out.write_all(header.as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    out.write_all(&data).await.map_err(|e| e.to_string())
}

async fn frame(input: &mut (impl tokio::io::AsyncBufRead + Unpin)) -> Result<Value> {
    let mut remaining = 8192;
    let mut size = None;
    loop {
        let mut header = String::new();
        let n = (&mut *input)
            .take(remaining)
            .read_line(&mut header)
            .await
            .map_err(|e| e.to_string())?;
        if n == 0 || !header.ends_with('\n') {
            return Err("Language server exited or sent an invalid header".into());
        }
        remaining -= n as u64;
        if header.trim().is_empty() {
            break;
        }
        if let Some((key, v)) = header.split_once(':') {
            if key.eq_ignore_ascii_case("Content-Length") {
                if size.is_some() {
                    return Err("Duplicate LSP length".into());
                }
                size = v.trim().parse::<usize>().ok();
            }
        }
    }
    let len = size
        .filter(|n| *n > 0 && *n <= 4 * 1024 * 1024)
        .ok_or("Missing or oversized LSP frame")?;
    let mut body = vec![0; len];
    input
        .read_exact(&mut body)
        .await
        .map_err(|e| e.to_string())?;
    serde_json::from_slice(&body).map_err(|e| e.to_string())
}

pub(crate) fn program(name: &str) -> Result<PathBuf> {
    let exe = format!("{}{}", name, std::env::consts::EXE_SUFFIX);
    std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
        .filter(|dir| dir.is_absolute())
        .flat_map(|p| {
            let mut paths = vec![p.join(&exe)];
            if cfg!(windows) && name == "pyright-langserver" {
                paths.push(p.join("pyright-langserver.cmd"));
            }
            paths
        })
        .find(|p| {
            if !p.is_file() {
                return false;
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::metadata(p).is_ok_and(|m| m.permissions().mode() & 0o111 != 0)
            }
            #[cfg(not(unix))]
            {
                true
            }
        })
        .ok_or_else(|| {
            format!("Install {exe} on PATH to use this LSP server. Use project_search instead.")
        })
}

fn uri(path: &Path) -> Result<String> {
    Url::from_file_path(dunce::simplified(path))
        .map(|u| u.to_string())
        .map_err(|_| "Invalid file URI".into())
}

async fn exchange(
    input: &mut BufReader<ChildStdout>,
    out: &mut ChildStdin,
    request: &Query,
    root: &Path,
    file: &Path,
    text: String,
    language: &str,
    options: Value,
) -> Result<(Value, bool)> {
    let root_uri = uri(root)?;
    let file_uri = uri(file)?;
    let folder = json!({"uri":root_uri,"name":"workspace"});
    send(out,json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{
        "processId":std::process::id(),"rootUri":root_uri,"workspaceFolders":[folder],
        "capabilities":{"general":{"positionEncodings":["utf-16"]},"textDocument":{"publishDiagnostics":{},"hover":{"contentFormat":["plaintext","markdown"]}}},
        "initializationOptions":options
    }})).await?;
    let mut initialized = false;
    let mut pull_diagnostics = false;
    // Some push-only servers publish an empty syntax pass before semantic diagnostics.
    let mut quiet_until = None;
    loop {
        let msg = if let Some(until) = quiet_until {
            match tokio::time::timeout_at(until, frame(input)).await {
                Ok(result) => result?,
                Err(_) => return Ok((json!([]), true)),
            }
        } else {
            frame(input).await?
        };
        if let Some(method) = msg["method"].as_str() {
            if !msg["id"].is_null() {
                let mut response = json!({"jsonrpc":"2.0","id":msg["id"]});
                match method {
                    "workspace/configuration" => {
                        response["result"] = json!(vec![
                            Value::Null;
                            msg["params"]["items"]
                                .as_array()
                                .map_or(0, |items| items.len().min(128))
                        ])
                    }
                    "workspace/workspaceFolders" => response["result"] = json!([folder]),
                    "client/registerCapability" | "window/workDoneProgress/create" => {
                        response["result"] = Value::Null
                    }
                    _ => {
                        response["error"] =
                            json!({"code":-32601,"message":"Unsupported client request"})
                    }
                }
                send(out, response).await?;
            } else if initialized
                && !pull_diagnostics
                && request.operation == "diagnostics"
                && method == "textDocument/publishDiagnostics"
                && msg["params"]["uri"].as_str().is_some_and(|v| {
                    Url::parse(v)
                        .ok()
                        .and_then(|u| u.to_file_path().ok())
                        .and_then(|p| p.canonicalize().ok())
                        .as_deref()
                        == Some(file)
                })
            {
                if msg["params"]["diagnostics"]
                    .as_array()
                    .is_some_and(Vec::is_empty)
                {
                    quiet_until.get_or_insert_with(|| {
                        tokio::time::Instant::now() + Duration::from_millis(1200)
                    });
                    continue;
                }
                return Ok((msg["params"]["diagnostics"].clone(), false));
            }
            continue;
        }
        if !msg["error"].is_null() {
            return Err(format!("LSP: {}", msg["error"]["message"]));
        }
        match msg["id"].as_u64() {
            Some(1) if !initialized => {
                initialized = true;
                send(
                    out,
                    json!({"jsonrpc":"2.0","method":"initialized","params":{}}),
                )
                .await?;
                send(out,json!({"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{"uri":file_uri,"languageId":language,"version":1,"text":text}}})).await?;
                let mut params = json!({"textDocument":{"uri":file_uri}});
                let method = if request.operation == "diagnostics" {
                    if !msg["result"]["capabilities"]["diagnosticProvider"].is_object() {
                        continue;
                    }
                    pull_diagnostics = true;
                    quiet_until = None;
                    "textDocument/diagnostic".to_string()
                } else {
                    params["position"] = json!({"line":request.line.unwrap()-1,"character":request.character.unwrap()-1});
                    if request.operation == "references" {
                        params["context"] = json!({"includeDeclaration":true});
                    }
                    format!("textDocument/{}", request.operation)
                };
                send(
                    out,
                    json!({"jsonrpc":"2.0","id":2,"method":method,"params":params}),
                )
                .await?;
            }
            Some(2) => return Ok((msg["result"].clone(), false)),
            _ => (),
        }
    }
}

async fn query(q: Query, resources: &Path) -> Result<Value> {
    if !matches!(
        q.operation.as_str(),
        "definition" | "implementation" | "references" | "hover" | "diagnostics"
    ) {
        return Err("Unknown LSP operation".into());
    }
    if q.operation != "diagnostics" && (q.line.unwrap_or(0) == 0 || q.character.unwrap_or(0) == 0) {
        return Err("Line and Character start at 1".into());
    }
    let workspace = q.workspace.clone();
    let path = q.path.clone();
    let (root, file, text) =
        tokio::task::spawn_blocking(move || crate::code::source(&workspace, &path))
            .await
            .map_err(|e| e.to_string())??;
    let resources = dunce::simplified(resources);
    let ext = file
        .extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase();
    let mut options = json!({});
    let (mut cmd, language) = match ext.as_str() {
        "ts" | "tsx" | "js" | "jsx" | "mts" | "cts" | "cjs" | "mjs" => {
            let mut c = Command::new(program("node")?);
            c.arg(resources.join("server").join("lib").join("cli.mjs"))
                .arg("--stdio");
            options = json!({"tsserver":{"path":resources.join("typescript").join("lib").join("tsserver.js"),"maxTsServerMemory":512,"useSyntaxServer":"never"},"disableAutomaticTypingAcquisition":true});
            (
                c,
                match ext.as_str() {
                    "tsx" => "typescriptreact",
                    "jsx" => "javascriptreact",
                    "ts" | "mts" | "cts" => "typescript",
                    _ => "javascript",
                },
            )
        }
        "rs" => {
            options = json!({"cargo":{"buildScripts":{"enable":false}},"procMacro":{"enable":false},"checkOnSave":false});
            (Command::new(program("rust-analyzer")?), "rust")
        }
        "cs" => (Command::new(program("csharp-ls")?), "csharp"),
        "py" => {
            let mut c = Command::new(program("pyright-langserver")?);
            c.arg("--stdio");
            (c, "python")
        }
        "cpp" | "hpp" | "h" | "cc" | "c" => {
            let mut c = Command::new(program("clangd")?);
            c.arg("--background-index=false");
            (c, if ext == "c" { "c" } else { "cpp" })
        }
        _ => return Err("No server for this file type. Use project_search.".into()),
    };
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    #[cfg(unix)]
    cmd.process_group(0);
    let mut child = cmd
        .current_dir(dunce::simplified(&root))
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    #[cfg(windows)]
    let _job = crate::model::track_process(&child).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    struct Group(Option<u32>);
    #[cfg(unix)]
    impl Drop for Group {
        fn drop(&mut self) {
            if let Some(id) = self.0 {
                let mut active = ACTIVE_PID.lock().unwrap_or_else(|e| e.into_inner());
                if *active == Some(id) {
                    *active = None;
                }
                drop(active);
                crate::shell::kill_process_tree(id);
            }
        }
    }
    #[cfg(unix)]
    if let Some(id) = child.id() {
        *ACTIVE_PID.lock().unwrap_or_else(|e| e.into_inner()) = Some(id);
    }
    #[cfg(unix)]
    let _group = Group(child.id());
    let mut input = BufReader::new(child.stdout.take().unwrap());
    let mut output = child.stdin.take().unwrap();
    let result = exchange(
        &mut input,
        &mut output,
        &q,
        &root,
        &file,
        text,
        language,
        options,
    )
    .await;
    if let Ok((_, false)) = &result {
        let _ = timeout(Duration::from_millis(500), async {
            send(
                &mut output,
                json!({"jsonrpc":"2.0","id":3,"method":"shutdown","params":null}),
            )
            .await?;
            while frame(&mut input).await?["id"] != 3 {}
            send(&mut output, json!({"jsonrpc":"2.0","method":"exit"})).await?;
            child.wait().await.map_err(|e| e.to_string())
        })
        .await;
    } else {
        let _ = child.start_kill();
    }
    result.map(|(v, _)| v)
}

#[tauri::command]
pub fn lsp_cancel(id: String) {
    if let Ok(mut current) = CURRENT.lock()
        && current.as_ref().is_some_and(|(key, _)| key == &id)
        && let Some((_, tx)) = current.take()
    {
        let _ = tx.send(());
    }
}

#[tauri::command]
pub async fn lsp_query(app: AppHandle, id: String, request: Query) -> Result<Value> {
    let resources = app
        .path()
        .resource_dir()
        .map_err(|e| e.to_string())?
        .join("lsp");
    let (tx, rx) = oneshot::channel();
    {
        let mut current = CURRENT.lock().map_err(|e| e.to_string())?;
        if current.is_some() {
            return Err("An LSP request is already running".into());
        }
        *current = Some((id.clone(), tx));
    }
    let result = tokio::select! {
        _=rx=>Err("Cancelled LSP request".into()),
        r=timeout(Duration::from_secs(30),query(request,&resources))=>r.unwrap_or_else(|_|Err("Language server timed out. Fall back to project_search.".into()))
    };
    lsp_cancel(id);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn bounds_messages() {
        for bad in [
            "Content-Length: 90000000\r\n\r\n",
            "Content-Length: 2\r\nContent-Length: 2\r\n\r\n{}",
            "Content-Length: 12\r\n\r\n{}",
        ] {
            assert!(frame(&mut bad.as_bytes()).await.is_err());
        }
        assert_eq!(
            frame(&mut "Content-Length: 2\r\n\r\n{}".as_bytes())
                .await
                .unwrap(),
            json!({})
        );
    }
    #[tokio::test]
    async fn typescript_server() {
        let root = std::env::temp_dir().join(format!("gleipnir тест {}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        std::fs::write(
            root.join("example.ts"),
            "const result: number = 'bad';\nconsole.log(result);",
        )
        .unwrap();
        // Cargo can place test executables under build/<crate>/<hash>/out.
        let binary = std::env::current_exe().unwrap();
        let resources = binary
            .ancestors()
            .map(|dir| dir.join("lsp"))
            .find(|dir| dir.join("server/lib/cli.mjs").is_file())
            .expect("Stage the bundled TypeScript LSP before integration tests");
        for op in ["definition", "references", "hover", "diagnostics"] {
            let request = Query {
                workspace: root.to_string_lossy().into(),
                path: "example.ts".into(),
                operation: op.into(),
                line: Some(2),
                character: Some(14),
            };
            let r = timeout(
                Duration::from_secs(20),
                query(request, &resources.canonicalize().unwrap()),
            )
            .await
            .unwrap()
            .unwrap();
            assert!(
                match op {
                    "definition" => r.to_string().contains("example.ts"),
                    "references" => r.as_array().is_some_and(|a| a.len() == 2),
                    "hover" => r.to_string().contains("number"),
                    _ => r.to_string().contains("2322"),
                },
                "{op} {r}"
            );
        }
        std::fs::remove_dir_all(root).unwrap();
    }
}
