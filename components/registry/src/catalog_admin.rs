use crate::{catalog::id,handoff::{Request,authenticate,reply}};
use axum::{body::Bytes,extract::State,http::{HeaderMap,StatusCode},response::Response};
use ring::digest::{SHA256,digest};
use serde::{Deserialize,Serialize};
use serde_json::{Value,json};
use sqlx::PgPool;
use std::{env,sync::OnceLock};
use tokio::sync::Semaphore;

static ADMISSION_WORK: Semaphore = Semaphore::const_new(1);
static ADMISSION_VALIDATOR: OnceLock<Result<jsonschema::Validator,&'static str>> = OnceLock::new();

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Installation {
    organization: String,
    actor: String,
    operation: Option<String>,
    change: Option<InstallChange>,
}

#[derive(Deserialize,Serialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
struct InstallChange {
    candidate: String,
    architecture: String,
    generation: i64,
    request_id: String,
    grants: Vec<String>,
    frontend: bool,
    #[serde(default,skip_serializing_if="Option::is_none")]
    inputs: Option<Value>,
    /// Enabling a plugin that an update replaced: the inputs its new release declares, as KIND:NAME, approved here.
    #[serde(default,skip_serializing_if="Option::is_none")]
    approved_inputs: Option<Vec<String>>,
}

