// Free licence check for the Linea desktop app.
//
// Linea is free. A licence key from the Linea website registers the copy: the app
// activates it online once, gets back a token signed with Linea's Ed25519 key, and
// from then on checks that signature offline. Linea is GPL software, so this check is
// for registration and counting users, not copy protection.
//
// Token: base64url(payload JSON) "." base64url(Ed25519 signature over the payload bytes)
// Payload: {"v":1,"sub":"<account id>","plan":"free","machine":"<sha256 hex>","iat":<unix s>}
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

/// Public halves of the accepted signing keys (raw 32 bytes, base64, comma separated).
/// Release builds can set LINEA_LICENSE_PUBKEY to override. Default: the AWS site's key
/// (private half in AWS Secrets Manager). The old Vercel key was retired on 2026-12-05.
const PUBKEYS: &str = match option_env!("LINEA_LICENSE_PUBKEY") {
    Some(k) => k,
    None => "vi7FQV/t7PEkQWlrXJ4g47jWvbjmB5T0/PLu277hkn0=",
};
/// Website that issues keys and answers /api/license/activate and /api/license/ping.
pub const SITE: &str = match option_env!("LINEA_LICENSE_URL") {
    Some(u) => u,
    None => "https://linea.getcrewbrew.com",
};
const PING_EVERY: u64 = 7 * 24 * 3600;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Payload {
    pub v: u32,
    pub sub: String,
    pub plan: String,
    pub machine: String,
    pub iat: u64,
}

#[derive(Serialize, Deserialize, Default)]
struct Stored {
    token: String,
    #[serde(default)]
    last_ping: u64,
}

#[derive(Serialize, Clone, Debug)]
pub struct Status {
    pub licensed: bool,
    pub plan: Option<String>,
    pub site: String,
    pub message: Option<String>,
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// Opaque per-machine id: a hash, so the raw hardware id never leaves the computer.
pub fn machine_hash() -> String {
    let raw = machine_uid::get().unwrap_or_else(|_| "unknown-machine".into());
    hex(&Sha256::digest(format!("linea:{raw}").as_bytes()))
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// Normalise what the user typed: upper case, Crockford look-alikes, dashes.
pub fn normalize_key(input: &str) -> Option<String> {
    let up = input.trim().to_ascii_uppercase();
    let body = up.strip_prefix("LINEA").unwrap_or(&up);
    let chars: String = body
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| match c { 'O' => '0', 'I' | 'L' => '1', c => c })
        .collect();
    if chars.len() != 20 || chars.contains('U') { return None; }
    let groups: Vec<&str> = (0..4).map(|i| &chars[i * 5..i * 5 + 5]).collect();
    Some(format!("LINEA-{}", groups.join("-")))
}

/// Check a token against every accepted key. Works offline.
pub fn verify_any(token: &str, pubkeys: &str, machine: &str) -> Result<Payload, String> {
    let mut err = String::from("bad public key");
    for k in pubkeys.split(',').map(str::trim).filter(|k| !k.is_empty()) {
        match verify(token, k, machine) {
            Ok(p) => return Ok(p),
            Err(e) => if err == "bad public key" || e.contains("another computer") { err = e },
        }
    }
    Err(err)
}

/// Check a token's signature (and machine) against one key.
pub fn verify(token: &str, pubkey_b64: &str, machine: &str) -> Result<Payload, String> {
    let (p64, s64) = token.trim().split_once('.').ok_or("licence token is malformed")?;
    let payload = URL_SAFE_NO_PAD.decode(p64).map_err(|_| "licence token is malformed")?;
    let sig = URL_SAFE_NO_PAD.decode(s64).map_err(|_| "licence token is malformed")?;
    let key: [u8; 32] = STANDARD.decode(pubkey_b64).ok().and_then(|k| k.try_into().ok()).ok_or("bad public key")?;
    let key = VerifyingKey::from_bytes(&key).map_err(|_| "bad public key")?;
    let sig = Signature::from_slice(&sig).map_err(|_| "licence signature is malformed")?;
    key.verify(&payload, &sig).map_err(|_| "licence signature is not valid")?;
    let p: Payload = serde_json::from_slice(&payload).map_err(|_| "licence token is malformed")?;
    if p.v != 1 { return Err("licence format not supported by this version of Linea".into()); }
    if p.machine != machine { return Err("this licence was activated on another computer".into()); }
    Ok(p)
}

pub struct License {
    file: PathBuf,
    machine: String,
}

impl License {
    pub fn new(data_dir: PathBuf) -> Self {
        Self { file: data_dir.join("license.json"), machine: machine_hash() }
    }

