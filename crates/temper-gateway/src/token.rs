//! ES256 credentials (JWTs signed with a P-256 key), the same shape Temper's own first-run tool `token.py` makes.
//!
//! For beginners: a JWT is three base64url pieces joined by dots: a header ({"alg":"ES256","kid":..}), the claims
//! ({"iss","aud","sub","exp"}) and a signature over the first two. Temper checks the signature with the PUBLIC key the
//! tenant registered for the issuer, so the gateway (which holds the private key) can sign guests in, and nobody else.

use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use base64::Engine;
use p256::ecdsa::signature::{Signer, Verifier};
use p256::ecdsa::{Signature, SigningKey, VerifyingKey};
use p256::pkcs8::LineEnding;
use p256::SecretKey;
use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};

/// The claims Temper reads. `client_id` and `agent_kind` are optional extras Temper also understands.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Claims {
    pub iss: String,
    pub aud: String,
    pub sub: String,
    pub exp: u64,
}

/// One issuer's signing key plus who it signs as.
pub struct Issuer {
    pub kid: String,
    pub iss: String,
    pub aud: String,
    signing: SigningKey,
    verifying: VerifyingKey,
}

pub fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

pub fn now_millis() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// `n` random bytes from the operating system, as lowercase hex.
pub fn random_hex(n: usize) -> String {
    let mut bytes = vec![0u8; n];
    getrandom::getrandom(&mut bytes).expect("the OS random source");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Writes a brand-new P-256 key to `path` (owner-only), and returns its public point's x and y in hex,
/// which is what `POST /tenants/{t}/issuers` wants. The private key is never printed.
pub fn new_key_file(path: &str) -> Result<(String, String), String> {
    let secret = loop {
        let mut raw = [0u8; 32];
        getrandom::getrandom(&mut raw).map_err(|e| e.to_string())?;
        if let Ok(k) = SecretKey::from_slice(&raw) {
            break k;
        }
    };
    let pem = secret.to_sec1_pem(LineEnding::LF).map_err(|e| e.to_string())?;
    write_private(path, pem.as_bytes())?;
    Ok(point_hex(&VerifyingKey::from(SigningKey::from(secret))))
}

#[cfg(unix)]
fn write_private(path: &str, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut f = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(path).map_err(|e| e.to_string())?;
    f.write_all(bytes).map_err(|e| e.to_string())
}

fn point_hex(v: &VerifyingKey) -> (String, String) {
    let point = v.to_encoded_point(false);
    let hex = |b: &[u8]| b.iter().map(|x| format!("{x:02x}")).collect::<String>();
    (hex(point.x().map(|x| &x[..]).unwrap_or(&[])), hex(point.y().map(|y| &y[..]).unwrap_or(&[])))
}

impl Issuer {
    /// Loads a key written by `new_key_file` or by `openssl ecparam -genkey` (SEC1 PEM) or PKCS#8 PEM.
    pub fn load(path: &str, kid: &str, iss: &str, aud: &str) -> Result<Issuer, String> {
        let pem = std::fs::read_to_string(path).map_err(|e| format!("{path}: {e}"))?;
        let secret = match SecretKey::from_sec1_pem(&pem) {
            Ok(k) => k,
            Err(_) => {
                use p256::pkcs8::DecodePrivateKey;
                SecretKey::from_pkcs8_pem(&pem).map_err(|e| format!("{path}: not a P-256 key ({e})"))?
            }
        };
        let signing = SigningKey::from(secret);
        let verifying = VerifyingKey::from(&signing);
        Ok(Issuer { kid: kid.into(), iss: iss.into(), aud: aud.into(), signing, verifying })
    }

    /// A credential for `sub`, good for `ttl_secs`.
    pub fn sign(&self, sub: &str, ttl_secs: u64) -> String {
        let head = serde_json::json!({ "alg": "ES256", "kid": self.kid });
        let claims = Claims { iss: self.iss.clone(), aud: self.aud.clone(), sub: sub.into(), exp: now_secs() + ttl_secs };
        let signing_input = format!("{}.{}", B64.encode(head.to_string()), B64.encode(serde_json::to_string(&claims).unwrap_or_default()));
        let sig: Signature = self.signing.sign(signing_input.as_bytes());
        format!("{signing_input}.{}", B64.encode(sig.to_bytes()))
    }

    /// The claims of a credential THIS issuer signed and that has not expired; None for anything else.
    pub fn verify(&self, token: &str) -> Option<Claims> {
        let mut parts = token.split('.');
        let (h, c, s) = (parts.next()?, parts.next()?, parts.next()?);
        if parts.next().is_some() {
            return None;
        }
        let sig = Signature::from_slice(&B64.decode(s).ok()?).ok()?;
        self.verifying.verify(format!("{h}.{c}").as_bytes(), &sig).ok()?;
        let claims: Claims = serde_json::from_slice(&B64.decode(c).ok()?).ok()?;
        (claims.iss == self.iss && claims.aud == self.aud && claims.exp > now_secs()).then_some(claims)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signs_and_verifies_and_rejects_tampering() {
        let dir = std::env::temp_dir().join(format!("tg-{}", random_hex(6)));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("k.pem");
        let (x, y) = new_key_file(path.to_str().unwrap()).unwrap();
        assert_eq!((x.len(), y.len()), (64, 64));
        let issuer = Issuer::load(path.to_str().unwrap(), "k1", "https://site.test/", "records").unwrap();
        let t = issuer.sign("guest-1", 60);
        assert_eq!(issuer.verify(&t).unwrap().sub, "guest-1");
        let mut bad = t.clone();
        bad.replace_range(bad.len() - 3.., "AAA");
        assert!(issuer.verify(&bad).is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
