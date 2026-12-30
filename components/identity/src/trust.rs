use crate::identifier;
use anyhow::{Context, Result, ensure};
use axum::http::HeaderMap;
use chrono::Utc;
use jsonwebtoken::{Algorithm, DecodingKey, Validation, decode, decode_header, dangerous::insecure_decode};
use serde::Deserialize;
use sqlx::PgPool;
use std::time::Duration;
use std::{collections::{HashMap, HashSet}, fs, io::Read, path::{Path, PathBuf}};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    public_key_file: Option<PathBuf>,
    #[serde(default)]
    keys: HashMap<String, PathBuf>,
    scopes: HashSet<String>,
}

#[derive(Deserialize)]
pub struct Claims {
    pub iss: String,
    pub aud: String,
    pub sub: String,
    pub iat: i64,
    pub nbf: i64,
    pub exp: i64,
    pub jti: String,
    pub scope: String,
    pub provider_id: Option<String>,
    pub upstream_issuer: Option<String>,
    pub account_command_digest: Option<String>,
    pub link_session_digest: Option<String>,
    /// Hex SHA-256 of the invitation token a federated invitation acceptance consumes (PRD 0041).
    pub invitation_digest: Option<String>,
    /// The upstream ID token's authentication time, carried by an OIDC step-up (PRD 0041).
    pub auth_time: Option<i64>,
    /// SHA-256 of the exact workload-key admission request body.
    pub workload_key_digest: Option<String>,
}

struct Key {
    decoding: DecodingKey,
    material: String,
}

impl Key {
    fn read(path: &Path) -> Result<Self> {
        let pem = read_bounded(path, 4096)?;
        let decoding = DecodingKey::from_ed_pem(&pem)?;
        let material: String = std::str::from_utf8(&pem)?.chars().filter(|c| !c.is_ascii_whitespace()).collect();
        ensure!(material.len() == 106 && material.starts_with("-----BEGINPUBLICKEY-----")
            && material.ends_with("-----ENDPUBLICKEY-----"), "invalid Ed25519 public key encoding");
        Ok(Self { decoding, material })
    }
}

struct Signer {
    legacy: Option<Key>,
    keys: HashMap<String, Key>,
    scopes: HashSet<String>,
}

pub struct Trust(PathBuf);

fn read_bounded(path: &Path, limit: usize) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    fs::File::open(path)?.take((limit + 1) as u64).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= limit, "workload trust file exceeds limit");
    Ok(bytes)
}

impl Trust {
    pub fn load(path: &Path) -> Result<Self> {
        Self::read(path)?;
        Ok(Self(path.to_path_buf()))
    }

    fn read(path: &Path) -> Result<HashMap<String, Signer>> {
        let entries: HashMap<String, Entry> = serde_json::from_slice(&read_bounded(path, 64 * 1024)?)?;
        ensure!(entries.len() <= 128, "too many workload trust entries");
        let mut signers = HashMap::new();
        for (issuer, entry) in entries {
            ensure!(identifier(&issuer) && !entry.scopes.is_empty()
                    && entry.scopes.iter().all(|s| (issuer == "fp.authorization"
                        && s == "identity:project-sharing-account-names") || matches!(s.as_str(),
                        "identity:establish" | "identity:inspect" | "identity:appearance" | "identity:revoke" | "identity:delegate"
                        | "identity:workload-readiness" | "identity:administer-accounts" | "identity:enroll-local"
                        | "identity:manage-account-administrators" | "identity:reset-account-authenticator"
                        | "identity:administer-provider-policy" | "identity:administer-server-provider-policy"
                        | "identity:issue-device" | "identity:manage-devices" | "identity:device-access"
                        | "identity:workload-admission" | "identity:delegate-on-behalf"
                        | "identity:record-provider-test" | "identity:activate-provider"
                        | "identity:link-federated-account" | "identity:unlink-federated-account"
                        | "identity:migrate-federated-account" | "identity:accept-federated-invitation"
                        | "identity:step-up-account-administrators"))
                    // Only a platform principal may admit workload keys, never a workload itself.
                    && !(workload_issuer(&issuer) && entry.scopes.contains(ADMISSION_SCOPE))
                    && (entry.scopes.iter().all(|s| s != ADMISSION_SCOPE) || entry.scopes.len() == 1),
                    "invalid workload trust policy");
            ensure!(entry.keys.len() <= 8 && (entry.public_key_file.is_some() || !entry.keys.is_empty()),
                "invalid workload key policy");
            let mut keys = HashMap::new();
            for (id, path) in entry.keys {
                ensure!(identifier(&id), "invalid workload key identifier");
                keys.insert(id, Key::read(&path)?);
            }
            let legacy = entry.public_key_file.map(|path| {
                Key::read(&path)
            }).transpose()?;
            signers.insert(issuer, Signer {
                legacy, keys,
                scopes: entry.scopes,
            });
        }
        Ok(signers)
    }

