//! The WebSocket endpoint and the guest sign-in. Wire protocol (JSON text frames):
//!
//! client -> gateway                                       gateway -> client
//!   {"type":"MOVE","commandId","move","input"?,"record"?,"id"?}   {"type":"HELLO","subject","serverTime"}
//!   {"type":"EPHEMERAL","channel","data","record"?,"id"?}         {"type":"SNAPSHOT","record","id","position","data","serverTime","reason"}
//!   {"type":"SUBSCRIBE","record","id","lastPosition"?}            {"type":"ACK","commandId","position"}
//!   {"type":"UNSUBSCRIBE","record","id"}                          {"type":"ERROR","commandId"?,"status","error"}
//!   {"type":"PING"}                                               {"type":"EPHEMERAL","record","id","channel","from","data"}
//!                                                                 {"type":"PONG","serverTime"}
//! A MOVE/EPHEMERAL without record/id targets the socket's own record (the one in its URL).

use crate::hub::{snapshot_frame, Frame, Hub, RecordKey};
use crate::temper::{safe_id, MoveOutcome};
use crate::token::{now_millis, random_hex};
use crate::Shared;
use axum::extract::ws::{Message, Utf8Bytes, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, mpsc};
use tokio::task::JoinHandle;

static NEXT_SOCKET: AtomicU64 = AtomicU64::new(1);
const MAX_FRAME: usize = 16 * 1024;
const MAX_EPHEMERAL: usize = 2 * 1024;

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "UPPERCASE")]
enum ClientMsg {
    Move {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "move")]
        mv: String,
        input: Option<serde_json::Value>,
        record: Option<String>,
        id: Option<String>,
    },
    Ephemeral { channel: String, data: serde_json::Value, record: Option<String>, id: Option<String> },
    Subscribe {
        record: String,
        id: String,
        #[serde(rename = "lastPosition")]
        last_position: Option<u64>,
    },
    Unsubscribe { record: String, id: String },
    Ping,
}

