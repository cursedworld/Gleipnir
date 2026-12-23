//! One manually authorized experiment. Nothing starts at boot or on a chat turn.
use super::*;
use std::time::Instant;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::oneshot;

const REV: &str = "12e4ac331a5de4b905a9f07a0af6de7aa7d61666";
const MIB: u64 = 1 << 20;
#[derive(Default)]
struct SessionInner {
    running: bool,
    cancel: Option<oneshot::Sender<()>>,
    trees: Vec<TrackedTree>,
}
#[derive(Default)]
pub struct Session(Mutex<SessionInner>);
struct SessionGuard<'a>(&'a Session);
impl Drop for SessionGuard<'_> {
    fn drop(&mut self) {
        let mut inner = self.0.0.lock().unwrap_or_else(|e| e.into_inner());
        inner.running = false;
        inner.cancel = None;
        inner.trees.clear();
    }
}
impl Session {
    pub fn stop(&self) {
        let mut inner = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cancel) = inner.cancel.take() {
            let _ = cancel.send(());
        }
        inner.trees.clear();
    }
    fn begin(&self) -> Result<(SessionGuard<'_>, oneshot::Receiver<()>), String> {
        let mut inner = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if inner.running {
            return Err("RPC busy".into());
        }
        let (tx, rx) = oneshot::channel();
        inner.running = true;
        inner.cancel = Some(tx);
        inner.trees.clear();
        Ok((SessionGuard(self), rx))
    }
    fn track(&self, child: &Child) {
        if let Ok(tree) = track_tree(child) {
            let mut inner = self.0.lock().unwrap_or_else(|e| e.into_inner());
            if inner.running {
                inner.trees.push(tree);
            }
        }
    }
}

#[derive(Deserialize)]
pub struct Request {
    file: PathBuf,
    peers: Vec<Host>,
    prompt: String,
    percent: u64,
    context: u64,
    tokens: u64,
}
struct Plan {
    layers: u64,
    remote: u64,
    local_mib: u64,
    peer_mib: u64,
    weights: u64,
}
fn layout(size: u64, layers: u64, kv: u64, r: &Request) -> Result<Plan, String> {
    let count = r.peers.len() as u64;
    if count > 8
        || !(2..=1024).contains(&layers)
        || !(1..=1048576).contains(&size)
        || !(1024..=8192).contains(&r.context)
        || !(1..=1024).contains(&r.tokens)
        || !(5..=95).contains(&r.percent)
        || kv > u32::MAX as u64
    {
        return Err("Unsupported layout".into());
    }
    let remote = if count == 0 {
        0
    } else {
        (layers * r.percent / 100).clamp(1, layers - 1)
    };
    if remote < count {
        return Err("Increase offload or reduce peer count".into());
    }
    let cache = (kv * r.context).div_ceil(MIB);
    // Layer sizes vary. Include extra headroom and keep the output layer local.
    let proportional = |n: u64| ((size + cache) * n).div_ceil(layers);
    let local_mib = proportional(layers - remote) + size / 8 + 4096;
    let peer_mib = if count == 0 {
        0
    } else {
        proportional(remote.div_ceil(count)) * 5 / 4 + 3072
    };
    Ok(Plan {
        layers,
        remote,
        local_mib,
        peer_mib,
        weights: size * remote / layers,
    })
}
fn inspect_plan(r: &Request) -> Result<Plan, String> {
    validate_local_gguf(&r.file)?;
    let size = r
        .file
        .metadata()
        .map_err(|e| e.to_string())?
        .len()
        .div_ceil(MIB);
    let (layers, kv) = crate::gguf::layout(&r.file).ok_or("Unsupported GGUF metadata")?;
    let mut keys = std::collections::HashSet::new();
    for h in &r.peers {
        h.validate()?;
        fingerprint(&h.key)?;
        if !keys.insert(&h.key) {
            return Err("Duplicate RPC machine".into());
        }
    }
    layout(size, layers, kv, r)
}

