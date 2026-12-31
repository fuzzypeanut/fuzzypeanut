//! One-click installation from configured sources (PRD 0031 increment 6, S-6 and S-8).
//!
//! The administrative Gateway calls `available` after Authorization allowed the administrator
//! `platform.plugins.install` (or `platform.plugins.upgrade` for an upgrade), with a proof from a key admitted for
//! catalog administration in the administrator's organization and bound to the exact command. The serving Registry
//! reads only what the fetcher stored: the last verified index of each enabled source and the manifests the fetcher
//! downloaded for review. It never opens a network connection. One confirmation records the request and its fetch
//! job; the fetcher (`work`) then refreshes indexes, downloads review manifests and, once a confirmed package is
//! staged, records the same admission, approval, intent and receipt the Shell install records.
use crate::{
    catalog::{self, Approval, ReleaseApproval, id},
    catalog_admin::uuid,
    fetch::{self, Source},
    handoff::{Request, Signer, authenticate, reply},
    manifest::items,
    source,
    staging::{self, Settings},
    strict_json,
};
use axum::{
    Json,
    body::Bytes,
    extract::{Path as RoutePath, State, rejection::JsonRejection},
    http::{HeaderMap, StatusCode},
    response::Response,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use ring::digest::{SHA256, digest};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::PgPool;
use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs,
    sync::{Arc, atomic::AtomicU64},
};

type Result<T> = std::result::Result<T, &'static str>;

const LEASE_SECONDS: i32 = 30;
const MAX_REVISION: i64 = 9_007_199_254_740_991;
/// Most bytes of administrator-entered secrets one request may carry, sealed.
const MAX_SEALED_BYTES: usize = 64 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Command {
    organization: String,
    actor: String,
    change: Option<Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Change {
    operation: String,
    source: Option<String>,
    plugin_id: Option<String>,
    version: Option<String>,
    architecture: Option<String>,
    manifest_digest: Option<String>,
    grants: Option<Vec<String>>,
    frontend: Option<bool>,
    #[serde(default)]
    egress: BTreeMap<String, String>,
    #[serde(default)]
    secrets: BTreeMap<String, String>,
    #[serde(default)]
    sealed: Vec<Sealed>,
    revision: i64,
    request_id: String,
}

/// One administrator-entered secret as the Gateway sealed it: HPKE encapsulated key and ciphertext, base64.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Sealed {
    reference: String,
    encapsulated: String,
    ciphertext: String,
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn invalid(code: &str) -> Response {
    reply(StatusCode::BAD_REQUEST, json!({"code": code}))
}

fn denied() -> Response {
    reply(StatusCode::FORBIDDEN, json!({"code": "ACCESS_DENIED"}))
}

fn unavailable() -> Response {
    reply(StatusCode::SERVICE_UNAVAILABLE, json!({"code": "CATALOG_UNAVAILABLE"}))
}

fn refused(code: &str) -> Response {
    reply(StatusCode::CONFLICT, json!({"code": code}))
}

fn semver_of(text: &str) -> Option<semver::Version> {
    semver::Version::parse(text).ok()
}

/// Whether an active trusted key covers the plugin: its publisher, and a namespace the plugin ID lies inside.
fn trusted(trust: &Value, publisher: &str, plugin: &str) -> bool {
    trust.as_object().is_some_and(|keys| keys.values().any(|key| {
        key["status"] == "active" && key["publisher"] == publisher
            && key["namespace"].as_str().is_some_and(|namespace| !namespace.is_empty()
                && plugin.strip_prefix(namespace).is_some_and(|rest| rest.starts_with('.')))
    }))
}

/// The architectures every image of a version runs on; a version without images runs on both.
fn architectures(entry: &Value) -> Vec<&'static str> {
    ["amd64", "arm64"].into_iter()
        .filter(|arch| items(&entry["images"]).all(|image| image["platforms"][*arch].is_string()))
        .collect()
}

/// What one verified index offers this organization: each plugin's latest installable version, whether its
/// publisher is trusted, the installed version and whether the index revoked it, whether the organization disabled
/// it (it can then only be re-enabled with its data, from the installed plugins; issue #115), and the operation
/// available.
fn offers(source_name: &str, index: &Value, trust: &Value, installed: &BTreeMap<String, String>,
    busy: &BTreeSet<String>, disabled: &BTreeSet<String>) -> Vec<Value>
{
    let mut offered = Vec::new();
    for plugin in items(&index["plugins"]) {
        let (Some(plugin_id), Some(publisher)) = (plugin["id"].as_str(), plugin["publisher"].as_str()) else { continue };
        let latest = items(&plugin["versions"])
            .filter(|entry| entry["revoked"] == false)
            .filter_map(|entry| Some((semver_of(entry["version"].as_str()?)?, entry)))
            .max_by(|(left, _), (right, _)| left.cmp_precedence(right));
        let current = installed.get(plugin_id);
        if latest.is_none() && current.is_none() { continue; }
        let installed_revoked = current.is_some_and(|version| items(&plugin["versions"])
            .any(|entry| entry["version"] == version.as_str() && entry["revoked"] == true));
        let operation = match (&latest, current) {
            _ if busy.contains(plugin_id) || disabled.contains(plugin_id) => None,
            (Some((latest, _)), Some(version)) => semver_of(version)
                .is_some_and(|version| latest.cmp_precedence(&version).is_gt()).then_some("upgrade"),
            (Some(_), None) => Some("install"),
            (None, _) => None,
        };
        offered.push(json!({
            "source": source_name, "pluginId": plugin_id, "name": plugin["name"], "publisher": publisher,
            "trusted": trusted(trust, publisher, plugin_id),
            "version": latest.as_ref().map(|(_, entry)| entry["version"].clone()),
            "architectures": latest.as_ref().map(|(_, entry)| architectures(entry)).unwrap_or_default(),
            "installedVersion": current, "installedRevoked": installed_revoked,
            "disabled": disabled.contains(plugin_id), "operation": operation,
        }));
    }
    offered
}

/// Whether the platform must provision something the manifest declares before the plugin can run.
fn needs_provisioning(manifest: &Value) -> bool {
    items(&manifest["services"]).any(|service| service["storage"]["database"] == true
        || items(&service["secretRefs"]).next().is_some() || items(&service["egressProfiles"]).next().is_some())
}

fn declared<'a>(manifest: &'a Value, field: &str) -> BTreeSet<&'a str> {
    items(&manifest["services"]).flat_map(|service| items(&service[field])).filter_map(Value::as_str).collect()
}

/// Checks the confirmed inputs against the signed declarations: every requested egress profile is bound to an
/// operator profile, every secret reference names its source, only declared generated secrets are generated, and
/// exactly the administrator secrets arrive sealed, each once and within the size limit.
fn check_inputs(manifest: &Value, egress: &BTreeMap<String, String>, secrets: &BTreeMap<String, String>,
    sealed: &[Sealed]) -> Result<()>
{
    let (profiles, references, generated) =
        (declared(manifest, "egressProfiles"), declared(manifest, "secretRefs"), declared(manifest, "generatedSecrets"));
    if egress.keys().any(|name| !profiles.contains(name.as_str()))
        || secrets.keys().any(|name| !references.contains(name.as_str()))
        || egress.values().any(|profile| staging::source_name(profile).is_err())
    {
        return Err("INVALID_INPUTS");
    }
    if profiles.iter().any(|name| !egress.contains_key(*name)) {
        return Err("EGRESS_BINDING_REQUIRED");
    }
    let mut administrator = BTreeSet::new();
    for name in &references {
        let source = secrets.get(*name).map(String::as_str).ok_or("INPUT_REQUIRED")?;
        match source {
            "generated" if generated.contains(name) => {}
            "administrator" if !generated.contains(name) => { administrator.insert(*name); }
            "operator" if !generated.contains(name) => {}
            _ => return Err("INVALID_INPUTS"),
        }
    }
    let mut total = 0usize;
    let mut seen = BTreeSet::new();
    for item in sealed {
        let encapsulated = STANDARD.decode(&item.encapsulated).map_err(|_| "INVALID_INPUTS")?;
        let ciphertext = STANDARD.decode(&item.ciphertext).map_err(|_| "INVALID_INPUTS")?;
        if encapsulated.len() != 32 || !(16..=MAX_SEALED_BYTES).contains(&ciphertext.len())
            || !seen.insert(item.reference.as_str())
        {
            return Err("INVALID_INPUTS");
        }
        total += ciphertext.len();
    }
    if total > MAX_SEALED_BYTES {
        return Err("INPUT_TOO_LARGE");
    }
    if seen != administrator {
        return Err("INPUT_REQUIRED");
    }
    Ok(())
}

