mod appearance;
mod access_holds;
mod admin;
mod carry_over;
mod connections;
mod group_membership;
mod lifecycle;
mod policy;
mod pool;
mod settings;
mod application_access;
mod service_calls;
mod service_grants;
mod service_records;
mod sharing;
mod trust;
mod workload_keys;

use anyhow::{Context, Result, bail, ensure};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, State, rejection::JsonRejection},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use axum_server::tls_rustls::RustlsConfig;
use chrono::Utc;
use policy::{Check, Policy, Scope};
use serde_json::{Value, json};
use sqlx::{PgPool, postgres::{PgConnectOptions, PgPoolOptions, PgSslMode}, types::Json as DbJson};
use std::{env, fs, io::{Read, Write}, net::SocketAddr, path::Path, str::FromStr, sync::Arc, time::Duration};
use trust::Trust;
use uuid::Uuid;

struct App {
    db: PgPool,
    trust: Trust,
    ceiling: Scope,
    settings_admin_organization: Option<String>,
    settings_gateway_issuer: Option<String>,
    delegation_issuer: Option<String>,
    group_check_policy: Option<std::path::PathBuf>,
    capacity: tokio::sync::Semaphore,
    application_access: tokio::sync::Semaphore,
    application_access_workloads: application_access::Workloads,
    service_gateway: tokio::sync::Semaphore,
    service_questions: tokio::sync::Semaphore,
    service_workloads: application_access::Workloads,
    sharing_broker: Option<sharing::Broker>,
    data_mark: Option<String>,
    unchecked_holds: access_holds::Unchecked,
    hold_work: tokio::sync::Semaphore,
}

fn identifier(value: &str) -> bool {
    !value.is_empty() && value.len() <= 128
        && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._:-".contains(&byte))
}

fn response(status: StatusCode, payload: Value) -> Response {
    (status, [(header::CACHE_CONTROL, "no-store")], Json(payload)).into_response()
}

fn failure(status: StatusCode, code: &str) -> Response {
    response(status, json!({"code":code,"message":"Authorization request rejected","requestId":Uuid::new_v4()}))
}

fn unavailable() -> Response {
    failure(StatusCode::SERVICE_UNAVAILABLE, "POLICY_UNAVAILABLE")
}