    fn load(&self) -> Option<Stored> {
        serde_json::from_slice(&std::fs::read(&self.file).ok()?).ok()
    }

    fn save(&self, s: &Stored) -> Result<(), String> {
        if let Some(dir) = self.file.parent() { std::fs::create_dir_all(dir).map_err(|e| e.to_string())?; }
        std::fs::write(&self.file, serde_json::to_vec(s).unwrap()).map_err(|e| format!("could not save the licence: {e}"))
    }

    pub fn status(&self) -> Status {
        let none = |message: Option<String>| Status { licensed: false, plan: None, site: SITE.into(), message };
        let Some(stored) = self.load() else { return none(None) };
        match verify_any(&stored.token, PUBKEYS, &self.machine) {
            Ok(p) => Status { licensed: true, plan: Some(p.plan), site: SITE.into(), message: None },
            Err(e) => none(Some(e)),
        }
    }

    pub fn activate(&self, key: &str) -> Result<Status, String> {
        let key = normalize_key(key).ok_or("That doesn't look like a Linea key. Keys look like LINEA-XXXXX-XXXXX-XXXXX-XXXXX. No key yet? Click Get a free key.")?;
        let body = serde_json::json!({ "key": key, "machine": self.machine, "app": "linea-desktop", "version": env!("CARGO_PKG_VERSION") });
        let resp = ureq::post(&format!("{SITE}/api/license/activate")).send_json(body);
        let json: serde_json::Value = match resp {
            Ok(r) => r.into_json().map_err(|_| "The licence server sent an unexpected answer.")?,
            Err(ureq::Error::Status(_, r)) => {
                let v: serde_json::Value = r.into_json().unwrap_or_default();
                return Err(v["error"].as_str().unwrap_or("The licence server refused this key.").to_string());
            }
            Err(_) => return Err("Can't reach the Linea licence server. Check your internet connection and try again.".into()),
        };
        let token = json["token"].as_str().ok_or("The licence server sent an unexpected answer.")?;
        verify_any(token, PUBKEYS, &self.machine)?;
        self.save(&Stored { token: token.into(), last_ping: now() })?;
        Ok(self.status())
    }