fn ephemeral() -> Result<u16, String> {
    std::net::TcpListener::bind(("127.0.0.1", 0))
        .and_then(|l| l.local_addr())
        .map(|a| a.port())
        .map_err(|e| e.to_string())
}
async fn peer(state: &Session, h: &Host, dir: &Path, required: u64) -> Result<(Child, u16), String> {
    let local = ephemeral()?;
    // Stay below Linux default ip_local_port_range (32768..60999) to reduce collisions.
    let port = 20000 + (uuid::Uuid::new_v4().as_u128() % 12000) as u16;
    let code =
        STANDARD.encode(include_str!("../../../scripts/cluster/rpc_peer.py").replace("\r\n", "\n"));
    let remote = format!(
        "exec python3 -I -u -c 'import base64;exec(base64.b64decode(\"{code}\"))' {port} {required}"
    );
    let mut child = ssh(h, dir)?
        .args([
            "-L",
            &format!("127.0.0.1:{local}:127.0.0.1:{port}"),
            &h.host,
            &remote,
        ])
        .stdin(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    state.track(&child);
    let mut out = child.stdout.take().ok_or("SSH stdout")?;
    let mut ready = String::new();
    let mut reader = BufReader::new(&mut out);
    timeout(Duration::from_secs(20), (&mut reader).take(128).read_line(&mut ready))
        .await
        .map_err(|_| "SSH RPC timeout")?
        .map_err(|e| e.to_string())?;
    if ready.trim() != "READY" {
        return Err(format!(
            "{}: RPC not ready. Check installation, SSH and {required} MiB free RAM.",
            h.host
        ));
    }
    // Keep draining stdout so subsequent peer output cannot trigger EPIPE on ssh.
    tokio::spawn(async move {
        let _ = tokio::io::copy(&mut out, &mut tokio::io::sink()).await;
    });
    Ok((child, local))
}
fn arguments(r: &Request, plan: &Plan, port: u16, ports: &[u16]) -> Vec<String> {
    let mut argv = vec![
        "--host".into(),
        "127.0.0.1".into(),
        "--port".into(),
        port.to_string(),
        "--alias".into(),
        "gleipnir-lab".into(),
        "--ctx-size".into(),
        r.context.to_string(),
        "--parallel".into(),
        "1".into(),
        "--no-webui".into(),
        "--no-warmup".into(),
        "--fit".into(),
        "off".into(),
        "--n-gpu-layers".into(),
        plan.remote.to_string(),
    ];
    if !ports.is_empty() {
        argv.extend([
            "--rpc".into(),
            ports
                .iter()
                .map(|p| format!("127.0.0.1:{p}"))
                .collect::<Vec<_>>()
                .join(","),
            "--split-mode".into(),
            "layer".into(),
            "--tensor-split".into(),
            vec!["1"; ports.len()].join(","),
        ]);
    }
    argv
}
async fn request(
    client: &reqwest::Client,
    base: &str,
    key: &str,
    r: &Request,
) -> Result<Value, String> {
    let start = Instant::now();
    loop {
        if let Ok(res) = client
            .get(format!("{base}/health"))
            .bearer_auth(key)
            .timeout(Duration::from_secs(2))
            .send()
            .await
            && res.status().is_success()
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(400)).await;
    }
    let ready = start.elapsed().as_millis();
    let body = json!({"model":"gleipnir-lab","messages":[{"role":"user","content":r.prompt}],
        "stream":false,"max_tokens":r.tokens,"temperature":0,"seed":1});
    let mut res = client
        .post(format!("{base}/v1/chat/completions"))
        .bearer_auth(key)
        .header("Content-Type", "application/json")
        .body(body.to_string())
        .send()
        .await
        .map_err(|_| "Local RPC API disconnected")?;
    if !res.status().is_success() {
        return Err(format!("Local RPC API {}", res.status()));
    }
    let mut buf = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|_| "RPC response interrupted")? {
        if buf.len() + chunk.len() > 1024 * 1024 {
            return Err("Oversize RPC response".into());
        }
        buf.extend(chunk);
    }
    let reply: Value = serde_json::from_slice(&buf).map_err(|_| "Invalid local response")?;
    let answer = reply["choices"][0]["message"]["content"]
        .as_str()
        .ok_or("No answer")?;
    Ok(
        json!({"answer":answer,"finish":reply["choices"][0]["finish_reason"],"readyMs":ready,
        "completionTokens":reply["usage"]["completion_tokens"],"decodeRate":reply["timings"]["predicted_per_second"]}),
    )
}
async fn generate(
    state: &Session,
    r: &Request,
    plan: &Plan,
    dir: &Path,
    binary: &Path,
) -> Result<Value, String> {
    if r.prompt.trim().is_empty() || r.prompt.len() as u64 + r.tokens + 128 > r.context {
        return Err("Prompt exceeds safe budget".into());
    }
    if !binary.is_file() {
        return Err("Install the local RPC component first".into());
    }
    if crate::resources::ram()?.0 < plan.local_mib {
        return Err("Insufficient coordinator RAM".into());
    }
    let started = Instant::now();
    let mut children = Vec::new();
    let mut ports = Vec::new();
    for h in &r.peers {
        let (child, port) = peer(state, h, dir, plan.peer_mib).await?;
        children.push(child);
        ports.push(port);
    }
    let port = ephemeral()?;
    let key = uuid::Uuid::new_v4().to_string();
    let mut cmd = Command::new(binary);
    configure_tree(&mut cmd);
    for (k, _) in std::env::vars_os() {
        if k.to_string_lossy().starts_with("LLAMA_") || k.to_string_lossy().starts_with("GGML_") {
            cmd.env_remove(k);
        }
    }
    let server = cmd
        .current_dir(binary.parent().ok_or("Missing RPC directory")?)
        .args(arguments(r, plan, port, &ports))
        .arg("--model")
        .arg(&r.file)
        .env("LLAMA_API_KEY", &key)
        .env("GGML_RPC_NO_RDMA", "1")
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    state.track(&server);
    children.push(server);
    // Let bind-conflict failures exit before sending LLAMA_API_KEY to localhost:port.
    tokio::time::sleep(Duration::from_millis(120)).await;
    for child in &mut children {
        if child.try_wait().map_err(|e| e.to_string())?.is_some() {
            return Err(
                "RPC process or SSH tunnel stopped. Check RAM and matching versions. No retry."
                    .into(),
            );
        }
    }
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())?;
    let base = format!("http://127.0.0.1:{port}");
    let response = request(&client, &base, &key, r);
    tokio::pin!(response);
    loop {
        tokio::select! {
            result=&mut response=>{
                // Confirm our server is still alive so a port squatter cannot spoof a reply.
                for child in &mut children {
                    if child.try_wait().map_err(|e| e.to_string())?.is_some() {
                        return Err("RPC process or SSH tunnel stopped. Check RAM and matching versions. No retry.".into());
                    }
                }
                let mut out=result?;
                out["totalMs"]=json!(started.elapsed().as_millis());
                return Ok(out)
            }
            _=tokio::time::sleep(Duration::from_millis(400))=>{
                if crate::resources::ram()?.0<2048{return Err("Coordinator RAM guard".into())}
                for child in &mut children{
                    if child.try_wait().map_err(|e|e.to_string())?.is_some(){return Err("RPC process or SSH tunnel stopped. Check RAM and matching versions. No retry.".into())}
                }
            }
        }
    }
}

