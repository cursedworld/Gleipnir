use std::process::Stdio;
use tauri::Manager;
use tokio::{
    io::AsyncWriteExt,
    process::Command,
    time::{timeout, Duration},
};

// Only the installed helper can be invoked. Never put credentials, paths or prompts on argv.
#[tauri::command]
pub async fn cluster_rpc(
    app: tauri::AppHandle,
    query: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let resources = app.path().resource_dir().map_err(|e| e.to_string())?;
    let home = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("cluster-keys");
    let helper = resources.join("cluster").join("worker.mjs");
    if !helper.is_file() {
        return Err("Cluster helper missing".into());
    }
    let bytes = serde_json::to_vec(&query).map_err(|e| e.to_string())?;
    if bytes.len() > 512 * 1024 {
        return Err("Cluster request too large".into());
    }
    let mut cmd = Command::new(
        crate::lsp::program("node").map_err(|_| "Cluster requires Node.js 18+ on PATH")?,
    );
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    let out = timeout(Duration::from_secs(18), async {
        let mut proc = cmd
            .arg(dunce::simplified(&helper))
            .arg("client")
            .arg(dunce::simplified(&home))
            .current_dir(&resources)
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .env_remove("NODE_TLS_REJECT_UNAUTHORIZED")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        proc.stdin.take().unwrap().write_all(&bytes).await?;
        proc.wait_with_output().await
    })
    .await
    .map_err(|_| "Worker timeout")?
    .map_err(|e| e.to_string())?;
    let reply: serde_json::Value =
        serde_json::from_slice(&out.stdout).map_err(|_| "Cluster requires Node.js 18+")?;
    if let Some(error) = reply["error"].as_str() {
        return Err(error.to_string());
    }
    Ok(reply["ok"].clone())
}
