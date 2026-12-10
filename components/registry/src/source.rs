//! Offline verification of a signed source index (`contracts/sources/v1.md`).
//!
//! The verifier is pure: it reads the index bytes and the operator's source
//! configuration and returns the verified document. It never reads or changes
//! publisher trust, so an index cannot grant trust to anything it lists.

use crate::{signature::canonical_base64, strict_json};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::{digest, signature::{self, KeyPair}};
use serde_json::{Value, json};
use std::{collections::BTreeSet, sync::LazyLock};

pub const MAX_BYTES: usize = 4 * 1024 * 1024;
const MAX_PLUGINS: usize = 2_000;
const MAX_VERSIONS_PER_PLUGIN: usize = 32;
const MAX_VERSIONS: usize = 10_000;
const MAX_HOSTS: usize = 8;
const MAX_IMAGES: usize = 32;
const MAX_ASSETS: usize = 256;
const MAX_STRING_BYTES: usize = 256;

static SCHEMA: LazyLock<Option<jsonschema::Validator>> = LazyLock::new(|| {
    let schema = serde_json::from_str(include_str!(env!("FP_SOURCES_SCHEMA"))).ok()?;
    jsonschema::draft202012::options().should_validate_formats(true).build(&schema).ok()
});

/// How the source is reached. Only a local directory source may serve an
/// expired index, and the caller must show that as a warning.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Kind {
    Https,
    Local,
}

/// The operator's configuration for one source.
pub struct Expected<'a> {
    /// Lowercase hex SHA-256 of the raw 32-byte Ed25519 index key.
    pub fingerprint: &'a str,
    /// The highest serial previously accepted for this source.
    pub last_serial: Option<u64>,
    pub kind: Kind,
    /// Seconds since the Unix epoch.
    pub now: i64,
}

#[derive(Debug)]
pub struct Verified {
    pub index: Value,
    pub serial: u64,
    /// `sha256:` digest of the canonical bytes that were signed.
    pub digest: String,
    /// True only for an expired index accepted from a local directory source.
    pub expired: bool,
}

/// Lowercase hex SHA-256 of a raw public key.
pub fn fingerprint(public_key: &[u8]) -> String {
    hex(digest::digest(&digest::SHA256, public_key).as_ref())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn items(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn strings_within_limit(value: &Value) -> bool {
    match value {
        Value::String(text) => text.len() <= MAX_STRING_BYTES,
        Value::Array(values) => values.iter().all(strings_within_limit),
        Value::Object(members) => members.iter()
            .all(|(key, value)| key.len() <= MAX_STRING_BYTES && strings_within_limit(value)),
        _ => true,
    }
}

/// Entry and string limits, checked before the schema walks the document.
fn check_limits(index: &Value) -> Result<(), &'static str> {
    let plugins = items(&index["plugins"]);
    let versions = plugins.iter().map(|plugin| items(&plugin["versions"]));
    if plugins.len() > MAX_PLUGINS || items(&index["hosts"]).len() > MAX_HOSTS
        || versions.clone().any(|list| list.len() > MAX_VERSIONS_PER_PLUGIN)
        || versions.clone().map(<[Value]>::len).sum::<usize>() > MAX_VERSIONS
        || versions.flatten().any(|version| {
            items(&version["images"]).len() > MAX_IMAGES || items(&version["frontend"]).len() > MAX_ASSETS
        })
        || !strings_within_limit(index)
    {
        return Err("INDEX_TOO_LARGE");
    }
    Ok(())
}

/// Parses `YYYY-MM-DDTHH:MM:SSZ` into seconds since the Unix epoch.
pub fn timestamp(text: &str) -> Option<i64> {
    let bytes = text.as_bytes();
    if bytes.len() != 20 || bytes[19] != b'Z' {
        return None;
    }
    let field = |range: std::ops::Range<usize>| text.get(range)?.parse::<i64>().ok();
    let (year, month, day) = (field(0..4)?, field(5..7)?, field(8..10)?);
    let (hour, minute, second) = (field(11..13)?, field(14..16)?, field(17..19)?);
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || minute > 59 || second > 59 {
        return None;
    }
    // Days from civil date (proleptic Gregorian), after Howard Hinnant.
    let shifted = if month <= 2 { year - 1 } else { year };
    let era = shifted.div_euclid(400);
    let year_of_era = shifted - era * 400;
    let day_of_year = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    let days = era * 146_097 + day_of_era - 719_468;
    Some(days * 86_400 + hour * 3_600 + minute * 60 + second)
}

/// Structural rules the schema cannot express.
fn check_semantics(index: &Value) -> Result<(), &'static str> {
    let generated = index["source"]["generatedAt"].as_str().and_then(timestamp);
    let expires = index["source"]["expiresAt"].as_str().and_then(timestamp);
    if !generated.zip(expires).is_some_and(|(generated, expires)| generated < expires) {
        return Err("INDEX_INVALID");
    }
    let mut plugins = BTreeSet::new();
    for plugin in items(&index["plugins"]) {
        if !plugins.insert(plugin["id"].as_str()) {
            return Err("INDEX_INVALID");
        }
        let mut versions = BTreeSet::new();
        for version in items(&plugin["versions"]) {
            let mut services = BTreeSet::new();
            let mut paths = BTreeSet::new();
            if !versions.insert(version["version"].as_str())
                || !items(&version["images"]).iter().all(|image| services.insert(image["service"].as_str()))
                || !items(&version["frontend"]).iter().all(|asset| paths.insert(asset["path"].as_str()))
            {
                return Err("INDEX_INVALID");
            }
        }
    }
    Ok(())
}

