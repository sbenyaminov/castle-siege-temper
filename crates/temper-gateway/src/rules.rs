//! Optional, generic per-record rules the gateway applies on top of plain relaying. Each rule is switched on from the
//! command line by naming an app and a record type plus the field names it reads, so the gateway itself stays generic:
//!
//!   --aim-rule    castle-siege/GameRoom=AIM,status,ActiveTurn,shooter,turn_team,p_team,mist_a_left,mist_b_left,TeamA
//!       An EPHEMERAL frame on that channel is relayed only from the current shooter while the record is in that status,
//!       and, while the shooter's side is hidden (its mist field > 0), only to players on the shooter's team.
//!   --closed-rule castle-siege/GameRoom=status,Closed
//!       Sockets whose own record reaches that status are closed with 4410 (terminal: clients do not reconnect).
//!   --replace     castle-siege/GameRoom
//!       A player's newer socket on the same record replaces the older one, which is closed with 4409.
//!   --trim-text   castle-siege/set_team_name=name,24
//!       That move's text input is trimmed; longer than the cap is refused (BAD_FRAME), empty is allowed.
//!   --leaderboard /api/games/leaderboard=castle-siege/Leaderboard/global,matches,wins,damage,p_name
//!       Serves that path as {slug, rows:[{userId,name,games,wins,score}]} read from the record (score = the 4th field).
//!   --learn       castle-siege/GameRoom=open_room:owner,join:p_name
//!       Moves after which the gateway learns which stored player id belongs to the calling credential.

use crate::hub::RecordKey;
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;

pub const CLOSE_REPLACED: u16 = 4409;
pub const CLOSE_ROOM_GONE: u16 = 4410;

type Json = serde_json::Value;

#[derive(Clone, Debug)]
pub struct AimRule {
    pub channel: String,
    pub status_field: String,
    pub active: String,
    pub shooter_field: String,
    pub turn_team_field: String,
    pub players_team_field: String,
    pub hide_a_field: String,
    pub hide_b_field: String,
    pub team_a_value: String,
}

#[derive(Clone, Debug)]
pub struct ClosedRule {
    pub field: String,
    pub value: String,
}

#[derive(Clone, Debug)]
pub struct Leaderboard {
    pub app: String,
    pub record: String,
    pub id: String,
    pub games: String,
    pub wins: String,
    pub score: String,
    pub names: String,
}

#[derive(Debug, Default)]
pub struct Rules {
    pub aim: HashMap<String, AimRule>,
    pub closed: HashMap<String, ClosedRule>,
    pub replace: HashSet<String>,
    /// "app/move" -> (input field, max chars)
    pub trim: HashMap<String, (String, usize)>,
    /// URL path -> leaderboard source
    pub leaderboards: HashMap<String, Leaderboard>,
    /// "app/Record" -> [(move, "owner" or a map field whose new key is the caller)]
    pub learn: HashMap<String, Vec<(String, String)>>,
    /// player id -> last seen display name
    names: Mutex<HashMap<String, String>>,
    /// player id -> explicit display name override from set_player_name / latest join
    overrides: Mutex<HashMap<String, String>>,
    /// room id -> owner player id (so Lobby room_owner reflects player renames)
    room_owners: Mutex<HashMap<String, String>>,
}

pub fn rk(app: &str, record: &str) -> String {
    format!("{app}/{record}")
}

fn fields(body: &Json) -> Option<&serde_json::Map<String, Json>> {
    body.get("fields").and_then(|f| f.as_object())
}

/// User -> T maps arrive as [[key, value], ...].
fn entries(v: Option<&Json>) -> Vec<(String, Json)> {
    match v {
        Some(Json::Array(a)) => a.iter().filter_map(|e| e.as_array()).filter_map(|e| Some((e.first()?.as_str()?.to_string(), e.get(1)?.clone()))).collect(),
        _ => Vec::new(),
    }
}

/// Opt[User] / sum values: a plain string, {"Some": x}, or {"Human": x}.
fn user_of(v: Option<&Json>) -> Option<String> {
    match v? {
        Json::String(s) => Some(s.clone()),
        Json::Object(o) => ["Some", "Human", "value"].iter().find_map(|k| o.get(*k).and_then(|x| x.as_str()).map(str::to_string)),
        _ => None,
    }
}

/// What the aim rule decided for one frame.
pub enum AimVerdict {
    Relay { only: Option<Vec<String>> },
    Drop,
}

