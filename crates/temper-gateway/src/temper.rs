//! The few Temper HTTP calls the gateway makes, typed.

use reqwest::{Client, StatusCode};
use std::time::Duration;

pub struct Temper {
    base: String,
    http: Client,
}

/// A record read: the raw JSON Temper answered (kept verbatim for clients) plus its log position.
#[derive(Clone, Debug)]
pub struct Snapshot {
    pub position: u64,
    /// `null` when the record does not exist yet
    pub body: serde_json::Value,
}

#[derive(Debug)]
pub enum MoveOutcome {
    Done { position: u64, body: serde_json::Value },
    Refused { status: u16, body: serde_json::Value },
}

/// Temper ids are quoted inside the OData-style key, so a quote inside an id is doubled; we only allow a safe alphabet.
pub fn safe_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 96 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.')
}

impl Temper {
    pub fn new(base: &str) -> Temper {
        // temper-serve closes every connection after one request, so no pooling.
        let http = Client::builder().pool_max_idle_per_host(0).build().expect("an HTTP client");
        Temper { base: base.to_string(), http }
    }

    fn record_url(&self, app: &str, record: &str, id: &str) -> String {
        format!("{}/apps/{app}/tdata/{record}('{id}')", self.base)
    }

    /// Reads a record. With `min_position`, Temper holds the answer until the record's log passes it (a long poll).
    pub async fn read(&self, token: &str, app: &str, record: &str, id: &str, min_position: Option<u64>, wait: Duration) -> Result<Snapshot, String> {
        let mut req = self.http.get(self.record_url(app, record, id)).bearer_auth(token).timeout(wait);
        if let Some(p) = min_position {
            req = req.header("x-temper-min-position", p.to_string());
        }
        let res = req.send().await.map_err(|e| if e.is_timeout() { "timeout".to_string() } else { e.to_string() })?;
        let status = res.status();
        let body: serde_json::Value = res.json().await.unwrap_or(serde_json::Value::Null);
        match status {
            StatusCode::OK => {
                let position = body.get("position").and_then(|p| p.as_u64()).unwrap_or(0);
                Ok(Snapshot { position, body })
            }
            StatusCode::NOT_FOUND => Ok(Snapshot { position: 0, body: serde_json::Value::Null }),
            s => Err(format!("read {record}('{id}'): {s} {body}")),
        }
    }

    /// Makes a move as the caller whose credential this is.
    pub async fn make_move(&self, token: &str, app: &str, record: &str, id: &str, mv: &str, input: &serde_json::Value, key: &str) -> Result<MoveOutcome, String> {
        let url = format!("{}/App.{mv}", self.record_url(app, record, id));
        let res = self
            .http
            .post(url)
            .bearer_auth(token)
            .header("Idempotency-Key", key)
            .header("content-type", "application/json")
            .body(input.to_string())
            .timeout(Duration::from_secs(60))
            .send()
            .await
            .map_err(|e| e.to_string())?;
        let status = res.status();
        let text = res.text().await.unwrap_or_default();
        let body = serde_json::from_str(&text).unwrap_or(serde_json::Value::String(text));
        if status.is_success() {
            let position = body.get("position").and_then(|p| p.as_u64()).unwrap_or(0);
            Ok(MoveOutcome::Done { position, body })
        } else {
            Ok(MoveOutcome::Refused { status: status.as_u16(), body })
        }
    }
}