fn check_structure(index: &Value) -> Result<(), &'static str> {
    check_limits(index)?;
    if !SCHEMA.as_ref().ok_or("SCHEMA_UNAVAILABLE")?.is_valid(index) {
        return Err("INDEX_INVALID");
    }
    check_semantics(index)
}

/// Removes `integrity.signature` and returns it with the canonical signed bytes.
fn detach(index: &mut Value) -> Option<(Value, Vec<u8>)> {
    let detached = index["integrity"].as_object_mut()?.remove("signature")?;
    Some((detached, serde_json_canonicalizer::to_vec(index).ok()?))
}

pub fn verify(bytes: &[u8], expected: &Expected) -> Result<Verified, &'static str> {
    if bytes.len() > MAX_BYTES {
        return Err("INDEX_TOO_LARGE");
    }
    let mut index = strict_json::parse_strict(bytes).map_err(|_| "INDEX_INVALID")?;
    check_structure(&index)?;
    let public = index["signingKey"]["publicKey"].as_str()
        .and_then(|key| canonical_base64(key, 32)).ok_or("INDEX_INVALID")?;
    if fingerprint(&public) != expected.fingerprint {
        return Err("INDEX_KEY_MISMATCH");
    }
    let (detached, canonical) = detach(&mut index).ok_or("INDEX_INVALID")?;
    let signature = detached.as_str().and_then(|value| canonical_base64(value, 64))
        .ok_or("INDEX_SIGNATURE_INVALID")?;
    signature::UnparsedPublicKey::new(&signature::ED25519, &public)
        .verify(&canonical, &signature).map_err(|_| "INDEX_SIGNATURE_INVALID")?;
    index["integrity"]["signature"] = detached;
    let serial = index["source"]["serial"].as_u64().ok_or("INDEX_INVALID")?;
    if expected.last_serial.is_some_and(|last| serial < last) {
        return Err("INDEX_ROLLBACK");
    }
    let expires = index["source"]["expiresAt"].as_str().and_then(timestamp).ok_or("INDEX_INVALID")?;
    let expired = expected.now >= expires;
    if expired && expected.kind == Kind::Https {
        return Err("INDEX_EXPIRED");
    }
    let digest = format!("sha256:{}", hex(digest::digest(&digest::SHA256, &canonical).as_ref()));
    Ok(Verified { index, serial, digest, expired })
}

