mod ledger;
mod diagnosis;
mod retention;
mod trust;
mod workload_keys;

use anyhow::{Context, Result, bail};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Query, State, rejection::{JsonRejection, QueryRejection}},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use axum_server::tls_rustls::RustlsConfig;
use chrono::{DateTime, SecondsFormat, Utc};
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
    /// Exports being read, built or sent.
    exports: Arc<tokio::sync::Semaphore>,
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
    if !event.valid() || event.application_id.is_some() || event.test_id.is_some() || event.action == "settings.diagnosis" {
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
    limit: Option<i64>,
    actor_id: Option<String>,
    action: Option<String>,
    since: Option<String>,
    until: Option<String>,
}

/// Validated record filters. Times are normalized RFC 3339 instants compared with the writer-supplied
/// `occurredAt`; ordering and paging always use the ledger sequence.
struct Filter {
    actor_id: Option<String>,
    action: Option<String>,
    since: Option<String>,
    until: Option<String>,
}

const EXPORT_RECORDS: usize = 10_000;
const EXPORT_BYTES: usize = 8 * 1024 * 1024;
/// Exports at once. Each needs memory for all of its records and for the answer.
const EXPORTS: usize = 2;

/// An export with its place, which is free again when the last of the answer has been sent.
struct Export {
    answer: Vec<u8>,
    _place: tokio::sync::OwnedSemaphorePermit,
}

impl AsRef<[u8]> for Export {
    fn as_ref(&self) -> &[u8] { &self.answer }
}

impl Page {
    fn filter(&self) -> Option<Filter> {
        let instant = |value: &Option<String>| match value {
            None => Some(None),
            Some(text) if text.len() <= 64 => DateTime::parse_from_rfc3339(text).ok()
                .map(|time| Some(time.with_timezone(&Utc))),
            Some(_) => None,
        };
        let (since, until) = (instant(&self.since)?, instant(&self.until)?);
        if since.zip(until).is_some_and(|(since, until)| since > until)
            || !identifier(&self.organization_id) || !(0..=MAX_SEQUENCE).contains(&self.after)
            || [&self.actor_id, &self.action].into_iter().flatten().any(|value| !identifier(value)) {
            return None;
        }
        let text = |time: Option<DateTime<Utc>>| time.map(|time| time.to_rfc3339_opts(SecondsFormat::Micros, true));
        Some(Filter { actor_id: self.actor_id.clone(), action: self.action.clone(), since: text(since), until: text(until) })
    }
}

