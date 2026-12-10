use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::{digest, signature};
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PublisherKey {
    publisher: String,
    namespace: String,
    status: KeyStatus,
    public_key: String,
}

#[derive(Deserialize, Eq, PartialEq)]
#[serde(rename_all = "lowercase")]
enum KeyStatus {
    Active,
    Revoked,
}

pub(crate) fn canonical_base64(input: &str, size: usize) -> Option<Vec<u8>> {
    let decoded = URL_SAFE_NO_PAD.decode(input).ok()?;
    (decoded.len() == size && URL_SAFE_NO_PAD.encode(&decoded) == input).then_some(decoded)
}

pub fn validate_trust(trust: &Value) -> Result<(), &'static str> {
    let keys: BTreeMap<String, PublisherKey> = serde_json::from_value(trust.clone())
        .map_err(|_| "INVALID_TRUST_STORE")?;
    let mut material = std::collections::BTreeSet::new();
    if keys.len() > 256 || keys.values().any(|key| !material.insert(&key.public_key) || key.publisher.is_empty()
        || key.namespace.is_empty() || canonical_base64(&key.public_key, 32).is_none())
    {
        return Err("INVALID_TRUST_STORE");
    }
    Ok(())
}

pub fn verify(mut manifest: Value, trust: Value) -> Result<String, &'static str> {
    let trust: BTreeMap<String, PublisherKey> = serde_json::from_value(trust)
        .map_err(|_| "INVALID_TRUST_STORE")?;
    let publisher = manifest["publisher"].as_str().ok_or("INVALID_MANIFEST")?;
    let id = manifest["id"].as_str().ok_or("INVALID_MANIFEST")?;
    let key_id = manifest["integrity"]["keyId"].as_str().ok_or("INVALID_MANIFEST")?;
    let key = trust.get(key_id).ok_or("PUBLISHER_UNTRUSTED")?;
    if key.status != KeyStatus::Active || key.publisher != publisher || key.namespace.is_empty()
        || !id.strip_prefix(&key.namespace).is_some_and(|name| name.starts_with('.'))
    {
        return Err("PUBLISHER_UNTRUSTED");
    }
    let public = canonical_base64(&key.public_key, 32).ok_or("INVALID_TRUST_STORE")?;
    let detached = manifest["integrity"].as_object_mut().and_then(|object| object.remove("signature"))
        .and_then(|value| canonical_base64(value.as_str()?, 64)).ok_or("SIGNATURE_INVALID")?;
    let canonical = serde_json_canonicalizer::to_vec(&manifest).map_err(|_| "INVALID_MANIFEST")?;
    signature::UnparsedPublicKey::new(&signature::ED25519, public)
        .verify(&canonical, &detached).map_err(|_| "SIGNATURE_INVALID")?;
    let bytes = digest::digest(&digest::SHA256, &canonical);
    Ok(format!("sha256:{}", bytes.as_ref().iter().map(|byte| format!("{byte:02x}")).collect::<String>()))
}
