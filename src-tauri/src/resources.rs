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
    gpu_util: Option<f64>,
    gpu_temp: Option<f64>,
    gpu_power: Option<f64>,
    gpu_power_limit: Option<f64>,
    pcie_gen: Option<u8>,
    pcie_width: Option<u8>,
    cpu_pct: Option<f64>,
    disk_read_mb: Option<f64>,
    disk_write_mb: Option<f64>,
}

#[cfg(windows)]
pub(crate) fn ram() -> Result<(u64, u64), String> {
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
pub(crate) fn ram() -> Result<(u64, u64), String> {
    let data = std::fs::read_to_string("/proc/meminfo").map_err(|e| e.to_string())?;
    let read = |name: &str| {
        data.lines()
            .find_map(|s| {
                s.strip_prefix(name)?
                    .split_whitespace()
                    .next()?
                    .parse::<u64>()
                    .ok()
            })
            .map(|kb| kb / 1024)
            .ok_or_else(|| format!("Missing {name}"))
    };
    let total = read("MemTotal:")?;
    let free = read("MemAvailable:")?;
    let groups = std::fs::read_to_string("/proc/self/cgroup").unwrap_or_default();
    Ok(limit_ram(
        free,
        total,
        &groups,
        std::path::Path::new("/sys/fs/cgroup"),
    ))
}

// The tightest cgroup v2 limit can belong to a parent slice.
#[cfg(any(not(windows), test))]
fn limit_ram(mut free: u64, mut total: u64, groups: &str, root: &std::path::Path) -> (u64, u64) {
    let mut dir = root.to_path_buf();
    if let Some(rel) = groups.lines().find_map(|s| s.strip_prefix("0::/")) {
        let path = std::path::Path::new(rel);
        if path
            .components()
            .all(|c| matches!(c, std::path::Component::Normal(_)))
        {
            dir.push(path);
        }
    }
    loop {
        let number = |file: &str| {
            std::fs::read_to_string(dir.join(file))
                .ok()?
                .trim()
                .parse::<u64>()
                .ok()
        };
        if let Some(max) = number("memory.max") {
            let current = number("memory.current").unwrap_or(0);
            let reclaimable = std::fs::read_to_string(dir.join("memory.stat"))
                .ok()
                .and_then(|stat| {
                    stat.lines().find_map(|line| {
                        let (k, v) = line.split_once(' ')?;
                        (k == "inactive_file").then(|| v.trim().parse::<u64>().ok())?
                    })
                })
                .unwrap_or(0);
            let working = current.saturating_sub(reclaimable);
            total = total.min(max >> 20);
            free = free.min(max.saturating_sub(working) >> 20);
        }
        if dir == root || !dir.pop() {
            break;
        }
    }
    (free.min(total), total)
}

#[test]
fn nested_memory_caps() {
    let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    let group = root.join("slice/task");
    std::fs::create_dir_all(&group).unwrap();
    let check = || limit_ram(20000, 32000, "0::/slice/task", &root);
    std::fs::write(root.join("slice/memory.max"), (8u64 << 30).to_string()).unwrap();
    std::fs::write(root.join("slice/memory.current"), (7u64 << 30).to_string()).unwrap();
    std::fs::write(group.join("memory.max"), "max").unwrap();
    assert_eq!(check(), (1024, 8192));
    std::fs::write(
        root.join("slice/memory.stat"),
        format!("active_file 1073741824\ninactive_file {}\n", 3u64 << 30),
    )
    .unwrap();
    assert_eq!(check(), (4096, 8192));
    std::fs::remove_file(root.join("slice/memory.stat")).unwrap();
    std::fs::write(group.join("memory.max"), (4u64 << 30).to_string()).unwrap();
    std::fs::write(group.join("memory.current"), (5u64 << 30).to_string()).unwrap();
    assert_eq!(check(), (0, 4096));
    std::fs::remove_dir_all(root).unwrap();
}

struct Gpu {
    free: u64,
    total: u64,
    name: String,
    capability: Option<String>,
    util: Option<f64>,
    temp: Option<f64>,
    power: Option<f64>,
    limit: Option<f64>,
    pcie_gen: Option<u8>,
    pcie_width: Option<u8>,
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
        util: cols.next().and_then(|v| v.parse().ok()),
        temp: cols.next().and_then(|v| v.parse().ok()),
        power: cols.next().and_then(|v| v.parse().ok()),
        limit: cols.next().and_then(|v| v.parse().ok()),
        pcie_gen: cols.next().and_then(|v| v.parse().ok()),
        pcie_width: cols.next().and_then(|v| v.parse().ok()),
    })
}

