use crate::{actor, single, App, Claims, Fault, DENIED, INVALID, MISSING, REPLAY, REVISION, STALE, UNAVAILABLE};
use axum::{Json, body::Bytes, extract::{Query, State}, http::{HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response}};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{PgConnection, PgPool};
use std::sync::Arc;
use uuid::Uuid;

pub(crate) const PATH: &str = "/api/v1/plugins/org.example.contacts/books";

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
struct Book {
    id: Uuid,
    name: String,
    access: String,
    revision: i64,
    owned: bool,
}

pub(crate) async fn contact_owner(db: &mut PgConnection, who: &Claims, id: Option<Uuid>, write: bool) -> Result<Uuid, Fault> {
    let Some(id) = id else { return Ok(who.sub); };
    // Keep the sharing decision stable until the contact transaction finishes.
    let (owner, access): (Uuid, String) = sqlx::query_as(
        "SELECT owner,access FROM address_book WHERE organization=$1 AND id=$2 AND (owner=$3 OR access<>'private') FOR SHARE")
        .bind(&who.organization_id).bind(id).bind(who.sub).fetch_optional(db).await?.ok_or(MISSING)?;
    if write && owner != who.sub && access != "edit" { return Err(DENIED); }
    Ok(owner)
}

async fn listing(db: &PgPool, who: &Claims) -> Result<Response, Fault> {
    let books: Vec<Book> = sqlx::query_as("SELECT id,name,access,revision,owner=$2 AS owned FROM address_book
        WHERE organization=$1 AND (owner=$2 OR access<>'private') ORDER BY lower(name),id LIMIT 501")
        .bind(&who.organization_id).bind(who.sub).fetch_all(db).await?;
    if books.len() > 500 { return Err(UNAVAILABLE); }
    Ok(Json(json!({"items":books})).into_response())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Lookup { id: Option<Uuid> }

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Access { Private, View, Edit }

impl Access {
    fn value(&self) -> &'static str {
        match self { Self::Private => "private", Self::View => "view", Self::Edit => "edit" }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Change { name: String, access: Access }

async fn change(db: &PgPool, who: &Claims, method: Method, id: Option<Uuid>, headers: &HeaderMap, body: Bytes) -> Result<Response, Fault> {
    let (action, expected, status) = match (&method, id) {
        (&Method::POST, None) => ("create", None, StatusCode::CREATED),
        (&Method::PUT, Some(_)) => {
            let expected = single(headers, "if-match").ok_or(REVISION)?.strip_prefix('"')
                .and_then(|v| v.strip_suffix('"')).and_then(|v| v.parse::<i64>().ok()).filter(|v| *v > 0).ok_or(INVALID)?;
            ("edit", Some(expected), StatusCode::OK)
        }
        _ => return Err(INVALID),
    };
    if !single(headers, "content-type").is_some_and(|value| value.split(';').next() == Some("application/json")) {
        return Err(INVALID);
    }
    let input: Change = serde_json::from_slice(&body).map_err(|_| INVALID)?;
    let name = input.name.trim();
    if name.is_empty() || name.len() > 100 || name.chars().any(char::is_control) { return Err(INVALID); }
    let request = single(headers,"idempotency-key").and_then(|v| Uuid::parse_str(v).ok()).ok_or(INVALID)?;
    let digest = Sha256::digest(serde_json::to_vec(&(action,id,expected,name,&input.access)).map_err(|_| INVALID)?);
    let mut tx = db.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("books/{}/{request}",who.organization_id)).execute(&mut *tx).await?;
    if let Some((previous, result)) = sqlx::query_as::<_,(Vec<u8>,sqlx::types::Json<Value>)>(
        "SELECT request_digest,result FROM address_book_mutation WHERE organization=$1 AND actor=$2 AND request_id=$3")
        .bind(&who.organization_id).bind(who.sub).bind(request).fetch_optional(&mut *tx).await?
    {
        if previous.as_slice() != digest.as_slice() { return Err(REPLAY); }
        return Ok((status,Json(result.0)).into_response());
    }
    let book: Book = if let Some(id) = id {
        let revision: i64 = sqlx::query_scalar("SELECT revision FROM address_book WHERE organization=$1 AND id=$2 AND owner=$3 FOR UPDATE")
            .bind(&who.organization_id).bind(id).bind(who.sub).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
        if Some(revision) != expected { return Err(STALE); }
        sqlx::query_as("UPDATE address_book SET name=$4,access=$5,revision=revision+1
            WHERE organization=$1 AND id=$2 AND owner=$3 RETURNING id,name,access,revision,true AS owned")
            .bind(&who.organization_id).bind(id).bind(who.sub).bind(name).bind(input.access.value()).fetch_one(&mut *tx).await?
    } else {
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
            .bind(format!("book-limit/{}",who.organization_id)).execute(&mut *tx).await?;
        let count: i64 = sqlx::query_scalar("SELECT count(*) FROM address_book WHERE organization=$1")
            .bind(&who.organization_id).fetch_one(&mut *tx).await?;
        if count >= 500 { return Err(Fault(StatusCode::CONFLICT,"BOOK_LIMIT","The organization has reached its address-book limit.")); }
        sqlx::query_as("INSERT INTO address_book (organization,id,owner,name,access) VALUES ($1,$2,$3,$4,$5)
            RETURNING id,name,access,revision,true AS owned")
            .bind(&who.organization_id).bind(Uuid::new_v4()).bind(who.sub).bind(name)
            .bind(input.access.value()).fetch_one(&mut *tx).await?
    };
    let result = serde_json::to_value(&book).map_err(|_| UNAVAILABLE)?;
    sqlx::query("INSERT INTO address_book_mutation (organization,actor,request_id,book_id,action,request_digest,result)
        VALUES ($1,$2,$3,$4,$5,$6,$7)")
        .bind(&who.organization_id).bind(who.sub).bind(request).bind(book.id).bind(action)
        .bind(digest.as_slice()).bind(&result).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok((status,Json(result)).into_response())
}

pub(crate) async fn handle(State(app): State<Arc<App>>, method: Method, headers: HeaderMap,
    lookup: Result<Query<Lookup>, axum::extract::rejection::QueryRejection>, body: Bytes) -> Result<Response, Fault>
{
    let who = actor(&app, &headers).await?;
    let Query(lookup) = lookup.map_err(|_| INVALID)?;
    if method == Method::GET && lookup.id.is_none() { listing(&app.db, &who).await }
    else { change(&app.db, &who, method, lookup.id, &headers, body).await }
}
