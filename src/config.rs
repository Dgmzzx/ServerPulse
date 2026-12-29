use std::{
    env,
    fmt::Display,
    net::{IpAddr, SocketAddr},
    path::{Path, PathBuf},
    str::FromStr,
    time::Duration,
};

use crate::error::InitError;

#[derive(Clone, Debug)]
pub struct Config {
    pub bind_addr: SocketAddr,
    pub dashboard_pin: Option<String>,
    pub session_ttl: Duration,
    pub cookie_secure: bool,
    pub docker_proxy_url: String,
    pub protected_containers: Vec<String>,
    pub services_file: PathBuf,
    pub backup_log_path: PathBuf,
    pub backup_log_lines: usize,
    pub host_root: Option<PathBuf>,
    pub internal_disk_path: PathBuf,
    pub external_disk_path: PathBuf,
    pub service_check_interval: Duration,
    pub service_check_timeout: Duration,
    pub lan_ip: Option<String>,
    pub tailscale_ip: Option<String>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            bind_addr: SocketAddr::from(([0, 0, 0, 0], 3000)),
            dashboard_pin: None,
            session_ttl: Duration::from_secs(12 * 60 * 60),
            cookie_secure: false,
            docker_proxy_url: "http://dockerproxy:2375".to_owned(),
            protected_containers: vec!["serverone-monitor".to_owned(), "dockerproxy".to_owned()],
            services_file: PathBuf::from("./services.json"),
            backup_log_path: PathBuf::from("/host/backup.log"),
            backup_log_lines: 10,
            host_root: None,
            internal_disk_path: PathBuf::from("/"),
            external_disk_path: PathBuf::from("/mnt/disco_externo"),
            service_check_interval: Duration::from_secs(10),
            service_check_timeout: Duration::from_secs(2),
            lan_ip: None,
            tailscale_ip: None,
        }
    }
}

impl Config {
    pub fn from_env() -> Result<Self, InitError> {
        Self::from_lookup(|key| env::var(key).ok())
    }

    pub(crate) fn from_lookup<F>(lookup: F) -> Result<Self, InitError>
    where
        F: Fn(&str) -> Option<String>,
    {
        let mut config = Self::default();

        let bind_host: IpAddr = parse_or(&lookup, "BIND_ADDR", IpAddr::from([0, 0, 0, 0]))?;
        let port: u16 = parse_or(&lookup, "PORT", 3000)?;
        config.bind_addr = SocketAddr::new(bind_host, port);

        config.dashboard_pin = lookup("DASHBOARD_PIN").filter(|value| !value.is_empty());

        let ttl_hours: u64 = parse_or(&lookup, "SESSION_TTL_HOURS", 12)?;
        if !(1..=24 * 365).contains(&ttl_hours) {
            return Err(InitError(
                "SESSION_TTL_HOURS debe estar entre 1 y 8760.".to_owned(),
            ));
        }
        config.session_ttl = Duration::from_secs(ttl_hours * 60 * 60);

        config.cookie_secure = parse_bool(&lookup, "COOKIE_SECURE", false)?;

        if let Some(url) = non_empty(&lookup, "DOCKER_PROXY_URL") {
            config.docker_proxy_url = url;
        }

        if let Some(list) = non_empty(&lookup, "PROTECTED_CONTAINERS") {
            config.protected_containers = list
                .split(',')
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .map(ToOwned::to_owned)
                .collect();
        }

        if let Some(path) = non_empty(&lookup, "SERVICES_FILE") {
            config.services_file = PathBuf::from(path);
        }
        if let Some(path) = non_empty(&lookup, "BACKUP_LOG_PATH") {
            config.backup_log_path = PathBuf::from(path);
        }

        let log_lines: usize = parse_or(&lookup, "BACKUP_LOG_LINES", 10)?;
        if !(1..=200).contains(&log_lines) {
            return Err(InitError(
                "BACKUP_LOG_LINES debe estar entre 1 y 200.".to_owned(),
            ));
        }
        config.backup_log_lines = log_lines;

        if let Some(path) = non_empty(&lookup, "HOST_ROOT") {
            let path = PathBuf::from(path);
            if !path.is_absolute() {
                return Err(InitError(
                    "HOST_ROOT debe ser una ruta absoluta.".to_owned(),
                ));
            }
            config.host_root = Some(path);
        }

        if let Some(path) = non_empty(&lookup, "INTERNAL_DISK_PATH") {
            let path = PathBuf::from(path);
            if !path.is_absolute() {
                return Err(InitError(
                    "INTERNAL_DISK_PATH debe ser una ruta absoluta.".to_owned(),
                ));
            }
            config.internal_disk_path = path;
        }

        if let Some(path) = non_empty(&lookup, "EXTERNAL_DISK_PATH") {
            let path = PathBuf::from(path);
            if !path.is_absolute() || path == Path::new("/") {
                return Err(InitError(
                    "EXTERNAL_DISK_PATH debe ser una ruta absoluta distinta de /.".to_owned(),
                ));
            }
            config.external_disk_path = path;
        }

        let check_interval: u64 = parse_or(&lookup, "SERVICE_CHECK_INTERVAL_SECONDS", 10)?;
        if !(2..=3600).contains(&check_interval) {
            return Err(InitError(
                "SERVICE_CHECK_INTERVAL_SECONDS debe estar entre 2 y 3600.".to_owned(),
            ));
        }
        config.service_check_interval = Duration::from_secs(check_interval);

        let check_timeout: u64 = parse_or(&lookup, "SERVICE_CHECK_TIMEOUT_MS", 2000)?;
        if !(100..=30000).contains(&check_timeout) {
            return Err(InitError(
                "SERVICE_CHECK_TIMEOUT_MS debe estar entre 100 y 30000.".to_owned(),
            ));
        }
        config.service_check_timeout = Duration::from_millis(check_timeout);

        config.lan_ip = non_empty(&lookup, "LAN_IP");
        config.tailscale_ip = non_empty(&lookup, "TAILSCALE_IP");

        Ok(config)
    }
}

