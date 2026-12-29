use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use reqwest::{StatusCode, redirect::Policy};
use serde::{Deserialize, Serialize};
use tokio::{sync::RwLock, task::JoinSet, time::MissedTickBehavior};

use crate::error::InitError;

const MAX_SERVICES_FILE_BYTES: u64 = 128 * 1024;
const MAX_SERVICES: usize = 64;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ServiceConfig {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub url: String,
    #[serde(default)]
    pub health_url: Option<String>,
    #[serde(default)]
    pub tls_skip_verify: bool,
    #[serde(default)]
    pub group: Option<String>,
    #[serde(default)]
    pub icon: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum HealthState {
    Up,
    Degraded,
    Down,
    Unknown,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ServiceHealth {
    pub state: HealthState,
    pub http_status: Option<u16>,
    pub latency_ms: Option<u64>,
    pub checked_at: Option<u64>,
}

impl ServiceHealth {
    fn unknown() -> Self {
        Self {
            state: HealthState::Unknown,
            http_status: None,
            latency_ms: None,
            checked_at: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ServiceView {
    #[serde(flatten)]
    pub config: ServiceConfig,
    pub health: ServiceHealth,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ServicesSnapshot {
    pub services: Vec<ServiceView>,
    pub updated_at: Option<u64>,
    pub config_warning: Option<String>,
}

pub struct ServicesMonitor {
    file: PathBuf,
    interval: Duration,
    timeout: Duration,
    client: reqwest::Client,
    insecure_client: reqwest::Client,
    snapshot: RwLock<ServicesSnapshot>,
}

impl ServicesMonitor {
    pub async fn new(
        file: PathBuf,
        interval: Duration,
        timeout: Duration,
    ) -> Result<Self, InitError> {
        crate::init_crypto_provider();
        let client = build_client(timeout, false)?;
        let insecure_client = build_client(timeout, true)?;

        let (services, config_warning) = match load_services_config(&file).await {
            Ok(configs) => (
                configs
                    .into_iter()
                    .map(|config| ServiceView {
                        config,
                        health: ServiceHealth::unknown(),
                    })
                    .collect(),
                None,
            ),
            Err(error) => {
                tracing::warn!(path = %file.display(), %error, "No se pudo cargar services.json");
                (Vec::new(), Some(error))
            }
        };

        Ok(Self {
            file,
            interval,
            timeout,
            client,
            insecure_client,
            snapshot: RwLock::new(ServicesSnapshot {
                services,
                updated_at: None,
                config_warning,
            }),
        })
    }

    pub async fn snapshot(&self) -> ServicesSnapshot {
        self.snapshot.read().await.clone()
    }

    pub async fn refresh(&self) {
        let previous_warning = self.snapshot.read().await.config_warning.clone();
        match load_services_config(&self.file).await {
            Ok(configs) => {
                let services = self.probe_all(configs).await;
                *self.snapshot.write().await = ServicesSnapshot {
                    services,
                    updated_at: Some(now_unix()),
                    config_warning: None,
                };
                if previous_warning.is_some() {
                    tracing::info!("services.json se cargó correctamente");
                }
            }
            Err(error) => {
                {
                    let mut snapshot = self.snapshot.write().await;
                    snapshot.config_warning = Some(error.clone());
                    snapshot.updated_at = Some(now_unix());
                }
                if previous_warning.as_deref() != Some(error.as_str()) {
                    tracing::warn!(%error, "No se pudo recargar services.json; se conserva la última configuración válida");
                }
            }
        }
    }

    pub async fn run(self: Arc<Self>) {
        let mut interval = tokio::time::interval(self.interval);
        interval.set_missed_tick_behavior(MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            self.refresh().await;
        }
    }

    async fn probe_all(&self, configs: Vec<ServiceConfig>) -> Vec<ServiceView> {
        let mut views: Vec<ServiceView> = configs
            .iter()
            .map(|config| ServiceView {
                config: config.clone(),
                health: ServiceHealth::unknown(),
            })
            .collect();

        let mut tasks = JoinSet::new();
        for (index, config) in configs.into_iter().enumerate() {
            let Some(url) = config.health_url else {
                continue;
            };
            let client = if config.tls_skip_verify {
                self.insecure_client.clone()
            } else {
                self.client.clone()
            };
            let timeout = self.timeout;
            tasks.spawn(async move { (index, probe_service(&client, &url, timeout).await) });
        }

        while let Some(result) = tasks.join_next().await {
            if let Ok((index, health)) = result
                && let Some(view) = views.get_mut(index)
            {
                view.health = health;
            }
        }

        views
    }
}

fn build_client(timeout: Duration, insecure: bool) -> Result<reqwest::Client, InitError> {
    let mut builder = reqwest::Client::builder()
        .user_agent(concat!("ServerPulse/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(timeout.min(Duration::from_secs(2)))
        .timeout(timeout)
        .redirect(Policy::limited(5));

    if insecure {
        builder = builder
            .tls_danger_accept_invalid_certs(true)
            .tls_danger_accept_invalid_hostnames(true);
    }

    builder.build().map_err(|error| {
        InitError(format!(
            "No se pudo crear el cliente de health checks: {error}"
        ))
    })
}

async fn probe_service(client: &reqwest::Client, url: &str, timeout: Duration) -> ServiceHealth {
    let started = Instant::now();
    let checked_at = Some(now_unix());

    match client.get(url).timeout(timeout).send().await {
        Ok(response) => {
            let status = response.status();
            ServiceHealth {
                state: state_for_status(status),
                http_status: Some(status.as_u16()),
                latency_ms: Some(elapsed_ms(started)),
                checked_at,
            }
        }
        Err(_) => ServiceHealth {
            state: HealthState::Down,
            http_status: None,
            latency_ms: Some(elapsed_ms(started)),
            checked_at,
        },
    }
}

fn state_for_status(status: StatusCode) -> HealthState {
    if status.is_server_error() {
        HealthState::Degraded
    } else {
        HealthState::Up
    }
}

fn elapsed_ms(started: Instant) -> u64 {
    started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64
}

fn now_unix() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

async fn load_services_config(path: &Path) -> Result<Vec<ServiceConfig>, String> {
    let metadata = tokio::fs::metadata(path).await.map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            "No se encontró services.json.".to_owned()
        } else {
            format!("No se pudo leer services.json: {error}")
        }
    })?;

    if metadata.len() > MAX_SERVICES_FILE_BYTES {
        return Err(format!(
            "services.json supera el límite de {} KiB.",
            MAX_SERVICES_FILE_BYTES / 1024
        ));
    }

    let raw = tokio::fs::read_to_string(path)
        .await
        .map_err(|error| format!("No se pudo leer services.json: {error}"))?;
    let services: Vec<ServiceConfig> = serde_json::from_str(&raw)
        .map_err(|error| format!("services.json no es válido: {error}"))?;
    validate_services(&services)?;
    Ok(services)
}

pub(crate) fn validate_services(services: &[ServiceConfig]) -> Result<(), String> {
    if services.len() > MAX_SERVICES {
        return Err(format!(
            "services.json admite como máximo {MAX_SERVICES} servicios."
        ));
    }

    let mut seen_ids = HashSet::new();
    for (index, service) in services.iter().enumerate() {
        let label = if service.id.trim().is_empty() {
            format!("Servicio #{}", index + 1)
        } else {
            format!("Servicio #{} ({})", index + 1, service.id.trim())
        };
        validate_service(service, &mut seen_ids).map_err(|error| format!("{label}: {error}"))?;
    }
    Ok(())
}

fn validate_service(service: &ServiceConfig, seen_ids: &mut HashSet<String>) -> Result<(), String> {
    let id_ok = !service.id.is_empty()
        && service.id.len() <= 64
        && service
            .id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'));
    if !id_ok {
        return Err(
            "el id debe tener 1–64 caracteres alfanuméricos, guiones o guiones bajos".to_owned(),
        );
    }
    if !seen_ids.insert(service.id.clone()) {
        return Err("el id está duplicado".to_owned());
    }
    if service.name.trim().is_empty() || service.name.chars().count() > 80 {
        return Err("el nombre es obligatorio y admite hasta 80 caracteres".to_owned());
    }
    if service.description.chars().count() > 240 {
        return Err("la descripción admite hasta 240 caracteres".to_owned());
    }
    if service
        .group
        .as_deref()
        .is_some_and(|group| group.chars().count() > 40)
    {
        return Err("el grupo admite hasta 40 caracteres".to_owned());
    }
    if service
        .icon
        .as_deref()
        .is_some_and(|icon| icon.chars().count() > 32)
    {
        return Err("el icono admite hasta 32 caracteres".to_owned());
    }

    validate_url(&service.url, true).map_err(|error| format!("url: {error}"))?;
    if let Some(health_url) = &service.health_url {
        validate_url(health_url, false).map_err(|error| format!("health_url: {error}"))?;
    }

    Ok(())
}

fn validate_url(raw: &str, allow_host_placeholder: bool) -> Result<(), String> {
    let value = raw.trim();
    if value.is_empty() {
        return Err("está vacía".to_owned());
    }
    if value.len() > 2048 {
        return Err("supera los 2048 caracteres".to_owned());
    }
    if !allow_host_placeholder && (value.contains('{') || value.contains('}')) {
        return Err("no admite placeholders".to_owned());
    }

    let candidate = value.replace("{host}", "serverone.local");
    let parsed = reqwest::Url::parse(&candidate).map_err(|_| "no es una URL válida".to_owned())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("debe usar http o https".to_owned());
    }
    if parsed.host_str().is_none() {
        return Err("debe incluir un host".to_owned());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn service(id: &str, health_url: Option<&str>) -> ServiceConfig {
        ServiceConfig {
            id: id.to_owned(),
            name: format!("Servicio {id}"),
            description: String::new(),
            url: "http://{host}:8080".to_owned(),
            health_url: health_url.map(ToOwned::to_owned),
            tls_skip_verify: false,
            group: Some("Pruebas".to_owned()),
            icon: Some("generic".to_owned()),
        }
    }

    fn temp_path(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or_default();
        std::env::temp_dir().join(format!(
            "serverpulse-services-{tag}-{}-{nanos}.json",
            std::process::id()
        ))
    }

    #[test]
    fn validates_service_configuration() {
        assert!(
            validate_services(&[service("ok", Some("http://host.docker.internal:8080/"))]).is_ok()
        );
        assert!(validate_services(&[service("ok", None)]).is_ok());

        let with_placeholder = validate_services(&[service("bad", Some("http://{host}:8080/"))])
            .expect_err("health_url placeholder");
        assert!(with_placeholder.contains("health_url"));
        assert!(with_placeholder.contains("placeholders"));

        let duplicate = validate_services(&[service("dup", None), service("dup", None)])
            .expect_err("duplicate id");
        assert!(duplicate.contains("duplicado"));

        let bad_id = validate_services(&[service("../mal", None)]).expect_err("invalid id");
        assert!(bad_id.contains("id"));

        let mut bad_url = service("bad-url", None);
        bad_url.url = "ftp://serverone/".to_owned();
        assert!(validate_services(&[bad_url]).is_err());
    }

    #[tokio::test]
    async fn loads_json_and_reports_errors() {
        let path = temp_path("load");
        let raw = r#"[
            {
                "id": "immich",
                "name": "Immich",
                "description": "Fotos",
                "url": "http://{host}:2283",
                "health_url": "http://host.docker.internal:2283/api/server/ping",
                "group": "Aplicaciones",
                "icon": "photo"
            }
        ]"#;
        tokio::fs::write(&path, raw).await.expect("write services");
        let configs = load_services_config(&path).await.expect("load services");
        assert_eq!(configs.len(), 1);
        assert_eq!(configs[0].id, "immich");
        assert_eq!(
            configs[0].health_url.as_deref(),
            Some("http://host.docker.internal:2283/api/server/ping")
        );
        assert!(!configs[0].tls_skip_verify);
        assert!(configs[0].group.is_some());

        tokio::fs::write(&path, "{ no es json")
            .await
            .expect("write invalid");
        let invalid = load_services_config(&path).await.expect_err("invalid json");
        assert!(invalid.contains("no es válido"));

        tokio::fs::remove_file(&path).await.expect("cleanup");
        let missing = load_services_config(&path).await.expect_err("missing file");
        assert!(missing.contains("No se encontró"));
    }

    #[tokio::test]
    async fn refresh_probes_http_health_states() {
        let app = axum::Router::new()
            .route(
                "/ok",
                axum::routing::get(|| async { axum::http::StatusCode::OK }),
            )
            .route(
                "/degraded",
                axum::routing::get(|| async { axum::http::StatusCode::SERVICE_UNAVAILABLE }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock");
        let addr = listener.local_addr().expect("mock addr");
        tokio::spawn(async move {
            axum::serve(listener, app).await.expect("mock server");
        });
        let base = format!("http://{addr}");

        let closed_listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind closed port");
        let closed_addr = closed_listener.local_addr().expect("closed addr");
        drop(closed_listener);

        let path = temp_path("refresh");
        let services = vec![
            service("ok", Some(&format!("{base}/ok"))),
            service("degraded", Some(&format!("{base}/degraded"))),
            service("down", Some(&format!("http://{closed_addr}/"))),
            service("unmonitored", None),
        ];
        tokio::fs::write(&path, serde_json::to_string(&services).expect("serialize"))
            .await
            .expect("write services");

        let monitor = ServicesMonitor::new(
            path.clone(),
            Duration::from_secs(60),
            Duration::from_millis(900),
        )
        .await
        .expect("monitor");

        let initial = monitor.snapshot().await;
        assert_eq!(initial.services.len(), 4);
        assert!(initial.updated_at.is_none());
        assert!(initial.config_warning.is_none());
        assert!(
            initial
                .services
                .iter()
                .all(|view| view.health.state == HealthState::Unknown)
        );

        monitor.refresh().await;
        let snapshot = monitor.snapshot().await;
        assert!(snapshot.updated_at.is_some());
        assert!(snapshot.config_warning.is_none());

        let find = |id: &str| {
            snapshot
                .services
                .iter()
                .find(|view| view.config.id == id)
                .expect("service")
        };
        let ok = find("ok");
        assert_eq!(ok.health.state, HealthState::Up);
        assert_eq!(ok.health.http_status, Some(200));
        assert!(ok.health.checked_at.is_some());
        assert!(ok.health.latency_ms.is_some());

        let degraded = find("degraded");
        assert_eq!(degraded.health.state, HealthState::Degraded);
        assert_eq!(degraded.health.http_status, Some(503));

        let down = find("down");
        assert_eq!(down.health.state, HealthState::Down);
        assert_eq!(down.health.http_status, None);
        assert!(down.health.checked_at.is_some());

        let unmonitored = find("unmonitored");
        assert_eq!(unmonitored.health.state, HealthState::Unknown);
        assert_eq!(unmonitored.health.checked_at, None);

        tokio::fs::write(&path, "{ roto")
            .await
            .expect("write invalid");
        monitor.refresh().await;
        let warning = monitor.snapshot().await;
        assert!(warning.config_warning.is_some());
        assert_eq!(warning.services.len(), 4);

        let updated = vec![service("solo", Some(&format!("{base}/ok")))];
        tokio::fs::write(&path, serde_json::to_string(&updated).expect("serialize"))
            .await
            .expect("write updated");
        monitor.refresh().await;
        let recovered = monitor.snapshot().await;
        assert!(recovered.config_warning.is_none());
        assert_eq!(recovered.services.len(), 1);
        assert_eq!(recovered.services[0].config.id, "solo");

        tokio::fs::remove_file(&path).await.expect("cleanup");
    }
}
