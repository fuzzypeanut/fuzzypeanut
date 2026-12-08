mod ledger;
mod retention;
mod trust;

use anyhow::{Context, Result, bail};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Query, State, rejection::{JsonRejection, QueryRejection}},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use axum_server::tls_rustls::RustlsConfig;
use chrono::Utc;
use jsonwebtoken::{Algorithm, DecodingKey, EncodingKey, Header, Validation, decode, encode};
use ledger::{Append, Event, MAX_SEQUENCE, identifier};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{PgPool, postgres::{PgConnectOptions, PgPoolOptions, PgSslMode}};
use std::{env, fs, net::SocketAddr, path::Path, str::FromStr, sync::Arc, time::Duration};
use trust::Trust;
use uuid::Uuid;

struct App {
    db: PgPool,
    trust: Trust,
    capacity: tokio::sync::Semaphore,
}

type Shared = Arc<App>;

fn response(status: StatusCode, payload: Value) -> Response {
    (status, [(header::CACHE_CONTROL, "no-store")], Json(payload)).into_response()
}

fn failure(status: StatusCode, code: &str) -> Response {
    response(status, json!({"code":code,"message":"Audit request rejected","requestId":Uuid::new_v4()}))
}

fn unavailable() -> Response {
    failure(StatusCode::SERVICE_UNAVAILABLE, "AUDIT_UNAVAILABLE")
}