    /// Weekly "still in use" count. Never blocks the app; a revoked licence is removed.
    pub fn ping_if_due(&self) {
        let Some(mut stored) = self.load() else { return };
        if now().saturating_sub(stored.last_ping) < PING_EVERY { return; }
        let Ok(r) = ureq::post(&format!("{SITE}/api/license/ping"))
            .timeout(std::time::Duration::from_secs(10))
            .send_json(serde_json::json!({ "token": stored.token })) else { return };
        let v: serde_json::Value = r.into_json().unwrap_or_default();
        if v["revoked"].as_bool() == Some(true) { let _ = std::fs::remove_file(&self.file); return; }
        stored.last_ping = now();
        let _ = self.save(&stored);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    fn token(sk: &SigningKey, machine: &str) -> String {
        let p = serde_json::to_vec(&Payload { v: 1, sub: "acct_1".into(), plan: "free".into(), machine: machine.into(), iat: 1 }).unwrap();
        format!("{}.{}", URL_SAFE_NO_PAD.encode(&p), URL_SAFE_NO_PAD.encode(sk.sign(&p).to_bytes()))
    }

    #[test]
    fn accepts_a_signed_token_for_this_machine() {
        let sk = SigningKey::from_bytes(&[7; 32]);
        let pk = STANDARD.encode(sk.verifying_key().to_bytes());
        let p = verify(&token(&sk, "m1"), &pk, "m1").unwrap();
        assert_eq!((p.plan.as_str(), p.sub.as_str()), ("free", "acct_1"));
    }

    #[test]
    fn rejects_other_machine_wrong_key_and_tampering() {
        let sk = SigningKey::from_bytes(&[7; 32]);
        let pk = STANDARD.encode(sk.verifying_key().to_bytes());
        let t = token(&sk, "m1");
        assert!(verify(&t, &pk, "m2").unwrap_err().contains("another computer"));
        let other = STANDARD.encode(SigningKey::from_bytes(&[8; 32]).verifying_key().to_bytes());
        assert!(verify(&t, &other, "m1").is_err());
        let (p, s) = t.split_once('.').unwrap();
        let forged = URL_SAFE_NO_PAD.encode(String::from_utf8(URL_SAFE_NO_PAD.decode(p).unwrap()).unwrap().replace("free", "pro!"));
        assert!(verify(&format!("{forged}.{s}"), &pk, "m1").is_err());
        assert!(verify("garbage", &pk, "m1").is_err());
    }

    #[test]
    fn accepts_either_site_key() {
        let a = SigningKey::from_bytes(&[1; 32]); let b = SigningKey::from_bytes(&[2; 32]);
        let keys = format!("{},{}", STANDARD.encode(a.verifying_key().to_bytes()), STANDARD.encode(b.verifying_key().to_bytes()));
        assert!(verify_any(&token(&a, "m"), &keys, "m").is_ok());
        assert!(verify_any(&token(&b, "m"), &keys, "m").is_ok());
        assert!(verify_any(&token(&SigningKey::from_bytes(&[3; 32]), "m"), &keys, "m").is_err());
        assert!(verify_any(&token(&b, "m"), &keys, "x").unwrap_err().contains("another computer"));
    }

    /// A real token issued by the AWS licence server (linea-license-api) for a test machine.
    #[test]
    fn accepts_a_real_aws_token() {
        let t = "eyJ2IjoxLCJzdWIiOiJhY2N0X3NjSGZqTUhHVEdaYiIsInBsYW4iOiJmcmVlIiwibWFjaGluZSI6ImQwMzRjY2RlODg2YTVlNGZiZjljMTdlZjkzMGZjYzc2MTgzM2FmYzY1NDU2YTE3ZmQ4OWM3NWNlNmRiYjdkYjAiLCJpYXQiOjE3OTY1MDU1MTR9.Rbm-r7O2jcjAxDP09wQGEIkJBUvWpBldHuMflYqrXfxm66d7vxpDUIrkGt_b1s5WkyeUrGCOsz_avJZ5djraAg";
        let m = "d034ccde886a5e4fbf9c17ef930fcc761833afc65456a17fd89c75ce6dbb7db0";
        assert_eq!(verify_any(t, PUBKEYS, m).unwrap().plan, "free");
        assert!(verify_any(t, PUBKEYS, "other").is_err());
    }

    #[test]
    fn normalizes_keys() {
        assert_eq!(normalize_key(" linea-abcde-fghjk-mnpqr-stvwx ").as_deref(), Some("LINEA-ABCDE-FGHJK-MNPQR-STVWX"));
        assert_eq!(normalize_key("ABCDEFGHJKMNPQRSTVWX").as_deref(), Some("LINEA-ABCDE-FGHJK-MNPQR-STVWX"));
        assert_eq!(normalize_key("LINEA-0O000-11111-22222-33333").as_deref(), Some("LINEA-00000-11111-22222-33333"));
        assert_eq!(normalize_key("LINEA-ABCDE-FGHJK"), None);
        assert_eq!(normalize_key("").as_deref(), None);
        // a real key from linea.getcrewbrew.com, as typed in different ways
        for k in ["LINEA-NFQ0D-33BF6-Y5W8N-W8YSR", "nfq0d33bf6y5w8nw8ysr", " linea nfq0d 33bf6 y5w8n w8ysr\n"] {
            assert_eq!(normalize_key(k).as_deref(), Some("LINEA-NFQ0D-33BF6-Y5W8N-W8YSR"));
        }
    }

    #[test]
    fn status_reads_saved_licence() {
        let dir = std::env::temp_dir().join(format!("linea-lic-{}", std::process::id()));
        let lic = License::new(dir.clone());
        assert!(!lic.status().licensed);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("license.json"), r#"{"token":"x.y"}"#).unwrap();
        assert!(!lic.status().licensed && lic.status().message.is_some());
        let _ = std::fs::remove_dir_all(dir);
    }
}
