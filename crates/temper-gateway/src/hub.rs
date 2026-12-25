//! One hub per watched record: a single long-poll loop against Temper, fanned out to every socket watching it.
//!
//! For beginners: instead of each socket asking Temper "anything new?", ONE task per record asks
//! "answer me when this record's log position passes N" (`x-temper-min-position`). When Temper answers, the hub stores
//! the snapshot and broadcasts it. While anyone watches, the loop never stops, so the room's actor stays warm (that is the
//! keep-alive); when the last socket leaves, the loop ends by itself within one keep-alive period.

use crate::temper::Snapshot;
use crate::token::now_millis;
use crate::Shared;
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{broadcast, mpsc};

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct RecordKey {
    /// the readable app name from the URL
    pub app: String,
    pub record: String,
    pub id: String,
}

/// A frame on a hub's channel. `from` is the socket that sent an EPHEMERAL frame (it does not get its own echo).
#[derive(Clone, Debug)]
pub struct Frame {
    pub from: Option<u64>,
    pub text: Arc<str>,
    /// Some(player ids) when only these players may receive the frame (a private aim relay); None = everyone.
    pub only: Option<Arc<Vec<String>>>,
    /// Some(close code) asks every socket whose own record is this hub's record to close with that code.
    pub close: Option<u16>,
}

impl Frame {
    pub fn plain(from: Option<u64>, text: Arc<str>) -> Frame {
        Frame { from, text, only: None, close: None }
    }
}

pub struct Hub {
    pub key: RecordKey,
    pub tx: broadcast::Sender<Frame>,
    pub latest: Mutex<Option<Snapshot>>,
    subscribers: AtomicUsize,
}

/// Live sockets by (their own record, subject), so a newer socket of the same player can replace the older one (4409).
#[derive(Default)]
pub struct Sockets {
    live: Mutex<HashMap<(RecordKey, String), Vec<(u64, mpsc::UnboundedSender<u16>)>>>,
}

impl Sockets {
    /// Registers a socket; returns the closers of this player's older sockets on the same record.
    pub fn opened(&self, key: &RecordKey, subject: &str, id: u64, closer: mpsc::UnboundedSender<u16>) -> Vec<mpsc::UnboundedSender<u16>> {
        let mut m = self.live.lock().unwrap_or_else(|e| e.into_inner());
        let v = m.entry((key.clone(), subject.to_string())).or_default();
        let old = v.iter().map(|(_, c)| c.clone()).collect();
        v.push((id, closer));
        old
    }
    pub fn closed(&self, key: &RecordKey, subject: &str, id: u64) {
        let mut m = self.live.lock().unwrap_or_else(|e| e.into_inner());
        let k = (key.clone(), subject.to_string());
        if let Some(v) = m.get_mut(&k) {
            v.retain(|(i, _)| *i != id);
            if v.is_empty() {
                m.remove(&k);
            }
        }
    }
}

/// (app, credential subject) -> the player id Temper stores for that person (a pseudonym the gateway cannot compute).
/// Learned from the player's own moves; used to check who may relay or receive aim frames.
#[derive(Default)]
pub struct Identities {
    map: Mutex<HashMap<(String, String), String>>,
}

impl Identities {
    pub fn learn(&self, app: &str, subject: &str, player: &str) {
        if !player.is_empty() {
            self.map.lock().unwrap_or_else(|e| e.into_inner()).insert((app.to_string(), subject.to_string()), player.to_string());
        }
    }
    pub fn player(&self, app: &str, subject: &str) -> Option<String> {
        self.map.lock().unwrap_or_else(|e| e.into_inner()).get(&(app.to_string(), subject.to_string())).cloned()
    }
}

#[derive(Default)]
pub struct Hubs {
    map: Mutex<HashMap<RecordKey, Arc<Hub>>>,
    reader: Mutex<Option<(String, u64)>>,
}

/// Counts each player's open sockets per record, so presence moves fire on the first open and the last close only,
/// and serializes connect/disconnect HTTP moves per (record, subject) so an older disconnect can never outrun a newer connect.
#[derive(Default)]
pub struct Presence {
    open: Mutex<HashMap<(RecordKey, String), usize>>,
    locks: Mutex<HashMap<(RecordKey, String), Arc<tokio::sync::Mutex<()>>>>,
}

impl Presence {
    /// true when this is the subject's first socket on the record
    pub fn opened(&self, key: &RecordKey, subject: &str) -> bool {
        let mut m = self.open.lock().unwrap_or_else(|e| e.into_inner());
        let n = m.entry((key.clone(), subject.to_string())).or_insert(0);
        *n += 1;
        *n == 1
    }
    /// true when this was the subject's last socket on the record
    pub fn closed(&self, key: &RecordKey, subject: &str) -> bool {
        let mut m = self.open.lock().unwrap_or_else(|e| e.into_inner());
        let k = (key.clone(), subject.to_string());
        match m.get_mut(&k) {
            Some(n) if *n > 1 => {
                *n -= 1;
                false
            }
            Some(_) => {
                m.remove(&k);
                true
            }
            None => false,
        }
    }
    pub fn is_open(&self, key: &RecordKey, subject: &str) -> bool {
        let m = self.open.lock().unwrap_or_else(|e| e.into_inner());
        m.get(&(key.clone(), subject.to_string())).copied().unwrap_or(0) > 0
    }
    pub fn lock_for(&self, key: &RecordKey, subject: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.locks.lock().unwrap_or_else(|e| e.into_inner());
        if locks.len() > 256 {
            let open = self.open.lock().unwrap_or_else(|e| e.into_inner());
            locks.retain(|k, v| open.contains_key(k) || Arc::strong_count(v) > 1);
        }
        locks.entry((key.clone(), subject.to_string())).or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))).clone()
    }
}