async fn records(db: &PgPool, org: &str, after: i64, filter: &Filter, limit: i64) -> Option<Vec<(i64, Value)>> {
    let fetch = sqlx::query_as::<_, (i64, Value)>(
        "SELECT sequence,payload FROM audit_record WHERE organization=$1 AND sequence>$2
           AND ($4::text IS NULL OR payload->>'actorId'=$4)
           AND ($5::text IS NULL OR payload->>'action'=$5)
           AND ($6::text IS NULL OR (payload->>'occurredAt')::timestamptz>=$6::timestamptz)
           AND ($7::text IS NULL OR (payload->>'occurredAt')::timestamptz<=$7::timestamptz)
         ORDER BY sequence LIMIT $3")
        .bind(org).bind(after).bind(limit).bind(&filter.actor_id).bind(&filter.action)
        .bind(&filter.since).bind(&filter.until).fetch_all(db);
    tokio::time::timeout(Duration::from_secs(3), fetch).await.ok()?.ok()
}

async fn scoped(app: &App, headers: &HeaderMap, supplied: Result<Query<Page>, QueryRejection>)
    -> Result<(trust::Claims, Page, Filter), Response>
{
    let claims = match app.trust.verify(&app.db, headers, "audit:read").await {
        Ok(Some(claims)) => claims,
        Ok(None) => return Err(failure(StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED")),
        Err(_) => return Err(unavailable()),
    };
    let Ok(Query(page)) = supplied else { return Err(failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST")) };
    let Some(filter) = page.filter() else { return Err(failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST")) };
    if claims.organization_id != page.organization_id {
        return Err(failure(StatusCode::FORBIDDEN, "ACCESS_DENIED"));
    }
    Ok((claims, page, filter))
}

async fn read(State(app): State<Shared>, headers: HeaderMap, supplied: Result<Query<Page>, QueryRejection>) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let (claims, page, filter) = match scoped(&app, &headers, supplied).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    let limit = page.limit.unwrap_or(50);
    if !(1..=100).contains(&limit) {
        return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST");
    }
    let Some(rows) = records(&app.db, &page.organization_id, page.after, &filter, limit + 1).await else {
        return unavailable();
    };
    if Utc::now().timestamp() >= claims.exp {
        return failure(StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED");
    }
    let limit = limit as usize;
    let next = (rows.len() > limit).then(|| rows[limit - 1].0);
    let items: Vec<_> = rows.into_iter().take(limit).map(|(_, payload)| payload).collect();
    response(StatusCode::OK, json!({"items":items,"nextSequence":next}))
}

/// Scoped JSON Lines export of at most `EXPORT_RECORDS` records and `EXPORT_BYTES` bytes. When more records
/// match, `FP-Audit-Next-Sequence` names the last exported sequence to resume after.
async fn export(State(app): State<Shared>, headers: HeaderMap, supplied: Result<Query<Page>, QueryRejection>) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let (claims, page, filter) = match scoped(&app, &headers, supplied).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    if page.limit.is_some() {
        return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST");
    }
    let Ok(place) = app.exports.clone().try_acquire_owned() else {
        return failure(StatusCode::TOO_MANY_REQUESTS, "EXPORT_LIMIT");
    };
    let Some(rows) = records(&app.db, &page.organization_id, page.after, &filter, EXPORT_RECORDS as i64 + 1).await else {
        return unavailable();
    };
    if Utc::now().timestamp() >= claims.exp {
        return failure(StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED");
    }
    let mut body = Vec::new();
    let mut last = None;
    let mut next = None;
    for (index, (sequence, payload)) in rows.iter().enumerate() {
        let Ok(mut line) = serde_json::to_vec(payload) else { return unavailable() };
        line.push(b'\n');
        if index == EXPORT_RECORDS || body.len() + line.len() > EXPORT_BYTES {
            next = last;
            break;
        }
        body.extend_from_slice(&line);
        last = Some(*sequence);
    }
    let mut reply = Response::builder().status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/x-ndjson")
        .header(header::CONTENT_DISPOSITION, "attachment; filename=\"audit.jsonl\"")
        .header(header::CACHE_CONTROL, "no-store");
    if let Some(sequence) = next {
        reply = reply.header("FP-Audit-Next-Sequence", sequence);
    }
    reply.body(axum::body::Bytes::from_owner(Export { answer: body, _place: place }).into()).unwrap_or_else(|_| unavailable())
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
                .route("/internal/v1/audit/settings-diagnoses", get(diagnosis::history).post(diagnosis::record))
                .route("/api/v1/audit/records", get(read).post(write))
                .route("/api/v1/audit/records/export", get(export))
                .route("/internal/v1/workload-keys", axum::routing::post(workload_keys::change))
                .layer(DefaultBodyLimit::max(8192))
                .with_state(Arc::new(App { db, trust, capacity: tokio::sync::Semaphore::new(64),
                    exports: Arc::new(tokio::sync::Semaphore::new(EXPORTS)) }));
            let addr: SocketAddr = env::var("FP_AUDIT_LISTEN").unwrap_or_else(|_| "0.0.0.0:8443".into()).parse()?;
            let mut server = axum_server::bind_rustls(addr, tls);
            // A proof has at most 8 KiB. The library's own limit for a request head is much larger, and it has none for
            // the time. An idle connection stays for longer than the 90 seconds for which our clients keep theirs.
            server.http_builder().http1().timer(hyper_util::rt::TokioTimer::new())
                .header_read_timeout(std::time::Duration::from_secs(180)).max_buf_size(32 * 1024);
            server.serve(app.into_make_service()).await?;
        }
        _ => bail!("usage: fp-audit [serve|migrate|workload-key ADMIT_OR_WITHDRAW ACTOR ISSUER PUBLIC_KEY|checkpoint ORG|verify ORG ANCHOR|sign-checkpoint ORG PRIVATE_KEY|advance-checkpoint ORG PRIVATE_KEY PREVIOUS PUBLIC_KEY|verify-signed ORG ANCHOR PUBLIC_KEY|sign-retention ORG TARGET CHECKPOINT PUBLIC_KEY PRIVATE_KEY OUTPUT PREVIOUS|apply-retention EVIDENCE PUBLIC_KEY DIRECTORY PREVIOUS CONFIRMATION|verify-retained EVIDENCE PUBLIC_KEY|sign-retained-checkpoint EVIDENCE PUBLIC_KEY PRIVATE_KEY|archive ORG CHECKPOINT PUBLIC_KEY PREVIOUS OPERATION OUTPUT]"),
    }
    Ok(())
}
