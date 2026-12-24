//! temper-gateway: a GENERIC realtime edge for any Temper app. It runs beside `temper-serve` and never changes it.
//!
//! What it adds, all over plain public Temper HTTP (reads, moves, `x-temper-min-position`):
//!   * `GET  /apps/{app}/ws/{Record}/{id}`  a WebSocket per record: a fresh SNAPSHOT on (re)connect (`?lastPosition=N`),
//!     a SNAPSHOT pushed to every subscriber on each commit, client MOVEs forwarded as
//!     `POST /apps/{app}/tdata/{Record}('{id}')/App.{move}` with `Idempotency-Key: commandId` and answered ACK / ERROR,
//!     extra SUBSCRIBEs (e.g. a lobby) on the same socket, and an EPHEMERAL relay (aim lines) that never touches the log.
//!   * `POST /apps/{app}/auth/guest`  ES256 guest credentials for the tenant's registered site issuer.
//!   * `GET  /apps/{app}/ui/*`         the app's static UI, with content types and a single-page-app fallback.
//!
//! For beginners: Temper is the source of truth. The gateway keeps NO game state; it only (1) watches each record with a
//! long-poll read ("tell me when position > N"), (2) fans the answer out to the sockets watching it, and (3) turns socket
//! messages into ordinary Temper moves made AS the signed-in player (their own credential), so Temper's guards and Cedar
//! rules decide everything. If the gateway crashes, nothing is lost: clients reconnect and get a fresh snapshot.

pub mod config;
pub mod hub;
pub mod rules;
pub mod temper;
pub mod token;
pub mod ui;
pub mod ws;

use axum::extract::{Query, State};
use axum::routing::{get, post};
use axum::Router;
use std::sync::Arc;

pub use config::Config;

/// Everything the handlers share.
pub struct Gateway {
    pub config: Config,
    pub temper: temper::Temper,
    pub issuer: token::Issuer,
    pub hubs: hub::Hubs,
    pub presence: hub::Presence,
    pub sockets: hub::Sockets,
    pub identities: hub::Identities,
}

pub type Shared = Arc<Gateway>;

/// GET /api/games/leaderboard: the path the reused lobby UI already calls (configured with --leaderboard).
async fn leaderboard_alias(State(gw): State<Shared>, Query(q): Query<std::collections::HashMap<String, String>>) -> axum::response::Response {
    leaderboard(&gw, "/api/games/leaderboard", q.get("slug").cloned()).await
}

/// Any other configured --leaderboard path, e.g. /apps/castle-siege/api/leaderboard.
async fn leaderboard_fallback(State(gw): State<Shared>, req: axum::extract::Request) -> axum::response::Response {
    use axum::response::IntoResponse;
    if req.method() == axum::http::Method::GET && gw.config.rules.leaderboards.contains_key(req.uri().path()) {
        let slug = req.uri().query().and_then(|q| q.split('&').find_map(|kv| kv.strip_prefix("slug=").map(str::to_string)));
        return leaderboard(&gw, req.uri().path(), slug).await;
    }
    (axum::http::StatusCode::NOT_FOUND, "not found").into_response()
}

async fn leaderboard(gw: &Shared, path: &str, slug: Option<String>) -> axum::response::Response {
    use axum::response::IntoResponse;
    let Some(lb) = gw.config.rules.leaderboards.get(path) else { return (axum::http::StatusCode::NOT_FOUND, "not found").into_response() };
    let Some(app_id) = gw.config.apps.get(&lb.app) else { return (axum::http::StatusCode::NOT_FOUND, "no such app").into_response() };
    let Some(token) = gw.hubs.reader_token(gw) else { return (axum::http::StatusCode::INTERNAL_SERVER_ERROR, "no reader").into_response() };
    // Nobody has finished a match yet: the record does not exist, and the board is simply empty.
    match gw.temper.read(&token, app_id, &lb.record, &lb.id, None, std::time::Duration::from_secs(10)).await {
        Ok(snap) => axum::Json(rules::leaderboard_json(lb, &gw.config.rules, &slug.unwrap_or_else(|| lb.app.clone()), &snap.body)).into_response(),
        Err(e) => (axum::http::StatusCode::BAD_GATEWAY, e).into_response(),
    }
}

pub fn router(gateway: Shared) -> Router {
    Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route("/apps/{app}/auth/guest", post(ws::guest))
        .route("/apps/{app}/ws/{record}/{id}", get(ws::upgrade))
        .route("/apps/{app}/ui", get(ui::index_redirect))
        .route("/apps/{app}/ui/", get(ui::serve_root))
        .route("/apps/{app}/ui/{*path}", get(ui::serve))
        .route("/api/games/leaderboard", get(leaderboard_alias))
        .fallback(leaderboard_fallback)
        .with_state(gateway)
}
