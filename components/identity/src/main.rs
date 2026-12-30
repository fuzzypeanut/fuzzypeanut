mod audit;
mod connections;
mod membership;
mod appearance;
mod devices;
mod on_behalf;
mod operator;
mod pool;
mod trust;
mod accounts;
mod federation;
mod sharing;
mod workload_keys;
mod capacity;
mod proofs;

use anyhow::{Context, Result, bail};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, OriginalUri, State, rejection::JsonRejection},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use axum_server::tls_rustls::RustlsConfig;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::{DateTime, Utc};
use jsonwebtoken::{Algorithm, EncodingKey, Header, encode};
use ring::rand::{SecureRandom, SystemRandom};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, postgres::{PgConnectOptions, PgPoolOptions, PgSslMode}};
use std::{env, fs, net::SocketAddr, path::Path, str::FromStr, sync::Arc, time::Duration};
use trust::{Claims, Trust};
use uuid::Uuid;

struct App {
    db: PgPool,
    trust: Trust,
    capacity: capacity::Capacity,
    delegation: Option<(String, EncodingKey, Option<String>)>,
    delegation_verifier: Option<jsonwebtoken::DecodingKey>,
    enrollment_provider: Option<String>,
    membership_delivery: bool,
}

pub fn identifier(value: &str) -> bool {
    !value.is_empty() && value.len() <= 128
        && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._:-".contains(&byte))
}

pub fn bounded(value: &str, max: usize) -> bool {
    !value.is_empty() && value.len() <= max && !value.chars().any(char::is_control)
}

fn response(status: StatusCode, payload: Value) -> Response {
    (status, [(header::CACHE_CONTROL, "no-store")], Json(payload)).into_response()
}

fn failure(status: StatusCode, code: &str) -> Response {
    response(status, json!({"code":code,"message":"Identity request rejected","requestId":Uuid::new_v4()}))
}

fn unavailable() -> Response {
    failure(StatusCode::SERVICE_UNAVAILABLE, "IDENTITY_UNAVAILABLE")
}

/// Too many checks at once. `Retry-After` tells the Gateway not to ask again right away, as it does without an answer.
fn busy() -> Response {
    let mut refused = unavailable();
    refused.headers_mut().insert(header::RETRY_AFTER, axum::http::HeaderValue::from_static("1"));
    refused
}

