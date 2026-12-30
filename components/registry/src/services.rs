//! Calls between applications (PRD 0100, `contracts/services/v1.md`): what a consumer's signed manifest uses, which
//! providers offer it in the same organization now, and which operations their contract files allow.
use crate::{catalog::id, handoff::{Request, authenticate, reply}, manifest::{canonical_path, items}, source_admin::{invalid, unavailable},
    strict_json, version};
use axum::{body::Bytes, extract::State, http::{HeaderMap, StatusCode}, response::Response};
use ring::digest::{SHA256, digest};
use semver::Version;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sqlx::PgPool;
use std::{collections::BTreeMap, sync::{Mutex, OnceLock}, time::Duration};

const MAX_OPERATIONS: usize = 64;
const MAX_PROVIDERS: usize = 100;
/// The Gateway waits two seconds, as for the application list.
const TIMEOUT: Duration = Duration::from_millis(1800);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Query {
    organization: String,
    consumer: String,
    interface: String,
    major: u32,
    provider: Option<String>,
}

impl Query {
    fn valid(&self) -> bool {
        [Some(&self.organization), Some(&self.consumer), Some(&self.interface), self.provider.as_ref()]
            .into_iter().flatten().all(|name| id(name).is_ok()) && (1..=9999).contains(&self.major)
    }
}

/// A path below a route, in which a whole segment can be a parameter in braces.
fn template(path: &str) -> bool {
    path.len() <= 2048 && path.strip_prefix('/').is_some_and(|path| path.split('/').all(|segment|
        match segment.strip_prefix('{').and_then(|name| name.strip_suffix('}')) {
            Some(name) => !name.is_empty() && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_'),
            None => canonical_path(&format!("/{segment}")),
        }))
}

/// Whether one path can fit both templates.
fn overlap(one: &str, other: &str) -> bool {
    let (one, other): (Vec<_>, Vec<_>) = (one.split('/').collect(), other.split('/').collect());
    one.len() == other.len() && one.iter().zip(&other).all(|(a, b)| a == b || a.contains('{') || b.contains('{'))
}

/// The operations of a contract file: those marked for calls between applications, and as `browser` those without a
/// mark. A file that is no such contract, has a mark that nobody knows or has too many marks allows nothing. Nor does
/// one in which the same request fits operations of different kinds, because then the mark of one would open the other.
fn operations(bytes: &[u8]) -> Vec<Value> {
    let Ok(document) = strict_json::parse(bytes) else { return vec![] };
    let (mut found, mut browser) = (vec![], vec![]);
    let mut all: Vec<(&str, &str, &str)> = vec![];
    for (path, item) in document["paths"].as_object().into_iter().flatten() {
        for (name, method) in [("get","GET"),("post","POST"),("put","PUT"),("patch","PATCH"),("delete","DELETE")] {
            let Some(operation) = item.get(name) else { continue };
            let own = match (operation.get("x-fp-browser"), operation.get("x-fp-service-call")) {
                (None, _) => false,
                (Some(mark), None) if mark == "provider" => true,
                _ => return vec![],
            };
            let kind = if own { "provider" } else { operation.get("x-fp-service-call").map_or("browser", |mark| mark.as_str().unwrap_or("")) };
            if all.iter().any(|(m, p, k)| *m == method && *k != kind && overlap(p, path)) { return vec![]; }
            all.push((method, path, kind));
            // Only the provider's own page calls it. It still counts for the overlap above.
            if own { continue; }
            let Some(mark) = operation.get("x-fp-service-call") else {
                if template(path) { browser.push(json!({"method": method, "path": path, "kind": "browser"})); }
                continue;
            };
            if !matches!(mark.as_str(), Some("member" | "call" | "return")) || !template(path) || found.len() == MAX_OPERATIONS {
                return vec![];
            }
            found.push(json!({"method": method, "path": path, "kind": mark}));
        }
    }
    if browser.len() <= MAX_OPERATIONS { found.append(&mut browser); }
    found
}

