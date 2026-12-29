mod auth;
mod backups;
mod config;
mod docker;
mod error;
mod services;
mod system;

use std::sync::{Arc, Once};

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, Request, State},
    http::{
        HeaderMap, HeaderName, HeaderValue, StatusCode,
        header::{self, CACHE_CONTROL, CONTENT_TYPE},
    },
    middleware,
    response::{Html, IntoResponse, Response},
    routing::{get, post},
};
use serde_json::{Value, json};
use tokio::sync::RwLock;

use auth::AuthState;
use backups::BackupReader;
use docker::DockerClient;
use services::ServicesMonitor;
use system::{SystemSnapshot, spawn_sampler};

pub use config::Config;
pub use error::{AppError, InitError};

const INDEX_HTML: &str = include_str!("../static/index.html");
const APP_JS: &str = include_str!("../static/app.js");
const APP_CSS: &str = include_str!("../static/app.css");
const FAVICON_SVG: &str = include_str!("../static/favicon.svg");

const CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'";

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<Config>,
    pub auth: Arc<AuthState>,
    pub system: Arc<RwLock<Option<SystemSnapshot>>>,
    pub docker: DockerClient,
    pub backups: BackupReader,
    pub services: Arc<ServicesMonitor>,
}

impl AppState {
    pub async fn initialize(config: Config) -> Result<Self, InitError> {
        init_crypto_provider();
        let config = Arc::new(config);
        let docker = DockerClient::new(
            &config.docker_proxy_url,
            config.protected_containers.clone(),
        )?;
        let services = Arc::new(
            ServicesMonitor::new(
                config.services_file.clone(),
                config.service_check_interval,
                config.service_check_timeout,
            )
            .await?,
        );
        let system = Arc::new(RwLock::new(None));
        spawn_sampler(system.clone(), (*config).clone());
        tokio::spawn(services.clone().run());

        let auth = Arc::new(AuthState::new(
            config.dashboard_pin.as_deref(),
            config.session_ttl,
            config.cookie_secure,
        ));
        let backups = BackupReader::new(config.backup_log_path.clone(), config.backup_log_lines);

        Ok(Self {
            config,
            auth,
            system,
            docker,
            backups,
            services,
        })
    }
}

#[allow(deprecated)]
pub fn init_crypto_provider() {
    static INSTALL: Once = Once::new();
    INSTALL.call_once(|| {
        if rustls::crypto::ring::default_provider()
            .install_default()
            .is_err()
        {
            tracing::debug!("El proveedor criptográfico de rustls ya estaba instalado");
        }
    });
}

pub fn build_router(state: AppState) -> Router {
    let protected = Router::new()
        .route("/api/system", get(system_handler))
        .route("/api/docker", get(docker_handler))
        .route("/api/docker/{id}/restart", post(restart_handler))
        .route("/api/backups", get(backups_handler))
        .route("/api/services", get(services_handler))
        .route("/api/auth/logout", post(auth::logout_handler))
        .route_layer(middleware::from_fn_with_state(
            state.clone(),
            auth::require_auth,
        ));

    Router::new()
        .route("/", get(index_handler))
        .route("/app.js", get(js_handler))
        .route("/app.css", get(css_handler))
        .route("/favicon.svg", get(favicon_handler))
        .route("/healthz", get(healthz_handler))
        .route("/api/auth/status", get(auth::status_handler))
        .route("/api/auth/login", post(auth::login_handler))
        .merge(protected)
        .fallback(fallback_handler)
        .layer(DefaultBodyLimit::max(8 * 1024))
        .layer(middleware::map_response(security_headers))
        .with_state(state)
}

async fn index_handler() -> Response {
    Html(INDEX_HTML).into_response()
}

async fn js_handler() -> Response {
    static_response("text/javascript; charset=utf-8", "no-cache", APP_JS)
}

async fn css_handler() -> Response {
    static_response("text/css; charset=utf-8", "no-cache", APP_CSS)
}

async fn favicon_handler() -> Response {
    static_response("image/svg+xml", "public, max-age=86400", FAVICON_SVG)
}

fn static_response(
    content_type: &'static str,
    cache_control: &'static str,
    body: &'static str,
) -> Response {
    (
        [
            (CONTENT_TYPE, HeaderValue::from_static(content_type)),
            (CACHE_CONTROL, HeaderValue::from_static(cache_control)),
        ],
        body,
    )
        .into_response()
}