/// What the install review shows: requested permissions, frontend consent, egress profiles with the operator
/// profile of the same name preselected, secret references, audit, storage and declared provider limits.
/// The provider contract version comes from the matching offer checked by manifest validation.
fn review(manifest: &Value) -> Value {
    let definitions: BTreeMap<&str, &Value> = items(&manifest["permissions"]["definitions"])
        .filter_map(|definition| Some((definition["id"].as_str()?, definition))).collect();
    let definition = |request: &Value, field: &str| request["id"].as_str()
        .and_then(|id| definitions.get(id)?.get(field)).cloned();
    let generated = declared(manifest, "generatedSecrets");
    json!({
        "name": manifest["name"], "publisher": manifest["publisher"], "description": manifest["description"],
        "permissions": items(&manifest["permissions"]["requests"]).map(|request| json!({
            "id": request["id"], "optional": request["optional"],
            "description": definition(request, "description"), "name": definition(request, "name"),
            "replaces": definition(request, "replaces").unwrap_or_else(|| json!([])),
        })).collect::<Vec<_>>(),
        "providers": items(&manifest["providerDeclarations"]).map(|provider| {
            let offer = items(&manifest["capabilities"]["provided"])
                .find(|item| item["id"] == provider["capability"]);
            let mut declaration = provider.clone();
            declaration["version"] = json!(offer.map(|item| &item["version"]));
            declaration
        }).collect::<Vec<_>>(),
        "frontend": !manifest["frontend"].is_null(),
        "routes": items(&manifest["registrations"]["routes"]).map(|route| json!({
            "routeId": route["id"], "action": route["permission"]})).collect::<Vec<_>>(),
        "services": items(&manifest["services"]).map(|service| json!({
            "id": service["id"], "audit": service["audit"] == true,
            "database": service["storage"]["database"] == true})).collect::<Vec<_>>(),
        "egress": declared(manifest, "egressProfiles").into_iter()
            .map(|profile| json!({"profile": profile, "binding": profile})).collect::<Vec<_>>(),
        "secrets": declared(manifest, "secretRefs").into_iter()
            .map(|reference| json!({"reference": reference, "generated": generated.contains(reference)}))
            .collect::<Vec<_>>(),
        "provisioning": {"required": needs_provisioning(manifest), "available": true},
    })
}

type CatalogRow = (String, String, String, bool, Option<i64>, Option<Vec<u8>>, Option<bool>, Option<String>,
    Option<String>, Option<String>);