pub fn snapshot_frame(key: &RecordKey, snap: &Snapshot, rules: &crate::rules::Rules, reason: &str) -> Arc<str> {
    let data = rules.rewrite_body(key, &snap.body);
    serde_json::json!({
        "type": "SNAPSHOT", "record": key.record, "id": key.id, "position": snap.position,
        "data": data, "serverTime": now_millis(), "reason": reason,
    })
    .to_string()
    .into()
}

impl Hubs {
    /// The gateway's own read credential (renewed well before it expires).
    pub fn reader_token(&self, gw: &Shared) -> Option<String> {
        let mut r = self.reader.lock().unwrap_or_else(|e| e.into_inner());
        let now = crate::token::now_secs();
        if let Some((t, exp)) = r.as_ref() {
            if *exp > now + 600 {
                return Some(t.clone());
            }
        }
        let t = gw.issuer.sign(&gw.config.reader_subject, 3600);
        *r = Some((t.clone(), now + 3600));
        Some(t)
    }

    /// Joins (or starts) the record's hub. Call `leave` exactly once for every `join`.
    pub fn join(&self, gw: &Shared, key: RecordKey) -> (Arc<Hub>, broadcast::Receiver<Frame>) {
        let mut map = self.map.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(h) = map.get(&key) {
            h.subscribers.fetch_add(1, Ordering::SeqCst);
            return (h.clone(), h.tx.subscribe());
        }
        let (tx, rx) = broadcast::channel(256);
        let hub = Arc::new(Hub { key: key.clone(), tx, latest: Mutex::new(None), subscribers: AtomicUsize::new(1) });
        map.insert(key, hub.clone());
        tokio::spawn(watch(gw.clone(), hub.clone()));
        (hub, rx)
    }

    pub fn leave(&self, hub: &Hub) {
        hub.subscribers.fetch_sub(1, Ordering::SeqCst);
    }

    /// Removes the hub if nobody watches it; returns true when removed (the watch loop then ends).
    fn retire_if_idle(&self, hub: &Arc<Hub>) -> bool {
        let mut map = self.map.lock().unwrap_or_else(|e| e.into_inner());
        if hub.subscribers.load(Ordering::SeqCst) == 0 {
            if map.get(&hub.key).is_some_and(|h| Arc::ptr_eq(h, hub)) {
                map.remove(&hub.key);
            }
            return true;
        }
        false
    }

    pub fn get(&self, key: &RecordKey) -> Option<Arc<Hub>> {
        self.map.lock().unwrap_or_else(|e| e.into_inner()).get(key).cloned()
    }

    pub fn rebroadcast(&self, key: &RecordKey, rules: &crate::rules::Rules) {
        let Some(hub) = self.get(key) else { return };
        let snap = hub.latest.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if let Some(snap) = snap {
            let frame = snapshot_frame(key, &snap, rules, "commit");
            let _ = hub.tx.send(Frame::plain(None, frame));
        }
    }

    pub fn active(&self) -> usize {
        self.map.lock().map(|m| m.len()).unwrap_or(0)
    }
}

/// The long-poll loop of one hub.
async fn watch(gw: Shared, hub: Arc<Hub>) {
    let Some(app_id) = gw.config.apps.get(&hub.key.app).cloned() else { return };
    let wait = Duration::from_millis(gw.config.keepalive_ms);
    let mut last: u64 = 0;
    loop {
        if gw.hubs.retire_if_idle(&hub) {
            return;
        }
        let Some(token) = gw.hubs.reader_token(&gw) else {
            tokio::time::sleep(Duration::from_secs(1)).await;
            continue;
        };
        match gw.temper.read(&token, &app_id, &hub.key.record, &hub.key.id, Some(last + 1), wait).await {
            Ok(snap) if snap.position > last => {
                last = snap.position;
                gw.config.rules.observe(&hub.key, &snap.body);
                let frame = snapshot_frame(&hub.key, &snap, &gw.config.rules, "commit");
                let closed = gw.config.rules.closed_code(&hub.key, &snap.body);
                *hub.latest.lock().unwrap_or_else(|e| e.into_inner()) = Some(snap);
                let _ = hub.tx.send(Frame::plain(None, frame));
                if let Some(code) = closed {
                    let _ = hub.tx.send(Frame { from: None, text: Arc::from(""), only: None, close: Some(code) });
                }
            }
            // An absent record (or a read that came back early): look again shortly.
            Ok(_) => tokio::time::sleep(Duration::from_millis(150)).await,
            Err(e) if e == "timeout" => {}
            Err(e) => {
                eprintln!("watch {:?}: {e}", hub.key);
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
        }
    }
}