async fn check(State(app): State<Arc<App>>, headers: HeaderMap,
    supplied: Result<Json<Check>, JsonRejection>) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let claims = match app.trust.verify(&app.db, &headers, "authorization:check").await {
        Ok(Some(claims)) => claims,
        Ok(None) => return failure(StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED"),
        Err(_) => return unavailable(),
    };
    let Ok(actor) = Uuid::parse_str(&claims.sub) else {
        return failure(StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED");
    };
    let Ok(Json(check)) = supplied else { return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST") };
    if !check.valid() {
        return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST");
    }
    if claims.organization_id != check.organization_id || claims.action != check.action
        || claims.resource_owner != check.resource.owner || claims.resource_type != check.resource.r#type
        || claims.resource_id != check.resource.id || claims.capability_version != check.resource.capability_version {
        return failure(StatusCode::FORBIDDEN, "ACCESS_DENIED");
    }
    let snapshot = sqlx::query_as::<_, (i64, DbJson<Policy>)>("SELECT revision,snapshot
        FROM organization_policy WHERE organization_id=$1")
        .bind(&check.organization_id).fetch_optional(&app.db).await;
    let (revision, allowed) = match snapshot {
        Ok(Some((revision, DbJson(policy)))) if policy.valid(&check.organization_id) =>
            (revision, policy.permits(actor, &check, &app.ceiling)),
        Ok(None) => (1, false),
        _ => return unavailable(),
    };
    if Utc::now().timestamp() >= claims.exp {
        return failure(StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED");
    }
    response(StatusCode::OK, json!({"decision":if allowed {"allow"} else {"deny"},
        "policyRevision":revision,"validUntil":Utc::now()}))
}

async fn organizations(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let claims = match app.trust.verify(&app.db, &headers, "authorization:list-organizations").await {
        Ok(Some(claims)) => claims,
        Ok(None) => return failure(StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED"),
        Err(_) => return unavailable(),
    };
    let Ok(actor) = Uuid::parse_str(&claims.sub) else {
        return failure(StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED");
    };
    // The settings layout depends on the installation, even for administrators who
    // belong to just one organization. Read both facts in the same snapshot.
    let result = sqlx::query_as::<_, (String, Option<String>, bool)>(
        "SELECT organization_id,display_name,EXISTS (SELECT FROM organization_policy OFFSET 1)
           FROM organization_policy WHERE snapshot->'members' ? $1
           AND NOT pg_is_in_recovery() ORDER BY organization_id LIMIT 101")
        .bind(actor.to_string()).fetch_all(&app.db).await;
    match result {
        Ok(organizations) if organizations.len() <= 100 && claims.exp > Utc::now().timestamp() => {
            let mut result = json!({
                "organizations":organizations.iter().map(|(id,_,_)| id).collect::<Vec<_>>(),
                "organizationLabels":organizations.iter().filter_map(|(id,label,_)| label.as_ref().map(|label|(id,label)))
                    .collect::<std::collections::BTreeMap<_,_>>()
            });
            if let Some((_,_,multiple)) = organizations.first() {
                result["multipleOrganizations"] = json!(multiple);
            }
            response(StatusCode::OK, result)
        },
        _ => unavailable(),
    }
}

async fn ready(State(app): State<Arc<App>>) -> Response {
    match sqlx::query("SELECT revision FROM organization_policy LIMIT 1").execute(&app.db).await {
        Ok(_) => response(StatusCode::OK, json!({"status":"ready"})),
        Err(_) => unavailable(),
    }
}

async fn install(db: &PgPool, args: &[&str]) -> Result<()> {
    let (preview, args) = match args {
        ["--preview", rest @ ..] => (true, rest),
        args => (false, args),
    };
    let (actor, org, expected, path, display_name) = match args {
        [actor, org, expected, path] => (*actor, *org, *expected, *path, None),
        [actor, org, expected, path, name] => (*actor, *org, *expected, *path, Some(*name)),
        _ => bail!("usage: install-policy [--preview] ACTOR ORG EXPECTED_REVISION FILE [DISPLAY_NAME]"),
    };
    ensure!(identifier(actor) && policy::bounded(org, 128), "invalid operator or organization");
    // The same rule as an administrator's profile change.
    ensure!(display_name.is_none_or(|name| policy::bounded(name, 120) && name.trim() == name), "invalid display name");
    let mut raw = Vec::new();
    fs::File::open(path)?.take(2_000_001).read_to_end(&mut raw)?;
    ensure!(raw.len() <= 2_000_000, "policy too large");
    let mut policy: Policy = serde_json::from_slice(&raw).map_err(|_| anyhow::anyhow!("invalid policy format"))?;
    ensure!(policy.valid(org), "invalid organization policy");
    let expected: i64 = expected.parse()?;
    ensure!(!preview || expected == 0, "preview requires a new organization");
    let mut tx = db.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(org).execute(&mut *tx).await?;
    let current: Option<i64> = sqlx::query_scalar("SELECT revision FROM organization_policy WHERE organization_id=$1 FOR UPDATE")
        .bind(org).fetch_optional(&mut *tx).await?;
    ensure!(current.unwrap_or(0) == expected, "policy revision conflict");
    if current.is_none() {
        // Keep the reported defaults current through creation. Never copy them into the new policy.
        let (revision, appearance) = sqlx::query_as::<_, (i64, Option<Value>)>(
            "SELECT revision,appearance FROM server_appearance WHERE singleton FOR SHARE")
            .fetch_one(&mut *tx).await?;
        ensure!(appearance.as_ref().is_none_or(|v| admin::valid_appearance(v) && !v["branding"].is_null()),
            "invalid server appearance");
        let administrators = policy.grant_settings_defaults(org);
        ensure!(policy.valid(org), "invalid organization policy");
        writeln!(std::io::stdout().lock(), "{}", json!({
            "inheritedServerSettings":{"appearance":appearance}, "serverAppearanceRevision":revision,
            "settingsAdministrators":administrators
        }))?;
    }
    if preview {
        ensure!(current.is_none(), "preview requires a new organization");
        tx.rollback().await?;
        return Ok(());
    }
    let revision = expected + 1;
    sqlx::query("INSERT INTO organization_policy (organization_id,revision,snapshot) VALUES ($1,$2,$3)
        ON CONFLICT (organization_id) DO UPDATE SET revision=excluded.revision,snapshot=excluded.snapshot")
        .bind(org).bind(revision).bind(DbJson(policy)).execute(&mut *tx).await?;
    if let Some(name) = display_name {
        sqlx::query("UPDATE organization_policy SET display_name=$2 WHERE organization_id=$1")
            .bind(org).bind(name).execute(&mut *tx).await?;
    }
    sqlx::query("INSERT INTO policy_operator_journal (organization_id,revision,actor) VALUES ($1,$2,$3)")
        .bind(org).bind(revision).bind(actor).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(())
}

#[tokio::main]
async fn main() -> Result<()> {
    rustls::crypto::ring::default_provider().install_default()
        .map_err(|_| anyhow::anyhow!("TLS provider already initialized"))?;
    let file = env::var("FP_DATABASE_URL_FILE").context("FP_DATABASE_URL_FILE required")?;
    let url = fs::read_to_string(file).context("cannot read database configuration")?;
    let options = PgConnectOptions::from_str(url.trim()).map_err(|_| anyhow::anyhow!("invalid database configuration"))?
        .ssl_mode(PgSslMode::VerifyFull)
        .options([("statement_timeout", "2000"), ("lock_timeout", "1500")]);
    let db = PgPoolOptions::new().max_connections(8).acquire_timeout(Duration::from_secs(2))
        .after_release(|connection, _| Box::pin(pool::tidy(connection)))
        .connect_with(options).await.map_err(|_| anyhow::anyhow!("database connection failed"))?;
    let args: Vec<String> = env::args().skip(1).collect();
    match args.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        ["migrate"] => sqlx::migrate!().run(&db).await?,
        ["workload-key", action, actor, issuer, key] =>
            trust::manage(&db, action, actor, issuer, Path::new(key)).await?,
        ["install-policy", args @ ..] => install(&db, args).await?,
        ["carry-permissions", actor, org, plugin, release, replacements] =>
            carry_over::run(&db, actor, org, plugin, release, replacements).await?,
        [] | ["serve"] => {
            let trust_file = env::var("FP_WORKLOAD_TRUST_FILE").context("FP_WORKLOAD_TRUST_FILE required")?;
            let trust = Trust::load(Path::new(&trust_file))?;
            let ceiling: Scope = serde_json::from_slice(&fs::read(env::var("FP_INSTALLATION_CEILING_FILE")?)?)?;
            ensure!(ceiling.valid_ceiling(), "invalid installation policy");
            let delegation_issuer = env::var("FP_DELEGATION_ISSUER").ok();
            ensure!(delegation_issuer.as_deref().is_none_or(|id| identifier(id) && !trust::workload_issuer(id)),
                "invalid Identity delegation issuer");
            let settings_gateway_issuer = env::var("FP_SETTINGS_GATEWAY_ISSUER").ok();
            ensure!(settings_gateway_issuer.as_deref().is_none_or(|id| identifier(id)
                && !trust::workload_issuer(id) && Some(id) != delegation_issuer.as_deref()),
                "invalid settings Gateway issuer");
            let settings_admin_organization = env::var("FP_SETTINGS_ADMIN_ORGANIZATION").ok();
            ensure!(settings_admin_organization.as_deref().is_none_or(identifier), "invalid settings organization");
            let data_mark = env::var("FP_DATA_MARK").ok().filter(|mark| !mark.is_empty());
            ensure!(data_mark.as_deref().is_none_or(application_access::valid_mark), "FP_DATA_MARK must be 64 lowercase hexadecimal digits");
            let tls = RustlsConfig::from_pem_file("/run/fp/tls.crt", "/run/fp/tls.key").await?;
            let records = db.clone();
            let state = Arc::new(App { db, trust, ceiling, delegation_issuer, settings_admin_organization, settings_gateway_issuer, group_check_policy: env::var_os("FP_GROUP_CHECK_POLICY_FILE").map(Into::into), capacity: tokio::sync::Semaphore::new(64), application_access: tokio::sync::Semaphore::new(application_access::QUESTIONS), application_access_workloads: Default::default(), service_gateway: tokio::sync::Semaphore::new(service_calls::GATEWAY), service_questions: tokio::sync::Semaphore::new(service_calls::QUESTIONS), service_workloads: Default::default(), sharing_broker: sharing::Broker::configured()?, data_mark, unchecked_holds: Default::default(), hold_work: tokio::sync::Semaphore::new(1) });
            tokio::spawn(access_holds::watch(state.clone()));
            let app = Router::new()
                .route("/health/live", get(|| async { response(StatusCode::OK, json!({"status":"live"})) }))
                .route("/health/ready", get(ready))
                .route("/api/v1/authorization/check", post(check))
                .route("/api/v1/authorization/settings/check", post(settings::check))
                .route("/api/v1/authorization/settings/diagnosis/group-access", post(settings::group_access))
                .route("/api/v1/authorization/sharing-directory", post(sharing::discover))
                .route("/api/v1/authorization/application-access/check", post(application_access::check))
                .route("/api/v1/authorization/access-holds", post(access_holds::open))
                .route("/api/v1/authorization/access-holds/check", post(access_holds::check))
                .route("/api/v1/authorization/data-mark", post(application_access::data_mark))
                .route("/api/v1/authorization/group-membership/check", post(group_membership::check))
                .route("/internal/v1/authorization/groups", get(admin::groups).post(admin::create).put(admin::set_membership).delete(admin::remove))
                .route("/internal/v1/authorization/group-permissions", get(admin::group_rules))
                .route("/internal/v1/authorization/application-access", get(admin::application_access).put(admin::change_access))
                .route("/internal/v1/authorization/application-actions", get(admin::application_actions).put(admin::admit_actions)
                    // Up to 64 replacements, each with two permissions and a route.
                    .layer(DefaultBodyLimit::max(32 * 1024)))
                .route("/internal/v1/authorization/appearance", get(appearance::current))
                .route("/internal/v1/authorization/server-sign-in-access", post(admin::server_sign_in_access)
                    .layer(axum::extract::DefaultBodyLimit::max(24*1024)))
                .route("/internal/v1/authorization/server-appearance", get(admin::server_appearance).put(admin::set_server_appearance))
                .route("/internal/v1/authorization/organization-appearance", get(admin::appearance).put(admin::set_appearance))
                .route("/internal/v1/authorization/organization-profile", get(admin::profile).put(admin::set_profile))
                .route("/internal/v1/authorization/organization-members/addition", get(admin::member_addition).post(admin::add_member))
                .route("/internal/v1/authorization/organization-members", get(admin::members).delete(admin::remove_member))
                .route("/internal/v1/authorization/invited-members", post(admin::admit_invited_member))
                .route("/internal/v1/authorization/organizations", get(organizations))
                .route("/internal/v1/workload-keys", post(workload_keys::change))
                .route("/api/v1/authorization/service-calls/verify", post(service_calls::verify))
                .route("/internal/v1/authorization/service-calls/admit", post(service_calls::admit))
                .route("/internal/v1/authorization/service-calls/issue", post(service_calls::issue))
                .route("/internal/v1/authorization/service-calls/check", post(service_calls::check))
                .route("/internal/v1/authorization/service-calls/finish", post(service_calls::finish))
                .route("/internal/v1/authorization/service-calls/grants", post(service_calls::states))
                .route("/internal/v1/authorization/service-grants", get(service_grants::list).post(service_grants::request))
                .route("/internal/v1/authorization/service-grants/confirm", post(service_grants::confirm))
                .route("/internal/v1/authorization/service-grants/withdraw", post(service_grants::withdraw))
                .route("/internal/v1/authorization/permission-events", post(lifecycle::report)
                    .layer(DefaultBodyLimit::max(320 * 1024)))
                .layer(DefaultBodyLimit::max(8192))
                .with_state(state);
            // The service answers without Audit. What it has to tell waits in the database.
            match service_records::Delivery::from_env()? {
                Some(delivery) => { tokio::spawn(delivery.run(records.clone())); }
                None => eprintln!("Audit delivery is not configured; records about grants stay in the database."),
            }
            tokio::spawn(service_records::prune(records));
            let addr: SocketAddr = env::var("FP_AUTHORIZATION_LISTEN").unwrap_or_else(|_| "0.0.0.0:8443".into()).parse()?;
            connections::bind(addr, tls).serve(app.into_make_service()).await?;
        }
        _ => bail!("usage: fp-authorization [serve|migrate|workload-key ADMIT_OR_WITHDRAW ACTOR ISSUER PUBLIC_KEY|install-policy [--preview] ACTOR ORG EXPECTED_REVISION FILE [DISPLAY_NAME]|carry-permissions ACTOR ORG PLUGIN RELEASE REPLACEMENTS]"),
    }
    Ok(())
}