async fn query_gpu(fields: &str) -> Option<Gpu> {
    let mut cmd = tokio::process::Command::new(if cfg!(windows) {
        "nvidia-smi.exe"
    } else {
        "nvidia-smi"
    });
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

#[cfg(windows)]
fn system_rates() -> [Option<f64>; 3] {
    use std::ptr::{null, null_mut};
    use std::sync::{LazyLock, Mutex};
    use windows_sys::Win32::System::Performance::*;

    struct Query(PDH_HQUERY, [PDH_HCOUNTER; 3]);
    // PDH handles belong to this process. The mutex serializes all access.
    unsafe impl Send for Query {}
    impl Drop for Query {
        fn drop(&mut self) {
            unsafe {
                PdhCloseQuery(self.0);
            }
        }
    }
    // Rate counters require two samples. Keep one query across regular RAM polls.
    static QUERY: LazyLock<Mutex<Option<Query>>> = LazyLock::new(|| {
        let mut query = null_mut();
        if unsafe { PdhOpenQueryW(null(), 0, &mut query) } != 0 {
            return Mutex::new(None);
        }
        let counters = [
            r"\Processor(_Total)\% Processor Time",
            r"\PhysicalDisk(_Total)\Disk Read Bytes/sec",
            r"\PhysicalDisk(_Total)\Disk Write Bytes/sec",
        ]
        .map(|path| {
            let wide: Vec<_> = path.encode_utf16().chain([0]).collect();
            let mut counter = null_mut();
            if unsafe { PdhAddEnglishCounterW(query, wide.as_ptr(), 0, &mut counter) } == 0 {
                counter
            } else {
                null_mut()
            }
        });
        Mutex::new(Some(Query(query, counters)))
    });
    let Ok(lock) = QUERY.try_lock() else {
        return [None; 3];
    };
    let Some(query) = lock.as_ref() else {
        return [None; 3];
    };
    if unsafe { PdhCollectQueryData(query.0) } != 0 {
        return [None; 3];
    }
    query.1.map(|counter| {
        let mut value = PDH_FMT_COUNTERVALUE::default();
        if counter.is_null()
            || unsafe {
                PdhGetFormattedCounterValue(counter, PDH_FMT_DOUBLE, null_mut(), &mut value)
            } != 0
            || value.CStatus > 1
        {
            return None;
        }
        // PDH_FMT_DOUBLE selects the doubleValue field of the union.
        Some(unsafe { value.Anonymous.doubleValue })
    })
}

#[cfg(unix)]
fn linux_cpu() -> Option<f64> {
    static PREV: std::sync::Mutex<Option<(u64, u64)>> = std::sync::Mutex::new(None);
    let s = std::fs::read_to_string("/proc/stat").ok()?;
    let values: Vec<u64> = s
        .lines()
        .next()?
        .split_whitespace()
        .skip(1)
        .take(8)
        .map(str::parse)
        .collect::<Result<_, _>>()
        .ok()?;
    let total = values.iter().sum::<u64>();
    let idle = values.get(3)? + values.get(4)?;
    let (last, old_idle) = PREV.lock().ok()?.replace((total, idle))?;
    let dt = total.checked_sub(last)?;
    (dt > 0).then(|| 100.0 * dt.saturating_sub(idle.saturating_sub(old_idle)) as f64 / dt as f64)
}

#[tauri::command]
pub async fn system_resources() -> Result<Resources, String> {
    // Optional rate counters must not block the memory guard on a slow PDH provider.
    #[cfg(windows)]
    let rates = tokio::task::spawn_blocking(system_rates);
    let basic = "--query-gpu=memory.free,memory.total,name";
    let fields = format!(
        "{basic},compute_cap,utilization.gpu,temperature.gpu,power.draw,power.limit,pcie.link.gen.current,pcie.link.width.current"
    );
    let gpu = tokio::time::timeout(std::time::Duration::from_millis(1800), async {
        match query_gpu(&fields).await {
            Some(info) => Some(info),
            None => match query_gpu(&format!("{basic},compute_cap")).await {
                Some(info) => Some(info),
                None => query_gpu(basic).await,
            },
        }
    })
    .await
    .unwrap_or(None);
    #[cfg(windows)]
    let [cpu_pct, read, write] = tokio::time::timeout(std::time::Duration::from_millis(100), rates)
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default();
    #[cfg(not(windows))]
    let [cpu_pct, read, write]: [Option<f64>; 3] = [linux_cpu(), None, None];
    let (ram_free, ram_total) = ram()?;
    Ok(Resources {
        ram_free,
        ram_total,
        vram_free: gpu.as_ref().map(|p| p.free),
        vram_total: gpu.as_ref().map(|p| p.total),
        gpu_name: gpu.as_ref().map(|p| p.name.clone()),
        gpu_util: gpu.as_ref().and_then(|p| p.util),
        gpu_temp: gpu.as_ref().and_then(|p| p.temp),
        gpu_power: gpu.as_ref().and_then(|p| p.power),
        gpu_power_limit: gpu.as_ref().and_then(|p| p.limit),
        pcie_gen: gpu.as_ref().and_then(|p| p.pcie_gen),
        pcie_width: gpu.as_ref().and_then(|p| p.pcie_width),
        cpu_pct,
        disk_read_mb: read.map(|v| v / 1048576.0),
        disk_write_mb: write.map(|v| v / 1048576.0),
        compute_capability: gpu.and_then(|p| p.capability),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parses_ada_and_legacy_drivers() {
        let gpu = parse_gpu("10564, 12282, NVIDIA GeForce RTX 4070 SUPER, 8.9").unwrap();
        assert_eq!((gpu.free, gpu.total), (10564, 12282));
        assert_eq!(gpu.capability.as_deref(), Some("8.9"));
        let extended = parse_gpu("10, 20, GPU, 8.9, 95, 51.75, N/A, 220.00, 4, 16").unwrap();
        assert_eq!(
            (extended.util, extended.temp, extended.power),
            (Some(95.0), Some(51.75), None)
        );
        assert_eq!(
            (extended.limit, extended.pcie_width),
            (Some(220.0), Some(16))
        );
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