/// Finds one plugin version in a verified index. A revoked version cannot be selected.
pub fn select<'a>(index: &'a Value, plugin: &str, version: &str) -> Result<&'a Value, &'static str> {
    let entry = items(&index["plugins"]).iter()
        .find(|entry| entry["id"] == plugin)
        .and_then(|entry| items(&entry["versions"]).iter().find(|entry| entry["version"] == version))
        .ok_or("VERSION_UNKNOWN")?;
    if entry["revoked"] != false {
        return Err("VERSION_REVOKED");
    }
    Ok(entry)
}

/// Reads an Ed25519 private key as PKCS#8, in DER or in a PEM `PRIVATE KEY` block.
pub fn signing_key(input: &[u8]) -> Result<signature::Ed25519KeyPair, &'static str> {
    let der = match std::str::from_utf8(input).ok().map(str::trim)
        .and_then(|text| text.strip_prefix("-----BEGIN PRIVATE KEY-----"))
        .and_then(|text| text.strip_suffix("-----END PRIVATE KEY-----"))
    {
        Some(body) => base64::engine::general_purpose::STANDARD
            .decode(body.split_whitespace().collect::<String>()).map_err(|_| "INVALID_SIGNING_KEY")?,
        None => input.to_vec(),
    };
    signature::Ed25519KeyPair::from_pkcs8_maybe_unchecked(&der).map_err(|_| "INVALID_SIGNING_KEY")
}

/// Signs an index with the index key. The key's public half replaces
/// `signingKey.publicKey`, and the result must satisfy every structural rule.
pub fn sign(mut index: Value, key: &signature::Ed25519KeyPair) -> Result<Value, &'static str> {
    if !index.is_object() || !index["signingKey"].is_object() {
        return Err("INDEX_INVALID");
    }
    index["signingKey"]["publicKey"] = json!(URL_SAFE_NO_PAD.encode(key.public_key().as_ref()));
    // A placeholder of the final length, so the limits and schema see the signed shape.
    index["integrity"] = json!({ "signature": "A".repeat(86) });
    check_structure(&index)?;
    let (_, canonical) = detach(&mut index).ok_or("INDEX_INVALID")?;
    index["integrity"]["signature"] = json!(URL_SAFE_NO_PAD.encode(key.sign(&canonical).as_ref()));
    Ok(index)
}

#[cfg(test)]
mod tests {
    use super::*;

    const VECTORS: &str = include_str!("../../../contracts/fixtures/sources-vectors.json");

    fn vectors() -> Value {
        serde_json::from_str(VECTORS).unwrap()
    }