pub async fn install_package(State(db): State<PgPool>, headers: HeaderMap, bytes: Bytes) -> Response {
    let unavailable = || reply(StatusCode::SERVICE_UNAVAILABLE,json!({"code":"CATALOG_UNAVAILABLE"}));
    let invalid = || reply(StatusCode::BAD_REQUEST,json!({"code":"INVALID_REQUEST"}));
    let denied = || reply(StatusCode::FORBIDDEN,json!({"code":"ACCESS_DENIED"}));
    let Ok(blobs) = env::var("FP_REGISTRY_PACKAGE_BLOBS") else { return unavailable(); };
    if !std::path::Path::new(&blobs).is_absolute() { return unavailable(); }
    let Ok(command) = serde_json::from_slice::<Installation>(&bytes) else { return invalid(); };
    if id(&command.organization).is_err() || !uuid(&command.actor) { return invalid(); }
    let operation = command.operation.as_deref().unwrap_or("install");
    let release = match operation {
        "install" | "enable" => crate::catalog::ReleaseApproval::Install,
        "upgrade" => crate::catalog::ReleaseApproval::Upgrade,
        "rollback" => crate::catalog::ReleaseApproval::Rollback,
        _ => return invalid(),
    };
    if let Some(change) = &command.change {
        if change.candidate.strip_prefix("sha256:").is_none_or(|hash| hash.len()!=64
            || !hash.bytes().all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase()))
            || !matches!(change.architecture.as_str(),"amd64"|"arm64")
            || !uuid(&change.request_id) || !(0..9_007_199_254_740_991).contains(&change.generation)
            || change.grants.len()>512 || change.grants.iter().any(|grant| id(grant).is_err())
            || change.approved_inputs.as_ref().is_some_and(|inputs| operation!="enable" || inputs.len()>512
                || inputs.iter().any(|input| input.split_once(':').is_none_or(|(kind,name)|
                    !matches!(kind,"egress" | "secret") || name.is_empty() || name.len()>128)))
        { return invalid(); }
    }
    let hash = digest(&SHA256,&bytes).as_ref().iter().map(|byte| format!("{byte:02x}")).collect();
    let signed = Request {organization:command.organization.clone(),request:"catalog-install".into(),fence:hash};
    let signer = match authenticate(&db,&headers,&signed,"registry:catalog-admin").await {
        Ok(Some(signer)) => signer,
        Ok(None) => return denied(),
        Err(_) => return unavailable(),
    };
    let Ok(expiry) = i64::try_from(signer.expires) else { return denied(); };
    let target = env::var("FP_REGISTRY_NATIVE_INSTALL_TARGET").ok();
    if target.as_deref().is_some_and(|target| !matches!(target,"compose" | "kubernetes")) { return unavailable(); }
    let change = command.change.as_ref().map(|item| {
        let mut serialized = json!(item);
        if let Some(target) = target { serialized["target"] = json!(target); }
        if operation!="install" { serialized["operation"] = json!(operation); }
        serialized
    }).or_else(|| (operation!="install").then(|| json!({"operation":operation})));
    let state_sql = "SELECT registry_browser_install_state($1,$2::text::uuid,$3,$4,$5,to_timestamp($6::bigint),$7,$8)";
    let bind_state = |locking| sqlx::query_scalar::<_,Value>(state_sql)
        .bind(&command.organization).bind(&command.actor).bind(&signer.issuer).bind(&signer.key_id)
        .bind(&signer.public_key).bind(expiry).bind(&change).bind(locking);
    let result = |state: Value| match state["code"].as_str() {
        Some("ACCESS_DENIED") => denied(),
        Some(_) => reply(StatusCode::CONFLICT,state),
        None => reply(StatusCode::OK,state),
    };
    // One snapshot: the function reads the generation and the packages in separate statements. A withdrawal committed
    // between them would pair the new packages with the old generation, which every change based on it then fails.
    let Ok(mut snapshot) = db.begin_with("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY").await
        else { return unavailable(); };
    let Ok(mut initial) = bind_state(false).fetch_one(&mut *snapshot).await else { return unavailable(); };
    if let Some(packages) = initial.get_mut("packages").and_then(Value::as_array_mut) {
        let Ok(selections) = crate::catalog::provider_selections(&mut *snapshot,&command.organization).await else {
            return unavailable();
        };
        for package in packages {
            let unselected = json!(crate::catalog::reselection(&selections,package["pluginId"].as_str().unwrap_or_default(),
                package["candidate"].as_str().unwrap_or_default()));
            package["reselection"] = unselected;
        }
    }
    if snapshot.commit().await.is_err() { return unavailable(); }
    let Some(input) = command.change.as_ref() else { return result(initial); };
    if initial["accepted"]==true || initial["code"].is_string() { return result(initial); }
    let grants: std::collections::BTreeSet<_> = input.grants.iter().cloned().collect();
    if grants.len()!=input.grants.len() { return invalid(); }
    let approval = crate::catalog::Approval {grants,frontend:input.frontend,inputs:approved_inputs(&initial)};
    if let Err(code) = crate::catalog::check_grants(&initial["manifest"],&approval) {
        return result(json!({"code":code}));
    }
    let Ok(_permit) = ADMISSION_WORK.try_acquire() else { return unavailable(); };
    let (verified,_,workloads) = match crate::catalog::verify_stage(&initial["manifest"],
        initial["trust"].clone(),&blobs,&input.architecture) {
        Ok(value) => value,
        Err(code) => return result(json!({"code":code})),
    };
    if verified!=input.candidate || workloads!=initial["workloads"] { return result(json!({"code":"ARTIFACT_MISMATCH"})); }
    let Ok(mut tx) = db.begin().await else { return unavailable(); };
    let Ok(current) = bind_state(true).fetch_one(&mut *tx).await else { return unavailable(); };
    if current["accepted"]==true || current["code"].is_string() { return result(current); }
    if initial["trustGeneration"]!=current["trustGeneration"] { return result(json!({"code":"STALE_GENERATION"})); }
    let (Some(plugin),Some(trust_generation)) = (current["plugin"].as_str(),current["trustGeneration"].as_i64())
        else { return unavailable(); };
    let Ok(prior) = serde_json::from_value(current["priorRelease"].clone()) else { return unavailable(); };
    if let Err(code) = crate::catalog::verify_release_change(prior,&input.candidate,&input.architecture,
        &current["manifest"],release,operation=="rollback") {
        return result(json!({"code":code}));
    }
    let Ok(active) = serde_json::from_value(current["active"].clone()) else { return unavailable(); };
    let Ok(selections) = crate::catalog::provider_selections(&mut *tx,&command.organization).await else {
        return unavailable();
    };
    let plan = match crate::catalog::install_plan(&command.organization,&input.request_id,plugin,&input.candidate,
        &input.architecture,input.generation+1,trust_generation,current["manifest"].clone(),workloads,approval,
        current["trust"].clone(),active,&selections) {
            Ok(value) => value,
            Err(code) => return result(json!({"code":code})),
        };
    let saved: Result<Value,_> = sqlx::query_scalar(
        "SELECT registry_save_browser_install($1,$2::text::uuid,$3,$4,$5,to_timestamp($6::bigint),$7,$8)")
        .bind(&command.organization).bind(&command.actor).bind(signer.issuer).bind(signer.key_id)
        .bind(signer.public_key).bind(expiry).bind(change).bind(plan).fetch_one(&mut *tx).await;
    let Ok(saved) = saved else { return unavailable(); };
    if tx.commit().await.is_err() { return unavailable(); }
    result(saved)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Admission {
    organization: String,
    actor: String,
    manifest: String,
}