    /// The bearer token, its key ID and its unverified claims, which only select a key.
    fn bearer(headers: &HeaderMap) -> Option<(Option<String>, Claims, String)> {
        if headers.get_all("authorization").iter().count() != 1 {
            return None;
        }
        let (scheme, token) = headers.get("authorization")?.to_str().ok()?.split_once(' ')?;
        if !scheme.eq_ignore_ascii_case("bearer") || token.len() > 8192 {
            return None;
        }
        let header = decode_header(token).ok()?;
        if header.alg != Algorithm::EdDSA {
            return None;
        }
        let hint: Claims = insecure_decode(token).ok()?.claims;
        Some((header.kid, hint, token.to_owned()))
    }

    fn validate(token: &str, issuer: &str, key: &DecodingKey, scopes: &HashSet<String>, needed: &str) -> Option<Claims> {
        let mut validation = Validation::new(Algorithm::EdDSA);
        validation.set_issuer(&[issuer]);
        validation.set_audience(&["fp.identity"]);
        validation.validate_nbf = true;
        validation.leeway = 0;
        let claims = decode::<Claims>(token, key, &validation).ok()?.claims;
        let now = Utc::now().timestamp();
        if claims.aud != "fp.identity" || claims.iat > now || claims.nbf > now || claims.exp <= now
            || !claims.exp.checked_sub(claims.iat).is_some_and(|duration| (1..=60).contains(&duration))
            || !crate::bounded(&claims.sub, 255) || !identifier(&claims.jti) {
            return None;
        }
        let mut includes = false;
        for scope in claims.scope.split_ascii_whitespace() {
            if !scopes.contains(scope) {
                return None;
            }
            includes |= scope == needed;
        }
        includes.then_some(claims)
    }

    pub async fn verify(&self, db: &PgPool, headers: &HeaderMap, needed: &str) -> Result<Option<Claims>> {
        let Some((kid, hint, token)) = Self::bearer(headers) else { return Ok(None) };
        // Read the current operator bundle for every proof. An unreadable or invalid
        // bundle invalidates the request rather than preserving stale trust.
        let Ok(signers) = Self::read(&self.0) else { return Ok(None) };
        if let Some(signer) = signers.get(&hint.iss) {
            let key = match kid {
                Some(id) => signer.keys.get(&id),
                None => signer.legacy.as_ref(),
            };
            let Some(key) = key else { return Ok(None) };
            let Some(claims) = Self::validate(&token, &hint.iss, &key.decoding, &signer.scopes, needed) else {
                return Ok(None);
            };
            let query = sqlx::query_scalar::<_, bool>(
                "SELECT NOT pg_is_in_recovery() AND EXISTS (SELECT 1 FROM workload_key_state
                   WHERE issuer=$1 AND public_key=$2 AND admitted_at IS NOT NULL AND withdrawn_at IS NULL)"
            ).bind(&claims.iss).bind(&key.material).fetch_one(db);
            let admitted = tokio::time::timeout(Duration::from_millis(1250), query).await
                .context("workload admission lookup deadline")??;
            return Ok((admitted && claims.exp > Utc::now().timestamp()).then_some(claims));
        }
        // A workload the deployment controller enrolled has no bundle entry: its current admission row holds the
        // key and scopes. The pattern keeps every platform principal on the bundle-plus-row rule.
        if kid.is_some() || !workload_issuer(&hint.iss) {
            return Ok(None);
        }
        let query = sqlx::query_as::<_, (String, Vec<String>)>(
            "SELECT public_key, scopes FROM workload_key_state
             WHERE issuer=$1 AND admitted_via='controller' AND admitted_at IS NOT NULL AND withdrawn_at IS NULL
               AND NOT pg_is_in_recovery() LIMIT 4"
        ).bind(&hint.iss).fetch_all(db);
        let rows = tokio::time::timeout(Duration::from_millis(1250), query).await
            .context("workload admission lookup deadline")??;
        for (material, scopes) in rows {
            let Some(key) = decoding_key(&material) else { continue };
            let scopes: HashSet<String> = scopes.into_iter().collect();
            if let Some(claims) = Self::validate(&token, &hint.iss, &key, &scopes, needed)
                && claims.exp > Utc::now().timestamp()
            {
                return Ok(Some(claims));
            }
        }
        Ok(None)
    }
}

