//! Capability provider administration (PRD 0054): what offers a capability, its declared limits, its last connection
//! test, and the administrator's selection of the provider that binds.
//!
//! The administrative Gateway calls `administration` only after Authorization allowed `platform.providers.manage`,
//! with a proof bound to the exact command. It runs the connection test itself and reports the outcome here.
//! `binding` answers either Gateway which route serves a capability now, for calls addressed to the capability.
use crate::{
    catalog::id,
    handoff::{Request, authenticate, reply},
    manifest::{canonical_path, items},
    source_admin::{MAX_REVISION, denied, invalid, outcome, signed, unavailable},
};
use axum::{
    Json,
    body::Bytes,
    extract::{State, rejection::JsonRejection},
    http::{HeaderMap, StatusCode},
    response::Response,
};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::PgPool;
use std::time::Duration;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Change {
    operation: String,
    capability: String,
    plugin_id: Option<String>,
    candidate: Option<String>,
    /// Why the Gateway's connection test failed. Absent after a pass.
    code: Option<String>,
    revision: i64,
    request_id: String,
}

impl Change {
    /// The change as the database stores and replays it. A repeated test returns the first receipt, so its outcome
    /// is not part of the command.
    fn stored(&self) -> Option<Value> {
        let named = self.plugin_id.as_deref().is_some_and(|plugin| id(plugin).is_ok())
            && self.candidate.as_deref().is_some_and(|candidate| id(candidate).is_ok());
        let valid = id(&self.capability).is_ok()
            && match self.operation.as_str() {
                "test" => named && self.code.as_deref()
                    .is_none_or(|code| matches!(code, "ROUTE_UNAVAILABLE" | "WORKLOAD_UNAVAILABLE")),
                "select" => named && self.code.is_none(),
                "reset" => self.plugin_id.is_none() && self.candidate.is_none() && self.code.is_none(),
                _ => false,
            };
        let mut change = json!({"operation": self.operation, "capability": self.capability});
        if named {
            change["pluginId"] = json!(self.plugin_id);
            change["candidate"] = json!(self.candidate);
        }
        valid.then_some(change)
    }
}

fn accepts(range: &Value, version: &Value) -> bool {
    let (Some(range), Some(version)) = (range.as_str(), version.as_str()) else { return false };
    semver::Version::parse(version).is_ok_and(|version| crate::version::matches(range, &version).unwrap_or(false))
}

fn of<'a>(list: &'a Value, capability: &'a str) -> impl Iterator<Item = &'a Value> {
    items(list).filter(move |item| item["capability"] == capability)
}

/// The providers that may bind now, by the rule of `registry_bound_offers`.
fn bound<'a>(state: &'a Value, capability: &'a str) -> impl Iterator<Item = &'a Value> {
    let selected = &state["selections"][capability];
    of(&state["offers"], capability).filter(move |offer| match selected {
        Value::Null => offer["native"] == true,
        chosen => offer["pluginId"] == chosen["pluginId"] && offer["candidate"] == chosen["candidate"],
    })
}

/// The capabilities that connected devices use through the Gateway (contracts/capabilities/dav-v1.md).
fn device_protocol(capability: &str) -> bool {
    matches!(capability.rsplit('.').next(), Some("carddav" | "caldav" | "webdav"))
}

/// Groups the database state by capability and states what each consumer gets. `devices` in the state are the
/// capabilities for which the device lookup (handoff 1.14) finds the owning application.
fn view(state: &Value) -> Value {
    let capabilities: Vec<_> = items(&state["capabilities"]).filter_map(Value::as_str).map(|capability| {
        let providers: Vec<_> = of(&state["offers"], capability).map(|offer| {
            let mut provider = offer.clone();
            if let Some(fields) = provider.as_object_mut() { fields.remove("capability"); }
            provider["active"] = json!(bound(state, capability).any(|item| item["pluginId"] == offer["pluginId"]));
            provider
        }).collect();
        let consumers: Vec<_> = of(&state["consumers"], capability).map(|consumer| {
            let offers: Vec<_> = bound(state, capability)
                .filter(|offer| offer["pluginId"] != consumer["pluginId"]).collect();
            let matching = offers.iter().filter(|offer| accepts(&consumer["range"], &offer["version"])).count();
            let status = match (consumer["serving"] == true, offers.len(), matching) {
                (false, ..) => "inactive",
                (_, 0, _) => "unavailable",
                (_, _, 0) => "incompatible",
                (_, _, 1) => "available",
                _ => "ambiguous",
            };
            json!({"pluginId": consumer["pluginId"], "name": consumer["name"], "range": consumer["range"],
                "required": consumer["required"], "status": status})
        }).collect();
        let unserved = device_protocol(capability) && !state["selections"][capability].is_null()
            && bound(state, capability).next().is_some() && !items(&state["devices"]).any(|known| known == capability);
        let chosen = &state["selections"][capability];
        json!({"capability": capability, "selected": chosen["pluginId"], "selectedName": chosen["name"],
            "testedVersion": chosen["testedVersion"], "selectedServing": chosen["serving"] == true,
            "interface": capability.starts_with("fp."), "providers": providers,
            "consumers": consumers, "devicesUnserved": unserved})
    }).collect();
    json!({"revision": state["revision"], "capabilities": capabilities, "history": state["history"]})
}