async fn healthz_handler(State(state): State<AppState>) -> (StatusCode, Json<Value>) {
    let system_ready = state.system.read().await.is_some();
    let services_ready = state.services.snapshot().await.updated_at.is_some();
    let ready = system_ready && services_ready;
    let status = if ready {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (
        status,
        Json(json!({
            "status": if ready { "ok" } else { "starting" },
            "version": env!("CARGO_PKG_VERSION"),
        })),
    )
}

async fn system_handler(State(state): State<AppState>) -> Result<Json<SystemSnapshot>, AppError> {
    match state.system.read().await.clone() {
        Some(snapshot) => Ok(Json(snapshot)),
        None => Err(AppError::service_unavailable(
            "system_starting",
            "Las métricas del sistema aún se están inicializando.",
        )),
    }
}

async fn docker_handler(
    State(state): State<AppState>,
) -> Result<Json<docker::DockerResponse>, AppError> {
    state.docker.list().await.map(Json).map_err(AppError::from)
}

async fn restart_handler(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Value>, AppError> {
    let requested_with = headers
        .get("x-requested-with")
        .and_then(|value| value.to_str().ok());
    if requested_with != Some("serverpulse") {
        return Err(AppError::bad_request(
            "invalid_request",
            "Se requiere el encabezado X-Requested-With: serverpulse.",
        ));
    }

    let id = state.docker.restart(&id).await?;
    Ok(Json(json!({ "ok": true, "id": id })))
}

async fn backups_handler(State(state): State<AppState>) -> Json<backups::BackupResponse> {
    Json(state.backups.read().await)
}

async fn services_handler(State(state): State<AppState>) -> Json<services::ServicesSnapshot> {
    Json(state.services.snapshot().await)
}

async fn fallback_handler(request: Request) -> Response {
    if request.uri().path().starts_with("/api/") {
        AppError::not_found("Ruta no encontrada.").into_response()
    } else {
        (
            StatusCode::NOT_FOUND,
            [(CONTENT_TYPE, "text/plain; charset=utf-8")],
            "No encontrado",
        )
            .into_response()
    }
}

async fn security_headers(mut response: Response) -> Response {
    let headers = response.headers_mut();
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        HeaderName::from_static("permissions-policy"),
        HeaderValue::from_static("camera=(), microphone=(), geolocation=(), payment=()"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(CSP),
    );
    headers
        .entry(CACHE_CONTROL)
        .or_insert(HeaderValue::from_static("no-store"));
    response
}

#[cfg(test)]
mod tests {
    use std::{net::SocketAddr, path::PathBuf, time::Duration};

    use axum::{body::Body, extract::ConnectInfo};
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    use super::*;

    async fn test_state(pin: Option<&str>) -> AppState {
        init_crypto_provider();
        let config = Config {
            dashboard_pin: pin.map(ToOwned::to_owned),
            docker_proxy_url: "http://127.0.0.1:1".to_owned(),
            services_file: PathBuf::from("/nonexistent/serverpulse-test-services.json"),
            backup_log_path: PathBuf::from("/nonexistent/serverpulse-test-backup.log"),
            service_check_interval: Duration::from_secs(3600),
            service_check_timeout: Duration::from_millis(200),
            ..Config::default()
        };

        let docker = DockerClient::new(
            &config.docker_proxy_url,
            config.protected_containers.clone(),
        )
        .expect("docker client");
        let services = Arc::new(
            ServicesMonitor::new(
                config.services_file.clone(),
                config.service_check_interval,
                config.service_check_timeout,
            )
            .await
            .expect("services monitor"),
        );
        let auth = Arc::new(AuthState::new(
            config.dashboard_pin.as_deref(),
            config.session_ttl,
            config.cookie_secure,
        ));
        let backups = BackupReader::new(config.backup_log_path.clone(), config.backup_log_lines);

        AppState {
            config: Arc::new(config),
            auth,
            system: Arc::new(RwLock::new(None)),
            docker,
            backups,
            services,
        }
    }

    async fn send(app: &Router, request: axum::http::Request<Body>) -> Response {
        app.clone().oneshot(request).await.expect("response")
    }

    async fn body_bytes(response: Response) -> Vec<u8> {
        response
            .into_body()
            .collect()
            .await
            .expect("collect body")
            .to_bytes()
            .to_vec()
    }

    async fn body_json(response: Response) -> Value {
        serde_json::from_slice(&body_bytes(response).await).expect("json body")
    }

    fn get_request(uri: &str) -> axum::http::Request<Body> {
        axum::http::Request::builder()
            .uri(uri)
            .body(Body::empty())
            .expect("request")
    }

    fn post_json(uri: &str, body: &str, connect: bool) -> axum::http::Request<Body> {
        let mut request = axum::http::Request::builder()
            .method("POST")
            .uri(uri)
            .header(CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_owned()))
            .expect("request");
        if connect {
            request
                .extensions_mut()
                .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 41000))));
        }
        request
    }

    #[tokio::test]
    async fn serves_embedded_frontend_with_security_headers() {
        let app = build_router(test_state(None).await);

        let index = send(&app, get_request("/")).await;
        assert_eq!(index.status(), StatusCode::OK);
        assert_eq!(
            index.headers().get(CONTENT_TYPE).expect("content type"),
            "text/html; charset=utf-8"
        );
        assert_eq!(
            index
                .headers()
                .get(header::CONTENT_SECURITY_POLICY)
                .expect("csp"),
            CSP
        );
        assert_eq!(
            index
                .headers()
                .get(header::X_FRAME_OPTIONS)
                .expect("x-frame-options"),
            "DENY"
        );
        assert_eq!(
            index
                .headers()
                .get(header::X_CONTENT_TYPE_OPTIONS)
                .expect("nosniff"),
            "nosniff"
        );
        assert_eq!(
            index.headers().get(CACHE_CONTROL).expect("cache"),
            "no-store"
        );
        let html = String::from_utf8(body_bytes(index).await).expect("html");
        assert!(html.contains("<title>ServerPulse"));
        assert!(html.contains("/app.js"));
        assert!(!html.contains("__HTML_APPEND__"));
        assert!(
            !html.contains("style="),
            "CSP forbids inline styles in HTML"
        );

        let css = send(&app, get_request("/app.css")).await;
        assert_eq!(css.status(), StatusCode::OK);
        assert_eq!(
            css.headers().get(CONTENT_TYPE).expect("content type"),
            "text/css; charset=utf-8"
        );
        assert_eq!(css.headers().get(CACHE_CONTROL).expect("cache"), "no-cache");
        let css_body = String::from_utf8(body_bytes(css).await).expect("css");
        assert!(css_body.contains("/*! tailwindcss"));
        assert!(css_body.contains(".container-row"));
        assert!(css_body.len() > 5_000);

        let js = send(&app, get_request("/app.js")).await;
        assert_eq!(js.status(), StatusCode::OK);
        assert_eq!(
            js.headers().get(CONTENT_TYPE).expect("content type"),
            "text/javascript; charset=utf-8"
        );
        let js_body = String::from_utf8(body_bytes(js).await).expect("js");
        assert!(js_body.starts_with("\"use strict\";"));
        assert!(js_body.contains("function applyDocker"));
        assert!(!js_body.contains("__APPEND__"));

        let favicon = send(&app, get_request("/favicon.svg")).await;
        assert_eq!(favicon.status(), StatusCode::OK);
        assert_eq!(
            favicon.headers().get(CONTENT_TYPE).expect("content type"),
            "image/svg+xml"
        );
        let favicon_body = String::from_utf8(body_bytes(favicon).await).expect("favicon");
        assert!(favicon_body.contains("<svg"));
    }

    #[tokio::test]
    async fn protects_api_with_pin_sessions() {
        let app = build_router(test_state(Some("4821")).await);

        let unauthorized = send(&app, get_request("/api/system")).await;
        assert_eq!(unauthorized.status(), StatusCode::UNAUTHORIZED);
        let payload = body_json(unauthorized).await;
        assert_eq!(payload["error"]["code"], "unauthorized");

        let wrong_pin = send(
            &app,
            post_json("/api/auth/login", r#"{"pin":"0000"}"#, true),
        )
        .await;
        assert_eq!(wrong_pin.status(), StatusCode::UNAUTHORIZED);
        let payload = body_json(wrong_pin).await;
        assert_eq!(payload["error"]["code"], "invalid_pin");

        let login = send(
            &app,
            post_json("/api/auth/login", r#"{"pin":"4821"}"#, true),
        )
        .await;
        assert_eq!(login.status(), StatusCode::OK);
        let set_cookie = login
            .headers()
            .get(header::SET_COOKIE)
            .expect("set-cookie")
            .to_str()
            .expect("cookie str")
            .to_owned();
        assert!(set_cookie.contains("HttpOnly"));
        assert!(set_cookie.contains("SameSite=Strict"));
        assert!(set_cookie.contains("Max-Age=43200"));
        assert!(!set_cookie.contains("Secure"));
        let cookie = set_cookie
            .split(';')
            .next()
            .expect("cookie pair")
            .to_owned();

        let status = send(
            &app,
            axum::http::Request::builder()
                .uri("/api/auth/status")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .expect("request"),
        )
        .await;
        assert_eq!(status.status(), StatusCode::OK);
        let payload = body_json(status).await;
        assert_eq!(payload["pin_required"], true);
        assert_eq!(payload["authenticated"], true);

        let system = send(
            &app,
            axum::http::Request::builder()
                .uri("/api/system")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .expect("request"),
        )
        .await;
        assert_eq!(system.status(), StatusCode::SERVICE_UNAVAILABLE);
        let payload = body_json(system).await;
        assert_eq!(payload["error"]["code"], "system_starting");

        let logout = send(
            &app,
            axum::http::Request::builder()
                .method("POST")
                .uri("/api/auth/logout")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .expect("request"),
        )
        .await;
        assert_eq!(logout.status(), StatusCode::OK);
        let cleared = logout
            .headers()
            .get(header::SET_COOKIE)
            .expect("clear cookie")
            .to_str()
            .expect("cookie str");
        assert!(cleared.contains("Max-Age=0"));

        let after_logout = send(
            &app,
            axum::http::Request::builder()
                .uri("/api/system")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .expect("request"),
        )
        .await;
        assert_eq!(after_logout.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn restart_requires_csrf_header_and_valid_id() {
        let app = build_router(test_state(None).await);

        let without_header = send(
            &app,
            axum::http::Request::builder()
                .method("POST")
                .uri("/api/docker/abcdef123456/restart")
                .body(Body::empty())
                .expect("request"),
        )
        .await;
        assert_eq!(without_header.status(), StatusCode::BAD_REQUEST);
        let payload = body_json(without_header).await;
        assert_eq!(payload["error"]["code"], "invalid_request");

        let invalid_id = send(
            &app,
            axum::http::Request::builder()
                .method("POST")
                .uri("/api/docker/abc/restart")
                .header("x-requested-with", "serverpulse")
                .body(Body::empty())
                .expect("request"),
        )
        .await;
        assert_eq!(invalid_id.status(), StatusCode::BAD_REQUEST);
        let payload = body_json(invalid_id).await;
        assert_eq!(payload["error"]["code"], "invalid_container_id");
    }

    #[tokio::test]
    async fn reports_health_fallback_and_invalid_login_body() {
        let app = build_router(test_state(None).await);

        let health = send(&app, get_request("/healthz")).await;
        assert_eq!(health.status(), StatusCode::SERVICE_UNAVAILABLE);
        let payload = body_json(health).await;
        assert_eq!(payload["status"], "starting");
        assert_eq!(payload["version"], env!("CARGO_PKG_VERSION"));

        let missing_api = send(&app, get_request("/api/desconocido")).await;
        assert_eq!(missing_api.status(), StatusCode::NOT_FOUND);
        let payload = body_json(missing_api).await;
        assert_eq!(payload["error"]["code"], "not_found");

        let missing_page = send(&app, get_request("/desconocido")).await;
        assert_eq!(missing_page.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            missing_page
                .headers()
                .get(CONTENT_TYPE)
                .expect("content type"),
            "text/plain; charset=utf-8"
        );
        let body = String::from_utf8(body_bytes(missing_page).await).expect("body");
        assert_eq!(body, "No encontrado");

        let invalid_login = send(&app, post_json("/api/auth/login", "{ roto", true)).await;
        assert_eq!(invalid_login.status(), StatusCode::BAD_REQUEST);
        let payload = body_json(invalid_login).await;
        assert_eq!(payload["error"]["code"], "invalid_body");
    }
}