fn unauthorized() -> Response {
    failure(StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED")
}

fn invalid() -> Response {
    failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST")
}

enum Establishment {
    Created { actor: Uuid, handle: String, expires: DateTime<Utc> },
    Replay,
    Denied,
    Expired,
}

async fn establish_session(db: &PgPool, claims: Claims) -> Result<Establishment> {
    let (Some(provider), Some(issuer)) = (&claims.provider_id, &claims.upstream_issuer) else {
        return Ok(Establishment::Denied);
    };
    if !identifier(provider) || !bounded(issuer, 512) {
        return Ok(Establishment::Denied);
    }
    let expiry = DateTime::from_timestamp(claims.exp, 0).context("invalid proof expiry")?;
    let mut tx = db.begin().await?;
    // The database's clock decides too: a replica whose clock is behind must not accept a proof whose row is gone.
    let inserted = sqlx::query("INSERT INTO consumed_proof (workload,jti,expires_at)
        SELECT $1,$2,$3 WHERE clock_timestamp() < $3 ON CONFLICT DO NOTHING")
        .bind(&claims.iss).bind(&claims.jti).bind(expiry).execute(&mut *tx).await?;
    if Utc::now() >= expiry {
        return Ok(Establishment::Expired);
    }
    if inserted.rows_affected() == 0 {
        return Ok(Establishment::Replay);
    }
    let binding = sqlx::query_as::<_, (Uuid, i64, i64)>("
        SELECT u.id,p.revision,u.session_generation FROM identity_binding b
        JOIN canonical_user u ON u.id=b.user_id JOIN sign_in_provider p ON p.id=b.provider_id
        WHERE b.issuer=$1 AND b.subject=$2 AND p.id=$3 AND p.asserting_workload=$4
          AND b.enabled AND u.enabled")
        .bind(issuer).bind(&claims.sub).bind(provider).bind(&claims.iss)
        .fetch_optional(&mut *tx).await?;
    let Some((actor, revision, account_generation)) = binding else {
        tx.commit().await?;
        return Ok(Establishment::Denied);
    };
    if Utc::now() >= expiry {
        return Ok(Establishment::Expired);
    }
    let mut secret = [0_u8; 32];
    SystemRandom::new().fill(&mut secret).map_err(|_| anyhow::anyhow!("randomness unavailable"))?;
    let handle = URL_SAFE_NO_PAD.encode(secret);
    let session_digest: [u8;32] = Sha256::digest(handle.as_bytes()).into();
    let expires = Utc::now() + chrono::Duration::hours(8);
    sqlx::query("INSERT INTO platform_session
        (digest,user_id,provider_id,issuer,subject,provider_revision,account_generation,expires_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)")
        .bind(session_digest.as_slice()).bind(actor).bind(provider).bind(issuer).bind(claims.sub)
        .bind(revision).bind(account_generation).bind(expires).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(Establishment::Created { actor, handle, expires })
}

async fn establish(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let claims = match app.trust.verify(&app.db, &headers, "identity:establish").await {
        Ok(Some(claims)) => claims,
        Ok(None) => return unauthorized(),
        Err(_) => return unavailable(),
    };
    match establish_session(&app.db, claims).await {
        Ok(Establishment::Created { actor, handle, expires }) => response(StatusCode::CREATED,
            json!({"actorId":actor,"handle":handle,"expiresAt":expires})),
        Ok(Establishment::Denied) => failure(StatusCode::FORBIDDEN, "ACCESS_DENIED"),
        Ok(Establishment::Replay) => failure(StatusCode::CONFLICT, "ASSERTION_REPLAY"),
        Ok(Establishment::Expired) => unauthorized(),
        Err(_) => unavailable(),
    }
}

async fn change_federated_binding(State(app): State<Arc<App>>, OriginalUri(uri): OriginalUri, headers: HeaderMap) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable(); };
    let (statement,scope) = match uri.path() {
        "/internal/v1/identity/bindings/unlink-federated" => ("SELECT unlink_federated_identity(decode($1,'hex'),$2,$3,$4,$5,$6,$7)::text",
            "identity:unlink-federated-account"),
        "/internal/v1/identity/bindings/migrate-federated" => ("SELECT migrate_federated_identity(decode($1,'hex'),$2,$3,$4,$5,$6,$7)",
            "identity:migrate-federated-account"),
        _ => ("SELECT link_federated_identity(decode($1,'hex'),$2,$3,$4,$5,$6,$7)::text","identity:link-federated-account"),
    };
    let claims = match app.trust.verify(&app.db,&headers,scope).await {
        Ok(Some(claims)) if claims.exp - claims.iat <= 5 => claims,
        Ok(_) => return unauthorized(),
        Err(_) => return unavailable(),
    };
    let (Some(provider),Some(issuer),Some(hash),Some(expiry)) =
        (claims.provider_id,claims.upstream_issuer,claims.link_session_digest,DateTime::from_timestamp(claims.exp,0))
        else { return invalid(); };
    if !identifier(&provider) || !bounded(&issuer,512) || hash.len()!=64
        || !hash.bytes().all(|byte| byte.is_ascii_hexdigit()) { return invalid(); }
    // Link and unlink report true or false; migration distinguishes a claimed destination from a denial.
    let changed: Result<String,_> = sqlx::query_scalar(statement)
        .bind(hash).bind(provider).bind(issuer).bind(claims.sub).bind(claims.iss).bind(claims.jti).bind(expiry)
        .fetch_one(&app.db).await;
    match changed.as_deref() {
        Ok("true" | "migrated") => StatusCode::NO_CONTENT.into_response(),
        Ok("false" | "conflict") => failure(StatusCode::CONFLICT,"BINDING_UNAVAILABLE"),
        Ok(_) => failure(StatusCode::FORBIDDEN,"ACCESS_DENIED"),
        Err(_) => unavailable(),
    }
}

/// Enabled provider IDs for the Gateway's sign-in page. Requires the Gateway's session inspection scope.
async fn enabled_providers(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable(); };
    match app.trust.verify(&app.db,&headers,"identity:inspect").await {
        Ok(Some(_)) => {}
        Ok(None) => return unauthorized(),
        Err(_) => return unavailable(),
    }
    let enabled: Result<Vec<String>,_> = sqlx::query_scalar(
        "SELECT coalesce(array_agg(id::text ORDER BY id),'{}') FROM sign_in_provider").fetch_one(&app.db).await;
    match enabled {
        Ok(providers) => response(StatusCode::OK,json!({"providers":providers})),
        Err(_) => unavailable(),
    }
}

async fn record_provider_test(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable(); };
    let claims = match app.trust.verify(&app.db,&headers,"identity:record-provider-test").await {
        Ok(Some(claims)) if claims.exp - claims.iat <= 5 => claims,
        Ok(_) => return unauthorized(),
        Err(_) => return unavailable(),
    };
    let (Some(provider),Some(issuer),Some(hash),Some(expiry)) =
        (claims.provider_id,claims.upstream_issuer,claims.link_session_digest,DateTime::from_timestamp(claims.exp,0))
        else { return invalid(); };
    let Ok(profile) = Uuid::parse_str(&claims.sub) else { return invalid(); };
    if !identifier(&provider) || !bounded(&issuer,512) || hash.len()!=64
        || !hash.bytes().all(|byte| byte.is_ascii_hexdigit()) { return invalid(); }
    let recorded: Result<bool,_> = sqlx::query_scalar("SELECT record_oidc_provider_test(decode($1,'hex'),$2,$3,$4,$5,$6,$7)")
        .bind(hash).bind(provider).bind(issuer).bind(claims.iss).bind(profile).bind(claims.jti).bind(expiry)
        .fetch_one(&app.db).await;
    match recorded {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => failure(StatusCode::CONFLICT,"PROVIDER_CONFIGURATION_CONFLICT"),
        Err(_) => unavailable(),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SessionBody {
    handle: String,
}

fn digest(supplied: Result<Json<SessionBody>, JsonRejection>) -> Option<[u8; 32]> {
    let Json(body) = supplied.ok()?;
    session_digest(&body.handle)
}

fn session_digest(handle: &str) -> Option<[u8;32]> {
    if handle.len() != 43 || URL_SAFE_NO_PAD.decode(handle).ok()?.len() != 32 {
        return None;
    }
    Some(Sha256::digest(handle.as_bytes()).into())
}

async fn current_session(db: &PgPool, digest: [u8;32], organization: Option<&str>)
    -> Result<Option<(Uuid, DateTime<Utc>, String)>, sqlx::Error> {
    Ok(referenced_session(db, digest, organization).await?.map(|(actor, expires, name, _)| (actor, expires, name)))
}

/// The session, with the random reference that a delegation names it by.
async fn referenced_session(db: &PgPool, digest: [u8;32], organization: Option<&str>)
    -> Result<Option<(Uuid, DateTime<Utc>, String, Uuid)>, sqlx::Error> {
    sqlx::query_as::<_, (Uuid, DateTime<Utc>, String, Uuid)>("
        SELECT s.user_id,s.expires_at,s.display_name,(SELECT session_ref FROM platform_session WHERE digest=s.digest)
        FROM current_platform_session s
        WHERE s.digest=$1
          AND ($2::varchar IS NULL OR NOT EXISTS (SELECT 1 FROM organization_auth_policy WHERE organization_id=$2 AND restricted)
            OR EXISTS (SELECT 1 FROM organization_provider WHERE organization_id=$2 AND provider_id=s.provider_id))")
        .bind(digest.as_slice()).bind(organization).fetch_optional(db).await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LookupBody {
    handle: String,
    organization: Option<String>,
}

async fn lookup(State(app): State<Arc<App>>, headers: HeaderMap,
    supplied: Result<Json<LookupBody>, JsonRejection>) -> Response {
    let Some(_permit) = app.capacity.wait().await else { return busy() };
    let claims = match app.trust.verify(&app.db, &headers, "identity:inspect").await {
        Ok(Some(claims)) => claims,
        Ok(None) => return unauthorized(),
        Err(_) => return unavailable(),
    };
    let Ok(Json(body)) = supplied else { return invalid() };
    let Some(digest) = session_digest(&body.handle) else { return invalid() };
    if body.organization.as_deref().is_some_and(|org| org.is_empty() || org.len() > 128 ||
        !org.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._:-".contains(&byte))) {
        return invalid();
    }
    let result = current_session(&app.db, digest, body.organization.as_deref()).await;
    if Utc::now().timestamp() >= claims.exp {
        return unauthorized();
    }
    match result {
        Ok(Some((actor, expires, display_name))) =>
            response(StatusCode::OK, json!({"actorId":actor,"expiresAt":expires,"displayName":display_name})),
        Ok(None) => unauthorized(),
        Err(_) => unavailable(),
    }
}

async fn revoke(State(app): State<Arc<App>>, headers: HeaderMap,
    supplied: Result<Json<SessionBody>, JsonRejection>) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let claims = match app.trust.verify(&app.db, &headers, "identity:revoke").await {
        Ok(Some(claims)) => claims,
        Ok(None) => return unauthorized(),
        Err(_) => return unavailable(),
    };
    let Some(digest) = digest(supplied) else { return invalid() };
    let result = sqlx::query("UPDATE platform_session SET revoked_at=clock_timestamp()
        WHERE digest=$1 AND revoked_at IS NULL AND clock_timestamp() < $2")
        .bind(digest.as_slice()).bind(DateTime::from_timestamp(claims.exp, 0)).execute(&app.db).await;
    match result {
        Ok(_) if Utc::now().timestamp() < claims.exp => (StatusCode::NO_CONTENT,
            [(header::CACHE_CONTROL, "no-store")]).into_response(),
        Ok(_) => unauthorized(),
        Err(_) => unavailable(),
    }
}

/// Revokes every other platform session of the account behind a current provider-bound session.
/// The native provider calls it after a credential replacement. The caller's session survives.
async fn revoke_other_sessions(State(app): State<Arc<App>>, headers: HeaderMap,
    supplied: Result<Json<SessionBody>, JsonRejection>) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let claims = match app.trust.verify(&app.db, &headers, "identity:revoke").await {
        Ok(Some(claims)) => claims,
        Ok(None) => return unauthorized(),
        Err(_) => return unavailable(),
    };
    let Some(digest) = digest(supplied) else { return invalid() };
    let (Some(provider), Some(issuer)) = (&claims.provider_id, &claims.upstream_issuer)
        else { return unauthorized() };
    // Data-modifying CTEs always run; the caller CTE limits the update to the bound account.
    let result = sqlx::query_scalar::<_, bool>("WITH caller AS (
            SELECT s.user_id FROM current_platform_session c JOIN platform_session s USING (digest)
            JOIN provider p ON p.id=s.provider_id
            WHERE c.digest=$1 AND s.subject=$2 AND s.provider_id=$3 AND s.issuer=$4
              AND p.asserting_workload=$5 AND clock_timestamp() < $6),
        revoked AS (
            UPDATE platform_session SET revoked_at=clock_timestamp()
            WHERE user_id=(SELECT user_id FROM caller) AND digest<>$1 AND revoked_at IS NULL),
        audited AS (
            INSERT INTO identity_audit_outbox(id,action,actor,target)
            SELECT gen_random_uuid(),'fp.identity.account.sessions.revoke-others',user_id::text,user_id FROM caller)
        SELECT EXISTS (SELECT 1 FROM caller)")
        .bind(digest.as_slice()).bind(&claims.sub).bind(provider).bind(issuer).bind(&claims.iss)
        .bind(DateTime::from_timestamp(claims.exp, 0)).fetch_one(&app.db).await;
    match result {
        Ok(true) if Utc::now().timestamp() < claims.exp =>
            (StatusCode::NO_CONTENT, [(header::CACHE_CONTROL, "no-store")]).into_response(),
        Ok(_) => unauthorized(),
        Err(_) => unavailable(),
    }
}

async fn verify_provider_session(State(app): State<Arc<App>>, headers: HeaderMap,
    supplied: Result<Json<SessionBody>, JsonRejection>) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let claims = match app.trust.verify(&app.db, &headers, "identity:establish").await {
        Ok(Some(claims)) => claims,
        Ok(None) => return unauthorized(),
        Err(_) => return unavailable(),
    };
    let Some(digest) = digest(supplied) else { return invalid() };
    let (Some(provider), Some(issuer)) = (&claims.provider_id, &claims.upstream_issuer)
        else { return unauthorized() };
    let matched = sqlx::query_scalar::<_, bool>("SELECT EXISTS (
        SELECT 1 FROM current_platform_session c JOIN platform_session s USING (digest)
        JOIN provider p ON p.id=s.provider_id
        WHERE c.digest=$1 AND s.subject=$2 AND s.provider_id=$3 AND s.issuer=$4
          AND p.asserting_workload=$5) AND NOT pg_is_in_recovery()")
        .bind(digest.as_slice()).bind(&claims.sub).bind(provider).bind(issuer).bind(&claims.iss)
        .fetch_one(&app.db).await;
    match matched {
        Ok(true) if Utc::now().timestamp() < claims.exp =>
            (StatusCode::NO_CONTENT, [(header::CACHE_CONTROL, "no-store")]).into_response(),
        Ok(_) => unauthorized(),
        Err(_) => unavailable(),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
struct Delegation {
    handle: String,
    organization_id: String,
    action: String,
    resource_owner: String,
    resource_type: String,
    resource_id: String,
    capability_version: String,
    membership: Option<MembershipTarget>,
    command_digest: Option<String>,
    /// False: the application that receives it cannot turn it into one for another application.
    on_behalf: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all="camelCase")]
struct MembershipTarget {
    account_id: Uuid,
    request_id: Uuid,
    revision: i64,
}

async fn delegate(State(app): State<Arc<App>>, headers: HeaderMap,
    supplied: Result<Json<Delegation>,JsonRejection>) -> Response {
    let Some(_permit) = app.capacity.wait().await else { return busy() };
    let claims = match app.trust.verify(&app.db, &headers, "identity:delegate").await {
        Ok(Some(claims)) => claims,
        Ok(None) => return unauthorized(),
        Err(_) => return unavailable(),
    };
    let Ok(Json(body)) = supplied else { return invalid() };
    let Some(digest) = session_digest(&body.handle) else { return invalid() };
    if !identifier(&body.organization_id) || !bounded(&body.resource_id,256)
        || [&body.action,&body.resource_owner,&body.resource_type,&body.capability_version]
            .into_iter().any(|value| !bounded(value,128)) {
        return invalid();
    }
    if let Some(value) = &body.command_digest {
        if !matches!(body.action.as_str(), "platform.settings.server.manage" | "platform.connections.manage")
            || body.resource_owner != "fp.authorization"
            || body.resource_type != "platform.organization" || body.resource_id != body.organization_id
            || body.capability_version != "1.0.0" || value.len() != 43
            || !URL_SAFE_NO_PAD.decode(value).is_ok_and(|bytes| bytes.len() == 32) {
            return invalid();
        }
    }
    let Some((issuer,key,key_id)) = &app.delegation else { return unavailable() };
    // Start the revocation window before reading session state. Leave a second
    // of the five-second bound for the downstream check and its response.
    let checked_at = Utc::now().timestamp();
    let (actor,expires,_,session) = match referenced_session(&app.db,digest,Some(&body.organization_id)).await {
        Ok(Some(actor)) => actor,
        Ok(None) => return unauthorized(),
        Err(_) => return unavailable(),
    };
    // Only a delegation for an application's route can be turned into one for another application.
    let session = (body.resource_type == "platform.route" && !body.action.starts_with("platform.")
        && body.on_behalf != Some(false)).then_some(session);
    let membership = if let Some(target) = body.membership {
        if body.action != "platform.organizations.members.add" || body.resource_owner != "fp.authorization"
            || body.resource_type != "platform.organization" || body.resource_id != body.organization_id
            || body.capability_version != "1.0.0" || !(1..=9_007_199_254_740_991).contains(&target.revision) {
            return invalid();
        }
        let eligibility = sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS (SELECT 1 FROM canonical_user WHERE id=$1 AND enabled) WHERE NOT pg_is_in_recovery()")
            .bind(target.account_id).fetch_optional(&app.db).await;
        let Ok(Some(eligible)) = eligibility else { return unavailable(); };
        json!({"accountId":target.account_id,"requestId":target.request_id,"revision":target.revision,"eligible":eligible})
    } else { serde_json::Value::Null };
    let now = Utc::now().timestamp();
    let expiry = (checked_at+4).min(claims.exp).min(expires.timestamp());
    if expiry <= now {
        return unauthorized();
    }
    let mut header = Header::new(Algorithm::EdDSA);
    header.kid = key_id.clone();
    let token = encode(&header,&json!({
        "iss":issuer,"aud":"fp.authorization","sub":actor,"jti":Uuid::new_v4(),
        "iat":checked_at,"nbf":checked_at,"exp":expiry,"scope":"authorization:check",
        "organization_id":body.organization_id,"action":body.action,"resource_owner":body.resource_owner,
        "resource_type":body.resource_type,"resource_id":body.resource_id,"capability_version":body.capability_version,
        "delegated_by":claims.iss,"membership":membership,"command_digest":body.command_digest,"session_ref":session
    }),key);
    match token {
        Ok(token) => response(StatusCode::OK,json!({"proof":token})),
        Err(_) => unavailable(),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WorkloadReadiness {
    workload: String,
    challenge: Uuid,
}

async fn workload_readiness(State(app): State<Arc<App>>, headers: HeaderMap,
    supplied: Result<Json<WorkloadReadiness>, JsonRejection>) -> Response
{
    let Some(_permit) = app.capacity.wait().await else { return busy() };
    let Ok(Json(body)) = supplied else { return invalid() };
    let Some(digest) = body.workload.strip_prefix("fp.workload.") else { return invalid() };
    if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        || body.challenge.get_version_num() != 4
    {
        return invalid();
    }
    let claims = match app.trust.verify(&app.db, &headers, "identity:workload-readiness").await {
        Ok(Some(claims)) => claims,
        Ok(None) => return unauthorized(),
        Err(_) => return unavailable(),
    };
    let Some(expires) = DateTime::from_timestamp(claims.exp, 0) else { return unauthorized() };
    if claims.iss != body.workload || claims.sub != body.workload || claims.jti != body.challenge.to_string()
        || claims.provider_id.is_some() || claims.upstream_issuer.is_some()
        || !claims.exp.checked_sub(claims.iat).is_some_and(|ttl| (1..=5).contains(&ttl))
        || expires <= Utc::now()
    {
        return unauthorized();
    }

    // This proof alone does not wait until the disk has it: it lives for at most five seconds, and the Gateway accepts
    // only the answer to its own fresh challenge, so a crash that forgets it lets nobody in.
    let result = sqlx::query("INSERT INTO consumed_proof (workload,jti,expires_at)
        SELECT $1,$2,$3 FROM set_config('synchronous_commit','off',true)
        WHERE clock_timestamp() < $3 ON CONFLICT DO NOTHING")
        .bind(&claims.iss).bind(&claims.jti).bind(expires).execute(&app.db).await;
    match result {
        Ok(_) if expires <= Utc::now() => unauthorized(),
        Ok(record) if record.rows_affected() == 1 => response(StatusCode::OK,
            json!({"workload":body.workload,"challenge":body.challenge,
                "expiresAt":expires,"expiresAtUnix":claims.exp})),
        Ok(_) => failure(StatusCode::CONFLICT, "ASSERTION_REPLAY"),
        Err(_) => unavailable(),
    }
}

async fn ready(State(app): State<Arc<App>>) -> Response {
    match sqlx::query("SELECT id FROM canonical_user LIMIT 1").execute(&app.db).await {
        Ok(_) => response(StatusCode::OK, json!({"status":"ready"})),
        Err(_) => unavailable(),
    }
}

async fn db_pool() -> Result<PgPool> {
    let file = env::var("FP_DATABASE_URL_FILE").context("FP_DATABASE_URL_FILE required")?;
    let url = fs::read_to_string(file).context("cannot read database configuration")?;
    let options = PgConnectOptions::from_str(url.trim()).map_err(|_| anyhow::anyhow!("invalid database configuration"))?
        .ssl_mode(PgSslMode::VerifyFull)
        .options([("statement_timeout", "2500"), ("lock_timeout", "1500")]);
    PgPoolOptions::new().max_connections(8).acquire_timeout(Duration::from_secs(2))
        .after_release(|connection, _| Box::pin(pool::tidy(connection)))
        .connect_with(options).await.map_err(|_| anyhow::anyhow!("database connection failed"))
}

#[tokio::main]
async fn main() -> Result<()> {
    rustls::crypto::ring::default_provider().install_default()
        .map_err(|_| anyhow::anyhow!("TLS provider already initialized"))?;
    let args: Vec<String> = env::args().skip(1).collect();
    let db = db_pool().await?;
    match args.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        ["migrate"] => sqlx::migrate!().run(&db).await?,
        ["workload-key", action, actor, issuer, key] =>
            trust::manage(&db, action, actor, issuer, Path::new(key)).await?,
        ["operator", rest @ ..] => operator::run(&db, rest).await?,
        [] | ["serve"] => {
            let trust_file = env::var("FP_WORKLOAD_TRUST_FILE").context("FP_WORKLOAD_TRUST_FILE required")?;
            let trust = Trust::load(Path::new(&trust_file))?;
            let tls = RustlsConfig::from_pem_file("/run/fp/tls.crt", "/run/fp/tls.key").await?;
            let (delegation, delegation_verifier) = match (env::var("FP_DELEGATION_ISSUER"),env::var("FP_DELEGATION_KEY_FILE")) {
                (Ok(issuer),Ok(file)) if identifier(&issuer) => {
                    let pem = fs::read(file)?;
                    (Some((issuer, EncodingKey::from_ed_pem(&pem)?, env::var("FP_DELEGATION_KEY_ID").ok())), Some(on_behalf::verifier(&pem)?))
                }
                (Err(env::VarError::NotPresent),Err(env::VarError::NotPresent)) => (None, None),
                _ => bail!("invalid delegation signer configuration"),
            };
            let membership = membership::Delivery::from_env(delegation.as_ref())?;
            let membership_delivery = membership.is_some();
            match membership {
                Some(delivery) => { tokio::spawn(delivery.run(db.clone())); }
                None => eprintln!("Organization invitations are unavailable: Authorization delivery is not configured."),
            }
            match audit::Delivery::from_env()? {
                Some(delivery) => { tokio::spawn(delivery.run(db.clone())); }
                None => eprintln!("Audit delivery is not configured; account security events stay in the outbox."),
            }
            tokio::spawn(proofs::run(db.clone()));
            let app = Router::new()
                .route("/health/live", get(|| async { response(StatusCode::OK, json!({"status":"live"})) }))
                .route("/health/ready", get(ready))
                .route("/internal/v1/identity/sessions", post(establish))
                .route("/internal/v1/identity/bindings/link-federated", post(change_federated_binding))
                .route("/internal/v1/identity/bindings/unlink-federated", post(change_federated_binding))
                .route("/internal/v1/identity/bindings/migrate-federated", post(change_federated_binding))
                .route("/internal/v1/identity/providers/enabled", post(enabled_providers))
                .route("/internal/v1/identity/sessions/lookup", post(lookup))
                .route("/internal/v1/identity/appearance", post(appearance::preferences).layer(DefaultBodyLimit::max(24*1024)))
                .route("/internal/v1/identity/sessions/revoke", post(revoke))
                .route("/internal/v1/identity/sessions/verify-provider", post(verify_provider_session))
                .route("/internal/v1/identity/sessions/revoke-others", post(revoke_other_sessions))
                .route("/internal/v1/identity/accounts/administration", post(accounts::administration))
                .route("/internal/v1/identity/sharing/account-names",
                    post(sharing::account_names).layer(DefaultBodyLimit::max(200 * 1024)))
                .route("/internal/v1/identity/accounts/creation", post(accounts::create))
                .route("/internal/v1/identity/accounts/invitations", post(accounts::invite))
                .route("/internal/v1/identity/accounts/enrollment", post(accounts::enroll))
                .route("/internal/v1/identity/accounts/administrators", post(accounts::manage_administrator))
                .route("/internal/v1/identity/accounts/authenticator-reset", post(accounts::reset_authenticator))
                .route("/internal/v1/identity/accounts/administrators/step-up", post(federation::step_up_administrator))
                .route("/internal/v1/identity/invitations/accept-federated", post(federation::accept_invitation))
                .route("/internal/v1/identity/provider-administration",
                    post(accounts::provider_administration).layer(DefaultBodyLimit::max(4096)))
                .route("/internal/v1/identity/provider-test",post(record_provider_test))
                .route("/internal/v1/identity/server-authentication",
                    post(accounts::server_authentication).layer(DefaultBodyLimit::max(24*1024)))
                .route("/internal/v1/identity/organization-authentication",
                    post(accounts::organization_authentication).layer(DefaultBodyLimit::max(24*1024)))
                .route("/internal/v1/identity/delegations", post(delegate))
                .route("/internal/v1/identity/delegations/on-behalf", post(on_behalf::delegate).layer(DefaultBodyLimit::max(16*1024)))
                .route("/internal/v1/identity/devices/issue",post(devices::issue))
                .route("/internal/v1/identity/devices/manage",post(devices::manage))
                .route("/internal/v1/identity/devices/access",post(devices::access))
                .route("/internal/v1/identity/workloads/readiness-proof", post(workload_readiness))
                .route("/internal/v1/workload-keys", post(workload_keys::change))
                .layer(DefaultBodyLimit::max(8192))
                .with_state(Arc::new(App { db, trust, delegation, delegation_verifier, membership_delivery, capacity: capacity::Capacity::new(64, 56, 256),
                    enrollment_provider: env::var("FP_ENROLLMENT_PROVIDER_ID").ok().filter(|id| identifier(id)) }));
            let addr: SocketAddr = env::var("FP_IDENTITY_LISTEN").unwrap_or_else(|_| "0.0.0.0:8443".into()).parse()?;
            connections::bind(addr, tls).serve(app.into_make_service()).await?;
        }
        _ => bail!("usage: fp-identity [serve|migrate|workload-key ADMIT_OR_WITHDRAW ACTOR ISSUER PUBLIC_KEY|operator ACTOR COMMAND]"),
    }
    Ok(())
}