async fn run_tracked(
    state: &Session,
    mut cmd: Command,
    text: String,
    secs: u64,
    cancel: oneshot::Receiver<()>,
) -> Result<String, String> {
    cmd.stdin(Stdio::piped());
    let task = async move {
        let mut child = cmd.spawn().map_err(|e| e.to_string())?;
        state.track(&child);
        let mut out = child.stdout.take().unwrap();
        let mut err = child.stderr.take().unwrap();
        async fn capture(
            stream: &mut (impl tokio::io::AsyncRead + Unpin),
        ) -> Result<String, String> {
            let mut tail = Vec::new();
            let mut chunk = [0; 8192];
            loop {
                let len = stream.read(&mut chunk).await.map_err(|e| e.to_string())?;
                if len == 0 {
                    break;
                }
                tail.extend_from_slice(&chunk[..len]);
                if tail.len() > 32768 {
                    tail.drain(..tail.len() - 32768);
                }
            }
            Ok(String::from_utf8_lossy(&tail).trim().to_string())
        }
        let mut stdin = child.stdin.take();
        let write = async move {
            if let Some(mut pipe) = stdin.take() {
                pipe.write_all(text.as_bytes()).await?;
            }
            Ok::<_, std::io::Error>(())
        };
        let (written, stdout, stderr, status) =
            tokio::join!(write, capture(&mut out), capture(&mut err), child.wait());
        let code = status.map_err(|e| e.to_string())?;
        let text = stdout?;
        if !code.success() {
            return Err(format!("RPC build {code} · {}\n{text}", stderr?));
        }
        written.map_err(|e| e.to_string())?;
        Ok(text)
    };
    tokio::select! {
        _ = cancel => Err("RPC build cancelled".into()),
        res = timeout(Duration::from_secs(secs), task) => res.map_err(|_| "RPC build timeout".to_string())?
    }
}

