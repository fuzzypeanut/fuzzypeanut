//! Server-side transport for the common Office resources capability.
//! Each provider runs these operations in its own database and supplies its own authorization.
use std::{future::Future, sync::Arc, time::Duration};

use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Query, State, rejection::{JsonRejection, QueryRejection}},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Postgres, Transaction};
use uuid::Uuid;

mod transfer;

pub const CHUNK: i32 = 4_128_768;
pub const MAX_BYTES: i32 = 8 * 1024 * 1024;

#[derive(Clone, Copy, Debug)]
pub struct Fault(pub StatusCode, pub &'static str, pub &'static str);

pub const INVALID: Fault = Fault(StatusCode::BAD_REQUEST, "INVALID_REQUEST", "Check the Office resource request.");
pub const MISSING: Fault = Fault(StatusCode::NOT_FOUND, "NOT_FOUND", "This Office resource or transfer is unavailable.");
pub const UNAVAILABLE: Fault = Fault(StatusCode::SERVICE_UNAVAILABLE, "UNAVAILABLE", "The Office resource service is temporarily unavailable.");
pub const CONFLICT: Fault = Fault(StatusCode::CONFLICT, "REQUEST_CONFLICT", "This request conflicts with the stored transfer.");
pub const FORMAT: Fault = Fault(StatusCode::UNSUPPORTED_MEDIA_TYPE, "UNSUPPORTED_FORMAT", "This Office file format is unsupported.");
pub const FAILED: Fault = Fault(StatusCode::UNPROCESSABLE_ENTITY, "IMPORT_FAILED", "This file cannot be imported without losing or accepting unsupported content.");
pub const TOO_LARGE: Fault = Fault(StatusCode::PAYLOAD_TOO_LARGE, "TOO_LARGE", "This file exceeds the Office transfer limit.");
pub const LIMIT: Fault = Fault(StatusCode::CONFLICT, "TRANSFER_LIMIT", "Finish or cancel an existing transfer.");

impl IntoResponse for Fault {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"code":self.1,"message":self.2,"requestId":Uuid::new_v4()}))).into_response()
    }
}

impl From<sqlx::Error> for Fault {
    fn from(_: sqlx::Error) -> Self { UNAVAILABLE }
}

pub trait Member: Send + Sync {
    fn organization(&self) -> &str;
    fn id(&self) -> Uuid;
}

#[derive(sqlx::FromRow)]
pub struct Resource {
    pub id: Uuid,
    pub title: String,
    pub updated_at: DateTime<Utc>,
    pub role: String,
}

