//! Source and publisher-trust administration for the administrative Gateway (PRD 0031 increment 5, D-2 and D-3).
//!
//! The Gateway calls these endpoints only after Authorization allowed the administrator `platform.sources.manage`,
//! with a proof from a key admitted for catalog administration in the administrator's organization and bound to
//! the exact command. Sources are checked with the rules of `catalog source add`; publisher keys are added only
//! from what the administrator entered, with the fingerprint they confirmed, never from a source index.
use crate::{
    catalog::{check_trust_transition, id},
    catalog_admin::uuid,
    handoff::{Request, Signer, authenticate, reply},
    signature::canonical_base64,
};
use axum::{
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::Response,
};
use ring::digest::{SHA256, digest};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sqlx::PgPool;
use std::path::Path;

pub(crate) const MAX_REVISION: i64 = 9_007_199_254_740_991;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Command {
    pub(crate) organization: String,
    pub(crate) actor: String,
    pub(crate) change: Option<Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SourceChange {
    operation: String,
    name: String,
    fingerprint: String,
    url: Option<String>,
    private_network: Option<bool>,
    revision: i64,
    request_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct TrustChange {
    operation: String,
    key_id: String,
    fingerprint: String,
    publisher: Option<String>,
    namespace: Option<String>,
    public_key: Option<String>,
    revision: i64,
    request_id: String,
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn fingerprint_text(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// The SHA-256 of the raw 32-byte Ed25519 key, as 64 lowercase hex characters (contracts/sources/v1.md).
pub(crate) fn fingerprint(public_key: &str) -> Option<String> {
    canonical_base64(public_key, 32).map(|raw| hex(digest(&SHA256, &raw).as_ref()))
}

/// The source change as the database stores and replays it.
fn source_change(change: &SourceChange, root: &Path) -> Result<Value, &'static str> {
    crate::staging::source_name(&change.name)?;
    if !fingerprint_text(&change.fingerprint) {
        return Err("INVALID_REQUEST");
    }
    match change.operation.as_str() {
        "add" => {
            let url = change.url.as_deref().ok_or("INVALID_REQUEST")?;
            crate::fetch::parse_base(url, root)?;
            Ok(
                json!({"operation": "add", "name": change.name, "url": url, "fingerprint": change.fingerprint,
                "privateNetwork": change.private_network.unwrap_or(false)}),
            )
        }
        // refresh asks the fetcher to refresh the source's index; the serving Registry only records the request.
        "enable" | "disable" | "remove" | "refresh"
            if change.url.is_none() && change.private_network.is_none() =>
        {
            Ok(
                json!({"operation": change.operation, "name": change.name, "fingerprint": change.fingerprint}),
            )
        }
        _ => Err("INVALID_REQUEST"),
    }
}

/// The trust entry the change gives `key_id`. An added key must match the fingerprint the administrator confirmed;
/// a revoked key must be the one whose fingerprint they were shown.
fn trust_entry(trust: &Value, change: &TrustChange) -> Result<Value, &'static str> {
    id(&change.key_id)?;
    if !fingerprint_text(&change.fingerprint) {
        return Err("INVALID_REQUEST");
    }
    match change.operation.as_str() {
        "trust" => {
            let (Some(publisher), Some(namespace), Some(public_key)) =
                (&change.publisher, &change.namespace, &change.public_key)
            else {
                return Err("INVALID_REQUEST");
            };
            id(publisher)?;
            id(namespace)?;
            if namespace.starts_with('.') || namespace.ends_with('.') {
                return Err("INVALID_REQUEST");
            }
            if fingerprint(public_key).ok_or("INVALID_REQUEST")? != change.fingerprint {
                return Err("KEY_FINGERPRINT_MISMATCH");
            }
            Ok(
                json!({"publisher": publisher, "namespace": namespace, "status": "active", "public_key": public_key}),
            )
        }
        "revoke"
            if change.publisher.is_none()
                && change.namespace.is_none()
                && change.public_key.is_none() =>
        {
            let mut entry = trust
                .get(&change.key_id)
                .filter(|entry| entry.is_object())
                .cloned()
                .ok_or("PUBLISHER_UNKNOWN")?;
            if entry["public_key"]
                .as_str()
                .and_then(fingerprint)
                .as_deref()
                != Some(change.fingerprint.as_str())
            {
                return Err("KEY_FINGERPRINT_MISMATCH");
            }
            entry["status"] = json!("revoked");
            Ok(entry)
        }
        _ => Err("INVALID_REQUEST"),
    }
}

/// The complete trust after the change, checked like `catalog trust`.
fn replacement(trust: &Value, change: &TrustChange, entry: Value) -> Result<Value, &'static str> {
    let mut keys: Map<String, Value> = trust.as_object().cloned().ok_or("INVALID_TRUST_STORE")?;
    match change.operation.as_str() {
        "trust"
            if keys.contains_key(&change.key_id)
                || keys
                    .values()
                    .any(|key| key["public_key"] == entry["public_key"]) =>
        {
            return Err("PUBLISHER_KEY_CONFLICT");
        }
        "revoke" if trust[&change.key_id]["status"] != "active" => {
            return Err("INVALID_TRUST_TRANSITION");
        }
        _ => {}
    }
    keys.insert(change.key_id.clone(), entry);
    let replacement = Value::Object(keys);
    check_trust_transition(trust, &replacement)?;
    Ok(replacement)
}

/// The trusted publisher keys for display, each with its fingerprint.
fn publishers(trust: &Value) -> Value {
    let keys = trust.as_object().map(|keys| keys.iter().map(|(key_id, key)| json!({
        "keyId": key_id, "publisher": key["publisher"], "namespace": key["namespace"], "status": key["status"],
        "publicKey": key["public_key"], "fingerprint": key["public_key"].as_str().and_then(fingerprint),
    })).collect::<Vec<_>>()).unwrap_or_default();
    Value::Array(keys)
}

pub(crate) fn invalid(code: &str) -> Response {
    reply(StatusCode::BAD_REQUEST, json!({"code": code}))
}

pub(crate) fn denied() -> Response {
    reply(StatusCode::FORBIDDEN, json!({"code": "ACCESS_DENIED"}))
}

pub(crate) fn unavailable() -> Response {
    reply(
        StatusCode::SERVICE_UNAVAILABLE,
        json!({"code": "CATALOG_UNAVAILABLE"}),
    )
}

pub(crate) fn outcome(result: Value) -> Response {
    match result["code"].as_str() {
        Some("ACCESS_DENIED") => denied(),
        Some("INVALID_REQUEST") => invalid("INVALID_REQUEST"),
        Some(_) => reply(StatusCode::CONFLICT, result),
        None => reply(StatusCode::OK, result),
    }
}

/// The command and its signer when the proof was issued for exactly these bytes and this kind of request.
pub(crate) async fn signed(
    db: &PgPool,
    headers: &HeaderMap,
    bytes: &Bytes,
    kind: &str,
) -> Result<(Command, Signer, i64), Response> {
    let command =
        serde_json::from_slice::<Command>(bytes).map_err(|_| invalid("INVALID_REQUEST"))?;
    if id(&command.organization).is_err() || !uuid(&command.actor) {
        return Err(invalid("INVALID_REQUEST"));
    }
    let request = Request {
        organization: command.organization.clone(),
        request: kind.into(),
        fence: hex(digest(&SHA256, bytes).as_ref()),
    };
    let signer = match authenticate(db, headers, &request, "registry:catalog-admin").await {
        Ok(Some(signer)) => signer,
        Ok(None) => return Err(denied()),
        Err(_) => return Err(unavailable()),
    };
    let expiry = i64::try_from(signer.expires).map_err(|_| denied())?;
    Ok((command, signer, expiry))
}

pub async fn sources(State(db): State<PgPool>, headers: HeaderMap, bytes: Bytes) -> Response {
    let (command, signer, expiry) = match signed(&db, &headers, &bytes, "source-admin").await {
        Ok(signed) => signed,
        Err(response) => return response,
    };
    let Some(raw) = command.change else {
        let listed: Result<Option<Value>, _> = sqlx::query_scalar(
            "SELECT registry_browser_sources($1,$2,$3,$4,to_timestamp($5::bigint))",
        )
        .bind(&command.organization)
        .bind(&signer.issuer)
        .bind(&signer.key_id)
        .bind(&signer.public_key)
        .bind(expiry)
        .fetch_one(&db)
        .await;
        return match listed {
            Ok(Some(sources)) => reply(StatusCode::OK, sources),
            Ok(None) => denied(),
            Err(_) => unavailable(),
        };
    };
    let Ok(change) = serde_json::from_value::<SourceChange>(raw) else {
        return invalid("INVALID_REQUEST");
    };
    if !uuid(&change.request_id) || !(0..=MAX_REVISION).contains(&change.revision) {
        return invalid("INVALID_REQUEST");
    }
    let Ok(settings) = crate::staging::Settings::from_env(false) else {
        return unavailable();
    };
    let stored = match source_change(&change, &settings.root) {
        Ok(stored) => stored,
        Err(code) => return invalid(code),
    };
    let result: Result<Value, _> = sqlx::query_scalar(
        "SELECT registry_browser_change_source($1,$2::text::uuid,$3::text::uuid,$4,$5,$6,$7,$8,to_timestamp($9::bigint))")
        .bind(&command.organization).bind(&command.actor).bind(&change.request_id).bind(change.revision)
        .bind(&stored).bind(&signer.issuer).bind(&signer.key_id).bind(&signer.public_key).bind(expiry)
        .fetch_one(&db).await;
    match result {
        Ok(value) => outcome(value),
        Err(_) => unavailable(),
    }
}

pub async fn publishers_admin(
    State(db): State<PgPool>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    let (command, signer, expiry) = match signed(&db, &headers, &bytes, "publisher-admin").await {
        Ok(signed) => signed,
        Err(response) => return response,
    };
    let current: Result<Option<Value>, _> =
        sqlx::query_scalar("SELECT registry_browser_trust($1,$2,$3,$4,to_timestamp($5::bigint))")
            .bind(&command.organization)
            .bind(&signer.issuer)
            .bind(&signer.key_id)
            .bind(&signer.public_key)
            .bind(expiry)
            .fetch_one(&db)
            .await;
    let current = match current {
        Ok(Some(current)) => current,
        Ok(None) => return denied(),
        Err(_) => return unavailable(),
    };
    let (Some(revision), trust) = (current["revision"].as_i64(), &current["trust"]) else {
        return unavailable();
    };
    let Some(raw) = command.change else {
        return reply(
            StatusCode::OK,
            json!({"revision": revision, "publishers": publishers(trust)}),
        );
    };
    let Ok(change) = serde_json::from_value::<TrustChange>(raw) else {
        return invalid("INVALID_REQUEST");
    };
    if !uuid(&change.request_id) || !(0..=MAX_REVISION).contains(&change.revision) {
        return invalid("INVALID_REQUEST");
    }
    let entry = match trust_entry(trust, &change) {
        Ok(entry) => entry,
        Err(code @ "INVALID_REQUEST") => return invalid(code),
        Err(code) => return reply(StatusCode::CONFLICT, json!({"code": code})),
    };
    // A retry of a committed change no longer applies to the current trust; the database answers it from its
    // receipt, or refuses it as stale, before looking at the replacement.
    let mut keys = trust.as_object().cloned().unwrap_or_default();
    keys.insert(change.key_id.clone(), entry.clone());
    let mut complete = Value::Object(keys);
    if revision == change.revision {
        complete = match replacement(trust, &change, entry) {
            Ok(complete) => complete,
            Err(code) => return reply(StatusCode::CONFLICT, json!({"code": code})),
        };
    }
    let result: Result<Value, _> = sqlx::query_scalar(
        "SELECT registry_browser_change_trust($1,$2::text::uuid,$3::text::uuid,$4,$5,$6,$7,$8,$9,$10,$11,
            to_timestamp($12::bigint))")
        .bind(&command.organization).bind(&command.actor).bind(&change.request_id).bind(change.revision)
        .bind(&change.operation).bind(&change.key_id).bind(&change.fingerprint).bind(&complete)
        .bind(&signer.issuer).bind(&signer.key_id).bind(&signer.public_key).bind(expiry).fetch_one(&db).await;
    match result {
        Ok(value) => outcome(value),
        Err(_) => unavailable(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};

    const KEY: [u8; 32] = [7; 32];

    fn public() -> String {
        URL_SAFE_NO_PAD.encode(KEY)
    }

    fn change(operation: &str) -> TrustChange {
        TrustChange {
            operation: operation.into(),
            key_id: "net.example.release".into(),
            fingerprint: fingerprint(&public()).unwrap(),
            publisher: Some("net.example".into()),
            namespace: Some("net.example".into()),
            public_key: Some(public()),
            revision: 3,
            request_id: "00000000-0000-4000-8000-000000000000".into(),
        }
    }

    fn existing() -> Value {
        json!({"org.example.fixture-key": {"publisher": "org.example", "namespace": "org.example", "status": "active",
            "public_key": URL_SAFE_NO_PAD.encode([9u8; 32])}})
    }

    #[test]
    fn fingerprints_are_the_sha256_of_the_raw_key() {
        assert_eq!(
            fingerprint(&public()).unwrap(),
            hex(digest(&SHA256, &KEY).as_ref())
        );
        assert_eq!(fingerprint("not a key"), None);
        assert_eq!(fingerprint(&URL_SAFE_NO_PAD.encode([7u8; 31])), None);
    }

    #[test]
    fn a_publisher_is_trusted_only_with_its_confirmed_fingerprint_and_a_namespace() {
        let trust = existing();
        let added = change("trust");
        let entry = trust_entry(&trust, &added).unwrap();
        let complete = replacement(&trust, &added, entry).unwrap();
        assert_eq!(complete["net.example.release"]["status"], "active");
        assert_eq!(complete["net.example.release"]["namespace"], "net.example");
        assert_eq!(
            complete["org.example.fixture-key"],
            trust["org.example.fixture-key"]
        );

        let mut wrong = change("trust");
        wrong.fingerprint = "0".repeat(64);
        assert_eq!(trust_entry(&trust, &wrong), Err("KEY_FINGERPRINT_MISMATCH"));
        let mut unnamed = change("trust");
        unnamed.namespace = None;
        assert_eq!(trust_entry(&trust, &unnamed), Err("INVALID_REQUEST"));
        let mut dotted = change("trust");
        dotted.namespace = Some("net.example.".into());
        assert_eq!(trust_entry(&trust, &dotted), Err("INVALID_REQUEST"));

        // The same key under a second ID, or a second key under an existing ID, is refused.
        let mut copy = change("trust");
        copy.key_id = "net.example.copy".into();
        let entry = trust_entry(&complete, &copy).unwrap();
        assert_eq!(
            replacement(&complete, &copy, entry),
            Err("PUBLISHER_KEY_CONFLICT")
        );
        let entry = trust_entry(&complete, &added).unwrap();
        assert_eq!(
            replacement(&complete, &added, entry),
            Err("PUBLISHER_KEY_CONFLICT")
        );
    }

    #[test]
    fn revocation_names_the_shown_key_and_happens_once() {
        let trust = existing();
        let added = change("trust");
        let trusted = replacement(&trust, &added, trust_entry(&trust, &added).unwrap()).unwrap();
        let mut revoke = change("revoke");
        revoke.publisher = None;
        revoke.namespace = None;
        revoke.public_key = None;
        let entry = trust_entry(&trusted, &revoke).unwrap();
        let revoked = replacement(&trusted, &revoke, entry).unwrap();
        assert_eq!(revoked["net.example.release"]["status"], "revoked");
        assert_eq!(revoked["net.example.release"]["public_key"], public());
        let entry = trust_entry(&revoked, &revoke).unwrap();
        assert_eq!(
            replacement(&revoked, &revoke, entry),
            Err("INVALID_TRUST_TRANSITION")
        );

        let mut other = change("revoke");
        other.publisher = None;
        other.namespace = None;
        other.public_key = None;
        other.key_id = "org.example.fixture-key".into();
        assert_eq!(
            trust_entry(&trusted, &other),
            Err("KEY_FINGERPRINT_MISMATCH")
        );
        other.key_id = "org.example.unknown".into();
        assert_eq!(trust_entry(&trusted, &other), Err("PUBLISHER_UNKNOWN"));
        assert_eq!(
            trust_entry(&trusted, &change("revoke")),
            Err("INVALID_REQUEST")
        );
    }

    #[test]
    fn publishers_are_listed_with_fingerprints() {
        let listed = publishers(&existing());
        assert_eq!(listed[0]["keyId"], "org.example.fixture-key");
        assert_eq!(
            listed[0]["fingerprint"],
            fingerprint(&URL_SAFE_NO_PAD.encode([9u8; 32])).unwrap()
        );
    }

    #[test]
    fn source_changes_use_the_rules_of_catalog_source_add() {
        let root = Path::new("/sources");
        let add = |url: &str, private| SourceChange {
            operation: "add".into(),
            name: "household".into(),
            fingerprint: "a".repeat(64),
            url: Some(url.into()),
            private_network: private,
            revision: 0,
            request_id: "00000000-0000-4000-8000-000000000000".into(),
        };
        assert_eq!(
            source_change(&add("https://apps.example.org/index/", None), root).unwrap()["privateNetwork"],
            false
        );
        assert_eq!(
            source_change(&add("file:///sources/mirror/", Some(true)), root).unwrap()["privateNetwork"],
            true
        );
        for refused in [
            "http://apps.example.org/",
            "https://192.0.2.1/",
            "file:///etc/",
            "https://apps.example.org/x",
        ] {
            assert_eq!(
                source_change(&add(refused, None), root),
                Err("INVALID_SOURCE"),
                "{refused}"
            );
        }
        let mut short = add("https://apps.example.org/", None);
        short.fingerprint = "A".repeat(64);
        assert_eq!(source_change(&short, root), Err("INVALID_REQUEST"));
        let mut disable = add("https://apps.example.org/", None);
        disable.operation = "disable".into();
        assert_eq!(source_change(&disable, root), Err("INVALID_REQUEST"));
        disable.url = None;
        assert_eq!(
            source_change(&disable, root).unwrap(),
            json!({"operation": "disable", "name": "household", "fingerprint": "a".repeat(64)})
        );
        disable.name = "Bad Name".into();
        assert_eq!(source_change(&disable, root), Err("INVALID_REQUEST"));
    }
}