impl Rules {
    pub fn observe(&self, key: &RecordKey, body: &Json) {
        let Some(f) = fields(body) else { return };
        if key.record == "GameRoom" {
            if let Some(owner) = user_of(f.get("owner")) {
                self.room_owners.lock().unwrap_or_else(|e| e.into_inner()).insert(key.id.clone(), owner);
            }
        }
        let mut names = self.names.lock().unwrap_or_else(|e| e.into_inner());
        for v in f.values() {
            for (k, v) in entries(Some(v)) {
                if let Some(n) = v.as_str() {
                    if k.len() >= 32 {
                        names.insert(k, n.to_string());
                    }
                }
            }
        }
    }

    pub fn set_override(&self, player: &str, name: &str) {
        if player.is_empty() || name.is_empty() {
            return;
        }
        self.overrides.lock().unwrap_or_else(|e| e.into_inner()).insert(player.to_string(), name.to_string());
        self.names.lock().unwrap_or_else(|e| e.into_inner()).insert(player.to_string(), name.to_string());
    }

    pub fn name(&self, player: &str) -> Option<String> {
        if let Some(n) = self.overrides.lock().unwrap_or_else(|e| e.into_inner()).get(player) {
            return Some(n.clone());
        }
        self.names.lock().unwrap_or_else(|e| e.into_inner()).get(player).cloned()
    }

    pub fn has_player(body: &Json, player: &str) -> bool {
        let Some(f) = fields(body) else { return false };
        entries(f.get("p_name")).iter().any(|(k, _)| k == player)
    }