pub trait Provider: Send + Sync + 'static {
    type Actor: Member;
    const PLUGIN: &'static str;
    const KIND: &'static str;
    const OPEN: &'static str;
    const MIME: &'static str;
    const EXTENSION: &'static str;

    fn db(&self) -> &PgPool;
    fn actor(&self, headers: &HeaderMap) -> impl Future<Output = Result<Self::Actor, Fault>> + Send;
    fn list(&self, who: &Self::Actor, query: &str, after: Option<Uuid>, count: i64)
        -> impl Future<Output = Result<Vec<Resource>, Fault>> + Send;
    fn resource(&self, tx: &mut Transaction<'_, Postgres>, who: &Self::Actor, id: Uuid)
        -> impl Future<Output = Result<Resource, Fault>> + Send;
    fn create(&self, tx: &mut Transaction<'_, Postgres>, who: &Self::Actor, title: &str, source: Option<&[u8]>)
        -> impl Future<Output = Result<Resource, Fault>> + Send;
    fn render(&self, tx: &mut Transaction<'_, Postgres>, who: &Self::Actor, resource: &Resource)
        -> impl Future<Output = Result<Vec<u8>, Fault>> + Send;
}

pub fn router<P: Provider>() -> Router<Arc<P>> {
    let base = format!("/api/v1/plugins/{}", P::PLUGIN);
    Router::new()
        .route(&format!("{base}/resources"), get(list::<P>).post(create::<P>))
        .route(&format!("{base}/resources/resolve"), get(resolve::<P>))
        .route(&format!("{base}/resources/formats"), get(formats::<P>))
        .route(&format!("{base}/imports"), post(transfer::begin::<P>))
        .route(&format!("{base}/import"), get(transfer::inspect::<P>).put(transfer::append::<P>).delete(transfer::cancel::<P>)
            .layer(DefaultBodyLimit::max(CHUNK as usize)))
        .route(&format!("{base}/import/complete"), post(transfer::complete::<P>))
        .route(&format!("{base}/exports"), post(transfer::export::<P>))
        .route(&format!("{base}/export/chunk"), get(transfer::chunk::<P>))
}

fn resource_json<P: Provider>(who: &P::Actor, row: &Resource) -> Value {
    // The link follows the current resource, including subsequent legitimate edits.
    let title: String = row.title.chars().take(255).collect();
    json!({"reference":{"provider":P::PLUGIN,"organization":who.organization(),"id":row.id,"revision":null},
        "title":title,"kind":P::KIND,"updatedAt":row.updated_at,"access":row.role,
        "open":format!("{}/{}",P::OPEN,row.id)})
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct List {
    q: Option<String>,
    after: Option<Uuid>,
    limit: Option<i64>,
}

async fn list<P: Provider>(State(app): State<Arc<P>>, headers: HeaderMap, args: Result<Query<List>, QueryRejection>) -> Result<Json<Value>, Fault> {
    let who = app.actor(&headers).await?;
    let Query(args) = args.map_err(|_| INVALID)?;
    let term = args.q.as_deref().unwrap_or_default();
    let limit = args.limit.unwrap_or(50);
    if args.q.as_ref().is_some_and(|q| q.is_empty()) || term.chars().count() > 200 || term.chars().any(char::is_control)
        || !(1..=100).contains(&limit) { return Err(INVALID); }
    let mut rows = app.list(&who, term.trim(), args.after, limit + 1).await?;
    let next = (rows.len() > limit as usize).then(|| rows[limit as usize - 1].id);
    rows.truncate(limit as usize);
    Ok(Json(json!({"items":rows.iter().map(|row| resource_json::<P>(&who,row)).collect::<Vec<_>>(),"nextCursor":next})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Id { id: Uuid }

async fn resolve<P: Provider>(State(app): State<Arc<P>>, headers: HeaderMap, args: Result<Query<Id>, QueryRejection>) -> Result<Json<Value>, Fault> {
    let who = app.actor(&headers).await?;
    let Query(args) = args.map_err(|_| INVALID)?;
    let mut tx = app.db().begin().await?;
    let row = app.resource(&mut tx, &who, args.id).await?;
    Ok(Json(resource_json::<P>(&who, &row)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewResource { title: String }

fn title(value: &str) -> Result<&str, Fault> {
    let value = value.trim();
    if value.is_empty() || value.len() > 255 || value.chars().any(char::is_control) { return Err(INVALID); }
    Ok(value)
}

fn request_key(headers: &HeaderMap) -> Result<Uuid, Fault> {
    let mut values = headers.get_all("idempotency-key").iter();
    let key = values.next().and_then(|value| value.to_str().ok()).and_then(|value| Uuid::parse_str(value).ok())
        .filter(|key| !key.is_nil()).ok_or(INVALID)?;
    if values.next().is_some() { return Err(INVALID); }
    Ok(key)
}

async fn lock(tx: &mut Transaction<'_, Postgres>, who: &impl Member, operation: &str) -> Result<(), Fault> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("office/{}/{}/{operation}", who.organization(), who.id()))
        .execute(&mut **tx).await?;
    Ok(())
}

async fn create<P: Provider>(State(app): State<Arc<P>>, headers: HeaderMap, input: Result<Json<NewResource>, JsonRejection>) -> Result<Response, Fault> {
    let who = app.actor(&headers).await?;
    let key = request_key(&headers)?;
    let Json(input) = input.map_err(|_| INVALID)?;
    let title = title(&input.title)?;
    let mut tx = app.db().begin().await?;
    lock(&mut tx, &who, "create").await?;
    let previous: Option<(String, Uuid)> = sqlx::query_as(
        "SELECT title,resource FROM office_create WHERE organization=$1 AND actor=$2 AND request=$3")
        .bind(who.organization()).bind(who.id()).bind(key).fetch_optional(&mut *tx).await?;
    let row = if let Some((prior, id)) = previous {
        if prior != title { return Err(CONFLICT); }
        app.resource(&mut tx, &who, id).await?
    } else {
        let row = app.create(&mut tx, &who, title, None).await?;
        sqlx::query("INSERT INTO office_create (organization,actor,request,title,resource) VALUES ($1,$2,$3,$4,$5)")
            .bind(who.organization()).bind(who.id()).bind(key).bind(title).bind(row.id).execute(&mut *tx).await?;
        row
    };
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(resource_json::<P>(&who,&row))).into_response())
}

async fn formats<P: Provider>(State(app): State<Arc<P>>, headers: HeaderMap) -> Result<Json<Value>, Fault> {
    app.actor(&headers).await?;
    let format = json!({"contentType":P::MIME,"extension":P::EXTENSION,"maxBytes":MAX_BYTES});
    Ok(Json(json!({"import":[format],"export":[format]})))
}

/// Retain incomplete imports for 24 hours and exported copies for one hour.
pub async fn expire_transfers(db: PgPool) {
    loop {
        for table in ["office_import", "office_export"] {
            let stmt = format!("DELETE FROM {table} WHERE (organization,actor,id) IN
                (SELECT organization,actor,id FROM {table} WHERE expires_at <= now()
                 ORDER BY expires_at LIMIT 256 FOR UPDATE SKIP LOCKED)");
            if sqlx::query(&stmt).execute(&db).await.is_err() {
                eprintln!("Office resource transfer expiry is temporarily unavailable");
            }
        }
        tokio::time::sleep(Duration::from_secs(60)).await;
    }
}
