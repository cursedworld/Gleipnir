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
    arch: &'static str,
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
        if mask != 0 {
            info.first_mask = Some(format!("{mask:x}"));
            info.first_cores = mask.count_ones() as usize;
        }
    }
}

#[cfg(not(windows))]
fn topology(info: &mut CpuInfo) {
    let status = std::fs::read_to_string("/proc/thread-self/status").unwrap_or_default();
    let allowed = status
        .lines()
        .find_map(|line| line.strip_prefix("Cpus_allowed_list:"))
        .map(str::trim);
    linux_topology(
        info,
        std::path::Path::new("/sys/devices/system/cpu"),
        allowed,
    );
}

#[cfg(any(not(windows), test))]
fn linux_topology(info: &mut CpuInfo, root: &std::path::Path, allowed: Option<&str>) {
    use std::collections::{BTreeMap, BTreeSet};
    let mut packages = BTreeMap::<u32, (BTreeSet<String>, u128)>::new();
    let mut nodes = BTreeSet::new();
    let Ok(entries) = std::fs::read_dir(root) else {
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
        // sysfs includes CPUs outside the affinity mask of a service/container.
        if let Some(list) = allowed {
            let included = list.split(',').any(|range| {
                let (lo, hi) = range.split_once('-').unwrap_or((range, range));
                matches!((lo.parse::<u32>(),hi.parse::<u32>()),(Ok(a),Ok(b)) if a<=cpu && cpu<=b)
            });
            if !included {
                continue;
            }
        }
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
        // Some ARM and RISC-V boards expose -1 for package id or omit topology.
        // Multi-cluster ARM64 / multi-die x86 can reuse core_id across clusters/dies.
        let socket = number("topology/physical_package_id").unwrap_or(0);
        let core = std::fs::read_to_string(path.join("topology/core_cpus_list"))
            .or_else(|_| std::fs::read_to_string(path.join("topology/thread_siblings_list")))
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                let die = number("topology/die_id").unwrap_or(0);
                let cluster = number("topology/cluster_id").unwrap_or(0);
                match number("topology/core_id") {
                    Some(id) => format!("c:{die}:{cluster}:{id}"),
                    None => format!("u:{cpu}"),
                }
            });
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
        && *mask != 0
        && mask.count_ones() as usize == cores.len()
    {
        info.first_mask = Some(format!("{mask:x}"));
        info.first_cores = cores.len().min(info.logical);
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
        arch: std::env::consts::ARCH,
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
    info.first_cores = info.first_cores.min(info.logical);
    if info.first_cores == 0 {
        info.first_mask = None;
    }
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

#[test]
fn linux_affinity_and_quota() {
    let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    for (cpu, socket, core) in [
        (0, 0, 0),
        (2, 1, 0),
        (3, 1, 1),
        (4, 1, 0),
        (33, 1, 2),
        (135, 1, 3),
    ] {
        let path = root.join(format!("cpu{cpu}"));
        std::fs::create_dir_all(path.join("topology")).unwrap();
        std::fs::create_dir_all(path.join(format!("node{socket}"))).unwrap();
        std::fs::write(
            path.join("topology/physical_package_id"),
            socket.to_string(),
        )
        .unwrap();
        std::fs::write(path.join("topology/core_id"), core.to_string()).unwrap();
    }
    let mut info = CpuInfo {
        logical: 1,
        ..Default::default()
    };
    linux_topology(&mut info, &root, Some("2-4,33"));
    assert_eq!(
        (info.sockets, info.nodes, info.cores, info.first_cores),
        (1, 1, 3, 1)
    );
    assert!(matches!(
        info.first_mask.as_deref(),
        Some("20000000c" | "200000018")
    ));
    let mut wide = CpuInfo {
        logical: 2,
        ..Default::default()
    };
    linux_topology(&mut wide, &root, Some("3,135"));
    assert!(wide.first_mask.is_none());
    std::fs::create_dir_all(root.join("cpu7")).unwrap();
    let mut board = CpuInfo {
        logical: 1,
        ..Default::default()
    };
    linux_topology(&mut board, &root, Some("7"));
    assert_eq!((board.cores, board.sockets), (1, 1));
    let arm_root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    for (cpu, cluster) in [(0, 0), (1, 0), (2, 1), (3, 1)] {
        let p = arm_root.join(format!("cpu{cpu}/topology"));
        std::fs::create_dir_all(&p).unwrap();
        std::fs::write(p.join("physical_package_id"), "0").unwrap();
        std::fs::write(p.join("cluster_id"), cluster.to_string()).unwrap();
        std::fs::write(p.join("core_id"), (cpu % 2).to_string()).unwrap();
    }
    let mut arm = CpuInfo {
        logical: 4,
        ..Default::default()
    };
    linux_topology(&mut arm, &arm_root, Some("0-3"));
    assert_eq!((arm.sockets, arm.cores, arm.first_cores), (1, 4, 4));
    std::fs::remove_dir_all(arm_root).unwrap();
    std::fs::remove_dir_all(root).unwrap();
}

// Check the managed port without talking to an arbitrary listener or starting inference.
#[tauri::command]
pub fn cpu_port_available(port: u16) -> bool {
    port >= 1024 && std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)).is_ok()
}

#[test]
fn occupied_cpu_port_is_reusable_after_close() {
    let socket = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = socket.local_addr().unwrap().port();
    assert!(!cpu_port_available(port));
    drop(socket);
    assert!(cpu_port_available(port));
    assert!(!cpu_port_available(0));
}