async fn catalog_rows(db: &PgPool, org: &str, signer: &Signer, expiry: i64) -> std::result::Result<Vec<CatalogRow>, ()> {
    sqlx::query_as("SELECT name,url,fingerprint,private_network,serial,index,expired,fetched_at,refresh_state,refresh_code
        FROM registry_source_catalog($1,$2,$3,$4,to_timestamp($5::bigint))")
        .bind(org).bind(&signer.issuer).bind(&signer.key_id).bind(&signer.public_key).bind(expiry)
        .fetch_all(db).await.map_err(|_| ())
}

/// The source's stored index, verified again with its key, serial and expiry rule.
fn verified_index(row: &CatalogRow, root: &std::path::Path) -> Result<Value> {
    let index = row.5.as_deref().ok_or("SOURCE_UNAVAILABLE")?;
    let base = fetch::parse_base(&row.1, root)?;
    Ok(source::verify(index, &source::Expected {
        fingerprint: &row.2, last_serial: row.4.and_then(|serial| u64::try_from(serial).ok()),
        kind: staging::kind(&base), now: staging::now()?,
    })?.index)
}

fn installed(state: &Value) -> BTreeMap<String, String> {
    items(&state["installed"]).filter_map(|item| Some((item["pluginId"].as_str()?.to_owned(),
        item["version"].as_str()?.to_owned()))).collect()
}

async fn list(db: &PgPool, org: &str, signer: &Signer, expiry: i64, state: Value) -> Response {
    let Ok(rows) = catalog_rows(db, org, signer, expiry).await else { return unavailable() };
    let Ok(settings) = Settings::from_env(false) else { return unavailable() };
    let installed = installed(&state);
    let names = |field: &str| -> BTreeSet<String> {
        items(&state[field]).filter_map(Value::as_str).map(str::to_owned).collect()
    };
    let (busy, disabled) = (names("busy"), names("disabled"));
    let Ok(selections) = catalog::provider_selections(db, org).await else { return unavailable() };
    let (mut sources, mut plugins): (Vec<Value>, Vec<Value>) = (Vec::new(), Vec::new());
    for row in &rows {
        let verified = verified_index(row, &settings.root);
        if let Ok(index) = &verified {
            plugins.extend(offers(&row.0, index, &state["trust"], &installed, &busy, &disabled));
        }
        sources.push(json!({"name": row.0, "serial": row.4, "expired": row.6, "fetchedAt": row.7,
            "refresh": row.8.as_ref().map(|state| json!({"state": state, "code": row.9})),
            "code": verified.err().filter(|_| row.5.is_some())}));
    }
    // An upgrade from a source is always another release than the selected one.
    for plugin in plugins.iter_mut().filter(|plugin| plugin["operation"] == "upgrade") {
        let unselected = json!(catalog::reselection(&selections, plugin["pluginId"].as_str().unwrap_or_default(), ""));
        plugin["reselection"] = unselected;
    }
    reply(StatusCode::OK, json!({"revision": state["generation"], "sources": sources, "plugins": plugins,
        "requests": state["requests"]}))
}

enum Reviewed {
    Pending,
    Ready { manifest: Value, candidate: String, digest: String },
}

/// Selects the version from the source's stored index and returns the reviewed manifest once the fetcher has
/// downloaded it, verified against the index entry and current trust.
async fn reviewed(db: &PgPool, org: &str, signer: &Signer, expiry: i64, change: &Change, trust: &Value)
    -> std::result::Result<Reviewed, Response>
{
    let (Some(source_name), Some(plugin), Some(release), Some(arch)) =
        (&change.source, &change.plugin_id, &change.version, &change.architecture) else { return Err(invalid("INVALID_REQUEST")) };
    if staging::source_name(source_name).is_err() || id(plugin).is_err() || semver_of(release).is_none()
        || !matches!(arch.as_str(), "amd64" | "arm64") {
        return Err(invalid("INVALID_REQUEST"));
    }
    let rows = catalog_rows(db, org, signer, expiry).await.map_err(|_| unavailable())?;
    let row = rows.iter().find(|row| row.0 == *source_name).ok_or_else(|| refused("SOURCE_DISABLED"))?;
    let index = row.5.as_deref().ok_or_else(|| refused("SOURCE_UNAVAILABLE"))?;
    let settings = Settings::from_env(false).map_err(|_| unavailable())?;
    let base = fetch::parse_base(&row.1, &settings.root).map_err(refused)?;
    let selection = staging::select(&staging::Request {
        base: &base, private: row.3, fingerprint: &row.2, index,
        last_serial: row.4.and_then(|serial| u64::try_from(serial).ok()),
        plugin, version: release, architecture: arch,
    }).map_err(refused)?;
    let manifest_digest = selection.entry["manifest"]["digest"].as_str().ok_or_else(|| refused("INDEX_INVALID"))?;
    let (state, code, bytes): (String, Option<String>, Option<Vec<u8>>) = sqlx::query_as(
        "SELECT state,code,manifest FROM registry_review_source_manifest($1,$2,$3,$4,to_timestamp($5::bigint),$6,$7,$8,$9)")
        .bind(org).bind(&signer.issuer).bind(&signer.key_id).bind(&signer.public_key).bind(expiry)
        .bind(source_name).bind(plugin).bind(release).bind(manifest_digest)
        .fetch_one(db).await.map_err(|_| unavailable())?;
    match (state.as_str(), code, bytes) {
        ("denied", _, _) => Err(denied()),
        ("fetched", _, Some(bytes)) => {
            if format!("sha256:{}", hex(digest(&SHA256, &bytes).as_ref())) != manifest_digest {
                return Err(refused("ARTIFACT_MISMATCH"));
            }
            let manifest = strict_json::parse(&bytes).map_err(|_| refused("ARTIFACT_MISMATCH"))?;
            let (manifest, candidate) = staging::verify_manifest(manifest, trust, &selection, plugin, release)
                .map_err(refused)?;
            match catalog::check_new(db, &manifest, &candidate).await {
                Ok(()) => (),
                Err("CATALOG_UNAVAILABLE") => return Err(unavailable()),
                Err(code) => return Err(refused(code)),
            }
            Ok(Reviewed::Ready { manifest, candidate, digest: manifest_digest.to_owned() })
        }
        ("refused", Some(code), _) => Err(reply(StatusCode::CONFLICT, json!({"code": code}))),
        _ => Ok(Reviewed::Pending),
    }
}

/// The command a retry must repeat: everything the administrator confirmed except the sealed values, which the
/// Gateway seals afresh on every attempt.
fn confirmation(change: &Change, grants: &BTreeSet<String>) -> Value {
    json!({"operation": change.operation, "source": change.source, "pluginId": change.plugin_id,
        "version": change.version, "architecture": change.architecture, "manifestDigest": change.manifest_digest,
        "grants": grants, "frontend": change.frontend, "egress": change.egress, "secrets": change.secrets,
        "sealed": change.sealed.iter().map(|item| &item.reference).collect::<Vec<_>>(), "revision": change.revision})
}

#[allow(clippy::too_many_arguments)]
async fn confirm(db: &PgPool, org: &str, actor: &str, signer: &Signer, expiry: i64, change: &Change, manifest: &Value,
    candidate: &str, digest_reviewed: &str) -> Response
{
    if change.manifest_digest.as_deref() != Some(digest_reviewed) {
        return refused("STALE_GENERATION");
    }
    if let Err(code) = check_inputs(manifest, &change.egress, &change.secrets, &change.sealed) {
        return refused(code);
    }
    let (Some(grants), Some(frontend)) = (&change.grants, change.frontend) else { return invalid("INVALID_REQUEST") };
    let set: BTreeSet<String> = grants.iter().cloned().collect();
    if set.len() != grants.len() || grants.len() > 512 || grants.iter().any(|grant| id(grant).is_err()) {
        return invalid("INVALID_REQUEST");
    }
    let approval = Approval { grants: set.clone(), frontend, inputs: None };
    if let Err(code) = catalog::check_grants(manifest, &approval) {
        return refused(code);
    }
    let target = env::var("FP_REGISTRY_NATIVE_INSTALL_TARGET").ok();
    if target.as_deref().is_some_and(|target| !matches!(target, "compose" | "kubernetes")) {
        return unavailable();
    }
    let result: std::result::Result<Value, _> = sqlx::query_scalar(
        "SELECT registry_record_source_install($1,$2::text::uuid,$3::text::uuid,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,
            to_timestamp($17::bigint))")
        .bind(org).bind(actor).bind(&change.request_id).bind(confirmation(change, &set)).bind(json!(change.sealed))
        .bind(&change.source).bind(&change.plugin_id).bind(&change.version).bind(&change.architecture)
        .bind(candidate).bind(&change.operation).bind(target).bind(change.revision)
        .bind(&signer.issuer).bind(&signer.key_id).bind(&signer.public_key).bind(expiry)
        .fetch_one(db).await;
    match result {
        Ok(value) => match value["code"].as_str() {
            Some("ACCESS_DENIED") => denied(),
            Some("INVALID_REQUEST") => invalid("INVALID_REQUEST"),
            Some(_) => reply(StatusCode::CONFLICT, value),
            None => reply(StatusCode::OK, value),
        },
        Err(_) => unavailable(),
    }
}

/// `POST /internal/v1/registry/sources/install`: the Available view (no change), and its refresh, review and
/// confirmation changes.
pub async fn available(State(db): State<PgPool>, headers: HeaderMap, bytes: Bytes) -> Response {
    let Ok(command) = serde_json::from_slice::<Command>(&bytes) else { return invalid("INVALID_REQUEST") };
    if id(&command.organization).is_err() || !uuid(&command.actor) {
        return invalid("INVALID_REQUEST");
    }
    let signed = Request { organization: command.organization.clone(), request: "source-install".into(),
        fence: hex(digest(&SHA256, &bytes).as_ref()) };
    let signer = match authenticate(&db, &headers, &signed, "registry:catalog-admin").await {
        Ok(Some(signer)) => signer,
        Ok(None) => return denied(),
        Err(_) => return unavailable(),
    };
    let Ok(expiry) = i64::try_from(signer.expires) else { return denied() };
    let org = command.organization.as_str();
    let state: std::result::Result<Option<Value>, _> = sqlx::query_scalar(
        "SELECT registry_source_install_state($1,$2,$3,$4,to_timestamp($5::bigint))")
        .bind(org).bind(&signer.issuer).bind(&signer.key_id).bind(&signer.public_key).bind(expiry)
        .fetch_one(&db).await;
    let state = match state {
        Ok(Some(state)) => state,
        Ok(None) => return denied(),
        Err(_) => return unavailable(),
    };
    let Some(raw) = command.change else { return list(&db, org, &signer, expiry, state).await };
    let Ok(change) = serde_json::from_value::<Change>(raw) else { return invalid("INVALID_REQUEST") };
    if !uuid(&change.request_id) || !(0..=MAX_REVISION).contains(&change.revision) {
        return invalid("INVALID_REQUEST");
    }
    match change.operation.as_str() {
        "refresh" => {
            let queued: std::result::Result<Option<Value>, _> = sqlx::query_scalar(
                "SELECT registry_request_source_refresh($1,$2::text::uuid,$3,$4,$5,to_timestamp($6::bigint))")
                .bind(org).bind(&command.actor).bind(&signer.issuer).bind(&signer.key_id).bind(&signer.public_key)
                .bind(expiry).fetch_one(&db).await;
            match queued {
                Ok(Some(queued)) => reply(StatusCode::OK, queued),
                Ok(None) => denied(),
                Err(_) => unavailable(),
            }
        }
        operation @ ("review" | "install" | "upgrade") => {
            match reviewed(&db, org, &signer, expiry, &change, &state["trust"]).await {
                Err(response) => response,
                Ok(Reviewed::Pending) if operation == "review" => reply(StatusCode::OK, json!({"state": "pending"})),
                Ok(Reviewed::Pending) => refused("REVIEW_REQUIRED"),
                Ok(Reviewed::Ready { manifest, candidate, digest }) if operation == "review" => {
                    let mut summary = review(&manifest);
                    summary["state"] = json!("ready");
                    summary["manifestDigest"] = json!(digest);
                    summary["candidate"] = json!(candidate);
                    summary["version"] = manifest["version"].clone();
                    summary["pluginId"] = manifest["id"].clone();
                    reply(StatusCode::OK, summary)
                }
                Ok(Reviewed::Ready { manifest, candidate, digest }) =>
                    confirm(&db, org, &command.actor, &signer, expiry, &change, &manifest, &candidate, &digest).await,
            }
        }
        _ => invalid("INVALID_REQUEST"),
    }
}

/// `POST /internal/v1/registry/execution/inputs/{target}`: the controller takes the sealed administrator inputs of
/// the fence it is provisioning.
pub async fn take_inputs(State(db): State<PgPool>, RoutePath(target): RoutePath<String>, headers: HeaderMap,
    body: std::result::Result<Json<Request>, JsonRejection>) -> Response
{
    pending_inputs(&db, "take-inputs", "registry_take_pending_inputs", &target, &headers, body).await
}

/// `POST /internal/v1/registry/execution/inputs-delivered/{target}`: the controller wrote the inputs into the
/// workload's secret, so the Registry deletes the ciphertext.
pub async fn delivered_inputs(State(db): State<PgPool>, RoutePath(target): RoutePath<String>, headers: HeaderMap,
    body: std::result::Result<Json<Request>, JsonRejection>) -> Response
{
    pending_inputs(&db, "deliver-inputs", "registry_delivered_pending_inputs", &target, &headers, body).await
}

async fn pending_inputs(db: &PgPool, phase: &str, function: &str, target: &str, headers: &HeaderMap,
    body: std::result::Result<Json<Request>, JsonRejection>) -> Response
{
    let denied = || reply(StatusCode::FORBIDDEN, json!({"code": "HANDOFF_DENIED"}));
    let Ok(Json(request)) = body else { return denied() };
    if !matches!(target, "compose" | "kubernetes") {
        return denied();
    }
    let signer = match authenticate(db, headers, &request, &format!("registry:{phase}:{target}")).await {
        Ok(Some(signer)) => signer,
        Ok(None) => return denied(),
        Err(_) => return unavailable(),
    };
    let Ok(expiry) = i64::try_from(signer.expires) else { return denied() };
    let result: std::result::Result<Option<Value>, _> =
        sqlx::query_scalar(&format!("SELECT {function}($1,$2,$3,$4,$5,$6,$7,to_timestamp($8::bigint))"))
        .bind(&request.organization).bind(&request.request).bind(&request.fence).bind(target)
        .bind(&signer.issuer).bind(&signer.key_id).bind(&signer.public_key).bind(expiry).fetch_one(db).await;
    match result {
        Ok(Some(value)) => reply(StatusCode::OK, value),
        Ok(None) => denied(),
        Err(_) => unavailable(),
    }
}

// The fetcher's part.

fn log(what: &str, subject: &str, code: &str) {
    eprintln!("{what} {subject} {code}");
}

/// Refreshes one queued source index. True when there was one.
async fn refresh_once(db: &PgPool, settings: &Settings) -> bool {
    let claimed: std::result::Result<Option<RefreshClaim>, _> = sqlx::query_as(
        "SELECT source,url,fingerprint,private_network,last_serial,attempts FROM registry_claim_source_refresh($1)")
        .bind(LEASE_SECONDS).fetch_optional(db).await;
    let Ok(Some((name, url, fingerprint, private, last, attempt))) = claimed else { return false };
    match staging::fetch_index(settings, &url, &fingerprint, private, last).await {
        Ok((bytes, verified)) => {
            let Ok(serial) = i64::try_from(verified.serial) else { return true };
            let stored: std::result::Result<String, _> = sqlx::query_scalar(
                "SELECT registry_store_source_index($1,$2,$3,$4,$5,$6,$7,$8)")
                .bind(&name).bind(attempt).bind(&url).bind(&fingerprint).bind(serial).bind(&verified.digest)
                .bind(verified.expired).bind(&bytes).fetch_one(db).await;
            log("refresh", &name, stored.as_deref().unwrap_or("CATALOG_UNAVAILABLE"));
        }
        Err(code) => {
            let _ = sqlx::query("SELECT registry_refuse_source_refresh($1,$2,$3)")
                .bind(&name).bind(attempt).bind(code).execute(db).await;
            log("refresh", &name, code);
        }
    }
    true
}

type RefreshClaim = (String, String, String, bool, Option<i64>, i32);
type FinishedInstall = (String, String, String, Option<String>);
type ManifestClaim = (String, String, String, String, String, String, bool, Option<Vec<u8>>, Option<i64>, i32);

/// Downloads the manifest the index entry names for review, checking its digest and size. Nothing else is fetched.
async fn download_manifest(settings: &Settings, claim: &ManifestClaim) -> Result<Vec<u8>> {
    let (_, digest_wanted, plugin, release, url, fingerprint, private, index, serial, _) = claim;
    let index = index.as_deref().ok_or("SOURCE_UNAVAILABLE")?;
    let base = fetch::parse_base(url, &settings.root)?;
    let verified = source::verify(index, &source::Expected {
        fingerprint, last_serial: serial.and_then(|serial| u64::try_from(serial).ok()),
        kind: staging::kind(&base), now: staging::now()?,
    })?;
    let entry = source::select(&verified.index, plugin, release)?;
    if entry["manifest"]["digest"] != digest_wanted.as_str() {
        return Err("ARTIFACT_MISMATCH");
    }
    let artifact = staging::exact(&entry["manifest"]["digest"], &entry["manifest"]["size"], None)?;
    let dir = settings.blobs.join(format!(".incoming.review-{}", artifact.hex));
    staging::remove(&dir);
    fs::create_dir_all(&dir).map_err(|_| "STORAGE_UNAVAILABLE")?;
    let fetched = async {
        let mut source = Source::open(&base, &settings.root, *private, BTreeSet::new(), settings.extra_root.as_deref())?;
        source.fetch(&artifact, &dir, Arc::new(AtomicU64::new(0))).await?;
        fs::read(dir.join(&artifact.hex)).map_err(|_| "STORAGE_UNAVAILABLE")
    }.await;
    staging::remove(&dir);
    fetched
}

/// Downloads one queued review manifest. True when there was one.
async fn manifest_once(db: &PgPool, settings: &Settings) -> bool {
    let claimed: std::result::Result<Option<ManifestClaim>, _> = sqlx::query_as(
        "SELECT source,digest,plugin,version,url,fingerprint,private_network,index,serial,attempts
        FROM registry_claim_source_manifest($1)").bind(LEASE_SECONDS).fetch_optional(db).await;
    let Ok(Some(claim)) = claimed else { return false };
    let (bytes, failure) = match download_manifest(settings, &claim).await {
        Ok(bytes) => (Some(bytes), None),
        Err(code) => (None, Some(code)),
    };
    let _ = sqlx::query("SELECT registry_finish_source_manifest($1,$2,$3,$4,$5)")
        .bind(&claim.0).bind(&claim.1).bind(claim.9).bind(bytes).bind(failure).execute(db).await;
    log("review", &format!("{}/{}", claim.0, claim.1), failure.unwrap_or("FETCHED"));
    true
}

/// The input bindings the approval records: the confirmed egress bindings and secret sources, for a manifest whose
/// services need platform provisioning. The controller then provisions the fence before reconciling it.
fn approval_inputs(manifest: &Value, command: &Value) -> Option<Value> {
    let object = |field: &str| command.get(field).filter(|value| value.is_object()).cloned().unwrap_or(json!({}));
    needs_provisioning(manifest).then(|| json!({"egress": object("egress"), "secrets": object("secrets")}))
}

/// The intent plan of a staged source installation, built like the Shell install's from the current state.
fn plan(org: &str, request: &str, state: &Value, selections: &catalog::Selections) -> Result<Value> {
    let manifest = state["manifest"].clone();
    let trust = state["trust"].clone();
    let (Some(plugin), Some(candidate), Some(arch)) =
        (state["plugin"].as_str(), state["candidate"].as_str(), state["architecture"].as_str())
        else { return Err("CATALOG_UNAVAILABLE") };
    // Trust may have changed since the package was staged.
    if crate::signature::verify(manifest.clone(), trust.clone())? != candidate {
        return Err("ARTIFACT_MISMATCH");
    }
    let grants: BTreeSet<String> = serde_json::from_value(state["command"]["grants"].clone())
        .map_err(|_| "CATALOG_UNAVAILABLE")?;
    let frontend = state["command"]["frontend"].as_bool().ok_or("CATALOG_UNAVAILABLE")?;
    let approval = Approval { grants, frontend, inputs: approval_inputs(&manifest, &state["command"]) };
    catalog::check_grants(&manifest, &approval)?;
    let release = if state["operation"] == "upgrade" { ReleaseApproval::Upgrade } else { ReleaseApproval::Install };
    let prior = serde_json::from_value(state["priorRelease"].clone()).map_err(|_| "CATALOG_UNAVAILABLE")?;
    catalog::verify_release_change(prior, candidate, arch, &manifest, release, false)?;
    let active = serde_json::from_value(state["active"].clone()).map_err(|_| "CATALOG_UNAVAILABLE")?;
    let (Some(generation), Some(trust_generation)) = (state["generation"].as_i64(), state["trustGeneration"].as_i64())
        else { return Err("CATALOG_UNAVAILABLE") };
    catalog::install_plan(org, request, plugin, candidate, arch, generation + 1, trust_generation, manifest,
        state["workloads"].clone(), approval, trust, active, selections)
}

async fn refuse_install(db: &PgPool, org: &str, request: &str, code: &str) {
    let _ = sqlx::query("SELECT registry_refuse_source_install($1,$2::text::uuid,$3)")
        .bind(org).bind(request).bind(code).execute(db).await;
    log("source-install", request, code);
}

/// Continues one staged source installation through approval and intent, retrying a concurrent generation change.
async fn continue_install(db: &PgPool, org: &str, request: &str) {
    for _ in 0..3 {
        let state: std::result::Result<Value, _> = sqlx::query_scalar(
            "SELECT registry_source_install_continuation($1,$2::text::uuid)")
            .bind(org).bind(request).fetch_one(db).await;
        let Ok(state) = state else { return };
        match state["code"].as_str() {
            Some("LEASE_LOST") => return,
            Some(code) => return refuse_install(db, org, request, code).await,
            None => {}
        }
        let Ok(selections) = catalog::provider_selections(db, org).await else { return };
        let plan = match plan(org, request, &state, &selections) {
            Ok(plan) => plan,
            Err("CATALOG_UNAVAILABLE") => return,
            Err(code) => return refuse_install(db, org, request, code).await,
        };
        let saved: std::result::Result<Value, _> = sqlx::query_scalar(
            "SELECT registry_save_source_install($1,$2::text::uuid,$3)")
            .bind(org).bind(request).bind(&plan).fetch_one(db).await;
        let Ok(saved) = saved else { return };
        match saved["code"].as_str() {
            None => return log("source-install", request, "APPROVED"),
            Some("STALE_GENERATION") => continue,
            Some("LEASE_LOST") => return,
            Some(code) => return refuse_install(db, org, request, code).await,
        }
    }
}

/// Continues the source installations whose fetch finished. One that cannot continue yet stays for the next pass.
async fn continue_installs(db: &PgPool) {
    let finished: std::result::Result<Vec<FinishedInstall>, _> = sqlx::query_as(
        "SELECT organization,request_id::text,job_state,job_code FROM registry_finished_source_installs()")
        .fetch_all(db).await;
    let Ok(finished) = finished else { return };
    for (org, request, state, code) in &finished {
        if state == "staged" {
            continue_install(db, org, request).await;
        } else {
            refuse_install(db, org, request, code.as_deref().unwrap_or("SOURCE_UNAVAILABLE")).await;
        }
    }
}

/// One pass of the fetcher's short work: a refresh, a review download and the continuation of staged installations.
/// True when a refresh or download was claimed, so the next pass need not wait.
pub async fn work(db: &PgPool, settings: &Settings) -> bool {
    let refreshed = refresh_once(db, settings).await;
    let reviewed = manifest_once(db, settings).await;
    continue_installs(db).await;
    refreshed || reviewed
}

// The installer's part (PRD 0031 increment 7, S-9): `catalog source-install` installs a default application from a
// configured source through the same review and confirmation the Shell sends, unattended.

const INSTALL_USAGE: &str =
    "USAGE: fp-registry catalog source-install ORG ACTOR ISSUER KEY_ID REQUEST SOURCE PLUGIN VERSION ARCH [--replacement CANDIDATE GRANTS_JSON]";
/// How long the installer waits for the fetcher to download the manifest for review, in seconds.
const REVIEW_SECONDS: u32 = 300;

/// What the installer confirms for a default application: every permission the manifest requests, its signed
/// frontend, each requested egress profile bound to the operator profile of the same name, each declared generated
/// secret generated and every other secret reference supplied by the operator. Administrator-entered secrets need
/// the Shell, so nothing is sealed.
fn unattended(manifest: &Value) -> (Vec<String>, bool, BTreeMap<String, String>, BTreeMap<String, String>) {
    let grants = items(&manifest["permissions"]["requests"])
        .filter_map(|request| request["id"].as_str().map(str::to_owned)).collect();
    let egress = declared(manifest, "egressProfiles").into_iter()
        .map(|profile| (profile.to_owned(), profile.to_owned())).collect();
    let generated = declared(manifest, "generatedSecrets");
    let secrets = declared(manifest, "secretRefs").into_iter()
        .map(|reference| (reference.to_owned(),
            if generated.contains(reference) { "generated" } else { "operator" }.to_owned()))
        .collect();
    (grants, !manifest["frontend"].is_null(), egress, secrets)
}

/// The inputs with which a disabled plugin is enabled at MANIFEST: those of its EARLIER release that MANIFEST still
/// declares, and for the others what an unattended installation uses.
pub(crate) fn replacement_inputs(manifest: &Value, earlier: &Value) -> Option<Value> {
    let (_, _, mut egress, mut secrets) = unattended(manifest);
    for (name, profile) in &mut egress {
        if let Some(bound) = earlier["egress"][name.as_str()].as_str() { *profile = bound.to_owned(); }
    }
    for (name, source) in &mut secrets {
        if source.as_str() == "operator" && earlier["secrets"][name.as_str()] == "administrator" {
            *source = "administrator".to_owned();
        }
    }
    approval_inputs(manifest, &json!({"egress":egress, "secrets":secrets}))
}

/// Replaying an unattended confirmation must not widen an administrator's
/// grant or replace a secret or egress profile they chose in the Shell.
pub(crate) fn matches_unattended(manifest: &Value, approval: &Approval) -> bool {
    let (_, frontend, egress, secrets) = unattended(manifest);
    catalog::check_grants(manifest, approval).is_ok()
        && approval.frontend == frontend
        && approval.inputs == approval_inputs(manifest, &json!({"egress":egress, "secrets":secrets}))
}

/// The inputs MANIFEST declares beyond an earlier approval, as KIND:NAME (egress or secret). Every input approved
/// before must be declared again with the same binding.
fn new_inputs(declared: Option<&Value>, approved: Option<&Value>) -> Result<BTreeSet<String>> {
    let bindings = |inputs: Option<&Value>| -> BTreeMap<String, Value> {
        [("egress", "egress"), ("secret", "secrets")].into_iter().flat_map(|(kind, field)| inputs
            .and_then(|inputs| inputs[field].as_object()).into_iter().flatten()
            .map(move |(name, binding)| (format!("{kind}:{name}"), binding.clone()))).collect()
    };
    let (declared, approved) = (bindings(declared), bindings(approved));
    if approved.iter().any(|(name, binding)| declared.get(name) != Some(binding)) { return Err("APPROVAL_REQUIRED"); }
    Ok(declared.into_keys().filter(|name| !approved.contains_key(name)).collect())
}

/// Preflight uses only the portion of the old approval still requested, and the plugin's own permissions that replace a
/// part of it (PRD 0102). In particular, a new mandatory permission cannot be discovered after retirement.
/// ACCEPTED is what the operator approved for this replacement: exactly the inputs
/// the release declares beyond the old approval. Otherwise those are named on standard error.
/// Returns the permissions to approve, which the installer hands to the installation (`replacement_grants`).
pub(crate) fn check_replacement(running: &Value, manifest: &Value, mut approval: Approval, accepted: &BTreeSet<String>)
    -> Result<BTreeSet<String>> {
    let (_, _, egress, secrets) = unattended(manifest);
    approval.grants = crate::manifest::succeeding_grants(running, manifest, &approval.grants);
    let declared = approval_inputs(manifest, &json!({"egress":egress, "secrets":secrets}));
    let new = new_inputs(declared.as_ref(), approval.inputs.as_ref())?;
    // An approval without an input record was provisioned by an operator, not by the platform.
    let recorded = approval.inputs.is_some() || declared.is_none();
    // Nothing is approved here: the declared inputs complete the approval only to check the rest of it.
    approval.inputs = declared;
    catalog::check_grants(manifest, &approval)?;
    if !recorded || !matches_unattended(manifest, &approval) { return Err("APPROVAL_REQUIRED"); }
    if new != *accepted {
        for input in &new { eprintln!("{}:{input}", manifest["id"].as_str().unwrap_or_default()); }
        return Err("INPUTS_UNAPPROVED");
    }
    Ok(approval.grants)
}

/// Pin an installer replacement to the exact staged candidate and keep only
/// the requests that `check_replacement` returned. The ordinary admission checks still require
/// all mandatory permissions, including any added by a new version.
fn replacement_grants(args: &[&str], candidate: &str, grants: &mut Vec<String>) -> Result<()> {
    match args {
        [] => Ok(()),
        ["--replacement", expected, previous] => {
            if candidate != *expected { return Err("CANDIDATE_CHANGED"); }
            let approved: BTreeSet<String> = serde_json::from_str(previous).map_err(|_| "INVALID_REQUEST")?;
            grants.retain(|grant| approved.contains(grant));
            Ok(())
        }
        _ => Err(INSTALL_USAGE),
    }
}

/// The status and JSON body of a response the Shell's handlers built.
async fn answer(response: Response) -> (StatusCode, Value) {
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024).await.unwrap_or_default();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

/// The stable code of a refusal, as the command's error. The command ends right after printing it.
fn refusal(body: &Value) -> &'static str {
    body["code"].as_str()
        .filter(|code| (1..=64).contains(&code.len()) && code.bytes().all(|b| b.is_ascii_uppercase() || b == b'_'))
        .map_or("CATALOG_UNAVAILABLE", |code| Box::leak(code.to_owned().into_boxed_str()))
}

/// `catalog source-install`: the operator, signing as a key admitted for catalog administration in the organization
/// and acting for ACTOR, reviews the version the source offers and confirms it once, as an administrator does in the
/// Shell. The fetcher then fetches, stages and approves it, and the deployment controller provisions, enrolls and
/// activates it. A request already recorded is reported rather than confirmed again, so a rerun is safe.
pub async fn install_command(db: &PgPool, args: &[&str]) -> Result<Value> {
    let [org, actor, issuer, key_id, request, source_name, plugin, release, arch, options @ ..] = args else {
        return Err(INSTALL_USAGE);
    };
    id(org)?;
    id(issuer)?;
    id(key_id)?;
    if !uuid(actor) || !uuid(request) {
        return Err("INVALID_REQUEST");
    }
    if let Some(status) = install_status(db, org, request).await? {
        return Ok(status);
    }
    let public_key: String = sqlx::query_scalar("SELECT public_key FROM registry_controller_key
        WHERE issuer=$1 AND organization=$2 AND key_id=$3 AND allow_catalog_admin AND NOT withdrawn")
        .bind(issuer).bind(org).bind(key_id).fetch_optional(db).await.map_err(|_| "CATALOG_UNAVAILABLE")?
        .ok_or("ACCESS_DENIED")?;
    let mut change = Change {
        operation: "review".into(), source: Some((*source_name).into()), plugin_id: Some((*plugin).into()),
        version: Some((*release).into()), architecture: Some((*arch).into()), manifest_digest: None, grants: None,
        frontend: None, egress: BTreeMap::new(), secrets: BTreeMap::new(), sealed: Vec::new(), revision: 0,
        request_id: (*request).into(),
    };
    for _ in 0..REVIEW_SECONDS {
        let now = u64::try_from(staging::now()?).map_err(|_| "CLOCK_UNAVAILABLE")?;
        let signer = Signer { issuer: (*issuer).into(), key_id: (*key_id).into(), public_key: public_key.clone(),
            expires: now + 60 };
        let expiry = i64::try_from(signer.expires).map_err(|_| "CLOCK_UNAVAILABLE")?;
        let state: Option<Value> = sqlx::query_scalar(
            "SELECT registry_source_install_state($1,$2,$3,$4,to_timestamp($5::bigint))")
            .bind(*org).bind(&signer.issuer).bind(&signer.key_id).bind(&signer.public_key).bind(expiry)
            .fetch_one(db).await.map_err(|_| "CATALOG_UNAVAILABLE")?;
        let state = state.ok_or("ACCESS_DENIED")?;
        change.revision = state["generation"].as_i64().ok_or("CATALOG_UNAVAILABLE")?;
        match reviewed(db, org, &signer, expiry, &change, &state["trust"]).await {
            Err(response) => return Err(refusal(&answer(response).await.1)),
            Ok(Reviewed::Pending) => tokio::time::sleep(std::time::Duration::from_secs(1)).await,
            Ok(Reviewed::Ready { manifest, candidate, digest }) => {
                let (mut grants, frontend, egress, secrets) = unattended(&manifest);
                replacement_grants(options, &candidate, &mut grants)?;
                change = Change { operation: "install".into(), manifest_digest: Some(digest.clone()),
                    grants: Some(grants), frontend: Some(frontend), egress, secrets, ..change };
                let (status, body) = answer(confirm(db, org, actor, &signer, expiry, &change, &manifest, &candidate,
                    &digest).await).await;
                if status != StatusCode::OK {
                    return Err(refusal(&body));
                }
                return install_status(db, org, request).await?.ok_or("CATALOG_UNAVAILABLE");
            }
        }
    }
    Err("REVIEW_REQUIRED")
}

/// A source installation's state as the Shell shows it, with its execution fence once it has one.
async fn install_status(db: &PgPool, org: &str, request: &str) -> Result<Option<Value>> {
    let row: Option<(Value, Option<String>)> = sqlx::query_as(
        "SELECT registry_source_install_status(s),f.nonce::text FROM registry_source_install s
         LEFT JOIN registry_execution_fence f ON f.organization=s.organization AND f.request_id=s.request_id::text
         WHERE s.organization=$1 AND s.request_id=$2::text::uuid")
        .bind(org).bind(request).fetch_optional(db).await.map_err(|_| "CATALOG_UNAVAILABLE")?;
    Ok(row.map(|(mut status, fence)| {
        if let Some(fence) = fence {
            status["fence"] = json!(fence);
        }
        status
    }))
}

/// `catalog source-install-status ORG REQUEST`.
pub async fn status_command(db: &PgPool, args: &[&str]) -> Result<Value> {
    let [org, request] = args else { return Err("USAGE: fp-registry catalog source-install-status ORG REQUEST") };
    id(org)?;
    if !uuid(request) {
        return Err("INVALID_REQUEST");
    }
    install_status(db, org, request).await?.ok_or("OPERATION_UNKNOWN")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn index() -> Value {
        let version = |version: &str, revoked: bool, platforms: Value| json!({"version": version, "revoked": revoked,
            "manifest": {"digest": format!("sha256:{}", "a".repeat(64)), "size": 10},
            "images": [{"service": "api", "repository": "registry.example.org/app", "platforms": platforms,
                "index": {"digest": format!("sha256:{}", "b".repeat(64)), "size": 10}}], "frontend": []});
        let both = json!({"amd64": format!("sha256:{}", "c".repeat(64)), "arm64": format!("sha256:{}", "d".repeat(64))});
        json!({"plugins": [
            {"id": "org.example.notes", "publisher": "org.example", "name": "Notes", "versions": [
                version("1.0.0", false, both.clone()), version("1.1.0", true, both.clone()),
                version("1.0.1", false, json!({"amd64": format!("sha256:{}", "c".repeat(64))}))]},
            {"id": "net.other.tasks", "publisher": "net.other", "name": "Tasks", "versions": [
                version("2.0.0", false, both.clone())]},
            {"id": "org.example.gone", "publisher": "org.example", "name": "Gone", "versions": [
                version("1.0.0", true, both)]},
        ]})
    }

    fn trust() -> Value {
        json!({"org.example.key": {"publisher": "org.example", "namespace": "org.example", "status": "active",
            "public_key": "x"}, "net.other.old": {"publisher": "net.other", "namespace": "net.other", "status": "revoked",
            "public_key": "y"}})
    }

    #[test]
    fn the_official_publisher_key_covers_only_the_org_fuzzypeanut_namespace() {
        // PRD 0040 R-12: the installer trusts its publisher key for org.fuzzypeanut and nothing broader.
        let official = json!({"org.fuzzypeanut.fixture-key": {"publisher": "org.fuzzypeanut",
            "namespace": "org.fuzzypeanut", "status": "active", "public_key": "x"}});
        for plugin in ["org.fuzzypeanut.contacts", "org.fuzzypeanut.calendar"] {
            assert!(trusted(&official, "org.fuzzypeanut", plugin), "{plugin}");
        }
        for plugin in ["org.fuzzypeanut", "org.fuzzypeanutx.mail", "org.example.notes", "org.fuzzy.mail"] {
            assert!(!trusted(&official, "org.fuzzypeanut", plugin), "{plugin}");
        }
        assert!(!trusted(&official, "org.example", "org.fuzzypeanut.contacts"), "another publisher name");
    }

    #[test]
    fn available_plugins_come_from_verified_enabled_indexes() {
        let offered = offers("household", &index(), &trust(), &BTreeMap::new(), &BTreeSet::new(), &BTreeSet::new());
        assert_eq!(offered.len(), 2, "a plugin with only revoked versions is not offered");
        let notes = &offered[0];
        assert_eq!(notes["version"], "1.0.1", "the latest version that is not revoked");
        assert_eq!(notes["architectures"], json!(["amd64"]));
        assert_eq!(notes["trusted"], true);
        assert_eq!(notes["operation"], "install");
        assert_eq!(offered[1]["trusted"], false, "a revoked key covers nothing");
        let busy = offers("household", &index(), &trust(), &BTreeMap::new(),
            &["org.example.notes".to_owned()].into(), &BTreeSet::new());
        assert_eq!(busy[0]["operation"], Value::Null, "a plugin with a pending request offers nothing");
        assert_eq!(notes["disabled"], false);
    }

    #[test]
    fn a_disabled_plugin_is_flagged_and_offers_no_installation() {
        // Issue #115: its retained installation can only be re-enabled; the Registry refuses a second installation.
        let offered = offers("household", &index(), &trust(), &BTreeMap::new(), &BTreeSet::new(),
            &["org.example.notes".to_owned()].into());
        let notes = offered.iter().find(|item| item["pluginId"] == "org.example.notes").unwrap();
        assert_eq!((notes["disabled"].clone(), notes["operation"].clone()), (json!(true), Value::Null));
        assert_eq!(notes["version"], "1.0.1", "the source's latest version is still listed");
    }

    #[test]
    fn an_installed_revoked_version_is_flagged() {
        let installed = [("org.example.notes".to_owned(), "1.1.0".to_owned()),
            ("org.example.gone".to_owned(), "1.0.0".to_owned())].into();
        let offered = offers("household", &index(), &trust(), &installed, &BTreeSet::new(), &BTreeSet::new());
        let notes = offered.iter().find(|item| item["pluginId"] == "org.example.notes").unwrap();
        assert_eq!(notes["installedRevoked"], true);
        assert_eq!(notes["operation"], Value::Null, "1.0.1 is older than the installed 1.1.0");
        let gone = offered.iter().find(|item| item["pluginId"] == "org.example.gone").unwrap();
        assert_eq!((gone["installedRevoked"].clone(), gone["version"].clone()), (json!(true), Value::Null));
        let older = [("org.example.notes".to_owned(), "1.0.0".to_owned())].into();
        let upgrade = offers("household", &index(), &trust(), &older, &BTreeSet::new(), &BTreeSet::new());
        assert_eq!((upgrade[0]["operation"].clone(), upgrade[0]["installedRevoked"].clone()),
            (json!("upgrade"), json!(false)));
    }

    fn sealed(reference: &str, size: usize) -> Sealed {
        Sealed { reference: reference.into(), encapsulated: STANDARD.encode([1u8; 32]),
            ciphertext: STANDARD.encode(vec![2u8; size]) }
    }

    #[test]
    fn inputs_bind_every_declaration_and_carry_only_administrator_secrets_sealed() {
        let manifest = json!({"services": [{"id": "api", "secretRefs": ["sealing-key", "api-token", "storage"],
            "generatedSecrets": ["sealing-key"], "egressProfiles": ["outbound"], "storage": {"database": false}}]});
        let egress: BTreeMap<_, _> = [("outbound".to_owned(), "outbound".to_owned())].into();
        let secrets: BTreeMap<_, _> = [("sealing-key", "generated"), ("api-token", "administrator"), ("storage", "operator")]
            .map(|(name, source)| (name.to_owned(), source.to_owned())).into();
        assert_eq!(check_inputs(&manifest, &egress, &secrets, &[sealed("api-token", 48)]), Ok(()));
        assert_eq!(check_inputs(&manifest, &BTreeMap::new(), &secrets, &[sealed("api-token", 48)]),
            Err("EGRESS_BINDING_REQUIRED"));
        assert_eq!(check_inputs(&manifest, &egress, &secrets, &[]), Err("INPUT_REQUIRED"));
        assert_eq!(check_inputs(&manifest, &egress, &secrets, &[sealed("api-token", 48), sealed("storage", 48)]),
            Err("INPUT_REQUIRED"), "an operator secret is never sent");
        assert_eq!(check_inputs(&manifest, &egress, &secrets, &[sealed("api-token", 48), sealed("api-token", 48)]),
            Err("INVALID_INPUTS"));
        assert_eq!(check_inputs(&manifest, &egress, &secrets, &[sealed("api-token", 65 * 1024)]), Err("INVALID_INPUTS"));
        let mut generated = secrets.clone();
        generated.insert("api-token".into(), "generated".into());
        assert_eq!(check_inputs(&manifest, &egress, &generated, &[]), Err("INVALID_INPUTS"),
            "only declared generated secrets are generated");
        let mut other = egress.clone();
        other.insert("undeclared".into(), "outbound".into());
        assert_eq!(check_inputs(&manifest, &other, &secrets, &[sealed("api-token", 48)]), Err("INVALID_INPUTS"));
    }

    #[test]
    fn provider_review_uses_each_offered_version_and_preserves_migration_contracts() {
        let mut manifest = json!({"capabilities": {"provided": [
            {"id": "org.example.search", "version": "1.4.1"},
            {"id": "org.example.store", "version": "2.0.0"}
        ]}});
        assert_eq!(review(&manifest)["providers"], json!([]));
        manifest["providerDeclarations"] = json!([
            {"capability": "org.example.store", "migration": "stateful",
                "exportContract": {"path": "/export.json"}, "importContract": {"path": "/import.json"}},
            {"capability": "org.example.search", "migration": "configuration-only"}
        ]);
        let summary = review(&manifest);
        let mut expected = manifest["providerDeclarations"].clone();
        expected[0]["version"] = json!("2.0.0");
        expected[1]["version"] = json!("1.4.1");
        assert_eq!(summary["providers"], expected);
    }

    #[test]
    fn the_review_shows_every_declaration_and_whether_provisioning_is_needed() {
        let manifest = json!({"name": "Notes", "publisher": "org.example", "frontend": {"entrypoint": "/main.js"},
            "permissions": {"definitions": [{"id": "org.example.notes.open", "description": "Open notes"}],
                "requests": [{"id": "org.example.notes.open", "optional": false}]},
            "registrations": {"routes": [{"id": "notes", "permission": "org.example.notes.open"}]},
            "services": [{"id": "api", "audit": true, "storage": {"database": false}, "egressProfiles": ["mail"],
                "secretRefs": ["key"], "generatedSecrets": ["key"]}]});
        let summary = review(&manifest);
        assert_eq!(summary["permissions"][0]["description"], "Open notes");
        assert_eq!(summary["routes"], json!([{"routeId": "notes", "action": "org.example.notes.open"}]));
        assert_eq!(summary["egress"], json!([{"profile": "mail", "binding": "mail"}]));
        assert_eq!(summary["secrets"], json!([{"reference": "key", "generated": true}]));
        assert_eq!(summary["services"][0]["audit"], true);
        assert_eq!(summary["provisioning"], json!({"required": true, "available": true}));
        let plain = json!({"services": [{"id": "api", "storage": {"database": false}}]});
        assert!(!needs_provisioning(&plain));
    }

    #[test]
    fn preflight_refuses_new_mandatory_access_before_retiring_any_consumer() {
        let prior = || Approval { grants: BTreeSet::from(["read".to_owned(), "obsolete".to_owned()]),
            frontend: false, inputs: None };
        let mut release = json!({"version":"1.1.0","permissions":{"requests":[
            {"id":"read","optional":false},{"id":"write","optional":false}
        ]}});
        let none = BTreeSet::new();
        let mut running = json!({"permissions":{"definitions":[{"id":"read"},{"id":"obsolete"}]}});
        assert_eq!(check_replacement(&running, &release, prior(), &none), Err("GRANT_REQUIRED"));
        // One that takes the place of an approved permission is approved with it. Nobody has access through that.
        for (replaced, expected) in [("obsolete", Ok(())), ("unknown", Err("GRANT_REQUIRED"))] {
            release["permissions"]["definitions"] = json!([{"id":"write","replaces":[replaced]}]);
            assert_eq!(check_replacement(&running, &release, prior(), &none).map(drop), expected, "{replaced}");
        }
        // The installation approves exactly the answer of this check.
        let installed = |running: &Value, release: &Value| {
            let approved = json!(check_replacement(running, release, prior(), &none)?).to_string();
            let (mut grants, ..) = unattended(release);
            replacement_grants(&["--replacement", "staged", &approved], "staged", &mut grants).map(|()| grants)
        };
        release["permissions"]["definitions"] = json!([{"id":"write","replaces":["obsolete"]}]);
        assert_eq!(installed(&running, &release), Ok(vec!["read".to_owned(), "write".to_owned()]));
        // The running release has it and the administrator left it out: that decision stays, although it now replaces one.
        running["permissions"]["definitions"] = json!([{"id":"read"},{"id":"obsolete"},{"id":"write"}]);
        assert_eq!(installed(&running, &release), Err("GRANT_REQUIRED"));
        release["permissions"]["requests"][1]["optional"] = json!(true);
        assert_eq!(installed(&running, &release), Ok(vec!["read".to_owned()]));
        release["frontend"] = json!({"digest":"module"});
        assert_eq!(check_replacement(&running, &release, prior(), &none), Err("FRONTEND_UNAPPROVED"));
    }

    #[test]
    fn a_replacement_needs_the_exact_new_inputs_approved() {
        let release = json!({"id":"org.example.notes","services":[{"id":"api","storage":{"database":true},
            "secretRefs":["token","oauth"],"egressProfiles":["mail","migration"]}]});
        let running = json!({});
        let prior = |inputs| Approval { grants: BTreeSet::new(), frontend: false, inputs };
        let before = || Some(json!({"egress":{"mail":"mail"},"secrets":{"token":"operator"}}));
        let accepted = |names: &[&str]| names.iter().map(|name| (*name).to_owned()).collect::<BTreeSet<_>>();
        let new = ["egress:migration", "secret:oauth"];
        assert_eq!(check_replacement(&running, &release, prior(before()), &accepted(&new)).map(drop), Ok(()));
        // Nothing, part of the list, an unknown entry beside it, and an input approved before.
        for wrong in [&[][..], &new[..1], &["egress:migration", "secret:oauth", "secret:other"],
            &["egress:migration", "secret:oauth", "secret:token"]]
        {
            assert_eq!(check_replacement(&running, &release, prior(before()), &accepted(wrong)), Err("INPUTS_UNAPPROVED"));
        }
        // An approval without an input record.
        assert_eq!(check_replacement(&running, &release, prior(None), &accepted(&new)), Err("APPROVAL_REQUIRED"));
        // An earlier binding that changed or is no longer declared cannot be approved this way.
        for changed in [json!({"egress":{"mail":"other"},"secrets":{"token":"operator"}}),
            json!({"egress":{"mail":"mail"},"secrets":{"token":"administrator"}}),
            json!({"egress":{"mail":"mail","old":"old"},"secrets":{"token":"operator"}})]
        {
            assert_eq!(check_replacement(&running, &release, prior(Some(changed)), &accepted(&new)), Err("APPROVAL_REQUIRED"));
        }
        // An unchanged declaration takes no list.
        let same = || Some(json!({"egress":{"mail":"mail","migration":"migration"},
            "secrets":{"token":"operator","oauth":"operator"}}));
        assert_eq!(check_replacement(&running, &release, prior(same()), &accepted(&[])).map(drop), Ok(()));
        assert_eq!(check_replacement(&running, &release, prior(same()), &accepted(&new)), Err("INPUTS_UNAPPROVED"));
    }

    #[test]
    fn a_replacement_preserves_the_original_confirmation() {
        let manifest = json!({
            "permissions":{"requests":[{"id":"read","optional":false}, {"id":"write","optional":true}]},
            "frontend":{"digest":"module"},
            "services":[{"id":"api","secretRefs":["token"],"egressProfiles":["network"]}]
        });
        let mut approval = Approval {
            grants: BTreeSet::from(["read".to_owned(), "write".to_owned()]), frontend: true,
            inputs: Some(json!({"egress":{"network":"network"},"secrets":{"token":"operator"}})),
        };
        assert!(matches_unattended(&manifest, &approval));
        approval.grants.remove("write");
        assert!(matches_unattended(&manifest, &approval));
        let (mut grants, ..) = unattended(&manifest);
        let options = ["--replacement", "staged", r#"["read","old"]"#];
        assert_eq!(replacement_grants(&options, "different", &mut grants), Err("CANDIDATE_CHANGED"));
        replacement_grants(&options, "staged", &mut grants).unwrap();
        assert_eq!(grants, ["read"]);
        approval.grants.remove("read");
        assert!(!matches_unattended(&manifest, &approval));
        approval.grants.insert("read".to_owned());
        approval.frontend = false;
        assert!(!matches_unattended(&manifest, &approval));
        approval.frontend = true;
        approval.inputs.as_mut().unwrap()["secrets"]["token"] = json!("administrator");
        assert!(!matches_unattended(&manifest, &approval));
    }

    #[test]
    fn source_approvals_carry_the_confirmed_inputs_only_when_provisioning_is_needed() {
        let manifest = json!({"services": [{"id": "api", "storage": {"database": true}, "secretRefs": ["api-token"]}]});
        let command = json!({"egress": {}, "secrets": {"api-token": "administrator"}, "sealed": ["api-token"]});
        // Enabling a later release keeps what the administrator chose, and drops what the release no longer declares.
        let later = json!({"services": [{"id": "api", "storage": {"database": true}, "egressProfiles": ["mail", "web"],
            "secretRefs": ["api-token", "relay", "seal"], "generatedSecrets": ["seal"]}]});
        let earlier = json!({"egress": {"mail": "company-mail", "old": "old"},
            "secrets": {"api-token": "administrator", "seal": "administrator", "gone": "operator"}});
        let inputs = replacement_inputs(&later, &earlier).unwrap();
        assert_eq!(inputs, json!({"egress": {"mail": "company-mail", "web": "web"},
            "secrets": {"api-token": "administrator", "relay": "operator", "seal": "generated"}}));
        assert_eq!(crate::catalog::check_inputs(&later, &inputs), Ok(()));
        assert_eq!(replacement_inputs(&json!({"services": [{"id": "api"}]}), &earlier), None);
        let inputs = approval_inputs(&manifest, &command).unwrap();
        assert_eq!(inputs, json!({"egress": {}, "secrets": {"api-token": "administrator"}}));
        assert_eq!(crate::catalog::check_inputs(&manifest, &inputs), Ok(()));
        let plain = json!({"services": [{"id": "api", "storage": {"database": false}}]});
        assert_eq!(approval_inputs(&plain, &command), None);
    }

    #[test]
    fn the_installer_confirms_every_request_and_binds_inputs_by_name() {
        let manifest = json!({"frontend": {"entrypoint": "/main.js"},
            "permissions": {"requests": [{"id": "org.fuzzypeanut.mail.mailbox", "optional": false},
                {"id": "org.fuzzypeanut.mail.extra", "optional": true}]},
            "services": [{"id": "api", "storage": {"database": true}, "egressProfiles": ["mail-destinations"],
                "secretRefs": ["mail-credential-key", "relay-password"], "generatedSecrets": ["mail-credential-key"]}]});
        let (grants, frontend, egress, secrets) = unattended(&manifest);
        assert_eq!(grants, ["org.fuzzypeanut.mail.mailbox", "org.fuzzypeanut.mail.extra"]);
        assert!(frontend);
        assert_eq!(check_inputs(&manifest, &egress, &secrets, &[]), Ok(()),
            "generated where declared, operator otherwise, nothing sealed");
        assert_eq!(secrets["relay-password"], "operator");
        let approval = Approval { grants: grants.into_iter().collect(), frontend, inputs: None };
        assert_eq!(crate::catalog::check_grants(&manifest, &approval), Ok(()));
        let (_, frontend, egress, secrets) = unattended(&json!({"services": [{"id": "api"}]}));
        assert!(!frontend && egress.is_empty() && secrets.is_empty());
    }

    #[test]
    fn only_a_stable_code_becomes_the_commands_error() {
        assert_eq!(refusal(&json!({"code": "VERSION_REVOKED"})), "VERSION_REVOKED");
        for body in [json!({"code": "not a code"}), json!({}), Value::Null, json!({"code": "X".repeat(65)})] {
            assert_eq!(refusal(&body), "CATALOG_UNAVAILABLE");
        }
    }
}