#[tauri::command]
pub async fn distributed(
    app: tauri::AppHandle,
    state: tauri::State<'_, Session>,
    op: String,
    request: Option<Request>,
) -> Result<Value, String> {
    if op == "stop" {
        state.stop();
        return Ok(Value::Null);
    }
    let base = app
        .path()
        .home_dir()
        .map_err(|e| e.to_string())?
        .join(".gleipnir-rpc")
        .join(REV);
    let binary = base.join(format!("llama-server{}", std::env::consts::EXE_SUFFIX));
    if op == "install" {
        let (_guard, cancel) = state.begin()?;
        let mut cmd = exe(if cfg!(windows) { "python" } else { "python3" })?;
        cmd.args(["-I", "-", "llama-server"]);
        run_tracked(
            &state,
            cmd,
            include_str!("../../../scripts/cluster/build_rpc.py").replace("\r\n", "\n"),
            5400,
            cancel,
        )
        .await?;
        return Ok(json!({"installed":binary.is_file()}));
    }
    if !matches!(op.as_str(), "plan" | "generate") {
        return Err("Unknown RPC action".into());
    }
    let session = if op == "generate" {
        Some(state.begin()?)
    } else {
        None
    };
    let r = request.ok_or("Missing plan")?;
    let (r, plan) = tokio::task::spawn_blocking(move || inspect_plan(&r).map(|p| (r, p)))
        .await
        .map_err(|e| e.to_string())??;
    if op == "plan" {
        return Ok(
            json!({"installed":binary.is_file(),"layers":plan.layers,"remote":plan.remote,
            "localMiB":plan.local_mib,"freeMiB":crate::resources::ram()?.0,"peerMiB":plan.peer_mib,"weightsMiB":plan.weights}),
        );
    }
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("ssh-pins");
    let (_guard, cancel) = session.ok_or("Missing session")?;
    tokio::select! {
        _=cancel=>Err("RPC cancelled".into()),
        result=timeout(Duration::from_secs(1200),generate(&state,&r,&plan,&dir,&binary))=>result.map_err(|_|"RPC timeout")?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn split_and_baseline() {
        let mut request = Request {
            file: PathBuf::new(),
            peers: vec![],
            percent: 50,
            context: 4096,
            tokens: 256,
            prompt: String::new(),
        };
        let p = layout(16384, 32, 262144, &request).unwrap();
        assert_eq!(p.local_mib, 23552);
        assert_eq!(p.remote, 0);
        assert!(
            !arguments(&request, &p, 1234, &[])
                .iter()
                .any(|x| x == "--rpc")
        );
        let host = Host {
            host: "test".into(),
            user: "demo".into(),
            port: 22,
            local: 9000,
            worker: 9001,
            key: String::new(),
            mac: String::new(),
        };
        request.peers = vec![host.clone(), host];
        let p = layout(16384, 32, 262144, &request).unwrap();
        assert_eq!((p.remote, p.weights, p.peer_mib), (16, 8192, 8512));
        let args = arguments(&request, &p, 1234, &[3000, 3001]);
        assert!(args.contains(&"127.0.0.1:3000,127.0.0.1:3001".to_string()));
        assert!(args.contains(&"1,1".to_string()));
        request.percent = 5;
        assert!(layout(16384, 32, 262144, &request).is_err());
    }
    #[tokio::test]
    async fn exclusive_cancel() {
        let state = Session::default();
        let (guard, cancel) = state.begin().unwrap();
        assert!(state.begin().is_err());
        state.stop();
        assert!(cancel.await.is_ok());
        // Session stays busy until the guard drops after process cleanup.
        assert!(state.begin().is_err());
        drop(guard);
        assert!(state.begin().is_ok());
    }
    #[tokio::test]
    async fn synthetic_api_once() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let mock = tokio::spawn(async move {
            for path in ["GET /health", "POST /v1/chat/completions"] {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut bytes = vec![0; 8192];
                let mut size = 0;
                while !bytes[..size].windows(4).any(|s| s == b"\r\n\r\n") {
                    let n = stream.read(&mut bytes[size..]).await.unwrap();
                    assert!(n > 0);
                    size += n;
                }
                let req = String::from_utf8_lossy(&bytes[..size]);
                assert!(req.starts_with(path));
                assert!(
                    req.to_lowercase()
                        .contains("authorization: bearer synthetic")
                );
                let response = r#"{"choices":[{"message":{"content":"mock"},"finish_reason":"stop"}],"usage":{"completion_tokens":4}}"#;
                stream
                    .write_all(
                        format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            response.len(),
                            response
                        )
                        .as_bytes(),
                    )
                    .await
                    .unwrap();
            }
        });
        let r = Request {
            file: PathBuf::new(),
            peers: vec![],
            percent: 50,
            context: 4096,
            tokens: 256,
            prompt: "test".into(),
        };
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let result = timeout(
            Duration::from_secs(4),
            request(&client, &base, "synthetic", &r),
        )
        .await
        .unwrap()
        .unwrap();
        mock.await.unwrap();
        assert_eq!(result["answer"], "mock");
        assert_eq!(result["completionTokens"], 4);
    }
}
