use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr},
    sync::{Mutex, MutexGuard},
    time::{Duration, Instant},
};

use axum::{
    Json,
    extract::{ConnectInfo, Request, State, rejection::JsonRejection},
    http::{
        HeaderMap, HeaderValue,
        header::{COOKIE, SET_COOKIE},
    },
    middleware::Next,
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use subtle::ConstantTimeEq;

use crate::{AppState, error::AppError};

pub const COOKIE_NAME: &str = "serverpulse_session";

const MAX_PIN_LEN: usize = 256;
const MAX_SESSIONS: usize = 128;
const MAX_FAILURES: u32 = 5;
const FAILURE_WINDOW: Duration = Duration::from_secs(60);
const BLOCK_DURATION: Duration = Duration::from_secs(60);
const ATTEMPT_RETENTION: Duration = Duration::from_secs(10 * 60);

#[derive(Debug, Clone)]
struct AttemptWindow {
    failures: u32,
    window_start: Instant,
    blocked_until: Option<Instant>,
}

#[derive(Debug)]
pub struct AuthState {
    pin: Option<Vec<u8>>,
    sessions: Mutex<HashMap<String, Instant>>,
    attempts: Mutex<HashMap<IpAddr, AttemptWindow>>,
    ttl: Duration,
    cookie_secure: bool,
}

impl AuthState {
    pub fn new(pin: Option<&str>, ttl: Duration, cookie_secure: bool) -> Self {
        Self {
            pin: pin.map(|value| value.as_bytes().to_vec()),
            sessions: Mutex::new(HashMap::new()),
            attempts: Mutex::new(HashMap::new()),
            ttl,
            cookie_secure,
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.pin.is_some()
    }

    fn verify_pin(&self, candidate: &str) -> bool {
        match &self.pin {
            Some(expected) => bool::from(expected.as_slice().ct_eq(candidate.as_bytes())),
            None => true,
        }
    }

    fn create_session(&self) -> String {
        self.create_session_at(Instant::now())
    }

    fn create_session_at(&self, now: Instant) -> String {
        let mut bytes = [0u8; 32];
        rand::fill(&mut bytes[..]);
        let token: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();

        let mut sessions = lock(&self.sessions);
        sessions.retain(|_, expires_at| *expires_at > now);
        if sessions.len() >= MAX_SESSIONS
            && let Some(oldest) = sessions
                .iter()
                .min_by_key(|(_, expires_at)| **expires_at)
                .map(|(token, _)| token.clone())
        {
            sessions.remove(&oldest);
        }
        sessions.insert(token.clone(), now + self.ttl);
        token
    }

    fn validate_session(&self, token: &str) -> bool {
        self.validate_session_at(token, Instant::now())
    }

    fn validate_session_at(&self, token: &str, now: Instant) -> bool {
        let mut sessions = lock(&self.sessions);
        match sessions.get(token).copied() {
            Some(expires_at) if expires_at > now => true,
            Some(_) => {
                sessions.remove(token);
                false
            }
            None => false,
        }
    }

    fn remove_session(&self, token: &str) {
        lock(&self.sessions).remove(token);
    }

    pub fn is_authenticated(&self, headers: &HeaderMap) -> bool {
        if !self.is_enabled() {
            return true;
        }
        let Some(token) = session_token_from_headers(headers) else {
            return false;
        };
        self.validate_session(&token)
    }

    fn check_blocked(&self, ip: IpAddr) -> Option<u64> {
        self.check_blocked_at(ip, Instant::now())
    }

    fn check_blocked_at(&self, ip: IpAddr, now: Instant) -> Option<u64> {
        let attempts = lock(&self.attempts);
        let entry = attempts.get(&ip)?;
        let until = entry.blocked_until?;
        if now < until {
            Some(ceil_secs(until - now))
        } else {
            drop(attempts);
            lock(&self.attempts).remove(&ip);
            None
        }
    }

    fn record_failure(&self, ip: IpAddr) -> Option<u64> {
        self.record_failure_at(ip, Instant::now())
    }

    fn record_failure_at(&self, ip: IpAddr, now: Instant) -> Option<u64> {
        let mut attempts = lock(&self.attempts);
        attempts.retain(|_, entry| {
            now.saturating_duration_since(entry.window_start) < ATTEMPT_RETENTION
                && entry.blocked_until.is_none_or(|until| until > now)
        });

        let entry = attempts.entry(ip).or_insert(AttemptWindow {
            failures: 0,
            window_start: now,
            blocked_until: None,
        });

        if now.saturating_duration_since(entry.window_start) >= FAILURE_WINDOW {
            entry.failures = 0;
            entry.window_start = now;
        }

        entry.failures += 1;
        if entry.failures >= MAX_FAILURES {
            entry.failures = 0;
            entry.window_start = now;
            entry.blocked_until = Some(now + BLOCK_DURATION);
            Some(BLOCK_DURATION.as_secs())
        } else {
            None
        }
    }

    fn clear_failures(&self, ip: IpAddr) {
        lock(&self.attempts).remove(&ip);
    }

    fn session_cookie(&self, token: &str) -> String {
        let mut cookie = format!(
            "{COOKIE_NAME}={token}; HttpOnly; SameSite=Strict; Path=/; Max-Age={}",
            self.ttl.as_secs()
        );
        if self.cookie_secure {
            cookie.push_str("; Secure");
        }
        cookie
    }

    fn clear_cookie(&self) -> String {
        let mut cookie = format!("{COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0");
        if self.cookie_secure {
            cookie.push_str("; Secure");
        }
        cookie
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn ceil_secs(duration: Duration) -> u64 {
    let secs = duration.as_secs();
    if duration.subsec_nanos() > 0 {
        secs.saturating_add(1)
    } else {
        secs.max(1)
    }
}

fn session_token_from_headers(headers: &HeaderMap) -> Option<String> {
    for header in headers.get_all(COOKIE) {
        let Ok(raw) = header.to_str() else {
            continue;
        };
        for pair in raw.split(';') {
            let Some((name, value)) = pair.trim().split_once('=') else {
                continue;
            };
            if name.trim() == COOKIE_NAME {
                let token = value.trim();
                if !token.is_empty() {
                    return Some(token.to_owned());
                }
            }
        }
    }
    None
}

#[derive(Serialize)]
pub struct AuthStatus {
    pub pin_required: bool,
    pub authenticated: bool,
}

pub async fn status_handler(State(state): State<AppState>, headers: HeaderMap) -> Json<AuthStatus> {
    Json(AuthStatus {
        pin_required: state.auth.is_enabled(),
        authenticated: state.auth.is_authenticated(&headers),
    })
}

#[derive(Deserialize)]
pub struct LoginRequest {
    pub pin: String,
}

pub async fn login_handler(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    payload: Result<Json<LoginRequest>, JsonRejection>,
) -> Result<Response, AppError> {
    let Json(payload) = payload.map_err(|_| {
        AppError::bad_request(
            "invalid_body",
            "Se esperaba un cuerpo JSON con el campo pin.",
        )
    })?;

    if !state.auth.is_enabled() {
        return Ok(Json(json!({ "ok": true })).into_response());
    }

    let ip = peer.ip();
    if let Some(retry_after) = state.auth.check_blocked(ip) {
        return Err(AppError::too_many_requests(retry_after));
    }

    if payload.pin.len() > MAX_PIN_LEN || !state.auth.verify_pin(&payload.pin) {
        if let Some(retry_after) = state.auth.record_failure(ip) {
            return Err(AppError::too_many_requests(retry_after));
        }
        return Err(AppError::invalid_pin());
    }

    state.auth.clear_failures(ip);
    let token = state.auth.create_session();
    let cookie = HeaderValue::from_str(&state.auth.session_cookie(&token))
        .map_err(|_| AppError::internal("No se pudo construir la cookie de sesión"))?;

    let mut response = Json(json!({ "ok": true })).into_response();
    response.headers_mut().insert(SET_COOKIE, cookie);
    Ok(response)
}

pub async fn logout_handler(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Some(token) = session_token_from_headers(&headers) {
        state.auth.remove_session(&token);
    }

    let mut response = Json(json!({ "ok": true })).into_response();
    if let Ok(cookie) = HeaderValue::from_str(&state.auth.clear_cookie()) {
        response.headers_mut().insert(SET_COOKIE, cookie);
    }
    response
}

pub async fn require_auth(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Result<Response, AppError> {
    if state.auth.is_authenticated(request.headers()) {
        Ok(next.run(request).await)
    } else {
        Err(AppError::unauthorized())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn auth(pin: Option<&str>) -> AuthState {
        AuthState::new(pin, Duration::from_secs(3600), false)
    }

    #[test]
    fn verifies_pin_in_constant_time_comparison() {
        let state = auth(Some("4821"));
        assert!(state.verify_pin("4821"));
        assert!(!state.verify_pin("4822"));
        assert!(!state.verify_pin("48210"));
        assert!(auth(None).verify_pin("cualquier-cosa"));
    }

    #[test]
    fn creates_and_expires_sessions() {
        let state = auth(Some("4821"));
        let start = Instant::now();
        let token = state.create_session_at(start);
        assert_eq!(token.len(), 64);
        assert!(state.validate_session_at(&token, start + Duration::from_secs(10)));
        assert!(!state.validate_session_at(&token, start + Duration::from_secs(3600)));
        assert!(!state.validate_session_at(&token, start + Duration::from_secs(3601)));
    }

    #[test]
    fn cookie_flags_follow_configuration() {
        let state = auth(Some("4821"));
        let cookie = state.session_cookie("abc");
        assert!(cookie.contains("HttpOnly"));
        assert!(cookie.contains("SameSite=Strict"));
        assert!(cookie.contains("Max-Age=3600"));
        assert!(!cookie.contains("Secure"));

        let secure = AuthState::new(Some("4821"), Duration::from_secs(60), true);
        assert!(secure.session_cookie("abc").contains("Secure"));
        assert!(secure.clear_cookie().contains("Max-Age=0"));
    }

    #[test]
    fn extracts_cookie_from_headers() {
        let mut headers = HeaderMap::new();
        headers.insert(
            COOKIE,
            HeaderValue::from_static("other=1; serverpulse_session=deadbeef; theme=dark"),
        );
        assert_eq!(
            session_token_from_headers(&headers).as_deref(),
            Some("deadbeef")
        );
        assert!(session_token_from_headers(&HeaderMap::new()).is_none());
    }

    #[test]
    fn blocks_after_repeated_failures_and_recovers() {
        let state = auth(Some("4821"));
        let ip: IpAddr = "192.168.1.50".parse().expect("ip");
        let base = Instant::now();

        for attempt in 0..4 {
            assert!(
                state
                    .record_failure_at(ip, base + Duration::from_secs(attempt))
                    .is_none()
            );
        }
        assert!(
            state
                .check_blocked_at(ip, base + Duration::from_secs(4))
                .is_none()
        );
        assert_eq!(
            state.record_failure_at(ip, base + Duration::from_secs(4)),
            Some(BLOCK_DURATION.as_secs())
        );
        assert!(
            state
                .check_blocked_at(ip, base + Duration::from_secs(5))
                .is_some()
        );
        assert!(
            state
                .check_blocked_at(ip, base + Duration::from_secs(64))
                .is_none()
        );
        assert!(
            state
                .check_blocked_at(ip, base + Duration::from_secs(65))
                .is_none()
        );
    }

    #[test]
    fn failures_outside_window_do_not_accumulate() {
        let state = auth(Some("4821"));
        let ip: IpAddr = "10.0.0.8".parse().expect("ip");
        let base = Instant::now();
        for attempt in 0..4 {
            assert!(
                state
                    .record_failure_at(ip, base + Duration::from_secs(attempt * 30))
                    .is_none()
            );
        }
        // The last failure is 90 s after the first, so the window has reset.
        assert!(
            state
                .record_failure_at(ip, base + Duration::from_secs(125))
                .is_none()
        );
    }
}