/// The operations of an admitted contract file, read by digest from the package store and kept, because files there are
/// content addressed. `Err` when the file cannot be read: that says nothing about what the contract allows.
fn stored_operations(contract: &str) -> Result<Vec<Value>, ()> {
    static CACHE: OnceLock<Mutex<BTreeMap<String, Vec<Value>>>> = OnceLock::new();
    let cache = CACHE.get_or_init(Default::default);
    if let Some(found) = cache.lock().map_err(|_| ())?.get(contract) {
        return Ok(found.clone());
    }
    let hex = contract.strip_prefix("sha256:")
        .filter(|hex| hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))).ok_or(())?;
    let path = std::path::Path::new(&std::env::var_os("FP_REGISTRY_PACKAGE_BLOBS").ok_or(())?).join(hex);
    let found = if std::fs::metadata(&path).map_err(|_| ())?.len() > strict_json::MAX_BYTES as u64 {
        vec![]
    } else {
        let bytes = std::fs::read(path).map_err(|_| ())?;
        let observed: String = digest(&SHA256, &bytes).as_ref().iter().map(|byte| format!("{byte:02x}")).collect();
        if observed != hex { return Err(()); }
        operations(&bytes)
    };
    cache.lock().map_err(|_| ())?.insert(contract.to_owned(), found.clone());
    Ok(found)
}

/// Whether an application calls or is called through the platform, so that its workloads get the way to the Gateway. A
/// capability of its own counts if its contract marks operations. A file that cannot be read opens nothing.
pub(crate) fn takes_part(manifest: &Value) -> bool {
    part_of(manifest, |contract| stored_operations(contract).unwrap_or_default())
}

fn part_of(manifest: &Value, operations: impl Fn(&str) -> Vec<Value>) -> bool {
    items(&manifest["capabilities"]["consumed"]).any(|used| !used["providers"].is_null())
        || items(&manifest["capabilities"]["provided"]).any(|offer| !offer["interface"].is_null()
            || offer["contract"]["digest"].as_str().is_some_and(|contract| operations(contract).iter().any(|item| item["kind"] != "browser")))
}

/// Whether RANGE accepts any release of MAJOR. A range is a conjunction of comparators, so if it does, it accepts the
/// first release of MAJOR, a version that it names, or the one after that.
fn holds(range: &str, major: u32) -> bool {
    let major = u64::from(major);
    let named = range.split(' ').filter_map(|part| Version::parse(part.trim_start_matches(['<', '>', '='])).ok())
        .filter(|named| named.major == major)
        .flat_map(|named| [Version::new(major, named.minor, named.patch.saturating_add(1)), named]);
    [Version::new(major, 0, 0)].into_iter().chain(named).any(|version| version::matches(range, &version).unwrap_or(false))
}

fn copy(from: &Value, to: &mut Map<String, Value>, fields: &[&str]) {
    for field in fields {
        if !from[*field].is_null() { to.insert((*field).to_owned(), from[*field].clone()); }
    }
}

/// The answer to one query from the state of the database. `Err` when an answer would be incomplete.
fn answer(state: &Value, major: u32, operations: impl Fn(&str) -> Result<Vec<Value>, ()>) -> Result<Value, ()> {
    let stated = &state["consumer"];
    let range = stated["range"].as_str().filter(|range| holds(range, major));
    let mut consumer = Map::new();
    copy(stated, &mut consumer, &["active", "installation"]);
    if range.is_some() {
        copy(stated, &mut consumer, &["use", "candidate", "returnPath"]);
        if !stated["returnPath"].is_null() {
            consumer.insert("returnOperations".into(), json!(operations(stated["contract"].as_str().ok_or(())?)?));
        }
    }
    if items(&state["offers"]).count() > 2 * MAX_PROVIDERS { return Err(()); }
    let mut providers = vec![];
    for offer in items(&state["offers"]) {
        let version = offer["version"].as_str().and_then(|version| Version::parse(version).ok()).ok_or(())?;
        let fits = range.is_some_and(|range| version::matches(range, &version).unwrap_or(false));
        if !fits || version.major != u64::from(major) || !offer["path"].as_str().is_some_and(canonical_path) { continue; }
        let mut provider = Map::new();
        copy(offer, &mut provider, &["pluginId", "name", "installation", "candidate", "version", "path", "selected"]);
        provider.insert("operations".into(), json!(operations(offer["contract"].as_str().ok_or(())?)?));
        providers.push(Value::Object(provider));
    }
    if providers.len() > MAX_PROVIDERS { return Err(()); }
    Ok(json!({"consumer": consumer, "providers": providers}))
}