    fn case<'a>(vectors: &'a Value, id: &str) -> &'a Value {
        items(&vectors["cases"]).iter().find(|case| case["id"] == id).unwrap()
    }

    fn bytes(vectors: &Value, entry: &Value) -> Vec<u8> {
        if let Some(raw) = entry["raw"].as_str() {
            return raw.as_bytes().to_vec();
        }
        if let Some(pad) = entry["padTo"].as_u64() {
            let mut bytes = bytes(vectors, case(vectors, entry["base"].as_str().unwrap()));
            bytes.resize(pad as usize, b' ');
            return bytes;
        }
        serde_json::to_vec(&entry["document"]).unwrap()
    }

    fn expected<'a>(vectors: &'a Value, case: &'a Value) -> Expected<'a> {
        let setting = |name: &str| case.get(name).unwrap_or(&vectors["defaults"][name]);
        Expected {
            fingerprint: setting("fingerprint").as_str().unwrap(),
            last_serial: setting("lastSerial").as_u64(),
            kind: if setting("source") == "local" { Kind::Local } else { Kind::Https },
            now: timestamp(setting("now").as_str().unwrap()).unwrap(),
        }
    }

    /// PKCS#8 v1 DER for a published test seed.
    fn pkcs8(vectors: &Value, name: &str) -> Vec<u8> {
        let seed = vectors["keys"][name]["seed"].as_str().unwrap();
        let mut der = vec![0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20];
        der.extend((0..seed.len()).step_by(2).map(|at| u8::from_str_radix(&seed[at..at + 2], 16).unwrap()));
        der
    }

    fn key(vectors: &Value, name: &str) -> signature::Ed25519KeyPair {
        signing_key(&pkcs8(vectors, name)).unwrap()
    }

    #[test]
    fn signing_keys_load_from_der_and_pem() {
        let vectors = vectors();
        let der = pkcs8(&vectors, "index");
        let pem = format!("-----BEGIN PRIVATE KEY-----\n{}\n-----END PRIVATE KEY-----\n",
            base64::engine::general_purpose::STANDARD.encode(&der));
        let from_pem = signing_key(pem.as_bytes()).unwrap();
        assert_eq!(from_pem.public_key().as_ref(), key(&vectors, "index").public_key().as_ref());
    }

    #[test]
    fn every_vector_has_its_outcome() {
        let vectors = vectors();
        assert!(vectors["testOnly"] == true);
        let cases = items(&vectors["cases"]);
        assert!(cases.len() >= 14);
        for case in cases {
            let id = case["id"].as_str().unwrap();
            let outcome = verify(&bytes(&vectors, case), &expected(&vectors, case));
            match (&outcome, case["outcome"].as_str().unwrap()) {
                (Ok(verified), "accept") => {
                    assert_eq!(verified.expired, case["expired"] == true, "{id}");
                    assert_eq!(verified.serial, case["document"]["source"]["serial"].as_u64().unwrap(), "{id}");
                    assert_eq!(verified.index, case["document"], "{id}");
                    if let Some(selection) = case.get("select") {
                        let chosen = select(&verified.index, selection["plugin"].as_str().unwrap(),
                            selection["version"].as_str().unwrap());
                        match selection["outcome"].as_str().unwrap() {
                            "accept" => assert!(chosen.is_ok(), "{id}"),
                            code => assert_eq!(chosen.err(), Some(code), "{id}"),
                        }
                    }
                }
                (Err(code), wanted) => assert_eq!(*code, wanted, "{id}"),
                (Ok(_), wanted) => panic!("{id}: accepted, expected {wanted}"),
            }
        }
    }

    #[test]
    fn test_keys_match_their_published_halves() {
        let vectors = vectors();
        for name in ["index", "other"] {
            let pair = key(&vectors, name);
            let published = &vectors["keys"][name];
            assert_eq!(URL_SAFE_NO_PAD.encode(pair.public_key().as_ref()), published["publicKey"]);
            assert_eq!(fingerprint(pair.public_key().as_ref()), published["fingerprint"]);
        }
        assert_eq!(vectors["defaults"]["fingerprint"], vectors["keys"]["index"]["fingerprint"]);
    }

    #[test]
    fn signing_reproduces_the_valid_vector() {
        let vectors = vectors();
        let valid = &case(&vectors, "valid")["document"];
        let mut unsigned = valid.clone();
        unsigned["signingKey"]["publicKey"] = json!("");
        unsigned.as_object_mut().unwrap().remove("integrity");
        assert_eq!(&sign(unsigned, &key(&vectors, "index")).unwrap(), valid);
    }

    #[test]
    fn signing_refuses_an_invalid_index() {
        let vectors = vectors();
        let mut invalid = case(&vectors, "valid")["document"].clone();
        invalid["unexpected"] = json!(true);
        assert_eq!(sign(invalid, &key(&vectors, "index")).err(), Some("INDEX_INVALID"));
        assert_eq!(signing_key(b"not a key").err(), Some("INVALID_SIGNING_KEY"));
    }

    fn resigned(vectors: &Value, change: impl FnOnce(&mut Value)) -> Result<Verified, &'static str> {
        let mut index = case(vectors, "valid")["document"].clone();
        change(&mut index);
        let index = sign(index.clone(), &key(vectors, "index")).unwrap_or(index);
        verify(&serde_json::to_vec(&index).unwrap(), &expected(vectors, case(vectors, "valid")))
    }

    #[test]
    fn entry_and_string_limits_are_index_too_large() {
        let vectors = vectors();
        let plugin = || case(&vectors, "valid")["document"]["plugins"][0].clone();
        let many_plugins = |count: usize| move |index: &mut Value| {
            index["plugins"] = Value::Array((0..count).map(|n| {
                let mut entry = plugin();
                entry["id"] = json!(format!("org.example.p{n}"));
                entry
            }).collect());
        };
        assert!(resigned(&vectors, many_plugins(MAX_PLUGINS)).is_ok());
        assert_eq!(resigned(&vectors, many_plugins(MAX_PLUGINS + 1)).err(), Some("INDEX_TOO_LARGE"));
        let many_versions = |count: usize| move |index: &mut Value| {
            let template = index["plugins"][0]["versions"][0].clone();
            index["plugins"][0]["versions"] = Value::Array((0..count).map(|n| {
                let mut version = template.clone();
                version["version"] = json!(format!("1.0.{n}"));
                version
            }).collect());
        };
        assert!(resigned(&vectors, many_versions(MAX_VERSIONS_PER_PLUGIN)).is_ok());
        assert_eq!(resigned(&vectors, many_versions(MAX_VERSIONS_PER_PLUGIN + 1)).err(), Some("INDEX_TOO_LARGE"));
        assert_eq!(resigned(&vectors, |index| index["hosts"] = json!((0..9).map(|n| format!("h{n}.example.org")).collect::<Vec<_>>())).err(),
            Some("INDEX_TOO_LARGE"));
        assert_eq!(resigned(&vectors, |index| index["plugins"][0]["name"] = json!("é".repeat(129))).err(),
            Some("INDEX_TOO_LARGE"));
        // The total-version limit: 313 plugins of 32 versions exceed 10,000.
        let total = |index: &mut Value| {
            many_versions(MAX_VERSIONS_PER_PLUGIN)(index);
            let template = index["plugins"][0].clone();
            index["plugins"] = Value::Array((0..313).map(|n| {
                let mut entry = template.clone();
                entry["id"] = json!(format!("org.example.p{n}"));
                entry
            }).collect());
        };
        assert_eq!(resigned(&vectors, total).err(), Some("INDEX_TOO_LARGE"));
    }

    #[test]
    fn duplicates_and_impossible_times_are_invalid() {
        let vectors = vectors();
        assert_eq!(resigned(&vectors, |index| {
            let plugin = index["plugins"][0].clone();
            index["plugins"].as_array_mut().unwrap().push(plugin);
        }).err(), Some("INDEX_INVALID"));
        assert_eq!(resigned(&vectors, |index| {
            let version = index["plugins"][0]["versions"][0].clone();
            index["plugins"][0]["versions"].as_array_mut().unwrap().push(version);
        }).err(), Some("INDEX_INVALID"));
        assert_eq!(resigned(&vectors, |index| {
            index["source"]["expiresAt"] = index["source"]["generatedAt"].clone();
        }).err(), Some("INDEX_INVALID"));
    }

    #[test]
    fn serial_may_repeat_but_not_go_back() {
        let vectors = vectors();
        let valid = case(&vectors, "valid");
        let bytes = bytes(&vectors, valid);
        let serial = valid["document"]["source"]["serial"].as_u64().unwrap();
        for (last, outcome) in [(None, Ok(())), (Some(serial), Ok(())), (Some(serial + 1), Err("INDEX_ROLLBACK"))] {
            let expected = Expected { last_serial: last, ..expected(&vectors, valid) };
            assert_eq!(verify(&bytes, &expected).map(|_| ()), outcome);
        }
    }

    #[test]
    fn timestamps_are_utc_seconds() {
        assert_eq!(timestamp("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(timestamp("2000-03-01T00:00:00Z"), Some(951_868_800));
        assert_eq!(timestamp("2026-12-10T12:34:56Z"), Some(1_796_906_096));
        assert_eq!(timestamp("2026-12-10T12:34:56+00:00"), None);
        assert_eq!(timestamp("2026-13-10T12:34:56Z"), None);
    }
}
