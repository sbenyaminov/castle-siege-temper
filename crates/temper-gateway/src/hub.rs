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
use tokio::sync::broadcast;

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
}

pub struct Hub {
    pub key: RecordKey,
    pub tx: broadcast::Sender<Frame>,
    pub latest: Mutex<Option<Snapshot>>,
    subscribers: AtomicUsize,
}

#[derive(Default)]
pub struct Hubs {
    map: Mutex<HashMap<RecordKey, Arc<Hub>>>,
    reader: Mutex<Option<(String, u64)>>,
}

/// Counts each player's open sockets per record, so presence moves fire on the first open and the last close only.
#[derive(Default)]
pub struct Presence {
    open: Mutex<HashMap<(RecordKey, String), usize>>,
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
}

pub fn snapshot_frame(key: &RecordKey, snap: &Snapshot, reason: &str) -> Arc<str> {
    serde_json::json!({
        "type": "SNAPSHOT", "record": key.record, "id": key.id, "position": snap.position,
        "data": snap.body, "serverTime": now_millis(), "reason": reason,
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
                let frame = snapshot_frame(&hub.key, &snap, "commit");
                *hub.latest.lock().unwrap_or_else(|e| e.into_inner()) = Some(snap);
                let _ = hub.tx.send(Frame { from: None, text: frame });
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
