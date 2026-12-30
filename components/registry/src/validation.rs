//! The checks that need only a manifest and the contract files it binds: no database, network, key or package store.
//! The Registry runs them at admission. The developer CLI (`components/cli`) compiles this same file, with
//! `manifest.rs`, `strict_json.rs` and `version.rs`, so that both give one answer. Keep service dependencies out.
use crate::{manifest::{self, items}, strict_json};
use serde_json::{Map, Value, json};
use std::{collections::{BTreeMap, BTreeSet}, sync::LazyLock};

pub(crate) const SCHEMA: &str = include_str!(env!("FP_MANIFEST_SCHEMA"));
const MISMATCH: &str = "CONTRACT_MISMATCH";
const MAX_FIELDS: usize = 16;
const MAX_LENGTH: u64 = 1024;

/// The published schema, then the rules a schema cannot express.
pub(crate) fn validate_manifest(validator: &jsonschema::Validator, manifest: Value) -> Result<Value, &'static str> {
    if !validator.is_valid(&manifest) {
        return Err("INVALID_MANIFEST");
    }
    manifest::validate(&manifest)?;
    check_interfaces(&manifest)?;
    Ok(manifest)
}

/// The interfaces that this platform publishes (contracts/services/interfaces.json).
static INTERFACES: LazyLock<Value> =
    LazyLock::new(|| serde_json::from_str(include_str!(env!("FP_SERVICE_INTERFACES"))).unwrap_or(Value::Null));

fn interface(name: &Value) -> Option<&'static Value> {
    items(&INTERFACES["interfaces"]).find(|known| known["id"] == *name)
}

/// Offers and uses of platform interfaces (contracts/services/v1.md). Both sides carry the published contract file.
fn check_interfaces(value: &Value) -> Result<(), &'static str> {
    let mut offered = BTreeSet::new();
    for offer in items(&value["capabilities"]["provided"]).filter(|offer| !offer["interface"].is_null()) {
        let known = interface(&offer["interface"]).ok_or("INTERFACE_UNKNOWN")?;
        if !items(&known["versions"]).any(|release| release["version"] == offer["version"]
            && release["digest"] == offer["contract"]["digest"])
        {
            return Err(MISMATCH);
        }
        let major = offer["version"].as_str().and_then(|version| version.split('.').next()).ok_or(MISMATCH)?;
        if !offered.insert((offer["interface"].as_str(), major)) {
            return Err("DUPLICATE_ID");
        }
    }
    // Only an offer whose contract is checked can stand under a name of the platform.
    if items(&value["providerDeclarations"]).any(|item| item["implements"].as_str().is_some_and(|name| name.starts_with("fp."))) {
        return Err(MISMATCH);
    }
    for used in items(&value["capabilities"]["consumed"]).filter(|used| !used["providers"].is_null()) {
        let known = interface(&used["id"]);
        if known.is_none() && (used["providers"] == "many" || used["id"].as_str().is_none_or(|name| name.starts_with("fp."))) {
            return Err("INTERFACE_UNKNOWN");
        }
        let mut published = None;
        if let Some(known) = known {
            let range = used["range"].as_str().ok_or("INVALID_MANIFEST")?;
            for release in items(&known["versions"]).filter(|release| release["digest"] == used["contract"]["digest"]) {
                let version = release["version"].as_str().and_then(|version| semver::Version::parse(version).ok()).ok_or(MISMATCH)?;
                if crate::version::matches(range, &version)? { published = Some(release); }
            }
            if published.is_none() { return Err(MISMATCH); }
        }
        if !used["returnRoute"].is_null() {
            if published.is_none_or(|release| release["returnOperations"] != true) {
                return Err(MISMATCH);
            }
            if !items(&value["registrations"]["routes"]).any(|route| route["id"] == used["returnRoute"]) {
                return Err("REFERENCE_UNKNOWN");
            }
        }
    }
    Ok(())
}

pub(crate) fn validator() -> Result<jsonschema::Validator, &'static str> {
    let schema = serde_json::from_str(SCHEMA).map_err(|_| "SCHEMA_UNAVAILABLE")?;
    jsonschema::draft202012::options().should_validate_formats(true)
        .build(&schema).map_err(|_| "SCHEMA_UNAVAILABLE")
}

/// Collects every (path, digest) pair the manifest binds. One path cannot have two digests.
pub(crate) fn references<'a>(node: &'a Value, references: &mut BTreeMap<&'a str, &'a str>) -> Result<(), &'static str> {
    match node {
        Value::Array(array) => {
            for item in array {
                self::references(item, references)?;
            }
        }
        Value::Object(object) => {
            if let (Some(path), Some(digest)) = (node["path"].as_str(), node["digest"].as_str())
                && references.insert(path, digest).is_some_and(|previous| previous != digest)
            {
                return Err("ARTIFACT_MISMATCH");
            }
            for value in object.values() {
                self::references(value, references)?;
            }
        }
        _ => {}
    }
    Ok(())
}

/// A point contract property name, and a contribution `context` entry: a lower-case letter, then letters and digits.
fn field_name(name: &str) -> bool {
    (1..=64).contains(&name.len()) && name.as_bytes()[0].is_ascii_lowercase()
        && name.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

/// The field constraints of a version 1 point contract: a JSON Schema for a flat object of at most 16 string
/// properties, each with `maxLength` at most 1024 and optionally `format` `uuid` or `email`. Anything else, including
/// any reference, is refused.
pub(crate) fn point_profile(bytes: &[u8]) -> Result<Map<String, Value>, &'static str> {
    let schema = strict_json::parse(bytes).map_err(|_| MISMATCH)?;
    let object = schema.as_object().ok_or(MISMATCH)?;
    let text = |value: &Value| value.is_string();
    for (key, value) in object {
        let allowed = match key.as_str() {
            "$schema" => value == "https://json-schema.org/draft/2020-12/schema",
            "title" | "description" => text(value),
            "type" => value == "object",
            "additionalProperties" => value == &Value::Bool(false),
            "properties" => true,
            _ => false,
        };
        if !allowed { return Err(MISMATCH); }
    }
    if object.get("type") != Some(&json!("object")) || object.get("additionalProperties") != Some(&json!(false)) {
        return Err(MISMATCH);
    }
    let properties = object.get("properties").and_then(Value::as_object).ok_or(MISMATCH)?;
    if properties.is_empty() || properties.len() > MAX_FIELDS {
        return Err(MISMATCH);
    }
    let mut fields = Map::new();
    for (name, property) in properties {
        let property = property.as_object().filter(|_| field_name(name)).ok_or(MISMATCH)?;
        let mut constraint = Map::new();
        for (key, value) in property {
            match key.as_str() {
                "type" if value == "string" => {}
                "maxLength" => {
                    let length = value.as_u64().filter(|length| (1..=MAX_LENGTH).contains(length)).ok_or(MISMATCH)?;
                    constraint.insert("maxLength".into(), json!(length));
                }
                "format" if value == "uuid" || value == "email" => { constraint.insert("format".into(), value.clone()); }
                "title" | "description" if text(value) => {}
                _ => return Err(MISMATCH),
            }
        }
        if property.get("type") != Some(&json!("string")) || !constraint.contains_key("maxLength") {
            return Err(MISMATCH);
        }
        fields.insert(name.clone(), Value::Object(constraint));
    }
    Ok(fields)
}