fn command_id_ok(s: &str) -> bool {
    (8..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
fn move_name_ok(s: &str) -> bool {
    !s.is_empty() && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

fn error_frame(command_id: Option<&str>, status: u16, error: serde_json::Value) -> Arc<str> {
    serde_json::json!({ "type": "ERROR", "commandId": command_id, "status": status, "error": error }).to_string().into()
}

// ───────────────────────────── guest sign-in ─────────────────────────────

#[derive(Deserialize, Default)]
pub struct GuestIn {
    /// a credential this gateway issued before: its subject is kept (same player after a refresh)
    previous: Option<String>,
}

pub async fn guest(State(gw): State<Shared>, Path(app): Path<String>, body: Option<Json<GuestIn>>) -> Response {
    if !gw.config.apps.contains_key(&app) {
        return (StatusCode::NOT_FOUND, "no such app").into_response();
    }
    let previous = body.and_then(|Json(b)| b.previous);
    let subject = previous.and_then(|t| gw.issuer.verify(&t)).map(|c| c.sub).filter(|s| s.starts_with("guest-"));
    let subject = subject.unwrap_or_else(|| format!("guest-{}", random_hex(12)));
    let ttl = gw.config.guest_ttl_secs;
    let token = gw.issuer.sign(&subject, ttl);
    Json(serde_json::json!({ "token": token, "subject": subject, "expiresAt": (crate::token::now_secs() + ttl) * 1000 })).into_response()
}

// ───────────────────────────── WebSocket ─────────────────────────────

pub async fn upgrade(
    State(gw): State<Shared>,
    Path((app, record, id)): Path<(String, String, String)>,
    Query(q): Query<HashMap<String, String>>,
    ws: WebSocketUpgrade,
) -> Response {
    if !gw.config.apps.contains_key(&app) || !safe_id(&record) || !safe_id(&id) {
        return (StatusCode::NOT_FOUND, "no such record").into_response();
    }
    let Some(token) = q.get("token").cloned() else { return (StatusCode::UNAUTHORIZED, "token required").into_response() };
    let Some(claims) = gw.issuer.verify(&token) else { return (StatusCode::UNAUTHORIZED, "bad token").into_response() };
    let last = q.get("lastPosition").and_then(|v| v.parse::<u64>().ok());
    let key = RecordKey { app, record, id };
    ws.max_message_size(MAX_FRAME).on_upgrade(move |socket| run(gw, socket, key, claims.sub, token, last))
}

struct Sub {
    hub: Arc<Hub>,
    forward: JoinHandle<()>,
}

struct Conn {
    gw: Shared,
    socket_id: u64,
    subject: String,
    token: String,
    out: mpsc::Sender<Arc<str>>,
    subs: HashMap<RecordKey, Sub>,
    last_ephemeral: HashMap<String, Instant>,
}

impl Conn {
    fn send(&self, frame: Arc<str>) {
        let _ = self.out.try_send(frame);
    }

    /// Joins the record's hub, then sends a FRESH read (never a cached one), so a reconnecting client is consistent.
    async fn subscribe(&mut self, key: RecordKey, last_position: Option<u64>) {
        if self.subs.contains_key(&key) || self.subs.len() >= 8 {
            return;
        }
        let (hub, mut rx) = self.gw.hubs.join(&self.gw, key.clone());
        let out = self.out.clone();
        let me = self.socket_id;
        let forward = tokio::spawn(async move {
            loop {
                match rx.recv().await {
                    Ok(Frame { from, text }) if from != Some(me) => {
                        if out.send(text).await.is_err() {
                            return;
                        }
                    }
                    Ok(_) => {}
                    Err(broadcast::error::RecvError::Lagged(_)) => {}
                    Err(broadcast::error::RecvError::Closed) => return,
                }
            }
        });
        self.subs.insert(key.clone(), Sub { hub, forward });
        let Some(app_id) = self.gw.config.apps.get(&key.app).cloned() else { return };
        let reason = if last_position.is_some() { "reconnect" } else { "subscribe" };
        match self.gw.temper.read(&self.token, &app_id, &key.record, &key.id, None, Duration::from_secs(30)).await {
            Ok(snap) => self.send(snapshot_frame(&key, &snap, reason)),
            Err(e) => self.send(error_frame(None, 502, serde_json::Value::String(e))),
        }
    }

    fn presence_move(&self, key: &RecordKey, connect: bool) {
        let Some(p) = self.gw.config.presence.get(&format!("{}/{}", key.app, key.record)) else { return };
        let mv = if connect { p.on_connect.clone() } else { p.on_disconnect.clone() };
        let (gw, token, key) = (self.gw.clone(), self.token.clone(), key.clone());
        tokio::spawn(async move {
            let Some(app_id) = gw.config.apps.get(&key.app) else { return };
            let idem = format!("presence-{}", random_hex(12));
            let _ = gw.temper.make_move(&token, app_id, &key.record, &key.id, &mv, &serde_json::json!({}), &idem).await;
        });
    }

    fn target(&self, primary: &RecordKey, record: Option<String>, id: Option<String>) -> Option<RecordKey> {
        match (record, id) {
            (None, None) => Some(primary.clone()),
            (Some(r), Some(i)) if safe_id(&r) && safe_id(&i) => Some(RecordKey { app: primary.app.clone(), record: r, id: i }),
            _ => None,
        }
    }

    async fn on_text(&mut self, primary: &RecordKey, text: &str) {
        let msg: ClientMsg = match serde_json::from_str(text) {
            Ok(m) => m,
            Err(e) => return self.send(error_frame(None, 400, serde_json::Value::String(e.to_string()))),
        };
        match msg {
            ClientMsg::Ping => self.send(serde_json::json!({ "type": "PONG", "serverTime": now_millis() }).to_string().into()),
            ClientMsg::Subscribe { record, id, last_position } => {
                if let Some(key) = self.target(primary, Some(record), Some(id)) {
                    self.subscribe(key, last_position).await;
                }
            }
            ClientMsg::Unsubscribe { record, id } => {
                let key = RecordKey { app: primary.app.clone(), record, id };
                if &key != primary {
                    if let Some(s) = self.subs.remove(&key) {
                        s.forward.abort();
                        self.gw.hubs.leave(&s.hub);
                    }
                }
            }
            ClientMsg::Move { command_id, mv, input, record, id } => {
                if !command_id_ok(&command_id) || !move_name_ok(&mv) {
                    return self.send(error_frame(Some(&command_id).filter(|c| command_id_ok(c)).map(|s| s.as_str()), 400, "bad commandId or move".into()));
                }
                let Some(key) = self.target(primary, record, id) else { return self.send(error_frame(Some(&command_id), 400, "bad record".into())) };
                let Some(app_id) = self.gw.config.apps.get(&key.app).cloned() else { return };
                let (gw, token, out) = (self.gw.clone(), self.token.clone(), self.out.clone());
                let input = input.unwrap_or_else(|| serde_json::json!({}));
                // Its own task: a slow move never holds up aim frames or other commands.
                tokio::spawn(async move {
                    let frame: Arc<str> = match gw.temper.make_move(&token, &app_id, &key.record, &key.id, &mv, &input, &command_id).await {
                        Ok(MoveOutcome::Done { position, body }) => {
                            serde_json::json!({ "type": "ACK", "commandId": command_id, "position": position, "result": body }).to_string().into()
                        }
                        Ok(MoveOutcome::Refused { status, body }) => error_frame(Some(&command_id), status, body),
                        Err(e) => error_frame(Some(&command_id), 502, serde_json::Value::String(e)),
                    };
                    let _ = out.send(frame).await;
                });
            }
            ClientMsg::Ephemeral { channel, data, record, id } => {
                let Some(key) = self.target(primary, record, id) else { return };
                let Some(sub) = self.subs.get(&key) else { return };
                if channel.len() > 32 || data.to_string().len() > MAX_EPHEMERAL {
                    return;
                }
                // Rate limit per socket and channel; extra frames are dropped (an aim line is replaced by the next one).
                let now = Instant::now();
                let min = Duration::from_millis(self.gw.config.ephemeral_min_ms);
                if self.last_ephemeral.get(&channel).is_some_and(|t| now.duration_since(*t) < min) {
                    return;
                }
                self.last_ephemeral.insert(channel.clone(), now);
                let text: Arc<str> = serde_json::json!({
                    "type": "EPHEMERAL", "record": key.record, "id": key.id, "channel": channel, "from": self.subject, "data": data,
                })
                .to_string()
                .into();
                let _ = sub.hub.tx.send(Frame { from: Some(self.socket_id), text });
            }
        }
    }
}

async fn run(gw: Shared, socket: WebSocket, primary: RecordKey, subject: String, token: String, last: Option<u64>) {
    let (mut sink, mut stream) = socket.split();
    let (out, mut out_rx) = mpsc::channel::<Arc<str>>(512);
    // The writer: every outgoing frame goes through here, plus a protocol ping every 25 s so idle sockets stay open.
    let writer = tokio::spawn(async move {
        let mut ping = tokio::time::interval(Duration::from_secs(25));
        ping.tick().await;
        loop {
            tokio::select! {
                frame = out_rx.recv() => match frame {
                    Some(f) => if sink.send(Message::Text(Utf8Bytes::from(f.as_ref()))).await.is_err() { return },
                    None => { let _ = sink.close().await; return }
                },
                _ = ping.tick() => if sink.send(Message::Ping(Default::default())).await.is_err() { return },
            }
        }
    });
    let mut conn = Conn {
        gw: gw.clone(),
        socket_id: NEXT_SOCKET.fetch_add(1, Ordering::Relaxed),
        subject: subject.clone(),
        token,
        out,
        subs: HashMap::new(),
        last_ephemeral: HashMap::new(),
    };
    conn.send(serde_json::json!({ "type": "HELLO", "subject": subject, "serverTime": now_millis() }).to_string().into());
    conn.subscribe(primary.clone(), last).await;
    if gw.presence.opened(&primary, &subject) {
        conn.presence_move(&primary, true);
    }
    while let Some(Ok(msg)) = stream.next().await {
        match msg {
            Message::Text(t) => conn.on_text(&primary, t.as_str()).await,
            Message::Close(_) => break,
            _ => {}
        }
    }
    if gw.presence.closed(&primary, &subject) {
        conn.presence_move(&primary, false);
    }
    for (_, s) in conn.subs.drain() {
        s.forward.abort();
        gw.hubs.leave(&s.hub);
    }
    drop(conn);
    let _ = writer.await;
}
