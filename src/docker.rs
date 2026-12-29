use std::{collections::HashMap, sync::Arc, time::Duration};

use reqwest::{StatusCode, redirect::Policy};
use serde::{Deserialize, Serialize};

use crate::error::{AppError, InitError};

const LIST_TIMEOUT: Duration = Duration::from_secs(5);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(2);
const RESTART_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Debug)]
pub enum DockerError {
    Unavailable,
    Forbidden,
    NotFound,
    InvalidId,
    Protected(String),
    Upstream(String),
}

impl From<DockerError> for AppError {
    fn from(value: DockerError) -> Self {
        match value {
            DockerError::Unavailable => AppError::service_unavailable(
                "docker_unavailable",
                "No se pudo contactar al proxy de Docker.",
            ),
            DockerError::Forbidden => AppError::bad_gateway(
                "docker_forbidden",
                "El proxy de Docker denegó la operación. Verificá CONTAINERS, POST y ALLOW_RESTARTS.",
            ),
            DockerError::NotFound => AppError::not_found("Contenedor no encontrado."),
            DockerError::InvalidId => AppError::bad_request(
                "invalid_container_id",
                "El identificador de contenedor no es válido.",
            ),
            DockerError::Protected(name) => AppError::conflict(format!(
                "El contenedor «{name}» está protegido y no se puede reiniciar desde el panel."
            )),
            DockerError::Upstream(_) => AppError::bad_gateway(
                "docker_error",
                "El proxy de Docker devolvió una respuesta inesperada.",
            ),
        }
    }
}

#[derive(Debug, Deserialize)]
struct RawContainer {
    #[serde(rename = "Id")]
    id: String,
    #[serde(rename = "Names", default)]
    names: Option<Vec<String>>,
    #[serde(rename = "Image", default)]
    image: Option<String>,
    #[serde(rename = "State", default)]
    state: Option<String>,
    #[serde(rename = "Status", default)]
    status: Option<String>,
    #[serde(rename = "Labels", default)]
    labels: Option<HashMap<String, String>>,
    #[serde(rename = "Created", default)]
    created: Option<i64>,
}