pub(crate) async fn resolve(State(db): State<PgPool>, headers: HeaderMap, bytes: Bytes) -> Response {
    let Some(query) = serde_json::from_slice::<Query>(&bytes).ok().filter(Query::valid) else {
        return invalid("INVALID_REQUEST");
    };
    let fence = digest(&SHA256, &bytes).as_ref().iter().map(|byte| format!("{byte:02x}")).collect();
    let request = Request { organization: query.organization, request: query.consumer, fence };
    let result = tokio::time::timeout(TIMEOUT, async {
        let Some(key) = authenticate(&db, &headers, &request, "registry:resolve-service").await?
            else { return Ok::<_, sqlx::Error>(None) };
        sqlx::query_scalar::<_, Value>(
            "SELECT registry_service_state($1,$2,$3,$4) FROM registry_controller_key k
             WHERE k.organization=$1 AND k.issuer=$5 AND k.key_id=$6 AND k.public_key=$7 AND k.allow_route_lookup
                AND NOT k.withdrawn AND NOT pg_is_in_recovery() AND extract(epoch FROM clock_timestamp()) < $8")
            .bind(&request.organization).bind(&request.request).bind(&query.interface).bind(&query.provider)
            .bind(&key.issuer).bind(&key.key_id).bind(&key.public_key).bind(i64::try_from(key.expires).unwrap_or(0))
            .fetch_optional(&db).await
    }).await;
    match result {
        Ok(Ok(Some(state))) => match tokio::task::block_in_place(|| answer(&state, query.major, stored_operations)) {
            Ok(answer) => reply(StatusCode::OK, answer),
            Err(()) => unavailable(),
        },
        Ok(Ok(None)) => reply(StatusCode::FORBIDDEN, json!({"code":"SERVICE_LOOKUP_DENIED"})),
        _ => unavailable(),
    }
}

/// `catalog service-providers ORG CONSUMER INTERFACE MAJOR`: the same answer for an operator.
pub(crate) async fn inspect(db: &PgPool, org: &str, consumer: &str, interface: &str, major: &str) -> Result<Value, &'static str> {
    let query = Query { organization: org.into(), consumer: consumer.into(), interface: interface.into(),
        major: major.parse().map_err(|_| "INVALID_REQUEST")?, provider: None };
    if !query.valid() { return Err("INVALID_REQUEST"); }
    let state: Value = sqlx::query_scalar("SELECT registry_service_state($1,$2,$3,NULL)")
        .bind(&query.organization).bind(&query.consumer).bind(&query.interface)
        .fetch_one(db).await.map_err(|_| "CATALOG_UNAVAILABLE")?;
    answer(&state, query.major, stored_operations).map_err(|()| "CATALOG_UNAVAILABLE")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_application_takes_part_when_its_manifest_says_so() {
        let part = |provided: Value, consumed: Value| part_of(&json!({"capabilities":{"provided":provided,"consumed":consumed}}),
            |contract| if contract == "marked" { vec![json!({"kind":"browser"}), json!({"kind":"member"})] } else { vec![json!({"kind":"browser"})] });
        assert!(part(json!([{"id":"a.b","interface":"fp.mail.receiver","contract":{"digest":"plain"}}]), json!([])));
        assert!(part(json!([]), json!([{"id":"fp.mail.receiver","providers":"many"}])));
        assert!(part(json!([{"id":"a.b","contract":{"digest":"marked"}}]), json!([])));
        // What every application did before means nothing new.
        assert!(!part(json!([{"id":"a.b","contract":{"digest":"plain"}}]), json!([{"id":"c.d","optional":true}])));
        assert!(!part_of(&json!({}), |_| vec![]));
    }

    #[test]
    fn a_contract_allows_what_it_marks_and_a_doubtful_one_nothing() {
        let receiver = operations(include_bytes!("../../../contracts/services/fp.mail.receiver-1.0.0.openapi.json"));
        let mut named: Vec<_> = receiver.iter().map(|item| (item["path"].as_str().unwrap(), item["method"].as_str().unwrap(),
            item["kind"].as_str().unwrap())).collect();
        named.sort_unstable();
        assert_eq!(named, [("/deliveries","POST","call"), ("/deliveries/{deliveryId}/parts/{partId}","GET","return"),
            ("/destination","GET","call"), ("/destinations","GET","browser"), ("/destinations/{destinationId}","GET","browser")]);
        let marked = |path: &str, mark: &str| operations(json!({"paths":{path:{"get":{"x-fp-service-call":mark}}}}).to_string().as_bytes());
        assert_eq!(marked("/items/{item}", "member").len(), 1);
        for (path, mark) in [("/items", "anyone"), ("items", "call"), ("/items/../admin", "call"), ("/items/", "call"),
            ("/items/{a}{b}", "call"), ("/items/{}", "call"), ("/%69tems", "call")] {
            assert!(marked(path, mark).is_empty(), "{path} {mark}");
        }
        assert!(operations(b"openapi: 3.1.0").is_empty());
        let content = operations(include_bytes!("../../../contracts/services/fp.content.provider-1.0.0.openapi.json"));
        assert_eq!(content, [json!({"method":"POST","path":"/read","kind":"browser"})]);
        // Generating text for a member is for the provider's own page only. An application without a member gets jobs.
        let mut text: Vec<_> = operations(include_bytes!("../../../contracts/services/fp.ai.text-generation-1.0.0.openapi.json"))
            .iter().map(|item| format!("{} {} {}", item["kind"].as_str().unwrap(), item["method"].as_str().unwrap(), item["path"].as_str().unwrap())).collect();
        text.sort_unstable();
        assert_eq!(text, ["browser GET /destinations", "browser GET /destinations/{destinationId}",
            "call DELETE /jobs/{jobId}", "call GET /destination", "call GET /jobs/{jobId}", "call POST /jobs"]);
        // An operation for the provider's own page is not listed, also not through a parameter of another one.
        let own = |mark: serde_json::Value, call: Option<&str>, other: &str| {
            let mut item = json!({"get":{"x-fp-browser":mark}});
            if let Some(call) = call { item["get"]["x-fp-service-call"] = json!(call); }
            operations(json!({"paths":{"/own":item,other:{"get":{}}}}).to_string().as_bytes())
        };
        assert_eq!(own(json!("provider"), None, "/all"), [json!({"method":"GET","path":"/all","kind":"browser"})]);
        assert!(own(json!("provider"), None, "/{item}").is_empty());
        for (mark, call) in [(json!("anyone"), None), (json!(true), None), (json!("provider"), Some("call"))] {
            assert!(own(mark, call, "/all").is_empty());
        }
        // A mark that nobody knows takes the operations for browsers with it.
        assert!(operations(json!({"paths":{"/a":{"get":{}},"/b":{"get":{"x-fp-service-call":true}}}}).to_string().as_bytes()).is_empty());
        // The same request must not fit two kinds, whichever comes first and also if one of them is no usable template.
        let two = |a: (&str, &str), b: (&str, &str)| {
            let item = |mark: &str| if mark.is_empty() { json!({"get":{}}) } else { json!({"get":{"x-fp-service-call":mark}}) };
            operations(json!({"paths":{a.0:item(a.1),b.0:item(b.1)}}).to_string().as_bytes()).len()
        };
        for (open, closed) in [("/items/{item}", "/items/export"), ("/a/{x}/c", "/{y}/b/c"), ("/items/{item}", "/items/%65xport"), ("/items/one", "/items/{a}{b}")] {
            assert_eq!(two((open, "call"), (closed, "")), 0, "{open} {closed}");
            assert_eq!(two((closed, ""), (open, "call")), 0, "{closed} {open}");
        }
        assert_eq!(two(("/items/{item}", "call"), ("/items/export", "member")), 0);
        assert_eq!(two(("/items/{item}", "call"), ("/items/export", "call")), 2);
        assert_eq!(two(("/items/{item}", "call"), ("/items", "")), 2);
        assert_eq!(two(("/items/{item}", "call"), ("/items/{item}/parts", "")), 2);
        let many: Map<_, _> = (0..=MAX_OPERATIONS).map(|n| (format!("/p{n}"), json!({"get":{"x-fp-service-call":"call"}}))).collect();
        assert!(operations(json!({"paths": many}).to_string().as_bytes()).is_empty());
    }

    #[test]
    fn a_range_holds_a_major_version_only_if_it_accepts_a_release_of_it() {
        for (range, major, expected) in [(">=1.0.0 <2.0.0", 1, true), (">=1.0.0 <2.0.0", 2, false), (">=1.4.2 <2.0.0", 1, true),
            (">1.4.2 <=1.4.3", 1, true), (">=1.0.0 <3.0.0", 2, true), ("=2.1.0", 2, true), ("<1.0.0", 1, false),
            (">=1.0.0", 7, true), ("nonsense", 1, false)] {
            assert_eq!(holds(range, major), expected, "{range} {major}");
        }
    }

    fn state(used: Value) -> Value {
        json!({"consumer": used, "offers": [
            {"pluginId":"org.example.tickets","name":"Tickets","installation":2,"candidate":"sha256:a","version":"1.0.0",
                "path":"/api/v1/plugins/org.example.tickets","contract":"provider","selected":true},
            {"pluginId":"org.example.next","name":"Next","installation":1,"candidate":"sha256:b","version":"2.0.0",
                "path":"/api/v1/plugins/org.example.next","contract":"provider","selected":true}]})
    }

    #[test]
    fn providers_of_the_major_version_are_listed_only_for_a_declared_use() {
        let read = |contract: &str| Ok(vec![json!(contract)]);
        let used = json!({"active":true,"installation":1,"use":"many","range":">=1.0.0 <3.0.0","candidate":"sha256:c",
            "returnPath":"/api/v1/plugins/org.example.mail/parts","contract":"consumer"});
        let found = answer(&state(used.clone()), 1, read).unwrap();
        assert_eq!(found["providers"].as_array().unwrap().len(), 1);
        assert_eq!(found["providers"][0]["pluginId"], "org.example.tickets");
        assert_eq!(found["providers"][0]["operations"], json!(["provider"]));
        assert_eq!(found["consumer"]["returnOperations"], json!(["consumer"]));
        assert!(found["consumer"].get("range").is_none() && found["providers"][0].get("contract").is_none());
        let undeclared = answer(&state(json!({"active":true,"installation":1})), 1, read).unwrap();
        assert_eq!(undeclared, json!({"consumer":{"active":true,"installation":1},"providers":[]}));
        let next = answer(&state(used.clone()), 2, read).unwrap();
        assert_eq!(next["providers"].as_array().unwrap().len(), 1, "a range that holds two major versions");
        assert_eq!(next["providers"][0]["pluginId"], "org.example.next");
        let outside = answer(&state(used.clone()), 3, read).unwrap();
        assert_eq!(outside, json!({"consumer":{"active":true,"installation":1},"providers":[]}));
        // A contract file that cannot be read is no answer, and not a provider without operations.
        assert!(answer(&state(used), 1, |_| Err(())).is_err());
    }
}