fn non_empty<F>(lookup: &F, key: &str) -> Option<String>
where
    F: Fn(&str) -> Option<String>,
{
    lookup(key)
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

fn parse_or<F, T>(lookup: &F, key: &str, default: T) -> Result<T, InitError>
where
    F: Fn(&str) -> Option<String>,
    T: FromStr,
    T::Err: Display,
{
    match lookup(key) {
        Some(raw) if !raw.trim().is_empty() => raw
            .trim()
            .parse::<T>()
            .map_err(|error| InitError(format!("Valor inválido para {key} ({raw:?}): {error}"))),
        _ => Ok(default),
    }
}

fn parse_bool<F>(lookup: &F, key: &str, default: bool) -> Result<bool, InitError>
where
    F: Fn(&str) -> Option<String>,
{
    match lookup(key) {
        Some(raw) if !raw.trim().is_empty() => match raw.trim().to_ascii_lowercase().as_str() {
            "1" | "true" | "yes" | "on" | "si" | "sí" => Ok(true),
            "0" | "false" | "no" | "off" => Ok(false),
            _ => Err(InitError(format!(
                "Valor inválido para {key} ({raw:?}): usá true o false."
            ))),
        },
        _ => Ok(default),
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    fn config_from(pairs: &[(&str, &str)]) -> Result<Config, InitError> {
        let map: HashMap<String, String> = pairs
            .iter()
            .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
            .collect();
        Config::from_lookup(|key| map.get(key).cloned())
    }

    #[test]
    fn defaults_are_sane() {
        let config = config_from(&[]).expect("defaults");
        assert_eq!(config.bind_addr, SocketAddr::from(([0, 0, 0, 0], 3000)));
        assert!(config.dashboard_pin.is_none());
        assert_eq!(config.session_ttl, Duration::from_secs(12 * 3600));
        assert_eq!(config.docker_proxy_url, "http://dockerproxy:2375");
        assert_eq!(config.backup_log_lines, 10);
        assert_eq!(
            config.external_disk_path,
            PathBuf::from("/mnt/disco_externo")
        );
    }

    #[test]
    fn parses_overrides() {
        let config = config_from(&[
            ("BIND_ADDR", "127.0.0.1"),
            ("PORT", "8080"),
            ("DASHBOARD_PIN", "0042"),
            ("SESSION_TTL_HOURS", "4"),
            ("COOKIE_SECURE", "true"),
            ("DOCKER_PROXY_URL", "http://dockerproxy:2375/"),
            ("PROTECTED_CONTAINERS", "serverone-monitor, dockerproxy ,,"),
            ("SERVICES_FILE", "/app/services.json"),
            ("BACKUP_LOG_PATH", "/host/backup.log"),
            ("BACKUP_LOG_LINES", "25"),
            ("HOST_ROOT", "/hostfs"),
            ("INTERNAL_DISK_PATH", "/"),
            ("EXTERNAL_DISK_PATH", "/mnt/disco_externo"),
            ("SERVICE_CHECK_INTERVAL_SECONDS", "15"),
            ("SERVICE_CHECK_TIMEOUT_MS", "1500"),
            ("LAN_IP", "192.168.1.200"),
            ("TAILSCALE_IP", "100.126.141.101"),
        ])
        .expect("valid config");

        assert_eq!(config.bind_addr, SocketAddr::from(([127, 0, 0, 1], 8080)));
        assert_eq!(config.dashboard_pin.as_deref(), Some("0042"));
        assert_eq!(config.session_ttl, Duration::from_secs(4 * 3600));
        assert!(config.cookie_secure);
        assert_eq!(
            config.protected_containers,
            vec!["serverone-monitor", "dockerproxy"]
        );
        assert_eq!(config.host_root, Some(PathBuf::from("/hostfs")));
        assert_eq!(config.service_check_interval, Duration::from_secs(15));
        assert_eq!(config.service_check_timeout, Duration::from_millis(1500));
        assert_eq!(config.lan_ip.as_deref(), Some("192.168.1.200"));
    }

    #[test]
    fn empty_pin_disables_auth() {
        let config = config_from(&[("DASHBOARD_PIN", "")]).expect("valid config");
        assert!(config.dashboard_pin.is_none());
    }

    #[test]
    fn rejects_invalid_values() {
        assert!(config_from(&[("PORT", "no-es-un-puerto")]).is_err());
        assert!(config_from(&[("COOKIE_SECURE", "quizás")]).is_err());
        assert!(config_from(&[("HOST_ROOT", "hostfs")]).is_err());
        assert!(config_from(&[("EXTERNAL_DISK_PATH", "/")]).is_err());
        assert!(config_from(&[("BACKUP_LOG_LINES", "0")]).is_err());
        assert!(config_from(&[("SESSION_TTL_HOURS", "0")]).is_err());
        assert!(config_from(&[("SERVICE_CHECK_TIMEOUT_MS", "10")]).is_err());
    }
}
