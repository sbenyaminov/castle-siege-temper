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
pub mod temper;
pub mod token;
pub mod ui;
pub mod ws;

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
}

pub type Shared = Arc<Gateway>;

pub fn router(gateway: Shared) -> Router {
    Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route("/apps/{app}/auth/guest", post(ws::guest))
        .route("/apps/{app}/ws/{record}/{id}", get(ws::upgrade))
        .route("/apps/{app}/ui", get(ui::index_redirect))
        .route("/apps/{app}/ui/", get(ui::serve_root))
        .route("/apps/{app}/ui/{*path}", get(ui::serve))
        .with_state(gateway)
}