pub const ADMISSION_SCOPE: &str = "identity:workload-admission";

/// `fp.workload.<64 lowercase hex>`, the only principals whose keys the controller may admit.
pub fn workload_issuer(issuer: &str) -> bool {
    issuer.strip_prefix("fp.workload.").is_some_and(|hash| {
        hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

/// Normalized Ed25519 public key material: the PEM with all whitespace removed.
pub fn key_material(pem: &str) -> Option<String> {
    let material: String = pem.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    let body = material.strip_prefix("-----BEGINPUBLICKEY-----")?.strip_suffix("-----ENDPUBLICKEY-----")?;
    (body.len() == 60 && body.bytes().all(|b| b.is_ascii_alphanumeric() || b"+/=".contains(&b))
        && decoding_key(&material).is_some()).then_some(material)
}

fn decoding_key(material: &str) -> Option<DecodingKey> {
    let body = material.strip_prefix("-----BEGINPUBLICKEY-----")?.strip_suffix("-----ENDPUBLICKEY-----")?;
    DecodingKey::from_ed_pem(format!("-----BEGIN PUBLIC KEY-----\n{body}\n-----END PUBLIC KEY-----\n").as_bytes()).ok()
}

pub async fn manage(db: &PgPool, action: &str, actor: &str, issuer: &str, path: &Path) -> Result<()> {
    ensure!(identifier(actor) && identifier(issuer), "invalid workload operator or issuer");
    let key = Key::read(path)?;
    match action {
        "admit" => {
            let result = sqlx::query(
                "INSERT INTO workload_key_state (issuer,public_key,admitted_at,admitted_by)
                 VALUES ($1,$2,clock_timestamp(),$3)
                 ON CONFLICT (issuer,public_key) DO UPDATE SET admitted_by=workload_key_state.admitted_by
                 WHERE workload_key_state.withdrawn_at IS NULL"
            ).bind(issuer).bind(key.material).bind(actor).execute(db).await?;
            ensure!(result.rows_affected() == 1, "withdrawn workload key cannot be re-admitted");
        }
        "withdraw" => {
            sqlx::query(
                "INSERT INTO workload_key_state (issuer,public_key,withdrawn_at,withdrawn_by)
                 VALUES ($1,$2,clock_timestamp(),$3)
                 ON CONFLICT (issuer,public_key) DO UPDATE SET withdrawn_at=excluded.withdrawn_at,
                 withdrawn_by=excluded.withdrawn_by WHERE workload_key_state.withdrawn_at IS NULL"
            ).bind(issuer).bind(key.material).bind(actor).execute(db).await?;
        }
        _ => anyhow::bail!("invalid workload key operation"),
    }
    Ok(())
}
