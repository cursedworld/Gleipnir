use serde::Serialize;
use tauri::Manager;

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CpuInfo {
    cores: usize,
    logical: usize,
    sockets: usize,
    nodes: usize,
    first_mask: Option<String>,
    first_cores: usize,
    avx2: bool,
    server: String,
}

#[cfg(windows)]
fn topology(info: &mut CpuInfo) {
    use windows_sys::Win32::System::SystemInformation::*;
    let mut len = 0;
    // API reports bytes. Allocate aligned records for the calling processor group.
    unsafe {
        GetLogicalProcessorInformation(std::ptr::null_mut(), &mut len);
    }
    let size = std::mem::size_of::<SYSTEM_LOGICAL_PROCESSOR_INFORMATION>();
    if len == 0 || len as usize % size != 0 {
        return;
    }
    let mut records = vec![SYSTEM_LOGICAL_PROCESSOR_INFORMATION::default(); len as usize / size];
    if unsafe { GetLogicalProcessorInformation(records.as_mut_ptr(), &mut len) } == 0 {
        return;
    }
    records.truncate(len as usize / size);
    let count = |kind| records.iter().filter(|r| r.Relationship == kind).count();
    info.cores = count(RelationProcessorCore);
    info.sockets = count(RelationProcessorPackage);
    info.nodes = count(RelationNumaNode);
    if let Some(package) = records
        .iter()
        .find(|r| r.Relationship == RelationProcessorPackage)
    {
        // One hardware thread per physical core, even if SMT siblings are adjacent.
        let mut mask = 0usize;
        for core in records
            .iter()
            .filter(|r| r.Relationship == RelationProcessorCore)
        {
            let bits = core.ProcessorMask & package.ProcessorMask;
            mask |= bits & bits.wrapping_neg();
        }
        info.first_mask = Some(format!("{mask:x}"));
        info.first_cores = mask.count_ones() as usize;
    }
}

#[cfg(not(windows))]
fn topology(info: &mut CpuInfo) {
    use std::collections::{BTreeMap, BTreeSet};
    let mut packages = BTreeMap::<u32, (BTreeSet<u32>, u128)>::new();
    let mut nodes = BTreeSet::new();
    let Ok(entries) = std::fs::read_dir("/sys/devices/system/cpu") else {
        return;
    };
    for entry in entries.flatten() {
        let Some(cpu) = entry
            .file_name()
            .to_str()
            .and_then(|s| s.strip_prefix("cpu"))
            .and_then(|s| s.parse::<u32>().ok())
        else {
            continue;
        };
        let path = entry.path();
        let number = |file: &str| {
            std::fs::read_to_string(path.join(file))
                .ok()?
                .trim()
                .parse::<u32>()
                .ok()
        };
        if number("online") == Some(0) {
            continue;
        }
        let (Some(socket), Some(core)) = (
            number("topology/physical_package_id"),
            number("topology/core_id"),
        ) else {
            continue;
        };
        let (cores, mask) = packages.entry(socket).or_default();
        if cores.insert(core) {
            *mask |= 1u128.checked_shl(cpu).unwrap_or(0);
        }
        for item in std::fs::read_dir(path).into_iter().flatten().flatten() {
            if let Some(node) = item
                .file_name()
                .to_str()
                .and_then(|s| s.strip_prefix("node"))
                .and_then(|s| s.parse::<u32>().ok())
            {
                nodes.insert(node);
            }
        }
    }
    info.nodes = nodes.len();
    info.sockets = packages.len();
    info.cores = packages.values().map(|(cores, _)| cores.len()).sum();
    if let Some((cores, mask)) = packages.values().next()
        && info.logical <= 128
        && *mask != 0
    {
        info.first_mask = Some(format!("{mask:x}"));
        info.first_cores = cores.len();
    }
}

#[tauri::command]
pub async fn cpu_info(app: tauri::AppHandle) -> Result<CpuInfo, String> {
    let server = app
        .path()
        .resource_dir()
        .map_err(|e| e.to_string())?
        .join("cpu")
        .join(format!("llama-server{}", std::env::consts::EXE_SUFFIX));
    let mut info = CpuInfo {
        server: dunce::simplified(&server).to_string_lossy().into_owned(),
        logical: std::thread::available_parallelism().map_or(1, usize::from),
        ..Default::default()
    };
    #[cfg(target_arch = "x86_64")]
    {
        info.avx2 = std::is_x86_feature_detected!("avx2");
    }
    topology(&mut info);
    info.cores = if info.cores == 0 {
        info.logical
    } else {
        info.cores.min(info.logical)
    };
    info.sockets = info.sockets.max(1);
    info.nodes = info.nodes.max(1);
    Ok(info)
}

#[test]
fn read_host_topology() {
    let mut info = CpuInfo::default();
    topology(&mut info);
    assert!(info.cores > 0 && info.sockets > 0 && info.cores >= info.sockets);
}