pub async fn admit_package(State(db): State<PgPool>, headers: HeaderMap, bytes: Bytes) -> Response {
    let rejected = |status,code| reply(status,json!({"code":code}));
    let unavailable = || rejected(StatusCode::SERVICE_UNAVAILABLE,"CATALOG_UNAVAILABLE");
    let denied = || rejected(StatusCode::FORBIDDEN,"ACCESS_DENIED");
    let (Ok(blobs),Ok(arch)) = (env::var("FP_REGISTRY_PACKAGE_BLOBS"),env::var("FP_REGISTRY_PACKAGE_ARCH")) else {
        return rejected(StatusCode::NOT_FOUND,"ADMISSION_UNAVAILABLE");
    };
    if !matches!(arch.as_str(),"amd64" | "arm64") || !std::path::Path::new(&blobs).is_absolute() {
        return unavailable();
    }
    let Ok(command) = serde_json::from_slice::<Admission>(&bytes) else {
        return rejected(StatusCode::BAD_REQUEST,"INVALID_REQUEST");
    };
    if id(&command.organization).is_err() || !uuid(&command.actor) {
        return rejected(StatusCode::BAD_REQUEST,"INVALID_REQUEST");
    }
    let hash = digest(&SHA256,&bytes).as_ref().iter().map(|byte| format!("{byte:02x}")).collect();
    let signed = Request {organization:command.organization.clone(),request:"catalog-admission".into(),fence:hash};
    let signer = match authenticate(&db,&headers,&signed,"registry:catalog-admin").await {
        Ok(Some(signer)) => signer,
        Ok(None) => return denied(),
        Err(_) => return unavailable(),
    };
    let Ok(expiry) = i64::try_from(signer.expires) else { return denied(); };
    let Ok(_permit) = ADMISSION_WORK.try_acquire() else { return unavailable(); };
    let (generation,trust) = match sqlx::query_as::<_,(i64,Value)>(
        "SELECT generation,trust FROM registry_admission_trust($1,$2,$3,$4,to_timestamp($5::bigint))")
        .bind(&command.organization).bind(&signer.issuer).bind(&signer.key_id).bind(&signer.public_key).bind(expiry)
        .fetch_optional(&db).await {
            Ok(Some(snapshot)) => snapshot,
            Ok(None) => return denied(),
            Err(_) => return unavailable(),
        };
    let validator = match ADMISSION_VALIDATOR.get_or_init(crate::validator) {
        Ok(validator) => validator,
        Err(_) => return unavailable(),
    };
    let manifest = match crate::strict_json::parse(command.manifest.as_bytes())
        .and_then(|manifest| crate::validate_manifest(validator,manifest)) {
            Ok(manifest) => manifest,
            Err(code) => return rejected(StatusCode::BAD_REQUEST,code),
        };
    let checked = match crate::signature::verify(manifest.clone(),trust.clone()) {
        Ok(digest) => crate::catalog::check_new(&db,&manifest,&digest).await,
        Err(code) => Err(code),
    };
    match checked {
        Ok(()) => (),
        Err("CATALOG_UNAVAILABLE") => return unavailable(),
        Err(code) => return rejected(StatusCode::CONFLICT,code),
    }
    let (candidate,version,workloads) = match crate::catalog::verify_stage(&manifest,trust,&blobs,&arch) {
        Ok(verified) => verified,
        Err(code) => return rejected(StatusCode::CONFLICT,code),
    };
    let Some(plugin) = manifest["id"].as_str() else { return rejected(StatusCode::BAD_REQUEST,"INVALID_MANIFEST"); };
    let outcome: Result<String,_> = sqlx::query_scalar(
        "SELECT registry_stage_browser_package($1,$2::text::uuid,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)")
        .bind(command.organization).bind(command.actor).bind(signer.issuer).bind(signer.key_id)
        .bind(signer.public_key).bind(generation).bind(&candidate).bind(&arch).bind(plugin)
        .bind(&version).bind(&manifest).bind(workloads).fetch_one(&db).await;
    match outcome {
        Ok(value) if value=="STAGED" => reply(StatusCode::OK,json!({"candidate":candidate,
            "pluginId":plugin,"name":manifest["name"],"version":manifest["version"],
            "publisher":manifest["publisher"],"architecture":arch})),
        Ok(value) if value=="ACCESS_DENIED" => denied(),
        Ok(value) if matches!(value.as_str(),"VERSION_CONFLICT" | "STALE_GENERATION") =>
            reply(StatusCode::CONFLICT,json!({"code":value})),
        _ => unavailable(),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
struct Command {
    organization: String,
    actor: String,
    disable: Option<Change>,
    uninstall: Option<Uninstall>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
struct Change {
    plugin: String,
    request_id: String,
    generation: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
struct Uninstall {
    target: String,
    change: Option<Change>,
}

pub(crate) fn uuid(value: &str) -> bool {
    value.len()==36 && value.bytes().enumerate().all(|(index,byte)|
        if matches!(index,8|13|18|23) {byte==b'-'} else {byte.is_ascii_hexdigit()})
}

/// The inputs a command's state says it is approved with (migration 0035): the command's own, or for a re-enable,
/// upgrade or rollback without them, those of the plugin's last activated installation. Issue #115.
fn approved_inputs(state: &Value) -> Option<Value> {
    Some(state["inputs"].clone()).filter(|inputs| !inputs.is_null())
}

pub async fn administration(State(db): State<PgPool>, headers: HeaderMap, bytes: Bytes) -> Response {
    let invalid = || reply(StatusCode::BAD_REQUEST,json!({"code":"INVALID_REQUEST"}));
    let denied = || reply(StatusCode::FORBIDDEN,json!({"code":"ACCESS_DENIED"}));
    let unavailable = || reply(StatusCode::SERVICE_UNAVAILABLE,json!({"code":"CATALOG_UNAVAILABLE"}));
    let Ok(command) = serde_json::from_slice::<Command>(&bytes) else { return invalid(); };
    if id(&command.organization).is_err() || !uuid(&command.actor) { return invalid(); }
    let hash = digest(&SHA256,&bytes).as_ref().iter().map(|byte| format!("{byte:02x}")).collect();
    let signed = Request {organization:command.organization.clone(),request:"catalog-admin".into(),fence:hash};
    let signer = match authenticate(&db,&headers,&signed,"registry:catalog-admin").await {
        Ok(Some(signer)) => signer,
        Ok(None) => return denied(),
        Err(_) => return unavailable(),
    };
    let Ok(expiry) = i64::try_from(signer.expires) else { return denied(); };
    if let Some(uninstall) = command.uninstall {
        if command.disable.is_some() || !matches!(uninstall.target.as_str(),"compose" | "kubernetes") {
            return invalid();
        }
        if uninstall.change.as_ref().is_some_and(|change| id(&change.plugin).is_err() || !uuid(&change.request_id)
            || !(1..=9_007_199_254_740_991).contains(&change.generation)) { return invalid(); }
        let change = uninstall.change.as_ref();
        let result: Result<Value,_> = sqlx::query_scalar("SELECT registry_browser_uninstall(
            $1,$2::text::uuid,$3,$4,$5,$6,to_timestamp($7::bigint),$8,$9::text::uuid,$10)")
            .bind(&command.organization).bind(&command.actor).bind(uninstall.target)
            .bind(signer.issuer).bind(signer.key_id).bind(signer.public_key).bind(expiry)
            .bind(change.map(|item| item.plugin.as_str())).bind(change.map(|item| item.request_id.as_str()))
            .bind(change.map(|item| item.generation)).fetch_one(&db).await;
        return match result {
            Ok(value) if value["code"]=="ACCESS_DENIED" => denied(),
            Ok(value) if value["code"].is_string() => reply(StatusCode::CONFLICT,value),
            Ok(value) => reply(StatusCode::OK,value),
            Err(_) => unavailable(),
        };
    }
    if let Some(change) = command.disable {
        if id(&change.plugin).is_err() || !uuid(&change.request_id) ||
            !(1..=9_007_199_254_740_991).contains(&change.generation) { return invalid(); }
        let result = sqlx::query_as::<_,(String,Option<i64>)>(
            "SELECT outcome,result_generation FROM registry_disable_browser_plugin(
                $1,$2,$3,$4::text::uuid,$5::text::uuid,$6,$7,$8,to_timestamp($9::bigint))")
            .bind(&command.organization).bind(change.plugin).bind(change.generation).bind(command.actor)
            .bind(change.request_id).bind(signer.issuer).bind(signer.key_id).bind(signer.public_key).bind(expiry)
            .fetch_one(&db).await;
        return match result {
            Ok((status,Some(generation))) if status=="SAVED" => reply(StatusCode::OK,json!({"generation":generation})),
            Ok((status,_)) if status=="ACCESS_DENIED" => denied(),
            Ok((status,_)) => reply(StatusCode::CONFLICT,json!({"code":status})),
            Err(_) => unavailable(),
        };
    }
    let catalog = sqlx::query_as::<_,(i64, Value)>(
        "SELECT generation,plugins FROM registry_browser_approved_plugins($1,$2,$3,$4,to_timestamp($5::bigint))")
        .bind(command.organization).bind(signer.issuer).bind(signer.key_id).bind(signer.public_key).bind(expiry)
        .fetch_optional(&db).await;
    match catalog {
        Ok(Some((generation,plugins))) => reply(StatusCode::OK,json!({"generation":generation,"plugins":plugins})),
        Ok(None) => denied(),
        Err(_) => unavailable(),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reader {
    organization: String,
    actor: String,
    /// The plugin whose confirmed release is asked for, instead of all installed plugins.
    #[serde(default)]
    release: Option<String>,
}

/// The installed plugins of the organization, also disabled ones, with the permissions that they define and the routes
/// that each opens. The Gateway asks after Authorization allowed the administrator to manage or review access.
pub async fn permissions(State(db): State<PgPool>, headers: HeaderMap, bytes: Bytes) -> Response {
    let denied = || reply(StatusCode::FORBIDDEN,json!({"code":"ACCESS_DENIED"}));
    let unavailable = || reply(StatusCode::SERVICE_UNAVAILABLE,json!({"code":"CATALOG_UNAVAILABLE"}));
    let command = match serde_json::from_slice::<Reader>(&bytes) {
        Ok(command) if id(&command.organization).is_ok() && uuid(&command.actor)
            && command.release.as_deref().is_none_or(|plugin| id(plugin).is_ok()) => command,
        _ => return reply(StatusCode::BAD_REQUEST,json!({"code":"INVALID_REQUEST"})),
    };
    let hash = digest(&SHA256,&bytes).as_ref().iter().map(|byte| format!("{byte:02x}")).collect();
    let signed = Request {organization:command.organization.clone(),request:"permission-catalog".into(),fence:hash};
    let signer = match authenticate(&db,&headers,&signed,"registry:catalog-admin").await {
        Ok(Some(signer)) => signer,
        Ok(None) => return denied(),
        Err(_) => return unavailable(),
    };
    let Ok(expiry) = i64::try_from(signer.expires) else { return denied(); };
    if let Some(plugin) = command.release {
        let release: Result<Option<Value>,_> = sqlx::query_scalar(
            "SELECT registry_permission_release($1,$2,$3,$4,$5,to_timestamp($6::bigint))")
            .bind(command.organization).bind(plugin).bind(signer.issuer).bind(signer.key_id).bind(signer.public_key).bind(expiry)
            .fetch_one(&db).await;
        return match release {
            Ok(Some(release)) if release.get("defined").is_some() => reply(StatusCode::OK,release),
            Ok(Some(_)) => reply(StatusCode::NOT_FOUND,json!({"code":"NO_RELEASE"})),
            Ok(None) => denied(),
            Err(_) => unavailable(),
        };
    }
    let plugins: Result<Option<Value>,_> = sqlx::query_scalar(
        "SELECT registry_permission_catalog($1,$2,$3,$4,to_timestamp($5::bigint))")
        .bind(command.organization).bind(signer.issuer).bind(signer.key_id).bind(signer.public_key).bind(expiry)
        .fetch_one(&db).await;
    match plugins {
        Ok(Some(plugins)) => reply(StatusCode::OK,json!({"plugins":plugins})),
        Ok(None) => denied(),
        Err(_) => unavailable(),
    }
}

#[cfg(test)]
mod tests {
    use super::approved_inputs;
    use serde_json::json;

    #[test]
    fn a_release_change_is_approved_with_the_inputs_its_state_carries() {
        let inputs = json!({"egress": {"calendar-subscriptions": "calendar-subscriptions"}, "secrets": {}});
        assert_eq!(approved_inputs(&json!({"plugin": "org.fuzzypeanut.calendar", "inputs": inputs.clone()})), Some(inputs));
        assert_eq!(approved_inputs(&json!({"plugin": "org.example.notes", "inputs": null})), None);
        assert_eq!(approved_inputs(&json!({"plugin": "org.example.notes"})), None, "a Registry before migration 0035");
    }
}
