use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use serde::Serialize;
use sysinfo::{Disks, MINIMUM_CPU_UPDATE_INTERVAL, System};
use tokio::{sync::RwLock, task::JoinHandle, time::MissedTickBehavior};

use crate::config::Config;

const GIB: f64 = 1024.0 * 1024.0 * 1024.0;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct SystemSnapshot {
    pub hostname: String,
    pub lan_ip: Option<String>,
    pub tailscale_ip: Option<String>,
    pub cpu: CpuInfo,
    pub memory: MemoryInfo,
    pub uptime_seconds: u64,
    pub disks: DisksInfo,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct CpuInfo {
    pub usage_percent: f32,
    pub cores: usize,
    pub physical_cores: usize,
    pub brand: String,
    pub load_avg: [f64; 3],
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct MemoryInfo {
    pub used_gib: f64,
    pub total_gib: f64,
    pub percent: f32,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct DiskInfo {
    pub mount_point: String,
    pub mounted: bool,
    pub total_gib: Option<f64>,
    pub used_gib: Option<f64>,
    pub available_gib: Option<f64>,
    pub percent: Option<f32>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct DisksInfo {
    pub internal: DiskInfo,
    pub external: DiskInfo,
}

#[derive(Debug, Clone)]
struct DiskPaths {
    root_scan: PathBuf,
    external_scan: PathBuf,
    mountinfo: PathBuf,
    internal_mount: String,
    external_mount: String,
}

impl DiskPaths {
    fn new(config: &Config) -> Self {
        let (root_scan, external_scan, mountinfo) = match &config.host_root {
            Some(root) => (
                root.clone(),
                host_join(root, &config.external_disk_path),
                host_join(root, Path::new("/proc/1/mountinfo")),
            ),
            None => (
                PathBuf::from("/"),
                config.external_disk_path.clone(),
                PathBuf::from("/proc/self/mountinfo"),
            ),
        };

        Self {
            root_scan,
            external_scan,
            mountinfo,
            internal_mount: normalize_path(&config.internal_disk_path),
            external_mount: normalize_path(&config.external_disk_path),
        }
    }
}

fn host_join(root: &Path, host_absolute: &Path) -> PathBuf {
    let relative = host_absolute.strip_prefix("/").unwrap_or(host_absolute);
    root.join(relative)
}

fn normalize_path(path: &Path) -> String {
    let raw = path.to_string_lossy();
    if raw.len() > 1 {
        raw.trim_end_matches('/').to_owned()
    } else {
        raw.into_owned()
    }
}

fn round1(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

fn round2(value: f64) -> f64 {
    (value * 100.0).round() / 100.0
}

fn to_gib(bytes: u64) -> f64 {
    round2(bytes as f64 / GIB)
}

fn percent(used: u64, total: u64) -> f32 {
    if total == 0 {
        0.0
    } else {
        round1((used as f64 / total as f64) * 100.0) as f32
    }
}

pub(crate) fn mount_points_from_mountinfo(content: &str) -> Vec<String> {
    content
        .lines()
        .filter_map(|line| line.split_whitespace().nth(4).map(unescape_octal))
        .collect()
}

fn unescape_octal(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut output = Vec::with_capacity(bytes.len());
    let mut index = 0;

    while index < bytes.len() {
        if bytes[index] == b'\\'
            && index + 3 < bytes.len()
            && bytes[index + 1..=index + 3]
                .iter()
                .all(|byte| (b'0'..=b'7').contains(byte))
        {
            let decoded = (bytes[index + 1] - b'0') * 64
                + (bytes[index + 2] - b'0') * 8
                + (bytes[index + 3] - b'0');
            output.push(decoded);
            index += 4;
        } else {
            output.push(bytes[index]);
            index += 1;
        }
    }

    String::from_utf8_lossy(&output).into_owned()
}

fn find_disk<'a>(disks: Option<&'a Disks>, scan_path: &Path) -> Option<&'a sysinfo::Disk> {
    let target = normalize_path(scan_path);
    disks?
        .iter()
        .filter(|disk| {
            let mount_point = normalize_path(disk.mount_point());
            target == mount_point
                || target
                    .strip_prefix(&mount_point)
                    .is_some_and(|rest| rest.starts_with('/'))
        })
        .max_by_key(|disk| normalize_path(disk.mount_point()).len())
}

fn build_disk_info(
    disks: Option<&Disks>,
    scan_path: &Path,
    mount_point: &str,
    mounted: bool,
) -> DiskInfo {
    let mut info = DiskInfo {
        mount_point: mount_point.to_owned(),
        mounted,
        total_gib: None,
        used_gib: None,
        available_gib: None,
        percent: None,
    };

    if !mounted {
        return info;
    }

    let Some(disk) = find_disk(disks, scan_path) else {
        return info;
    };

    let total = disk.total_space();
    let available = disk.available_space().min(total);
    let used = total.saturating_sub(available);

    info.total_gib = Some(to_gib(total));
    info.used_gib = Some(to_gib(used));
    info.available_gib = Some(to_gib(available));
    info.percent = Some(percent(used, total));
    info
}

pub struct SystemSampler {
    system: System,
    disks: Option<Disks>,
    paths: DiskPaths,
    lan_ip: Option<String>,
    tailscale_ip: Option<String>,
}

impl SystemSampler {
    pub fn new(config: &Config) -> Result<Self, sysinfo::Error> {
        let mut system = System::new()?;
        system.refresh_cpu_usage();
        system.refresh_memory();
        std::thread::sleep(MINIMUM_CPU_UPDATE_INTERVAL);

        let disks = match Disks::new_with_refreshed_list() {
            Ok(disks) => Some(disks),
            Err(error) => {
                tracing::warn!(%error, "No se pudieron enumerar los discos");
                None
            }
        };

        Ok(Self {
            system,
            disks,
            paths: DiskPaths::new(config),
            lan_ip: config.lan_ip.clone(),
            tailscale_ip: config.tailscale_ip.clone(),
        })
    }

    pub fn sample(&mut self) -> SystemSnapshot {
        self.system.refresh_cpu_usage();
        self.system.refresh_memory();

        let cpus = self.system.cpus();
        let logical_cores = if cpus.is_empty() {
            std::thread::available_parallelism()
                .map(std::num::NonZeroUsize::get)
                .unwrap_or(1)
        } else {
            cpus.len()
        };
        let physical_cores = System::physical_core_count()
            .unwrap_or(logical_cores)
            .clamp(1, logical_cores);
        let brand = cpus
            .first()
            .map(|cpu| cpu.brand().trim().to_owned())
            .filter(|brand| !brand.is_empty())
            .unwrap_or_else(|| "CPU".to_owned());

        let usage = f64::from(self.system.global_cpu_usage()).clamp(0.0, 100.0);
        let load_avg = match System::load_average() {
            Ok(load) => [
                round2(load.one.max(0.0)),
                round2(load.five.max(0.0)),
                round2(load.fifteen.max(0.0)),
            ],
            Err(_) => [0.0, 0.0, 0.0],
        };

        let total_memory = self.system.total_memory();
        let used_memory = self.system.used_memory().min(total_memory);

        if let Some(disks) = self.disks.as_mut() {
            disks.refresh(true);
        }

        let mounts = match fs::read_to_string(&self.paths.mountinfo) {
            Ok(content) => Some(mount_points_from_mountinfo(&content)),
            Err(error) => {
                tracing::debug!(path = %self.paths.mountinfo.display(), %error, "No se pudo leer mountinfo");
                None
            }
        };
        let external_mounted = mounts.as_ref().is_some_and(|points| {
            points
                .iter()
                .any(|point| point == &self.paths.external_mount)
        });

        let disks = DisksInfo {
            internal: build_disk_info(
                self.disks.as_ref(),
                &self.paths.root_scan,
                &self.paths.internal_mount,
                true,
            ),
            external: build_disk_info(
                self.disks.as_ref(),
                &self.paths.external_scan,
                &self.paths.external_mount,
                external_mounted,
            ),
        };

        SystemSnapshot {
            hostname: System::host_name()
                .ok()
                .filter(|name| !name.trim().is_empty())
                .unwrap_or_else(|| "server".to_owned()),
            lan_ip: self.lan_ip.clone(),
            tailscale_ip: self.tailscale_ip.clone(),
            cpu: CpuInfo {
                usage_percent: round1(usage) as f32,
                cores: logical_cores,
                physical_cores,
                brand,
                load_avg,
            },
            memory: MemoryInfo {
                used_gib: to_gib(used_memory),
                total_gib: to_gib(total_memory),
                percent: percent(used_memory, total_memory),
            },
            uptime_seconds: System::uptime().unwrap_or(0),
            disks,
        }
    }
}

pub fn spawn_sampler(
    snapshot: Arc<RwLock<Option<SystemSnapshot>>>,
    config: Config,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut sampler =
            match tokio::task::spawn_blocking(move || SystemSampler::new(&config)).await {
                Ok(Ok(sampler)) => sampler,
                Ok(Err(error)) => {
                    tracing::error!(%error, "El sampler de sistema no pudo iniciarse");
                    return;
                }
                Err(error) => {
                    tracing::error!(%error, "El sampler de sistema no pudo iniciarse");
                    return;
                }
            };

        let mut interval = tokio::time::interval(Duration::from_secs(2));
        interval.set_missed_tick_behavior(MissedTickBehavior::Skip);
        interval.tick().await;

        loop {
            match tokio::task::spawn_blocking(move || {
                let sample = sampler.sample();
                (sampler, sample)
            })
            .await
            {
                Ok((next_sampler, sample)) => {
                    sampler = next_sampler;
                    *snapshot.write().await = Some(sample);
                }
                Err(error) => {
                    tracing::error!(%error, "El sampler de sistema se detuvo por un fallo interno");
                    break;
                }
            }
            interval.tick().await;
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_mountinfo_and_unescapes_paths() {
        let content = concat!(
            "36 35 98:0 / /hostfs rw,noatime - ext4 /dev/sda1 rw\n",
            "37 36 8:17 / /hostfs/mnt/disco\\040externo rw,nosuid - ext4 /dev/sdb1 rw\n",
            "38 36 0:24 / /proc rw - proc proc rw\n",
        );
        let points = mount_points_from_mountinfo(content);
        assert!(points.contains(&"/hostfs".to_owned()));
        assert!(points.contains(&"/hostfs/mnt/disco externo".to_owned()));
        assert!(points.contains(&"/proc".to_owned()));
    }

    #[test]
    fn resolves_container_paths_against_host_root() {
        let config = Config {
            host_root: Some(PathBuf::from("/hostfs")),
            ..Config::default()
        };
        let paths = DiskPaths::new(&config);
        assert_eq!(paths.root_scan, PathBuf::from("/hostfs"));
        assert_eq!(
            paths.external_scan,
            PathBuf::from("/hostfs/mnt/disco_externo")
        );
        assert_eq!(paths.mountinfo, PathBuf::from("/hostfs/proc/1/mountinfo"));
        assert_eq!(paths.external_mount, "/mnt/disco_externo");
    }

    #[test]
    fn uses_local_paths_without_host_root() {
        let paths = DiskPaths::new(&Config::default());
        assert_eq!(paths.root_scan, PathBuf::from("/"));
        assert_eq!(paths.external_scan, PathBuf::from("/mnt/disco_externo"));
        assert_eq!(paths.mountinfo, PathBuf::from("/proc/self/mountinfo"));
    }

    #[test]
    fn normalizes_trailing_slashes() {
        assert_eq!(normalize_path(Path::new("/hostfs/")), "/hostfs");
        assert_eq!(normalize_path(Path::new("/")), "/");
    }

    #[test]
    fn unmounted_external_disk_has_no_fake_stats() {
        let info = build_disk_info(
            None,
            Path::new("/hostfs/mnt/disco_externo"),
            "/mnt/disco_externo",
            false,
        );
        assert!(!info.mounted);
        assert_eq!(info.total_gib, None);
        assert_eq!(info.used_gib, None);
        assert_eq!(info.percent, None);
    }

    #[test]
    fn sampler_produces_a_plausible_snapshot() {
        let mut sampler = SystemSampler::new(&Config::default()).expect("system sampler");
        let snapshot = sampler.sample();
        assert!(snapshot.cpu.cores >= 1);
        assert!(snapshot.cpu.physical_cores >= 1);
        assert!((0.0..=100.0).contains(&snapshot.cpu.usage_percent));
        assert!(snapshot.memory.total_gib > 0.0);
        assert!(snapshot.memory.used_gib <= snapshot.memory.total_gib);
        assert!(snapshot.disks.internal.mounted);
        assert_eq!(snapshot.disks.internal.mount_point, "/");
        assert_eq!(snapshot.disks.external.mount_point, "/mnt/disco_externo");
    }
}
