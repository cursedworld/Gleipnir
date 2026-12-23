//! Explicit administrator operations. No raw shell or user-supplied SSH options.
pub mod inference;
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Mutex,
    time::Duration,
};
use tauri::Manager;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::{Child, Command},
    time::timeout,
};

#[derive(Default)]
pub struct Tunnels(Mutex<HashMap<u16, (String, Child)>>);
impl Tunnels {
    pub fn close(&self) {
        if let Ok(mut entries) = self.0.lock() {
            for (_, (_, mut child)) in entries.drain() {
                let _ = child.start_kill();
            }
        }
    }
}
#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Host {
    host: String,
    user: String,
    port: u16,
    local: u16,
    worker: u16,
    #[serde(default)]
    key: String,
    #[serde(default)]
    mac: String,
}
fn valid_label(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 63
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        && !s.starts_with('-')
}
impl Host {
    fn validate(&self) -> Result<(), String> {
        if self.host.len() > 253
            || !self.host.split('.').all(valid_label)
            || !valid_label(&self.user)
            || self.port == 0
            || self.local < 1024
            || self.worker < 1024
            || self.worker == 8092
        {
            return Err("Invalid SSH address, account or ports".into());
        }
        Ok(())
    }
    fn signature(&self) -> String {
        format!(
            "{}@{}:{}:{}:{}",
            self.user, self.host, self.port, self.worker, self.key
        )
    }
}
fn fingerprint(key: &str) -> Result<String, String> {
    let bytes = STANDARD.decode(key).map_err(|_| "Invalid SSH host key")?;
    if bytes.len() != 51 || !bytes.starts_with(b"\0\0\0\x0bssh-ed25519\0\0\0\x20") {
        return Err("Expected Ed25519 host key".into());
    }
    Ok(format!(
        "SHA256:{}",
        STANDARD_NO_PAD.encode(Sha256::digest(bytes))
    ))
}
fn exe(name: &str) -> Result<Command, String> {
    let path = crate::lsp::program(name).map_err(|_| format!("OpenSSH: {name} missing on PATH"))?;
    let mut cmd = Command::new(path);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    cmd.kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    Ok(cmd)
}
fn options(h: &Host, known: &Path) -> Result<Vec<String>, String> {
    h.validate()?;
    fingerprint(&h.key)?;
    let path = dunce::simplified(known)
        .to_str()
        .ok_or("Invalid known_hosts path")?
        .replace('\\', "/");
    if path.contains(['"', '%', '\n', '\r', '$']) {
        return Err("Invalid known_hosts path".into());
    }
    let mut a: Vec<String> = [
        "-F",
        "none",
        "-T",
        "-oBatchMode=yes",
        "-oStrictHostKeyChecking=yes",
        "-oHostKeyAlias=gleipnir-node",
        "-oHostKeyAlgorithms=ssh-ed25519",
        "-oUpdateHostKeys=no",
        "-oGlobalKnownHostsFile=none",
        "-oForwardAgent=no",
        "-oForwardX11=no",
        "-oConnectTimeout=8",
        "-oServerAliveInterval=10",
        "-oServerAliveCountMax=3",
        "-oExitOnForwardFailure=yes",
        "-p",
    ]
    .map(str::to_string)
    .into();
    a.push(h.port.to_string());
    a.push(format!("-oUserKnownHostsFile=\"{path}\""));
    a.push("-l".into());
    a.push(h.user.clone());
    Ok(a)
}
fn ssh(h: &Host, dir: &Path) -> Result<Command, String> {
    fingerprint(&h.key)?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let file = dir.join(hex::encode(Sha256::digest(h.key.as_bytes())));
    let expected = format!("gleipnir-node ssh-ed25519 {}\n", h.key);
    match std::fs::File::create_new(&file) {
        Ok(mut f) => {
            std::io::Write::write_all(&mut f, expected.as_bytes()).map_err(|e| e.to_string())?;
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            if std::fs::read_to_string(&file).ok() != Some(expected) {
                return Err("Host key file mismatch".into());
            }
        }
        Err(e) => return Err(e.to_string()),
    }
    let mut cmd = exe("ssh")?;
    cmd.args(options(h, &file)?);
    Ok(cmd)
}
fn forward(h: &Host) -> String {
    format!("127.0.0.1:{}:127.0.0.1:{}", h.local, h.worker)
}
fn tunnel(entries: &Tunnels, h: &Host, op: &str, dir: &Path) -> Result<Value, String> {
    let mut tunnels = entries.0.lock().map_err(|_| "SSH lock")?;
    let id = h.signature();
    if let Some((owner, child)) = tunnels.get_mut(&h.local) {
        if owner != &id {
            return Err("Loopback port already assigned".into());
        }
        if op == "disconnect" {
            let _ = child.start_kill();
        } else if child.try_wait().map_err(|e| e.to_string())?.is_none() {
            return Ok(json!({"active":true}));
        }
        tunnels.remove(&h.local);
    }
    if op != "connect" {
        return Ok(json!({"active":false}));
    }
    std::net::TcpListener::bind(("127.0.0.1", h.local))
        .map_err(|e| format!("Loopback {}: {e}", h.local))?;
    let child = ssh(h, dir)?
        .args(["-N", "-L", &forward(h), &h.host])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    tunnels.insert(h.local, (id, child));
    Ok(json!({"active":true}))
}
async fn connect(entries: &Tunnels, h: &Host, dir: &Path) -> Result<Value, String> {
    tunnel(entries, h, "connect", dir)?;
    for _ in 0..100 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        if tunnel(entries, h, "status", dir)?["active"] != true {
            return Err(
                "SSH failed. Check the pinned host key, account, SSH agent and port.".into(),
            );
        }
        if timeout(
            Duration::from_millis(60),
            tokio::net::TcpStream::connect(("127.0.0.1", h.local)),
        )
        .await
        .is_ok_and(|r| r.is_ok())
        {
            return Ok(json!({"active":true}));
        }
    }
    tunnel(entries, h, "disconnect", dir)?;
    Err("SSH forwarding timeout".into())
}
fn magic(mac: &str) -> Result<Vec<u8>, String> {
    let bytes = hex::decode(mac.replace([':', '-'], "")).map_err(|_| "Invalid MAC")?;
    if bytes.len() != 6 || bytes[0] & 1 != 0 || bytes == [0; 6] {
        return Err("Invalid unicast MAC".into());
    }
    let mut data = vec![255u8; 6];
    data.extend(bytes.repeat(16));
    Ok(data)
}
fn payload(op: &str, project: &str, port: u16) -> Result<String, String> {
    let mut body = format!("set -euo pipefail\nop={op}\nproject={project}\nport={port}\n");
    if !matches!(
        op,
        "diagnose"
            | "dependencies"
            | "install"
            | "engine"
            | "start"
            | "stop"
            | "invite"
            | "rollback"
            | "rollbackEngine"
            | "rollbackModel"
            | "modelStart"
            | "modelStop"
            | "autostart"
            | "disableAuto"
            | "index"
            | "test"
            | "build"
    ) || !valid_label(project)
    {
        return Err("Unknown operation or project".into());
    }
    if matches!(op, "install" | "engine") {
        for (name, data) in [
            ("worker", include_str!("../../scripts/cluster/worker.mjs")),
            ("packer", include_str!("../../scripts/pack_cpu.py")),
            ("native", include_str!("../../scripts/linux/native_cpu.sh")),
            ("check", include_str!("../../scripts/linux/check_arch.py")),
        ] {
            if (op == "install") != (name == "worker") {
                continue;
            }
            let bytes = data.replace("\r\n", "\n");
            body.push_str(&format!(
                "{name}='{}'\n{name}_hash={}\n",
                STANDARD.encode(&bytes),
                hex::encode(Sha256::digest(bytes.as_bytes()))
            ));
        }
    }
    body.push_str(&include_str!("../../scripts/cluster/linux-node.sh").replace("\r\n", "\n"));
    Ok(body)
}

