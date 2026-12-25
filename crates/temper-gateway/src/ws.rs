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
use crate::rules::{AimVerdict, CLOSE_REPLACED};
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

/// What the connection asks its writer to send.
enum Out {
    Text(Arc<str>),
    Close(u16),
}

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
    out: mpsc::Sender<Out>,
    subs: HashMap<RecordKey, Sub>,
    last_ephemeral: HashMap<String, Instant>,
    /// last relayed aim weapon per channel, so a weapon switch skips the rate limit
    last_weapon: HashMap<String, String>,
    /// online flags when this socket arrived, to learn its id from its own presence `connect`
    primary: RecordKey,
}

impl Conn {
    fn send(&self, frame: Arc<str>) {
        let _ = self.out.try_send(Out::Text(frame));
    }

    fn latest(&self, key: &RecordKey) -> Option<serde_json::Value> {
        self.subs.get(key).and_then(|s| s.hub.latest.lock().unwrap_or_else(|e| e.into_inner()).as_ref().map(|s| s.body.clone()))
    }

    /// Joins the record's hub, then sends a FRESH read (never a cached one), so a reconnecting client is consistent.
    async fn subscribe(&mut self, key: RecordKey, last_position: Option<u64>) {
        if self.subs.contains_key(&key) || self.subs.len() >= 8 {
            return;
        }
        let (hub, mut rx) = self.gw.hubs.join(&self.gw, key.clone());
        let out = self.out.clone();
        let me = self.socket_id;
        let (gw, subject, own) = (self.gw.clone(), self.subject.clone(), key == self.primary);
        let watched = key.clone();
        let forward = tokio::spawn(async move {
            loop {
                match rx.recv().await {
                    Ok(Frame { close: Some(code), .. }) => {
                        // 4410 only for sockets whose OWN record closed (a lobby subscription stays open).
                        if own && out.send(Out::Close(code)).await.is_err() {
                            return;
                        }
                    }
                    Ok(Frame { from, text, only, .. }) if from != Some(me) => {
                        if let Some(allowed) = &only {
                            let mine = gw.identities.player(&watched.app, &subject);
                            if !mine.is_some_and(|p| allowed.contains(&p)) {
                                continue;
                            }
                        }
                        if out.send(Out::Text(text)).await.is_err() {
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
            Ok(snap) => {
                // Seed the hub's cached state if its watch loop has not read yet, so relay rules see the room at once.
                if let Some(sub) = self.subs.get(&key) {
                    let mut latest = sub.hub.latest.lock().unwrap_or_else(|e| e.into_inner());
                    if latest.as_ref().is_none_or(|l| l.position < snap.position) {
                        self.gw.config.rules.observe(&key, &snap.body);
                        *latest = Some(snap.clone());
                    }
                }
                self.send(snapshot_frame(&key, &snap, &self.gw.config.rules, reason))
            }
            Err(e) => self.send(error_frame(None, 502, serde_json::Value::String(e))),
        }
    }

    fn presence_move(&self, key: &RecordKey, connect: bool) {
        let Some(p) = self.gw.config.presence.get(&format!("{}/{}", key.app, key.record)) else { return };
        let mv = if connect { p.on_connect.clone() } else { p.on_disconnect.clone() };
        let (gw, token, key, subject) = (self.gw.clone(), self.token.clone(), key.clone(), self.subject.clone());
        tokio::spawn(async move {
            let lock = gw.presence.lock_for(&key, &subject);
            let _guard = lock.lock().await;
            if gw.presence.is_open(&key, &subject) != connect {
                return;
            }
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
                let mut input = input.unwrap_or_else(|| serde_json::json!({}));
                if mv == "set_player_name" && key.record == "GameRoom" {
                    let trimmed = input.get("name").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
                    if trimmed.is_empty() || trimmed.chars().count() > 24 {
                        return self.send(error_frame(Some(&command_id), 400, serde_json::json!({ "code": "BAD_FRAME", "words": "Name must be 1 to 24 characters." })));
                    }
                    let Some(player_id) = gw.identities.player(&key.app, &self.subject) else {
                        return self.send(error_frame(Some(&command_id), 403, serde_json::json!({ "code": "NOT_IN_ROOM", "words": "Join the room first." })));
                    };
                    let snap_pos = self.subs.get(&key).and_then(|s| {
                        let guard = s.hub.latest.lock().unwrap_or_else(|e| e.into_inner());
                        guard.as_ref().filter(|sn| crate::rules::Rules::has_player(&sn.body, &player_id)).map(|sn| sn.position)
                    });
                    let Some(position) = snap_pos else {
                        return self.send(error_frame(Some(&command_id), 403, serde_json::json!({ "code": "NOT_IN_ROOM", "words": "Not a player in this room." })));
                    };
                    gw.config.rules.set_override(&player_id, &trimmed);
                    gw.hubs.rebroadcast(&key, &gw.config.rules);
                    gw.hubs.rebroadcast(&RecordKey { app: key.app.clone(), record: "Lobby".into(), id: "global".into() }, &gw.config.rules);
                    let ack: Arc<str> = serde_json::json!({ "type": "ACK", "commandId": command_id, "position": position, "playerId": player_id }).to_string().into();
                    return self.send(ack);
                }
                if let Some((field, max)) = gw.config.trim_for(&key.app, &mv) {
                    if let Some(v) = input.get(&field).and_then(|v| v.as_str()) {
                        let t = v.trim().to_string();
                        if t.chars().count() > max {
                            return self.send(error_frame(Some(&command_id), 400, serde_json::json!({ "code": "BAD_FRAME", "words": format!("At most {max} characters.") })));
                        }
                        input[&field] = serde_json::Value::String(t);
                    }
                }
                let is_learn_move = gw.config.rules.learn.get(&crate::rules::rk(&key.app, &key.record)).is_some_and(|l| l.iter().any(|(m, _)| *m == mv));
                let known_player = if is_learn_move { gw.identities.player(&key.app, &self.subject) } else { None };
                let learns = is_learn_move && known_player.is_none();
                let before = if learns { self.latest(&key) } else { None };
                let subject = self.subject.clone();
                // Its own task: a slow move never holds up aim frames or other commands.
                tokio::spawn(async move {
                    let submit_name = if is_learn_move {
                        input
                            .get("name")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty() && s.chars().count() <= 24)
                            .map(str::to_string)
                    } else {
                        None
                    };
                    if let (Some(pid), Some(trimmed)) = (known_player.as_deref(), submit_name.as_deref()) {
                        gw.config.rules.set_override(pid, trimmed);
                    }
                    let outcome = gw.temper.make_move(&token, &app_id, &key.record, &key.id, &mv, &input, &command_id).await;
                    let mut ack_player_id = if is_learn_move { known_player.or_else(|| gw.identities.player(&key.app, &subject)) } else { None };
                    if is_learn_move && matches!(outcome, Ok(MoveOutcome::Done { .. })) {
                        let seed_hub = |snap: &crate::temper::Snapshot| {
                            if let Some(hub) = gw.hubs.get(&key) {
                                let mut latest = hub.latest.lock().unwrap_or_else(|e| e.into_inner());
                                if latest.as_ref().is_none_or(|l| l.position < snap.position) {
                                    gw.config.rules.observe(&key, &snap.body);
                                    *latest = Some(snap.clone());
                                }
                            }
                        };
                        // Learn right away, before anyone else can join, which stored player id this credential is.
                        if learns {
                            let hint_name = input.get("name").and_then(|v| v.as_str());
                            if let Ok(snap) = gw.temper.read(&token, &app_id, &key.record, &key.id, None, Duration::from_secs(10)).await {
                                seed_hub(&snap);
                                if let Some(p) = gw.config.rules.learned(&key, &mv, &snap.body, before.as_ref(), hint_name) {
                                    gw.identities.learn(&key.app, &subject, &p);
                                    ack_player_id = Some(p);
                                }
                            }
                        } else if let Some(pid) = ack_player_id.as_deref() {
                            let has_in_latest = gw.hubs.get(&key).is_some_and(|hub| {
                                let latest = hub.latest.lock().unwrap_or_else(|e| e.into_inner());
                                latest.as_ref().is_some_and(|sn| crate::rules::Rules::has_player(&sn.body, pid))
                            });
                            if !has_in_latest {
                                if let Ok(snap) = gw.temper.read(&token, &app_id, &key.record, &key.id, None, Duration::from_secs(10)).await {
                                    seed_hub(&snap);
                                }
                            }
                        }
                        // Keep any previous display-name override in sync with the name submitted on open_room / join,
                        // and rebroadcast room + lobby so stale overrides from earlier rooms can never flash or stick.
                        if let (Some(pid), Some(trimmed)) = (ack_player_id.as_deref(), submit_name.as_deref()) {
                            gw.config.rules.set_override(pid, trimmed);
                            gw.hubs.rebroadcast(&key, &gw.config.rules);
                            gw.hubs.rebroadcast(&RecordKey { app: key.app.clone(), record: "Lobby".into(), id: "global".into() }, &gw.config.rules);
                        }
                    }
                    let frame: Arc<str> = match outcome {
                        Ok(MoveOutcome::Done { position, body }) => {
                            let mut ack = serde_json::json!({ "type": "ACK", "commandId": command_id, "position": position, "result": body });
                            if let Some(pid) = ack_player_id {
                                ack["playerId"] = serde_json::Value::String(pid);
                            }
                            ack.to_string().into()
                        }
                        Ok(MoveOutcome::Refused { status, body }) => error_frame(Some(&command_id), status, body),
                        Err(e) => error_frame(Some(&command_id), 502, serde_json::Value::String(e)),
                    };
                    let _ = out.send(Out::Text(frame)).await;
                });
            }
            ClientMsg::Ephemeral { channel, data, record, id } => {
                let Some(key) = self.target(primary, record, id) else { return };
                if !self.subs.contains_key(&key) {
                    return;
                }
                                let Some(sub) = self.subs.get(&key) else { return };
                if channel.len() > 32 || data.to_string().len() > MAX_EPHEMERAL {
                    return;
                }
                // Aim rules: only the current shooter, only in the active-turn status; hidden shooters reach teammates only.
                let mut only = None;
                let mut from_player = None;
                let latest = sub.hub.latest.lock().unwrap_or_else(|e| e.into_inner()).as_ref().map(|s| s.body.clone());
                let sender = self.gw.identities.player(&key.app, &self.subject);
                match self.gw.config.rules.aim(&key, &channel, sender.as_deref(), latest.as_ref()) {
                    Some(AimVerdict::Drop) => return,
                    Some(AimVerdict::Relay { only: o }) => {
                        only = o.map(Arc::new);
                        from_player = sender;
                    }
                    None => {}
                }
                // Rate limit per socket and channel; extra frames are dropped (an aim line is replaced by the next one).
                // A weapon switch always passes, so others see the new weapon immediately.
                let now = Instant::now();
                let min = Duration::from_millis(self.gw.config.ephemeral_min_ms);
                let weapon = data.get("weapon").and_then(|w| w.as_str()).map(str::to_string);
                let switched = weapon.is_some() && self.last_weapon.get(&channel) != weapon.as_ref();
                if !switched && self.last_ephemeral.get(&channel).is_some_and(|t| now.duration_since(*t) < min) {
                    return;
                }
                self.last_ephemeral.insert(channel.clone(), now);
                if let Some(w) = weapon {
                    self.last_weapon.insert(channel.clone(), w);
                }
                let text: Arc<str> = serde_json::json!({
                    "type": "EPHEMERAL", "record": key.record, "id": key.id, "channel": channel,
                    "from": from_player.clone().unwrap_or_else(|| self.subject.clone()), "data": data,
                })
                .to_string()
                .into();
                let _ = sub.hub.tx.send(Frame { from: Some(self.socket_id), text, only, close: None });
            }
        }
    }
}

async fn run(gw: Shared, socket: WebSocket, primary: RecordKey, subject: String, token: String, last: Option<u64>) {
    let (mut sink, mut stream) = socket.split();
    let (out, mut out_rx) = mpsc::channel::<Out>(512);
    let (close_tx, mut close_rx) = mpsc::unbounded_channel::<u16>();
    // The writer: every outgoing frame goes through here, plus a protocol ping every 25 s so idle sockets stay open.
    // A close request (4409 replaced, 4410 room gone) sends that close code and ends the connection.
    let writer = tokio::spawn(async move {
        let mut ping = tokio::time::interval(Duration::from_secs(25));
        ping.tick().await;
        let code = loop {
            tokio::select! {
                frame = out_rx.recv() => match frame {
                    Some(Out::Text(f)) => if sink.send(Message::Text(Utf8Bytes::from(f.as_ref()))).await.is_err() { break None },
                    Some(Out::Close(c)) => break Some(c),
                    None => break None,
                },
                Some(c) = close_rx.recv() => break Some(c),
                _ = ping.tick() => if sink.send(Message::Ping(Default::default())).await.is_err() { break None },
            }
        };
        let _ = match code {
            Some(c) => sink.send(Message::Close(Some(axum::extract::ws::CloseFrame { code: c, reason: Utf8Bytes::from_static(if c == CLOSE_REPLACED { "Opened elsewhere" } else { "Room closed" }) }))).await,
            None => sink.close().await,
        };
        code
    });
    let mut conn = Conn {
        gw: gw.clone(),
        socket_id: NEXT_SOCKET.fetch_add(1, Ordering::Relaxed),
        subject: subject.clone(),
        token,
        out,
        subs: HashMap::new(),
        last_ephemeral: HashMap::new(),
        last_weapon: HashMap::new(),
        primary: primary.clone(),
    };
    conn.send(serde_json::json!({ "type": "HELLO", "subject": subject, "serverTime": now_millis() }).to_string().into());
    conn.subscribe(primary.clone(), last).await;
    let replaced = gw.config.rules.replace.contains(&crate::rules::rk(&primary.app, &primary.record));
    if replaced {
        for old in gw.sockets.opened(&primary, &subject, conn.socket_id, close_tx.clone()) {
            let _ = old.send(CLOSE_REPLACED);
        }
    }
    let arrived = conn.latest(&primary);
    if gw.identities.player(&primary.app, &subject).is_none() && gw.config.rules.learns(&primary) {
        if let Some(before) = arrived.clone() {
            let (gw2, key2, subject2, token2) = (gw.clone(), primary.clone(), subject.clone(), conn.token.clone());
            tokio::spawn(async move {
                let Some(app_id) = gw2.config.apps.get(&key2.app).cloned() else { return };
                for _ in 0..10 {
                    tokio::time::sleep(Duration::from_millis(150)).await;
                    if gw2.identities.player(&key2.app, &subject2).is_some() {
                        return;
                    }
                    if let Ok(snap) = gw2.temper.read(&token2, &app_id, &key2.record, &key2.id, None, Duration::from_secs(10)).await {
                        if let Some(p) = crate::rules::Rules::came_online(Some(&before), &snap.body) {
                            gw2.identities.learn(&key2.app, &subject2, &p);
                            return;
                        }
                    }
                }
            });
        }
    }
    if let Some(code) = arrived.as_ref().and_then(|b| gw.config.rules.closed_code(&primary, b)) {
        let _ = conn.out.send(Out::Close(code)).await;
    } else if gw.presence.opened(&primary, &subject) {
        conn.presence_move(&primary, true);
    }
    let mut closed_by_us = false;
    loop {
        tokio::select! {
            _ = close_tx.closed() => { closed_by_us = true; break }
            msg = stream.next() => match msg {
                Some(Ok(Message::Text(t))) => conn.on_text(&primary, t.as_str()).await,
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                Some(Ok(_)) => {}
            },
        }
    }
    if replaced {
        gw.sockets.closed(&primary, &subject, conn.socket_id);
    }
    // Counted per socket: a replaced socket closing leaves the player's newer socket counted, so no offline move.
    let _ = closed_by_us;
    if gw.presence.closed(&primary, &subject) {
        conn.presence_move(&primary, false);
    }
    for (_, s) in conn.subs.drain() {
        s.forward.abort();
        gw.hubs.leave(&s.hub);
    }
    drop(conn);
    drop(close_tx);
    let _ = writer.await;
}