#[derive(Debug, Deserialize)]
struct RawInspect {
    #[serde(rename = "Name", default)]
    name: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ContainerInfo {
    pub id: String,
    pub name: String,
    pub image: String,
    pub state: String,
    pub health: Option<String>,
    pub status: String,
    pub project: Option<String>,
    pub service: Option<String>,
    pub protected: bool,
    pub created: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct DockerResponse {
    pub containers: Vec<ContainerInfo>,
    pub running: usize,
    pub total: usize,
}

#[derive(Clone)]
pub struct DockerClient {
    base_url: String,
    client: reqwest::Client,
    protected: Arc<Vec<String>>,
}

impl DockerClient {
    pub fn new(proxy_url: &str, protected: Vec<String>) -> Result<Self, InitError> {
        let parsed = reqwest::Url::parse(proxy_url.trim())
            .map_err(|error| InitError(format!("DOCKER_PROXY_URL inválida: {error}")))?;
        if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
            return Err(InitError(
                "DOCKER_PROXY_URL debe ser una URL http(s) con host.".to_owned(),
            ));
        }
        if parsed.query().is_some() || parsed.fragment().is_some() {
            return Err(InitError(
                "DOCKER_PROXY_URL no debe incluir query string ni fragmento.".to_owned(),
            ));
        }

        let client = reqwest::Client::builder()
            .user_agent(concat!("ServerPulse/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(LIST_TIMEOUT)
            .redirect(Policy::none())
            .build()
            .map_err(|error| {
                InitError(format!("No se pudo crear el cliente de Docker: {error}"))
            })?;

        Ok(Self {
            base_url: parsed.as_str().trim_end_matches('/').to_owned(),
            client,
            protected: Arc::new(
                protected
                    .into_iter()
                    .map(|name| name.trim().to_owned())
                    .filter(|name| !name.is_empty())
                    .collect(),
            ),
        })
    }

    pub async fn list(&self) -> Result<DockerResponse, DockerError> {
        let url = format!("{}/containers/json?all=true", self.base_url);
        let response = self
            .client
            .get(&url)
            .send()
            .await
            .map_err(|error| self.transport_error("listar contenedores", &error))?;

        let status = response.status();
        if !status.is_success() {
            let detail = read_error_detail(response).await;
            tracing::warn!(%status, detail = %detail, "El proxy de Docker rechazó el listado");
            return Err(status_error(status));
        }

        let raw: Vec<RawContainer> = response.json().await.map_err(|error| {
            tracing::warn!(%error, "Respuesta JSON inválida al listar contenedores");
            DockerError::Upstream("respuesta JSON inválida".to_owned())
        })?;

        let containers = normalize_containers(raw, &self.protected);
        let running = containers
            .iter()
            .filter(|item| item.state == "running")
            .count();
        let total = containers.len();

        Ok(DockerResponse {
            containers,
            running,
            total,
        })
    }

    pub async fn restart(&self, raw_id: &str) -> Result<String, DockerError> {
        let id = validate_container_id(raw_id)?;
        let name = self.container_name(&id).await?;
        if self.is_protected(&name) {
            return Err(DockerError::Protected(name));
        }

        let url = format!("{}/containers/{id}/restart?t=10", self.base_url);
        let response = self
            .client
            .post(&url)
            .timeout(RESTART_TIMEOUT)
            .send()
            .await
            .map_err(|error| self.transport_error("reiniciar contenedor", &error))?;

        let status = response.status();
        if status.is_success() || status == StatusCode::NOT_MODIFIED {
            tracing::info!(container = %name, container_id = %id, "Contenedor reiniciado");
            return Ok(id);
        }

        let detail = read_error_detail(response).await;
        tracing::warn!(%status, container = %name, detail = %detail, "El proxy de Docker rechazó el reinicio");
        Err(status_error(status))
    }

    fn transport_error(&self, action: &str, error: &reqwest::Error) -> DockerError {
        tracing::warn!(%error, action, "No se pudo contactar al proxy de Docker");
        DockerError::Unavailable
    }

    fn is_protected(&self, name: &str) -> bool {
        self.protected.iter().any(|protected| protected == name)
    }

    async fn container_name(&self, id: &str) -> Result<String, DockerError> {
        let url = format!("{}/containers/{id}/json", self.base_url);
        let response = self
            .client
            .get(&url)
            .send()
            .await
            .map_err(|error| self.transport_error("inspeccionar contenedor", &error))?;

        let status = response.status();
        if !status.is_success() {
            let detail = read_error_detail(response).await;
            tracing::warn!(%status, %id, detail = %detail, "No se pudo inspeccionar el contenedor");
            return Err(status_error(status));
        }

        let inspect: RawInspect = response.json().await.map_err(|error| {
            tracing::warn!(%error, %id, "Respuesta JSON inválida al inspeccionar el contenedor");
            DockerError::Upstream("respuesta JSON inválida".to_owned())
        })?;

        inspect
            .name
            .map(|name| name.trim_start_matches('/').to_owned())
            .filter(|name| !name.is_empty())
            .ok_or_else(|| DockerError::Upstream("el contenedor no tiene nombre".to_owned()))
    }
}

pub fn validate_container_id(raw: &str) -> Result<String, DockerError> {
    if (12..=64).contains(&raw.len()) && raw.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        Ok(raw.to_ascii_lowercase())
    } else {
        Err(DockerError::InvalidId)
    }
}

fn status_error(status: StatusCode) -> DockerError {
    match status {
        StatusCode::FORBIDDEN => DockerError::Forbidden,
        StatusCode::NOT_FOUND => DockerError::NotFound,
        other => DockerError::Upstream(format!("HTTP {other}")),
    }
}

async fn read_error_detail(response: reqwest::Response) -> String {
    match response.text().await {
        Ok(text) => {
            let compact: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
            compact.chars().take(240).collect()
        }
        Err(error) => format!("<sin cuerpo: {error}>"),
    }
}

fn extract_health(status: &str) -> Option<String> {
    let lower = status.to_ascii_lowercase();
    if lower.contains("(unhealthy)") {
        Some("unhealthy".to_owned())
    } else if lower.contains("(healthy)") {
        Some("healthy".to_owned())
    } else if lower.contains("(health: starting)") {
        Some("starting".to_owned())
    } else {
        None
    }
}

fn normalize_containers(raw: Vec<RawContainer>, protected: &[String]) -> Vec<ContainerInfo> {
    let mut containers: Vec<ContainerInfo> = raw
        .into_iter()
        .map(|item| {
            let labels = item.labels.unwrap_or_default();
            let name = item
                .names
                .unwrap_or_default()
                .into_iter()
                .next()
                .map(|name| name.trim_start_matches('/').to_owned())
                .filter(|name| !name.is_empty())
                .unwrap_or_else(|| item.id.chars().take(12).collect());
            let status = item.status.unwrap_or_default();
            let health = extract_health(&status);
            let project = labels
                .get("com.docker.compose.project")
                .map(|value| value.trim().to_owned())
                .filter(|value| !value.is_empty());
            let service = labels
                .get("com.docker.compose.service")
                .map(|value| value.trim().to_owned())
                .filter(|value| !value.is_empty());

            ContainerInfo {
                protected: protected.iter().any(|entry| entry == &name),
                id: item.id,
                name,
                image: item.image.unwrap_or_default(),
                state: item
                    .state
                    .map(|state| state.trim().to_ascii_lowercase())
                    .filter(|state| !state.is_empty())
                    .unwrap_or_else(|| "unknown".to_owned()),
                health,
                status,
                project,
                service,
                created: item.created.unwrap_or(0),
            }
        })
        .collect();

    containers.sort_by(|left, right| {
        left.name
            .to_ascii_lowercase()
            .cmp(&right.name.to_ascii_lowercase())
            .then_with(|| left.id.cmp(&right.id))
    });
    containers
}

#[cfg(test)]
mod tests {
    use super::*;

    fn demo_id() -> String {
        "a".repeat(64)
    }

    fn proxy_id() -> String {
        "b".repeat(64)
    }

    #[test]
    fn validates_container_ids() {
        assert_eq!(
            validate_container_id("abcdef123456").expect("12 hex"),
            "abcdef123456"
        );
        assert_eq!(
            validate_container_id(&"A".repeat(64)).expect("64 hex"),
            "a".repeat(64)
        );
        assert!(matches!(
            validate_container_id("abcdef12345"),
            Err(DockerError::InvalidId)
        ));
        assert!(matches!(
            validate_container_id(&"a".repeat(65)),
            Err(DockerError::InvalidId)
        ));
        assert!(matches!(
            validate_container_id("../../etc/passwd"),
            Err(DockerError::InvalidId)
        ));
        assert!(matches!(
            validate_container_id(""),
            Err(DockerError::InvalidId)
        ));
    }

    #[test]
    fn extracts_health_from_docker_status() {
        assert_eq!(
            extract_health("Up 2 hours (healthy)").as_deref(),
            Some("healthy")
        );
        assert_eq!(
            extract_health("Up 5 minutes (unhealthy)").as_deref(),
            Some("unhealthy")
        );
        assert_eq!(
            extract_health("Up 3 seconds (health: starting)").as_deref(),
            Some("starting")
        );
        assert_eq!(extract_health("Up 3 days"), None);
    }

    async fn spawn_mock(app: axum::Router) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock server");
        let addr = listener.local_addr().expect("mock addr");
        tokio::spawn(async move {
            axum::serve(listener, app).await.expect("mock server");
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn list_normalizes_protects_and_sorts_containers() {
        let app = axum::Router::new().route(
            "/containers/json",
            axum::routing::get(|| async {
                axum::Json(serde_json::json!([
                    {
                        "Id": proxy_id(),
                        "Names": ["/serverone-monitor"],
                        "Image": "serverpulse:latest",
                        "State": "running",
                        "Status": "Up 2 hours (healthy)",
                        "Labels": {
                            "com.docker.compose.project": "serverpulse",
                            "com.docker.compose.service": "serverpulse"
                        },
                        "Created": 10
                    },
                    {
                        "Id": demo_id(),
                        "Names": ["/immich"],
                        "Image": "ghcr.io/immich-app/immich-server:v1",
                        "State": "Running",
                        "Status": "Up 5 minutes (unhealthy)",
                        "Created": 20
                    },
                    {
                        "Id": "c".repeat(64),
                        "Names": ["/zeta"],
                        "Image": "alpine",
                        "State": "exited",
                        "Status": "Exited (0) 2 days ago",
                        "Created": 5
                    }
                ]))
            }),
        );
        let base = spawn_mock(app).await;
        let client =
            DockerClient::new(&base, vec!["serverone-monitor".to_owned()]).expect("docker client");

        let response = client.list().await.expect("list containers");

        assert_eq!(response.total, 3);
        assert_eq!(response.running, 2);
        let names: Vec<&str> = response
            .containers
            .iter()
            .map(|c| c.name.as_str())
            .collect();
        assert_eq!(names, ["immich", "serverone-monitor", "zeta"]);

        let immich = &response.containers[0];
        assert_eq!(immich.health.as_deref(), Some("unhealthy"));
        assert_eq!(immich.state, "running");
        assert!(!immich.protected);

        let monitor = &response.containers[1];
        assert!(monitor.protected);
        assert_eq!(monitor.project.as_deref(), Some("serverpulse"));
        assert_eq!(monitor.service.as_deref(), Some("serverpulse"));

        let zeta = &response.containers[2];
        assert_eq!(zeta.health, None);
        assert_eq!(zeta.state, "exited");
        assert_eq!(zeta.created, 5);
    }

    #[tokio::test]
    async fn list_maps_upstream_errors() {
        let forbidden = axum::Router::new().route(
            "/containers/json",
            axum::routing::get(|| async { axum::http::StatusCode::FORBIDDEN }),
        );
        let base = spawn_mock(forbidden).await;
        let client = DockerClient::new(&base, Vec::new()).expect("docker client");
        assert!(matches!(client.list().await, Err(DockerError::Forbidden)));

        let failing = axum::Router::new().route(
            "/containers/json",
            axum::routing::get(|| async { axum::http::StatusCode::INTERNAL_SERVER_ERROR }),
        );
        let base = spawn_mock(failing).await;
        let client = DockerClient::new(&base, Vec::new()).expect("docker client");
        assert!(matches!(client.list().await, Err(DockerError::Upstream(_))));
    }

    #[tokio::test]
    async fn restart_inspects_and_posts_to_restart() {
        let seen = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let inspect_seen = Arc::clone(&seen);
        let restart_seen = Arc::clone(&seen);
        let app = axum::Router::new()
            .route(
                "/containers/{id}/json",
                axum::routing::get(
                    move |axum::extract::Path(id): axum::extract::Path<String>| {
                        let inspect_seen = Arc::clone(&inspect_seen);
                        async move {
                            inspect_seen
                                .lock()
                                .expect("lock")
                                .push(format!("inspect:{id}"));
                            axum::Json(serde_json::json!({ "Name": "/immich" }))
                        }
                    },
                ),
            )
            .route(
                "/containers/{id}/restart",
                axum::routing::post(
                    move |axum::extract::Path(id): axum::extract::Path<String>| {
                        let restart_seen = Arc::clone(&restart_seen);
                        async move {
                            restart_seen
                                .lock()
                                .expect("lock")
                                .push(format!("restart:{id}"));
                            axum::http::StatusCode::NO_CONTENT
                        }
                    },
                ),
            );
        let base = spawn_mock(app).await;
        let client =
            DockerClient::new(&base, vec!["serverone-monitor".to_owned()]).expect("docker client");

        let id = client.restart("ABCDEF123456").await.expect("restart");
        assert_eq!(id, "abcdef123456");
        let log = seen.lock().expect("lock").clone();
        assert_eq!(log, ["inspect:abcdef123456", "restart:abcdef123456"]);
    }

    #[tokio::test]
    async fn restart_blocks_protected_containers_before_posting() {
        let seen = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let inspect_seen = Arc::clone(&seen);
        let restart_seen = Arc::clone(&seen);
        let app = axum::Router::new()
            .route(
                "/containers/{id}/json",
                axum::routing::get(
                    move |axum::extract::Path(id): axum::extract::Path<String>| {
                        let inspect_seen = Arc::clone(&inspect_seen);
                        async move {
                            inspect_seen
                                .lock()
                                .expect("lock")
                                .push(format!("inspect:{id}"));
                            axum::Json(serde_json::json!({ "Name": "/dockerproxy" }))
                        }
                    },
                ),
            )
            .route(
                "/containers/{id}/restart",
                axum::routing::post(
                    move |axum::extract::Path(id): axum::extract::Path<String>| {
                        let restart_seen = Arc::clone(&restart_seen);
                        async move {
                            restart_seen
                                .lock()
                                .expect("lock")
                                .push(format!("restart:{id}"));
                            axum::http::StatusCode::NO_CONTENT
                        }
                    },
                ),
            );
        let base = spawn_mock(app).await;
        let client =
            DockerClient::new(&base, vec!["dockerproxy".to_owned()]).expect("docker client");

        let result = client.restart("abcdef123456").await;
        assert!(matches!(result, Err(DockerError::Protected(name)) if name == "dockerproxy"));
        let log = seen.lock().expect("lock").clone();
        assert_eq!(log, ["inspect:abcdef123456"]);
        assert!(matches!(
            client.restart("../../etc/passwd").await,
            Err(DockerError::InvalidId)
        ));
    }
}
