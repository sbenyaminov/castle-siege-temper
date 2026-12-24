//! Command-line configuration. Every option names a generic thing (an app, a record type, a move); nothing here knows
//! about Castle Siege. Example:
//!   temper-gateway serve --listen 127.0.0.1:8790 --temper http://127.0.0.1:8080 \
//!     --app castle-siege=6f975a03... --ui castle-siege=apps/castle-siege-temper/ui \
//!     --issuer https://site.castle.invalid/ --audience records --kid k1 --key keys/site.pem \
//!     --presence castle-siege/GameRoom=connect,disconnect --reader-subject temper-gateway

use std::collections::HashMap;

#[derive(Clone, Debug)]
pub struct PresenceMoves {
    pub on_connect: String,
    pub on_disconnect: String,
}

#[derive(Debug)]
pub struct Config {
    /// optional generic relay rules (see rules.rs)
    pub rules: crate::rules::Rules,
    pub listen: String,
    pub temper: String,
    /// readable app name (the URL's {app}) -> Temper app id
    pub apps: HashMap<String, String>,
    /// readable app name -> directory of its built UI
    pub ui: HashMap<String, String>,
    pub issuer: String,
    pub audience: String,
    pub kid: String,
    pub key: String,
    /// "app/Record" -> the moves made for a player when their first socket opens / last socket closes
    pub presence: HashMap<String, PresenceMoves>,
    /// the subject the gateway's own record-watching reads are made as
    pub reader_subject: String,
    /// minimum spacing of EPHEMERAL frames per socket and channel
    pub ephemeral_min_ms: u64,
    /// longest a single long-poll read waits before it is re-issued (this is also the active-room keep-alive)
    pub keepalive_ms: u64,
    /// lifetime of guest credentials
    pub guest_ttl_secs: u64,
}

impl Config {
    pub fn trim_for(&self, app: &str, mv: &str) -> Option<(String, usize)> {
        self.rules.trim.get(&format!("{app}/{mv}")).cloned()
    }

    pub fn parse(args: &[String]) -> Result<Config, String> {
        let mut c = Config {
            rules: crate::rules::Rules::default(),
            listen: "127.0.0.1:8790".into(),
            temper: String::new(),
            apps: HashMap::new(),
            ui: HashMap::new(),
            issuer: String::new(),
            audience: "records".into(),
            kid: "k1".into(),
            key: String::new(),
            presence: HashMap::new(),
            reader_subject: "temper-gateway".into(),
            ephemeral_min_ms: 40,
            keepalive_ms: 20_000,
            guest_ttl_secs: 12 * 3600,
        };
        let mut i = 0;
        while i < args.len() {
            let flag = args[i].as_str();
            let value = args.get(i + 1).cloned().ok_or_else(|| format!("{flag} needs a value"))?;
            let pair = |v: &str| -> Result<(String, String), String> {
                v.split_once('=').map(|(a, b)| (a.to_string(), b.to_string())).ok_or_else(|| format!("{flag} wants name=value"))
            };
            match flag {
                "--listen" => c.listen = value,
                "--temper" => c.temper = value.trim_end_matches('/').to_string(),
                "--app" => {
                    let (k, v) = pair(&value)?;
                    c.apps.insert(k, v);
                }
                "--ui" => {
                    let (k, v) = pair(&value)?;
                    c.ui.insert(k, v);
                }
                "--issuer" => c.issuer = value,
                "--audience" => c.audience = value,
                "--kid" => c.kid = value,
                "--key" => c.key = value,
                "--presence" => {
                    let (k, v) = pair(&value)?;
                    let (on, off) = v.split_once(',').ok_or("--presence wants app/Record=connect,disconnect")?;
                    c.presence.insert(k, PresenceMoves { on_connect: on.into(), on_disconnect: off.into() });
                }
                "--reader-subject" => c.reader_subject = value,
                "--ephemeral-min-ms" => c.ephemeral_min_ms = value.parse().map_err(|_| "--ephemeral-min-ms: a number")?,
                "--keepalive-ms" => c.keepalive_ms = value.parse().map_err(|_| "--keepalive-ms: a number")?,
                "--guest-ttl-secs" => c.guest_ttl_secs = value.parse().map_err(|_| "--guest-ttl-secs: a number")?,
                "--aim-rule" => {
                    let (k, v) = pair(&value)?;
                    let p: Vec<String> = v.split(',').map(str::to_string).collect();
                    if p.len() != 9 {
                        return Err("--aim-rule wants app/Record=channel,status_field,active,shooter,turn_team,players_team,hide_a,hide_b,team_a_value".into());
                    }
                    c.rules.aim.insert(k, crate::rules::AimRule {
                        channel: p[0].clone(), status_field: p[1].clone(), active: p[2].clone(), shooter_field: p[3].clone(),
                        turn_team_field: p[4].clone(), players_team_field: p[5].clone(), hide_a_field: p[6].clone(),
                        hide_b_field: p[7].clone(), team_a_value: p[8].clone(),
                    });
                }
                "--closed-rule" => {
                    let (k, v) = pair(&value)?;
                    let (field, val) = v.split_once(',').map(|(a, b)| (a.to_string(), b.to_string())).ok_or("--closed-rule wants app/Record=field,value")?;
                    c.rules.closed.insert(k, crate::rules::ClosedRule { field, value: val });
                }
                "--replace" => {
                    c.rules.replace.insert(value);
                }
                "--trim-text" => {
                    let (k, v) = pair(&value)?;
                    let (field, max) = v.split_once(',').map(|(a, b)| (a.to_string(), b.to_string())).ok_or("--trim-text wants app/move=field,max")?;
                    c.rules.trim.insert(k, (field, max.parse().map_err(|_| "--trim-text: max must be a number")?));
                }
                "--leaderboard" => {
                    let (path, v) = pair(&value)?;
                    let p: Vec<&str> = v.split(',').collect();
                    let src: Vec<&str> = p.first().map(|s| s.split('/').collect()).unwrap_or_default();
                    if p.len() != 5 || src.len() != 3 {
                        return Err("--leaderboard wants /path=app/Record/id,games,wins,score,names".into());
                    }
                    c.rules.leaderboards.insert(path, crate::rules::Leaderboard {
                        app: src[0].into(), record: src[1].into(), id: src[2].into(),
                        games: p[1].into(), wins: p[2].into(), score: p[3].into(), names: p[4].into(),
                    });
                }
                "--learn" => {
                    let (k, v) = pair(&value)?;
                    let list = v.split(',').map(|m| m.split_once(':').map(|(a, b)| (a.to_string(), b.to_string())).ok_or("--learn wants app/Record=move:owner|field,...")).collect::<Result<Vec<_>, _>>()?;
                    c.rules.learn.insert(k, list);
                }
                other => return Err(format!("unknown option {other}")),
            }
            i += 2;
        }
        if c.temper.is_empty() || c.issuer.is_empty() || c.key.is_empty() || c.apps.is_empty() {
            return Err("--temper, --issuer, --key and at least one --app are required".into());
        }
        Ok(c)
    }
}