enum Input {
    None,
    Text(String),
    File(PathBuf),
}
async fn run(mut cmd: Command, input: Input, secs: u64) -> Result<String, String> {
    if !matches!(input, Input::None) {
        cmd.stdin(Stdio::piped());
    }
    let task = async move {
        let mut child = cmd.spawn().map_err(|e| e.to_string())?;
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
                match input {
                    Input::File(path) => {
                        let mut f = tokio::fs::File::open(path).await?;
                        tokio::io::copy(&mut f, &mut pipe).await?;
                    }
                    Input::Text(data) => pipe.write_all(data.as_bytes()).await?,
                    Input::None => {}
                }
            }
            Ok::<_, std::io::Error>(())
        };
        let (written, stdout, stderr, status) =
            tokio::join!(write, capture(&mut out), capture(&mut err), child.wait());
        let code = status.map_err(|e| e.to_string())?;
        let text = stdout?;
        if !code.success() {
            return Err(format!("SSH {code} · {}\n{text}", stderr?));
        }
        written.map_err(|e| e.to_string())?;
        Ok(text)
    };
    timeout(Duration::from_secs(secs), task)
        .await
        .map_err(|_| "SSH timeout. Verify the remote state before retrying.")?
}
async fn inspect(path: &Path) -> Result<(String, u64), String> {
    if !path.is_absolute()
        || !path
            .extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("gguf"))
        || !path.is_file()
    {
        return Err("Select a GGUF file".into());
    }
    let mut f = tokio::fs::File::open(path)
        .await
        .map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    let mut buf = vec![0; 1024 * 1024];
    let mut size = 0;
    loop {
        let n = f.read(&mut buf).await.map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        if size == 0 && (n < 4 || &buf[..4] != b"GGUF") {
            return Err("GGUF header missing".into());
        }
        hash.update(&buf[..n]);
        size += n as u64;
    }
    if size < 24 {
        return Err("Invalid GGUF size".into());
    }
    Ok((hex::encode(hash.finalize()), size))
}
#[tauri::command]
pub async fn fleet_action(
    app: tauri::AppHandle,
    state: tauri::State<'_, Tunnels>,
    host: Host,
    op: String,
    project: Option<String>,
    file: Option<String>,
    digest: Option<String>,
) -> Result<Value, String> {
    let h = &host;
    h.validate()?;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("ssh-pins");
    match op.as_str() {
        "rpcInstall" => {
            let mut cmd = ssh(h, &dir)?;
            cmd.args([&h.host, "python3 -I - ggml-rpc-server"]);
            let source = include_str!("../../scripts/cluster/build_rpc.py").replace("\r\n", "\n");
            Ok(json!({"text":run(cmd,Input::Text(source),5400).await?}))
        }
        "installPlan" | "enginePlan" => {
            let action = if op == "enginePlan" {
                "engine"
            } else {
                "install"
            };
            Ok(json!({"size":payload(action,"project",h.worker)?.len()}))
        }
        "scan" => {
            let mut cmd = exe("ssh-keyscan")?;
            cmd.args([
                "-T",
                "6",
                "-t",
                "ed25519",
                "-p",
                &h.port.to_string(),
                &h.host,
            ]);
            let data = run(cmd, Input::None, 12).await?;
            let key = data
                .lines()
                .filter(|l| {
                    !l.starts_with('#') && l.split_whitespace().nth(1) == Some("ssh-ed25519")
                })
                .filter_map(|l| l.split_whitespace().nth(2))
                .next()
                .ok_or("No Ed25519 host key")?;
            Ok(json!({"key":key,"fingerprint":fingerprint(key)?}))
        }
        "connect" => connect(&state, h, &dir).await,
        "status" | "disconnect" => tunnel(&state, h, &op, &dir),
        "wake" => {
            let data = magic(&h.mac)?;
            let sock = tokio::net::UdpSocket::bind("0.0.0.0:0")
                .await
                .map_err(|e| e.to_string())?;
            sock.set_broadcast(true).map_err(|e| e.to_string())?;
            sock.send_to(&data, "255.255.255.255:9")
                .await
                .map_err(|e| e.to_string())?;
            Ok(json!({"text":"Wake-on-LAN · UDP 9"}))
        }
        "hash" | "upload" => {
            let path = PathBuf::from(file.ok_or("No file")?);
            if op == "hash" {
                let (sum, size) = inspect(&path).await?;
                return Ok(json!({"digest":sum,"size":size}));
            }
            let sum = digest.ok_or("No checksum")?;
            if sum.len() != 64
                || !sum.bytes().all(|c| c.is_ascii_hexdigit())
                || !path.is_absolute()
                || !path
                    .extension()
                    .is_some_and(|e| e.eq_ignore_ascii_case("gguf"))
                || !path.is_file()
            {
                return Err("Invalid transfer".into());
            }
            if inspect(&path).await?.0 != sum {
                return Err("GGUF changed after approval".into());
            }
            let mut cmd = ssh(h, &dir)?;
            cmd.arg(&h.host).arg(format!(r#"set -eu; umask 077; cd "$HOME/.local/share/gleipnir-fleet"; mkdir -p models; f=$(mktemp models/.incoming.XXXXXXXX); trap 'rm -f "$f"' EXIT; cat > "$f"; echo "{sum}  $f" | sha256sum -c -; mv "$f" "models/{sum}.gguf"; ln -s "models/{sum}.gguf" "$f"; if [ -L selected.gguf ]; then cp -P --remove-destination selected.gguf previous.gguf; fi; mv -Tf "$f" selected.gguf; echo {sum}"#));
            Ok(json!({"text":run(cmd,Input::File(path),86400).await?}))
        }
        _ => {
            let body = payload(&op, project.as_deref().unwrap_or("project"), h.worker)?;
            let mut cmd = ssh(h, &dir)?;
            cmd.args([&h.host, "bash -s"]);
            let secs = match op.as_str() {
                "engine" => 5400,
                "test" | "index" | "build" | "dependencies" => 1800,
                "diagnose" => 20,
                _ => 120,
            };
            Ok(json!({"text":run(cmd,Input::Text(body),secs).await?}))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn host() -> Host {
        let mut blob = b"\0\0\0\x0bssh-ed25519\0\0\0\x20".to_vec();
        blob.extend([7u8; 32]);
        Host {
            host: "mini.local".into(),
            user: "worker".into(),
            port: 22,
            worker: 9842,
            local: 19842,
            key: STANDARD.encode(blob),
            mac: String::new(),
        }
    }
    #[test]
    fn restricted_forwarding() {
        let mut h = host();
        assert_eq!(forward(&h), "127.0.0.1:19842:127.0.0.1:9842");
        let args = options(&h, Path::new("pins dir/key")).unwrap();
        for flag in [
            "-oStrictHostKeyChecking=yes",
            "-oForwardAgent=no",
            "-oExitOnForwardFailure=yes",
        ] {
            assert!(args.iter().any(|v| v == flag));
        }
        for bad in ["-L", "mini;id", "two hosts", "a..b", "*.lab", "user@host"] {
            h.host = bad.into();
            assert!(h.validate().is_err());
        }
        assert!(fingerprint("c2hvcnQ=").is_err());
        assert!(payload("exec", "test", 9842).is_err());
        assert!(payload("build", "../test", 9842).is_err());
        assert!(
            payload("install", "test", 9842)
                .unwrap()
                .contains("worker_hash=")
        );
        assert_eq!(magic("02:00:00:11:22:33").unwrap().len(), 102);
        assert!(magic("ff:ff:ff:ff:ff:ff").is_err());
    }
    #[tokio::test]
    async fn validates_fixture_headers_before_transfer() {
        let p = std::env::temp_dir().join(format!("{}.gguf", uuid::Uuid::new_v4()));
        std::fs::write(&p, b"invalid").unwrap();
        assert!(inspect(&p).await.is_err());
        std::fs::write(&p, b"GGUF00000000000000000000").unwrap();
        assert_eq!(inspect(&p).await.unwrap().1, 24);
        std::fs::remove_file(p).unwrap();
    }
}