/// Whether every approved consumer of the capability accepts the version the change would bind: the named offer's, or
/// after a reset that of the approved package owning the capability. With neither, nothing binds and nothing conflicts.
///
/// The state must be read under `registry_lock_providers`, in the transaction of the change. A consumer approved after
/// that is matched when a binding is read: an optional one that does not fit reports `incompatible` and binds nothing.
fn compatible(state: &Value, change: &Change) -> bool {
    let (plugin, version) = if change.operation == "reset" {
        (&Value::Null, &state["natives"][&change.capability])
    } else {
        of(&state["offers"], &change.capability)
            .find(|offer| offer["pluginId"].as_str() == change.plugin_id.as_deref()
                && offer["candidate"].as_str() == change.candidate.as_deref())
            .map_or((&Value::Null, &Value::Null), |offer| (&offer["pluginId"], &offer["version"]))
    };
    version.is_null() || of(&state["consumers"], &change.capability)
        .filter(|consumer| consumer["pluginId"] != *plugin)
        .all(|consumer| accepts(&consumer["range"], version))
}

pub async fn administration(State(db): State<PgPool>, headers: HeaderMap, bytes: Bytes) -> Response {
    let (command, signer, expiry) = match signed(&db, &headers, &bytes, "provider-admin").await {
        Ok(signed) => signed,
        Err(response) => return response,
    };
    // A change is checked and written in one transaction that holds the organization's catalog lock from before the read.
    let Ok(mut tx) = db.begin().await else { return unavailable() };
    if command.change.is_some() {
        let locked: Result<bool, _> =
            sqlx::query_scalar("SELECT registry_lock_providers($1,$2,$3,$4,to_timestamp($5::bigint))")
                .bind(&command.organization).bind(&signer.issuer).bind(&signer.key_id).bind(&signer.public_key)
                .bind(expiry).fetch_one(&mut *tx).await;
        match locked {
            Ok(true) => {}
            Ok(false) => return denied(),
            Err(_) => return unavailable(),
        }
    }
    let state: Result<Option<Value>, _> =
        sqlx::query_scalar("SELECT registry_browser_providers($1,$2,$3,$4,to_timestamp($5::bigint))")
            .bind(&command.organization).bind(&signer.issuer).bind(&signer.key_id).bind(&signer.public_key)
            .bind(expiry).fetch_one(&mut *tx).await;
    let state = match state {
        Ok(Some(state)) => state,
        Ok(None) => return denied(),
        Err(_) => return unavailable(),
    };
    let Some(raw) = command.change else {
        let devices: Result<Vec<String>, _> = sqlx::query_scalar(
            "SELECT DISTINCT capability FROM registry_capability_providers
             WHERE organization=$1 AND capability=owner || '.' || substring(capability from '[^.]+$')")
            .bind(&command.organization).fetch_all(&mut *tx).await;
        let Ok(devices) = devices else { return unavailable() };
        let mut state = state;
        state["devices"] = json!(devices);
        return reply(StatusCode::OK, view(&state));
    };
    let Ok(change) = serde_json::from_value::<Change>(raw) else { return invalid("INVALID_REQUEST") };
    if !crate::catalog_admin::uuid(&change.request_id) || !(0..=MAX_REVISION).contains(&change.revision) {
        return invalid("INVALID_REQUEST");
    }
    let Some(stored) = change.stored() else { return invalid("INVALID_REQUEST") };
    // Only against the revision the administrator reviewed: the database answers a replay or refuses a stale one.
    let binds = change.operation == "select"
        || change.operation == "reset" && !state["selections"][&change.capability].is_null();
    if binds && state["revision"] == change.revision && !compatible(&state, &change) {
        return outcome(json!({"code": "CONSUMER_INCOMPATIBLE"}));
    }
    let result: Result<Value, _> = sqlx::query_scalar(
        "SELECT registry_browser_change_provider($1,$2::text::uuid,$3::text::uuid,$4,$5,$6,$7,$8,$9,
            to_timestamp($10::bigint))")
        .bind(&command.organization).bind(&command.actor).bind(&change.request_id).bind(change.revision)
        .bind(&stored).bind(&change.code).bind(&signer.issuer).bind(&signer.key_id).bind(&signer.public_key)
        .bind(expiry).fetch_one(&mut *tx).await;
    let Ok(result) = result else { return unavailable() };
    if tx.commit().await.is_err() { return unavailable(); }
    outcome(result)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct BindingQuery {
    organization: String,
    capability: String,
    major: u32,
}

#[derive(sqlx::FromRow)]
struct Bound {
    plugin: String,
    candidate: String,
    version: String,
    path: String,
}

fn select(rows: Vec<Bound>, major: u32) -> Result<Value, &'static str> {
    let mut matching = rows.into_iter().filter(|row| canonical_path(&row.path)
        && semver::Version::parse(&row.version).is_ok_and(|version| version.major == u64::from(major)));
    let row = matching.next().ok_or("CAPABILITY_UNAVAILABLE")?;
    if matching.next().is_some() { return Err("CAPABILITY_AMBIGUOUS"); }
    Ok(json!({"pluginId":row.plugin,"candidate":row.candidate,"version":row.version,"path":row.path}))
}

/// The route that serves a major version of a capability in one organization. The caller still authorizes the user
/// for that route; this answers only what the capability is bound to.
pub(crate) async fn binding(State(db): State<PgPool>, headers: HeaderMap,
    supplied: Result<Json<BindingQuery>, JsonRejection>) -> Response
{
    let Ok(Json(query)) = supplied else { return invalid("INVALID_REQUEST") };
    if id(&query.organization).is_err() || id(&query.capability).is_err() || query.major == 0 {
        return invalid("INVALID_REQUEST");
    }
    let request = Request { organization:query.organization, request:query.capability, fence:format!("v{}", query.major) };
    let result = tokio::time::timeout(Duration::from_millis(1250), async {
        let Some(key) = authenticate(&db, &headers, &request, "registry:resolve-capability").await?
            else { return Ok::<_, sqlx::Error>(None) };
        sqlx::query_as::<_, Bound>(
            "SELECT o.plugin,o.candidate,o.version,o.path FROM registry_bound_offers o
             JOIN registry_controller_key k ON k.organization=o.organization AND k.issuer=$3
                AND k.key_id=$4 AND k.public_key=$5 AND k.allow_route_lookup AND NOT k.withdrawn
             WHERE o.organization=$1 AND o.capability=$2 AND extract(epoch FROM clock_timestamp()) < $6 LIMIT 9")
            .bind(&request.organization).bind(&request.request).bind(&key.issuer).bind(&key.key_id)
            .bind(&key.public_key).bind(i64::try_from(key.expires).unwrap_or(0)).fetch_all(&db).await.map(Some)
    }).await;
    match result {
        Ok(Ok(Some(rows))) => match select(rows, query.major) {
            Ok(provider) => reply(StatusCode::OK, provider),
            Err(code @ "CAPABILITY_AMBIGUOUS") => reply(StatusCode::CONFLICT, json!({"code":code})),
            Err(code) => reply(StatusCode::NOT_FOUND, json!({"code":code})),
        },
        Ok(Ok(None)) => reply(StatusCode::FORBIDDEN, json!({"code":"CAPABILITY_LOOKUP_DENIED"})),
        _ => reply(StatusCode::SERVICE_UNAVAILABLE, json!({"code":"CAPABILITY_AUTHORITY_UNAVAILABLE"})),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const STORE: &str = "org.example.files.store";

    fn state(selected: Value) -> Value {
        json!({"revision":3,"capabilities":[STORE],"selections":selected,"history":[],
            "offers":[
                {"capability":STORE,"pluginId":"org.example.files","candidate":"sha256:a","version":"1.0.0","native":true},
                {"capability":STORE,"pluginId":"net.other.store","candidate":"sha256:a","version":"2.0.0","native":false}],
            "consumers":[
                {"capability":STORE,"pluginId":"org.example.notes","range":">=1.0.0 <2.0.0","serving":true,"required":false}]})
    }

    fn chosen(plugin: &str, candidate: &str) -> Value {
        json!({STORE:{"pluginId":plugin,"candidate":candidate}})
    }

    fn change(operation: &str, plugin: Option<&str>) -> Change {
        Change { operation:operation.into(), capability:STORE.into(), plugin_id:plugin.map(Into::into),
            candidate:plugin.map(|_| "sha256:a".into()), code:None, revision:3, request_id:String::new() }
    }

    #[test]
    fn a_claim_binds_only_once_selected_and_excludes_the_native_offer() {
        let native = view(&state(json!({})));
        assert_eq!(native["capabilities"][0]["providers"][0]["active"], true);
        assert_eq!(native["capabilities"][0]["providers"][1]["active"], false);
        assert_eq!(native["capabilities"][0]["consumers"][0]["status"], "available");
        let switched = view(&state(chosen("net.other.store", "sha256:a")));
        assert_eq!(switched["capabilities"][0]["selected"], "net.other.store");
        assert_eq!(switched["capabilities"][0]["providers"][0]["active"], false);
        assert_eq!(switched["capabilities"][0]["consumers"][0]["status"], "incompatible");
        // A selected provider that is gone, or runs another release than the selected one, leaves the capability
        // unavailable; the native offer does not return.
        for selection in [chosen("net.absent.store", "sha256:a"), chosen("net.other.store", "sha256:b")] {
            let gone = view(&state(selection));
            assert_eq!(gone["capabilities"][0]["providers"][0]["active"], false);
            assert_eq!(gone["capabilities"][0]["providers"][1]["active"], false);
            assert_eq!(gone["capabilities"][0]["consumers"][0]["status"], "unavailable");
        }
    }

    #[test]
    fn devices_are_unserved_only_for_a_device_protocol_with_a_serving_selection_and_no_known_owner() {
        let unserved = |capability: &str, candidate: &str, devices: Value| {
            view(&json!({"capabilities":[capability],"selections":{capability:{"pluginId":"net.other","candidate":candidate}},
                "offers":[{"capability":capability,"pluginId":"net.other","candidate":"sha256:a","native":false}],
                "devices":devices}))["capabilities"][0]["devicesUnserved"] == true
        };
        assert!(unserved("net.absent.carddav", "sha256:a", json!([])));
        assert!(!unserved("net.absent.carddav", "sha256:a", json!(["net.absent.carddav"])));
        assert!(!unserved("net.absent.carddav", "sha256:b", json!([])));
        assert!(!unserved("net.absent.store", "sha256:a", json!([])));
        assert_eq!(view(&state(json!({})))["capabilities"][0]["devicesUnserved"], false);
    }

    #[test]
    fn a_selection_must_satisfy_every_consumer() {
        assert!(!compatible(&state(json!({})), &change("select", Some("net.other.store"))));
        assert!(compatible(&state(json!({})), &change("select", Some("org.example.files"))));
    }

    #[test]
    fn a_reset_must_satisfy_every_consumer_with_the_approved_native_release() {
        let mut selected = state(chosen("net.other.store", "sha256:a"));
        // The owner is not approved: the reset binds nothing.
        assert!(compatible(&selected, &change("reset", None)));
        selected["natives"] = json!({STORE:"1.4.0"});
        assert!(compatible(&selected, &change("reset", None)));
        selected["natives"] = json!({STORE:"2.0.0"});
        assert!(!compatible(&selected, &change("reset", None)));
    }

    #[test]
    fn commands_name_exactly_what_the_operation_needs() {
        assert!(change("select", Some("net.other.store")).stored().is_some());
        assert!(change("select", None).stored().is_none());
        assert!(change("reset", None).stored().is_some());
        assert!(change("reset", Some("net.other.store")).stored().is_none());
        assert!(change("remove", None).stored().is_none());
        let mut failed = change("test", Some("net.other.store"));
        failed.code = Some("WORKLOAD_UNAVAILABLE".into());
        assert_eq!(failed.stored(), change("test", Some("net.other.store")).stored());
        failed.code = Some("ANYTHING".into());
        assert!(failed.stored().is_none());
    }

    #[test]
    fn one_offer_of_the_major_version_is_bound() {
        let row = |version: &str| Bound { plugin:"net.other.store".into(), candidate:"sha256:a".into(),
            version:version.into(), path:"/api/v1/plugins/net.other.store".into() };
        assert_eq!(select(vec![row("1.2.0"), row("2.0.0")], 1).unwrap()["version"], "1.2.0");
        assert_eq!(select(vec![row("2.0.0")], 1), Err("CAPABILITY_UNAVAILABLE"));
        assert_eq!(select(vec![row("1.0.0"), row("1.1.0")], 1), Err("CAPABILITY_AMBIGUOUS"));
    }
}
