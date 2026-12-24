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

#[derive(Clone, Debug)]
pub struct Config {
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
    pub fn parse(args: &[String]) -> Result<Config, String> {
        let mut c = Config {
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
