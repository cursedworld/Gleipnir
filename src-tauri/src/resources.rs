use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Resources {
    ram_free: u64,
    ram_total: u64,
    vram_free: Option<u64>,
    vram_total: Option<u64>,
    gpu_name: Option<String>,
    compute_capability: Option<String>,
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

struct Gpu {
    free: u64,
    total: u64,
    name: String,
    capability: Option<String>,
}

fn parse_gpu(text: &str) -> Option<Gpu> {
    let mut cols = text.lines().next()?.split(',').map(str::trim);
    Some(Gpu {
        free: cols.next()?.parse().ok()?,
        total: cols.next()?.parse().ok()?,
        name: cols.next()?.to_string(),
        capability: cols
            .next()
            .filter(|v| v.parse::<f32>().is_ok())
            .map(String::from),
    })
}

async fn query_gpu(fields: &str) -> Option<Gpu> {
    let mut cmd = tokio::process::Command::new("nvidia-smi.exe");
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    cmd.kill_on_drop(true)
        .args([fields, "--format=csv,noheader,nounits", "-i", "0"]);
    let output = tokio::time::timeout(std::time::Duration::from_secs(2), cmd.output())
        .await
        .ok()?
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = std::str::from_utf8(&output.stdout).ok()?;
    parse_gpu(text)
}

#[tauri::command]
pub async fn system_resources() -> Result<Resources, String> {
    let gpu = match query_gpu("--query-gpu=memory.free,memory.total,name,compute_cap").await {
        Some(info) => Some(info),
        None => query_gpu("--query-gpu=memory.free,memory.total,name").await,
    };
    let (ram_free, ram_total) = ram()?;
    Ok(Resources {
        ram_free,
        ram_total,
        vram_free: gpu.as_ref().map(|p| p.free),
        vram_total: gpu.as_ref().map(|p| p.total),
        gpu_name: gpu.as_ref().map(|p| p.name.clone()),
        compute_capability: gpu.and_then(|p| p.capability),
    })
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    #[test]
    fn parses_ada_and_legacy_drivers() {
        let gpu = parse_gpu("10564, 12282, NVIDIA GeForce RTX 4070 SUPER, 8.9").unwrap();
        assert_eq!((gpu.free, gpu.total), (10564, 12282));
        assert_eq!(gpu.capability.as_deref(), Some("8.9"));
        assert!(parse_gpu("10, 20, GPU").unwrap().capability.is_none());
        assert!(parse_gpu("N/A, 20, unknown, 8.9").is_none());
    }

    #[tokio::test]
    async fn reads_system_memory_without_a_model() {
        let stats = system_resources().await.unwrap();
        assert!(stats.ram_total > 0 && stats.ram_total >= stats.ram_free);
        assert!(stats.vram_total >= stats.vram_free);
    }
}