async fn write(State(app): State<Shared>, headers: HeaderMap, supplied: Result<Json<Event>, JsonRejection>) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let claims = match app.trust.verify(&app.db, &headers, "audit:write").await {
        Ok(Some(claims)) => claims,
        Ok(None) => return failure(StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED"),
        Err(_) => return unavailable(),
    };
    let Ok(Json(event)) = supplied else {
        return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST");
    };
    if !event.valid() {
        return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST");
    }
    if claims.organization_id != event.organization_id || claims.sub != event.actor_id
        || claims.action.as_deref() != Some(&event.action)
        || claims.target.as_deref() != Some(&event.target)
        || claims.event_id.as_deref() != Some(&event.id.to_string()) {
        return failure(StatusCode::FORBIDDEN, "ACCESS_DENIED");
    }
    match tokio::time::timeout(Duration::from_secs(3), ledger::append(&app.db, event, &claims.iss, claims.exp)).await {
        Ok(Ok(Append::Created(seq))) => response(StatusCode::CREATED, json!({"sequence":seq})),
        Ok(Ok(Append::Replay(seq))) => response(StatusCode::OK, json!({"sequence":seq})),
        Ok(Ok(Append::Conflict)) => failure(StatusCode::CONFLICT, "AUDIT_ID_CONFLICT"),
        Ok(Ok(Append::Expired)) => failure(StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED"),
        _ => unavailable(),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Page {
    organization_id: String,
    #[serde(default)]
    after: i64,
    #[serde(default = "default_limit")]
    limit: i64,
}
fn default_limit() -> i64 { 50 }

async fn read(State(app): State<Shared>, headers: HeaderMap, supplied: Result<Query<Page>, QueryRejection>) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let claims = match app.trust.verify(&app.db, &headers, "audit:read").await {
        Ok(Some(claims)) => claims,
        Ok(None) => return failure(StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED"),
        Err(_) => return unavailable(),
    };
    let Ok(Query(page)) = supplied else {
        return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST");
    };
    if !identifier(&page.organization_id) || !(0..=MAX_SEQUENCE).contains(&page.after)
        || !(1..=100).contains(&page.limit) {
        return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST");
    }
    if claims.organization_id != page.organization_id {
        return failure(StatusCode::FORBIDDEN, "ACCESS_DENIED");
    }
    let fetch = sqlx::query_as::<_, (i64, Value)>(
        "SELECT sequence,payload FROM audit_record WHERE organization=$1 AND sequence>$2 ORDER BY sequence LIMIT $3")
        .bind(page.organization_id).bind(page.after).bind(page.limit + 1).fetch_all(&app.db);
    let Ok(Ok(rows)) = tokio::time::timeout(Duration::from_secs(3), fetch).await else {
        return unavailable();
    };
    if Utc::now().timestamp() >= claims.exp {
        return failure(StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED");
    }
    let limit = page.limit as usize;
    let next = (rows.len() > limit).then(|| rows[limit - 1].0);
    let items: Vec<_> = rows.into_iter().take(limit).map(|(_, payload)| payload).collect();
    response(StatusCode::OK, json!({"items":items,"nextSequence":next}))
}

async fn ready(State(app): State<Shared>) -> Response {
    let check = sqlx::query("SELECT sequence FROM audit_record LIMIT 1").execute(&app.db);
    match tokio::time::timeout(Duration::from_secs(2), check).await {
        Ok(Ok(_)) => response(StatusCode::OK, json!({"status":"ready"})),
        _ => unavailable(),
    }
}

async fn db_pool() -> Result<PgPool> {
    let file = env::var("FP_DATABASE_URL_FILE").context("FP_DATABASE_URL_FILE required")?;
    let url = fs::read_to_string(file).context("cannot read database configuration")?;
    let options = PgConnectOptions::from_str(url.trim()).map_err(|_| anyhow::anyhow!("invalid database configuration"))?
        .ssl_mode(PgSslMode::VerifyFull)
        .options([("statement_timeout", "2500"), ("lock_timeout", "1500")]);
    PgPoolOptions::new().max_connections(8).acquire_timeout(Duration::from_secs(2))
        .connect_with(options).await.map_err(|_| anyhow::anyhow!("database connection failed"))
}

fn signed_anchor_bytes(signed: &str, key_path: &str) -> Result<ledger::Checkpoint> {
    let key = DecodingKey::from_ed_pem(&fs::read(key_path)?)?;
    // A historical checkpoint has no session lifetime.
    let mut validation = Validation::new(Algorithm::EdDSA);
    validation.required_spec_claims.clear();
    validation.validate_exp = false;
    let signed = decode::<ledger::Checkpoint>(signed.trim(), &key, &validation)?;
    if signed.header.typ.as_deref() != Some("fp-audit-checkpoint+jwt") {
        bail!("unexpected signed checkpoint type");
    }
    Ok(signed.claims)
}

fn signed_anchor(path: &str, key_path: &str) -> Result<ledger::Checkpoint> {
    signed_anchor_bytes(&fs::read_to_string(path)?, key_path)
}

async fn publish_local(db: &PgPool, org: &str, input: &str, public_key: &str, directory: &Path) -> Result<()> {
    use std::{io::Write, os::unix::fs::OpenOptionsExt};
    let signed = fs::read_to_string(input)?;
    let anchor = signed_anchor_bytes(&signed, public_key)?;
    let sequence = anchor.sequence;
    ledger::checkpoint(db, org, Some(anchor)).await?;
    let temporary = directory.join(format!(".checkpoint-{}", Uuid::new_v4()));
    let destination = directory.join(format!("{org}-{sequence}.jws"));
    let mut file = fs::OpenOptions::new().create_new(true).write(true).mode(0o400).open(&temporary)?;
    let result = (|| -> Result<()> {
        file.write_all(signed.as_bytes())?;
        file.sync_all()?;
        fs::hard_link(&temporary, &destination).context("checkpoint publication failed")?;
        fs::File::open(directory)?.sync_all()?;
        Ok(())
    })();
    let removed = fs::remove_file(&temporary);
    result?;
    removed?;
    println!("{}", destination.display());
    Ok(())
}

async fn sign_checkpoint(db: &PgPool, org: &str, key_path: &str,
    previous: Option<ledger::Checkpoint>) -> Result<()> {
    let previous_sequence = previous.as_ref().map(|anchor| anchor.sequence);
    let anchor = ledger::checkpoint(db, org, previous).await?;
    if previous_sequence == Some(anchor.sequence) {
        bail!("ledger has no records after the retained checkpoint");
    }
    encode_checkpoint(&anchor, key_path)
}

fn encode_checkpoint(anchor: &ledger::Checkpoint, key_path: &str) -> Result<()> {
    let key = EncodingKey::from_ed_pem(&fs::read(key_path)?)?;
    let mut header = Header::new(Algorithm::EdDSA);
    header.typ = Some("fp-audit-checkpoint+jwt".into());
    println!("{}", encode(&header, anchor, &key)?);
    Ok(())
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
        ["checkpoint", org] => println!("{}", serde_json::to_string(&ledger::checkpoint(&db, org, None).await?)?),
        ["verify", org, path] => {
            let anchor = serde_json::from_slice(&fs::read(path)?)?;
            println!("{}", serde_json::to_string(&ledger::checkpoint(&db, org, Some(anchor)).await?)?);
        }
        ["sign-checkpoint", org, key_path] => {
            sign_checkpoint(&db, org, key_path, None).await?;
        }
        ["advance-checkpoint", org, key_path, previous, verify_key] => {
            sign_checkpoint(&db, org, key_path, Some(signed_anchor(previous, verify_key)?)).await?;
        }
        ["verify-signed", org, path, key_path] => {
            let anchor = signed_anchor(path, key_path)?;
            println!("{}", serde_json::to_string(&ledger::checkpoint(&db, org, Some(anchor)).await?)?);
        }
        ["sign-retention", org, target, checkpoint, public, key, output, previous] => {
            retention::sign(&db, org, target, signed_anchor(checkpoint, public)?,
                (*previous != "-").then_some((*previous, *public)), key, output).await?;
        }
        ["apply-retention", evidence, public, directory, previous, confirmation] => {
            retention::apply(&db, evidence, public, directory, (*previous != "-").then_some(*previous),
                (*confirmation != "-").then_some(*confirmation)).await?;
        }
        ["archive", org, checkpoint, public, previous, operation, destination] => {
            retention::archive(&db, org, signed_anchor(checkpoint, public)?,
                (*previous != "-").then_some((*previous, *public)), Uuid::parse_str(operation)?, destination).await?;
        }
        ["sign-retained-checkpoint", evidence, public, key] => {
            encode_checkpoint(&retention::verify(&db, evidence, public).await?, key)?;
        }
        ["verify-retained", evidence, public] => {
            println!("{}", serde_json::to_string(&retention::verify(&db, evidence, public).await?)?);
        }
        ["publish-local", org, source, public_key, directory] => {
            publish_local(&db, org, source, public_key, Path::new(directory)).await?;
        }
        [] | ["serve"] => {
            let trust_file = env::var("FP_WORKLOAD_TRUST_FILE").context("FP_WORKLOAD_TRUST_FILE required")?;
            let trust = Trust::load(Path::new(&trust_file))?;
            let tls = RustlsConfig::from_pem_file("/run/fp/tls.crt", "/run/fp/tls.key").await?;
            let app = Router::new()
                .route("/health/live", get(|| async { Json(json!({"status":"live"})) }))
                .route("/health/ready", get(ready))
                .route("/api/v1/audit/records", get(read).post(write))
                .layer(DefaultBodyLimit::max(8192))
                .with_state(Arc::new(App { db, trust, capacity: tokio::sync::Semaphore::new(64) }));
            let addr: SocketAddr = env::var("FP_AUDIT_LISTEN").unwrap_or_else(|_| "0.0.0.0:8443".into()).parse()?;
            axum_server::bind_rustls(addr, tls).serve(app.into_make_service()).await?;
        }
        _ => bail!("usage: fp-audit [serve|migrate|workload-key ADMIT_OR_WITHDRAW ACTOR ISSUER PUBLIC_KEY|checkpoint ORG|verify ORG ANCHOR|sign-checkpoint ORG PRIVATE_KEY|advance-checkpoint ORG PRIVATE_KEY PREVIOUS PUBLIC_KEY|verify-signed ORG ANCHOR PUBLIC_KEY|sign-retention ORG TARGET CHECKPOINT PUBLIC_KEY PRIVATE_KEY OUTPUT PREVIOUS|apply-retention EVIDENCE PUBLIC_KEY DIRECTORY PREVIOUS CONFIRMATION|verify-retained EVIDENCE PUBLIC_KEY|sign-retained-checkpoint EVIDENCE PUBLIC_KEY PRIVATE_KEY|archive ORG CHECKPOINT PUBLIC_KEY PREVIOUS OPERATION OUTPUT]"),
    }
    Ok(())
}
