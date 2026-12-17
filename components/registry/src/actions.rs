//! Contextual actions 1.0.0 (`contracts/contextual-actions-v1.md`): the version 1 extension point contract profile,
//! checked when the host package is admitted, and the organization's served actions.
use crate::strict_json;
use ring::digest::{SHA256, digest};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::sync::{Mutex, OnceLock};

const MISMATCH: &str = "CONTRACT_MISMATCH";
pub(crate) const MAX_FIELDS: usize = 16;
const MAX_LENGTH: u64 = 1024;
/// At most this many contributions are considered for one organization, and at most `MAX_ACTIONS` served.
pub(crate) const MAX_OFFERS: usize = 256;
const MAX_ACTIONS: usize = 64;

/// A point contract property name, and a contribution `context` entry: a lower-case letter, then letters and digits.
pub(crate) fn field_name(name: &str) -> bool {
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

/// The profile of an admitted point contract, read by digest from the package store. Contracts are content addressed,
/// so a profile is cached once read and verified.
pub(crate) fn stored_profile(contract_digest: &str) -> Option<Map<String, Value>> {
    static CACHE: OnceLock<Mutex<BTreeMap<String, Map<String, Value>>>> = OnceLock::new();
    let cache = CACHE.get_or_init(Default::default);
    if let Some(found) = cache.lock().ok()?.get(contract_digest) {
        return Some(found.clone());
    }
    let hex = contract_digest.strip_prefix("sha256:")
        .filter(|hex| hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))?;
    let root = std::env::var_os("FP_REGISTRY_PACKAGE_BLOBS")?;
    let path = std::path::Path::new(&root).join(hex);
    if std::fs::metadata(&path).ok()?.len() > strict_json::MAX_BYTES as u64 {
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    let observed: String = digest(&SHA256, &bytes).as_ref().iter().map(|byte| format!("{byte:02x}")).collect();
    if observed != hex {
        return None;
    }
    let profile = point_profile(&bytes).ok()?;
    cache.lock().ok()?.insert(contract_digest.to_owned(), profile.clone());
    Some(profile)
}

/// One contribution of an active application and the active host that declares its point, if any.
#[derive(sqlx::FromRow)]
pub(crate) struct Offer {
    pub(crate) provider: String,
    pub(crate) provider_candidate: String,
    pub(crate) contribution: Value,
    pub(crate) permission_path: Option<String>,
    pub(crate) host: Option<String>,
    pub(crate) host_candidate: Option<String>,
    pub(crate) point: Option<Value>,
}

/// A contribution is compatible with a point of the same major version whose minor version is at least its own.
fn compatible(point: &str, contribution: &str) -> bool {
    match (semver::Version::parse(point), semver::Version::parse(contribution)) {
        (Ok(point), Ok(contribution)) => point.major == contribution.major && point.minor >= contribution.minor,
        _ => false,
    }
}

pub(crate) struct Resolution {
    pub(crate) actions: Vec<Value>,
    pub(crate) points: Map<String, Value>,
    pub(crate) diagnostics: Vec<Value>,
}

/// The served actions of one organization, the field constraints of their points, and why anything is left out.
pub(crate) fn resolve(offers: Vec<Offer>, profile: impl Fn(&str) -> Option<Map<String, Value>>) -> Resolution {
    let mut resolution = Resolution { actions: vec![], points: Map::new(), diagnostics: vec![] };
    if offers.len() > MAX_OFFERS {
        resolution.diagnostics.push(json!({"status":"catalog-limit"}));
        return resolution;
    }
    for offer in offers {
        let contribution = &offer.contribution;
        let text = |field: &str| -> String { contribution[field].as_str().unwrap_or_default().to_owned() };
        let id = format!("{}/{}", offer.provider, text("id"));
        let point_id = text("point");
        let point_id = point_id.as_str();
        let context: Vec<&str> = contribution["context"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
        let status = match (&offer.host, &offer.host_candidate, &offer.point) {
            (Some(host), Some(host_candidate), Some(point)) => {
                let fields = point["contract"]["digest"].as_str().and_then(&profile);
                let point_version = point["version"].as_str().unwrap_or_default();
                if !compatible(point_version, &text("version")) {
                    "incompatible"
                } else if fields.as_ref().is_none_or(|fields| context.iter().any(|name| !fields.contains_key(*name))) {
                    "unknown-field"
                } else if offer.permission_path.is_none() {
                    "permission-unavailable"
                } else {
                    resolution.points.entry(point_id.to_owned())
                        .or_insert_with(|| json!({"fields":fields.unwrap_or_default()}));
                    resolution.actions.push(json!({"id":id,"host":host,"hostCandidate":host_candidate,
                        "point":point_id,"pointVersion":point_version,"provider":offer.provider,
                        "providerCandidate":offer.provider_candidate,"label":contribution["label"],
                        "order":contribution["order"],"handler":contribution["handler"],"context":context,
                        "path":offer.permission_path}));
                    "served"
                }
            }
            _ => "unknown-point",
        };
        resolution.diagnostics.push(json!({"action":id,"point":point_id,"status":status}));
    }
    if resolution.actions.len() > MAX_ACTIONS {
        resolution.actions.clear();
        resolution.points.clear();
        resolution.diagnostics.push(json!({"status":"action-limit"}));
    }
    resolution
}

#[cfg(test)]
mod tests {
    use super::{Offer, point_profile, resolve};
    use serde_json::{Map, Value, json};

    fn profile(properties: Value) -> Result<Map<String, Value>, &'static str> {
        point_profile(json!({"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object",
            "additionalProperties":false,"properties":properties}).to_string().as_bytes())
    }

    #[test]
    fn the_version_1_profile_accepts_flat_bounded_string_fields() {
        let fields = profile(json!({"id":{"type":"string","format":"uuid","maxLength":36},
            "email":{"type":"string","format":"email","maxLength":254,"title":"Email"},
            "displayName":{"type":"string","maxLength":200}})).unwrap();
        assert_eq!(Value::Object(fields), json!({"displayName":{"maxLength":200},
            "email":{"format":"email","maxLength":254},"id":{"format":"uuid","maxLength":36}}));
    }

    #[test]
    fn contracts_outside_the_version_1_profile_are_refused() {
        let mismatch = Err("CONTRACT_MISMATCH");
        let string = json!({"type":"string","maxLength":10});
        assert_eq!(profile(json!({"a":{"type":"string"}})), mismatch, "maxLength is required");
        assert_eq!(profile(json!({"a":{"type":"string","maxLength":1025}})), mismatch);
        assert_eq!(profile(json!({"a":{"type":"string","maxLength":0}})), mismatch);
        assert_eq!(profile(json!({"a":{"type":"integer","maxLength":10}})), mismatch);
        assert_eq!(profile(json!({"a":{"type":"string","maxLength":10,"format":"uri"}})), mismatch);
        assert_eq!(profile(json!({"a":{"$ref":"https://example.invalid/remote.json"}})), mismatch);
        assert_eq!(profile(json!({"a":{"type":"object","properties":{}}})), mismatch);
        assert_eq!(profile(json!({"display-name":string})), mismatch);
        assert_eq!(profile(json!({})), mismatch);
        let many: Map<String, Value> = (0..17).map(|index| (format!("f{index}"), string.clone())).collect();
        assert_eq!(profile(Value::Object(many)), mismatch);
        for document in [json!({"type":"object","properties":{"a":string}}),
            json!({"type":"object","additionalProperties":false,"properties":{"a":string},"$defs":{}}),
            json!({"type":"object","additionalProperties":false,"properties":{"a":string},"$ref":"#/x"}),
            json!([])] {
            assert_eq!(point_profile(document.to_string().as_bytes()), mismatch);
        }
        assert_eq!(point_profile(b"not json"), mismatch);
    }

    fn offer(point_version: &str, contribution_version: &str, context: Value) -> Offer {
        Offer { provider: "org.example.calendar".into(), provider_candidate: "sha256:p".into(),
            contribution: json!({"id":"create-meeting","point":"org.example.contacts.contact-actions",
                "version":contribution_version,"handler":"create-meeting","label":"Create meeting","order":100,
                "permission":"org.example.calendar.personal","context":context}),
            permission_path: Some("/api/v1/plugins/org.example.calendar".into()),
            host: Some("org.example.contacts".into()), host_candidate: Some("sha256:h".into()),
            point: Some(json!({"id":"org.example.contacts.contact-actions","version":point_version,
                "contract":{"path":"/contact-actions.schema.json","digest":"sha256:c"}})) }
    }

    fn fields(digest: &str) -> Option<Map<String, Value>> {
        (digest == "sha256:c").then(|| json!({"id":{"maxLength":36,"format":"uuid"},"email":{"maxLength":254,
            "format":"email"},"displayName":{"maxLength":200}}).as_object().unwrap().clone())
    }

    #[test]
    fn only_compatible_pairs_with_known_fields_are_served() {
        let served = resolve(vec![offer("1.2.0", "1.1.0", json!(["email","displayName"]))], fields);
        assert_eq!(served.actions, vec![json!({"id":"org.example.calendar/create-meeting","host":"org.example.contacts",
            "hostCandidate":"sha256:h","point":"org.example.contacts.contact-actions","pointVersion":"1.2.0",
            "provider":"org.example.calendar","providerCandidate":"sha256:p","label":"Create meeting","order":100,
            "handler":"create-meeting","context":["email","displayName"],"path":"/api/v1/plugins/org.example.calendar"})]);
        assert_eq!(served.points["org.example.contacts.contact-actions"]["fields"]["email"]["format"], "email");

        let status = |offer: Offer| resolve(vec![offer], fields).diagnostics[0]["status"].clone();
        assert_eq!(status(offer("1.0.0", "1.1.0", json!([]))), "incompatible");
        assert_eq!(status(offer("2.0.0", "1.0.0", json!([]))), "incompatible");
        assert_eq!(status(offer("1.0.0", "1.0.0", json!(["telephone"]))), "unknown-field");
        let mut unknown = offer("1.0.0", "1.0.0", json!([]));
        unknown.host = None;
        unknown.host_candidate = None;
        unknown.point = None;
        assert_eq!(status(unknown), "unknown-point");
        let mut unreadable = offer("1.0.0", "1.0.0", json!([]));
        unreadable.point.as_mut().unwrap()["contract"]["digest"] = json!("sha256:missing");
        assert_eq!(status(unreadable), "unknown-field");
        let mut ungranted = offer("1.0.0", "1.0.0", json!(["email"]));
        ungranted.permission_path = None;
        assert_eq!(status(ungranted), "permission-unavailable");
        // A contribution without context receives no values.
        assert_eq!(resolve(vec![offer("1.0.0", "1.0.0", Value::Null)], fields).actions[0]["context"], json!([]));
    }
}
