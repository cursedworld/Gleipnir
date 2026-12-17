use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Resources {
    ram_free: u64,
    ram_total: u64,
    vram_free: Option<u64>,
    vram_total: Option<u64>,
}

#[cfg(windows)]
fn ram() -> Result<(u64, u64), String> {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    let mut info = MEMORYSTATUSEX::default();
    info.dwLength = std::mem::size_of_val(&info) as u32;
    // The Windows API fills this caller-owned struct synchronously.
    if unsafe { GlobalMemoryStatusEx(&mut info) } == 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    Ok((info.ullAvailPhys >> 20, info.ullTotalPhys >> 20))
}

#[cfg(not(windows))]
fn ram() -> Result<(u64, u64), String> {
    Err("Windows memory counter unavailable".into())
}

async fn vram() -> Option<(u64, u64)> {
    let mut cmd = tokio::process::Command::new("nvidia-smi.exe");
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    cmd.kill_on_drop(true).args([
        "--query-gpu=memory.free,memory.total",
        "--format=csv,noheader,nounits",
        "-i",
        "0",
    ]);
    let output = tokio::time::timeout(std::time::Duration::from_secs(2), cmd.output())
        .await
        .ok()?
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = std::str::from_utf8(&output.stdout).ok()?;
    let (free, total) = text.lines().next()?.split_once(',')?;
    Some((free.trim().parse().ok()?, total.trim().parse().ok()?))
}

#[tauri::command]
pub async fn system_resources() -> Result<Resources, String> {
    let gpu = vram().await;
    let (ram_free, ram_total) = ram()?;
    Ok(Resources {
        ram_free,
        ram_total,
        vram_free: gpu.map(|p| p.0),
        vram_total: gpu.map(|p| p.1),
    })
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    #[tokio::test]
    async fn reads_system_memory_without_a_model() {
        let stats = system_resources().await.unwrap();
        assert!(stats.ram_total > 0 && stats.ram_total >= stats.ram_free);
        assert!(stats.vram_total >= stats.vram_free);
    }
}