    /// Rewrites outgoing snapshot bodies with any live player display-name overrides.
    pub fn rewrite_body(&self, key: &RecordKey, body: &Json) -> Json {
        let overrides = self.overrides.lock().unwrap_or_else(|e| e.into_inner());
        if overrides.is_empty() {
            return body.clone();
        }
        let mut out = body.clone();
        let Some(f) = out.get_mut("fields").and_then(|v| v.as_object_mut()) else { return out };
        if key.record == "GameRoom" {
            if let Some(Json::Array(arr)) = f.get_mut("p_name") {
                for entry in arr.iter_mut() {
                    if let Some(pair) = entry.as_array_mut() {
                        if let Some(pid) = pair.first().and_then(|v| v.as_str()) {
                            if let Some(name) = overrides.get(pid) {
                                if pair.len() >= 2 {
                                    pair[1] = Json::String(name.clone());
                                }
                            }
                        }
                    }
                }
            }
        } else if key.record == "Lobby" {
            let owners = self.room_owners.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(Json::Array(arr)) = f.get_mut("room_owner") {
                for entry in arr.iter_mut() {
                    if let Some(pair) = entry.as_array_mut() {
                        if let Some(room_id) = pair.first().and_then(|v| v.as_str()) {
                            if let Some(owner_pid) = owners.get(room_id) {
                                if let Some(name) = overrides.get(owner_pid) {
                                    if pair.len() >= 2 {
                                        pair[1] = Json::String(name.clone());
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        out
    }

    pub fn closed_code(&self, key: &RecordKey, body: &Json) -> Option<u16> {
        let rule = self.closed.get(&rk(&key.app, &key.record))?;
        let status = fields(body)?.get(&rule.field)?.as_str()?;
        (status == rule.value).then_some(CLOSE_ROOM_GONE)
    }

    pub fn aim(&self, key: &RecordKey, channel: &str, sender: Option<&str>, body: Option<&Json>) -> Option<AimVerdict> {
        let rule = self.aim.get(&rk(&key.app, &key.record))?;
        if rule.channel != channel {
            return None;
        }
        let Some(f) = body.and_then(fields) else { return Some(AimVerdict::Drop) };
        let Some(sender) = sender else { return Some(AimVerdict::Drop) };
        if f.get(&rule.status_field).and_then(|s| s.as_str()) != Some(rule.active.as_str()) {
            return Some(AimVerdict::Drop);
        }
        if user_of(f.get(&rule.shooter_field)).as_deref() != Some(sender) {
            return Some(AimVerdict::Drop);
        }
        let team = f.get(&rule.turn_team_field).and_then(|t| t.as_str()).unwrap_or("");
        let hide = if team == rule.team_a_value { &rule.hide_a_field } else { &rule.hide_b_field };
        if f.get(hide).and_then(|n| n.as_i64()).unwrap_or(0) <= 0 {
            return Some(AimVerdict::Relay { only: None });
        }
        let mates = entries(f.get(&rule.players_team_field)).into_iter().filter(|(_, t)| t.as_str() == Some(team)).map(|(p, _)| p).collect();
        Some(AimVerdict::Relay { only: Some(mates) })
    }

    /// The stored player id a successful `mv` by this caller reveals, if the rule says so.
    pub fn learned(&self, key: &RecordKey, mv: &str, body: &Json, before: Option<&Json>, hint_name: Option<&str>) -> Option<String> {
        let how = self.learn.get(&rk(&key.app, &key.record))?.iter().find(|(m, _)| m == mv).map(|(_, h)| h.clone())?;
        let f = fields(body)?;
        if how == "owner" {
            return user_of(f.get("owner"));
        }
        let now_entries = entries(f.get(&how));
        let now: HashSet<String> = now_entries.iter().map(|(k, _)| k.clone()).collect();
        let old: HashSet<String> = before.and_then(fields).map(|b| entries(b.get(&how)).into_iter().map(|(k, _)| k).collect()).unwrap_or_default();
        let new: Vec<String> = now.difference(&old).cloned().collect();
        if new.len() == 1 {
            return Some(new[0].clone());
        }
        if new.len() > 1 {
            if let Some(hint) = hint_name {
                let matched: Vec<String> = now_entries
                    .into_iter()
                    .filter(|(k, v)| new.contains(k) && v.as_str() == Some(hint))
                    .map(|(k, _)| k)
                    .collect();
                if matched.len() == 1 {
                    return Some(matched[0].clone());
                }
            }
        }
        None
    }

    /// Whether a learn rule applies to this record at all.
    pub fn learns(&self, key: &RecordKey) -> bool {
        self.learn.contains_key(&rk(&key.app, &key.record))
    }

    /// The player whose presence just flipped to online, when exactly one did (a reconnecting member).
    pub fn came_online(before: Option<&Json>, after: &Json) -> Option<String> {
        let was: HashMap<String, bool> = before.and_then(fields).map(|b| entries(b.get("p_online")).into_iter().map(|(k, v)| (k, v == Json::Bool(true))).collect()).unwrap_or_default();
        // Only members already in the room when the socket arrived: a player who JOINS later is a new key, not a reconnect.
        let flipped: Vec<String> = entries(fields(after)?.get("p_online")).into_iter().filter(|(k, v)| *v == Json::Bool(true) && was.get(k) == Some(&false)).map(|(k, _)| k).collect();
        (flipped.len() == 1).then(|| flipped[0].clone())
    }
}

pub fn leaderboard_json(lb: &Leaderboard, rules: &Rules, slug: &str, body: &Json) -> Json {
    let f = fields(body);
    let num = |m: &[(String, Json)], k: &str| m.iter().find(|(p, _)| p == k).and_then(|(_, v)| v.as_i64()).unwrap_or(0);
    let games = entries(f.and_then(|f| f.get(&lb.games)));
    let wins = entries(f.and_then(|f| f.get(&lb.wins)));
    let score = entries(f.and_then(|f| f.get(&lb.score)));
    let mut rows: Vec<(String, i64, i64, i64)> = games.iter().map(|(p, _)| (p.clone(), num(&games, p), num(&wins, p), num(&score, p))).collect();
    rows.sort_by(|a, b| b.2.cmp(&a.2).then(b.3.cmp(&a.3)).then(b.1.cmp(&a.1)).then(a.0.cmp(&b.0)));
    rows.truncate(50);
    let rows: Vec<Json> = rows
        .into_iter()
        .map(|(p, g, w, s)| {
            let name = rules.name(&p).unwrap_or_else(|| format!("Player {}", p.chars().take(4).collect::<String>().to_uppercase()));
            serde_json::json!({ "userId": p, "name": name, "games": g, "wins": w, "score": s })
        })
        .collect();
    serde_json::json!({ "slug": slug, "rows": rows })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rules() -> Rules {
        let mut r = Rules::default();
        r.aim.insert("castle-siege/GameRoom".into(), AimRule {
            channel: "AIM".into(), status_field: "status".into(), active: "ActiveTurn".into(), shooter_field: "shooter".into(),
            turn_team_field: "turn_team".into(), players_team_field: "p_team".into(), hide_a_field: "mist_a_left".into(),
            hide_b_field: "mist_b_left".into(), team_a_value: "TeamA".into(),
        });
        r
    }
    fn room(status: &str, mist_a: i64) -> Json {
        serde_json::json!({ "fields": { "status": status, "shooter": { "Human": "ann" }, "turn_team": "TeamA",
            "p_team": [["ann", "TeamA"], ["amy", "TeamA"], ["bob", "TeamB"]], "mist_a_left": mist_a, "mist_b_left": 0 } })
    }
    fn key() -> RecordKey { RecordKey { app: "castle-siege".into(), record: "GameRoom".into(), id: "r".into() } }

    #[test]
    fn aim_only_from_active_shooter() {
        let r = rules();
        assert!(matches!(r.aim(&key(), "AIM", Some("bob"), Some(&room("ActiveTurn", 0))), Some(AimVerdict::Drop)));
        assert!(matches!(r.aim(&key(), "AIM", None, Some(&room("ActiveTurn", 0))), Some(AimVerdict::Drop)));
        assert!(matches!(r.aim(&key(), "AIM", Some("ann"), Some(&room("ShotSettle", 0))), Some(AimVerdict::Drop)));
        assert!(matches!(r.aim(&key(), "AIM", Some("ann"), Some(&room("ActiveTurn", 0))), Some(AimVerdict::Relay { only: None })));
    }

    #[test]
    fn mist_hides_aim_from_enemies() {
        let r = rules();
        match r.aim(&key(), "AIM", Some("ann"), Some(&room("ActiveTurn", 2))) {
            Some(AimVerdict::Relay { only: Some(mates) }) => {
                assert!(mates.contains(&"amy".to_string()) && !mates.contains(&"bob".to_string()));
            }
            _ => panic!("mist should limit the relay to teammates"),
        }
    }

    #[test]
    fn reconnect_learning_ignores_new_joiners() {
        let before = serde_json::json!({ "fields": { "p_online": [["ann", false]] } });
        let joined = serde_json::json!({ "fields": { "p_online": [["ann", false], ["bob", true]] } });
        assert_eq!(Rules::came_online(Some(&before), &joined), None);
        let back = serde_json::json!({ "fields": { "p_online": [["ann", true]] } });
        assert_eq!(Rules::came_online(Some(&before), &back), Some("ann".to_string()));
    }

    #[test]
    fn player_name_override_rewrites_room_lobby_and_leaderboard() {
        let r = rules();
        let pid = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let room_body = serde_json::json!({
            "fields": {
                "owner": pid,
                "p_name": [[pid, "Guest AAAA"], ["bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "Guest BBBB"]]
            }
        });
        let rk_room = RecordKey { app: "castle-siege".into(), record: "GameRoom".into(), id: "abc123".into() };
        let rk_lobby = RecordKey { app: "castle-siege".into(), record: "Lobby".into(), id: "global".into() };
        r.observe(&rk_room, &room_body);
        r.set_override(pid, "Shlomo");
        // Re-observing stale Temper snapshot must not clobber the override.
        r.observe(&rk_room, &room_body);
        assert_eq!(r.name(pid).as_deref(), Some("Shlomo"));
        let rewritten_room = r.rewrite_body(&rk_room, &room_body);
        assert_eq!(rewritten_room["fields"]["p_name"][0][1], "Shlomo");
        assert_eq!(rewritten_room["fields"]["p_name"][1][1], "Guest BBBB");
        let lobby_body = serde_json::json!({ "fields": { "room_owner": [["abc123", "Guest AAAA"]] } });
        let rewritten_lobby = r.rewrite_body(&rk_lobby, &lobby_body);
        assert_eq!(rewritten_lobby["fields"]["room_owner"][0][1], "Shlomo");
    }

    #[test]
    fn learned_uses_hint_name_for_simultaneous_joins() {
        let mut r = rules();
        r.learn.insert("castle-siege/GameRoom".into(), vec![("join".into(), "p_name".into())]);
        let before = serde_json::json!({ "fields": { "p_name": [["p1", "Host"]] } });
        let after = serde_json::json!({ "fields": { "p_name": [["p1", "Host"], ["p2", "Alice"], ["p3", "Bob"]] } });
        assert_eq!(r.learned(&key(), "join", &after, Some(&before), Some("Alice")), Some("p2".into()));
        assert_eq!(r.learned(&key(), "join", &after, Some(&before), Some("Bob")), Some("p3".into()));
    }
}
