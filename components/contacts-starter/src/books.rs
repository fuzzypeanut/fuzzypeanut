use crate::{actor, sharing, single, App, Claims, Fault, DENIED, INVALID, MISSING, REPLAY, REVISION, STALE, UNAVAILABLE};
use axum::{Json, body::Bytes, extract::{Query, State}, http::{HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response}};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::PgConnection;
use std::sync::Arc;
use uuid::Uuid;

pub(crate) const PATH: &str = "/api/v1/plugins/org.fuzzypeanut.contacts/books";

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
struct Book {
    id: Uuid,
    name: String,
    access: String,
    revision: i64,
    owned: bool,
    role: String,
}

/// A caller's role on one book. The order is meaningful: a higher role includes every lower one.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Role { View, Edit, Owner }

impl Role {
    pub(crate) fn parse(value: &str) -> Result<Self, Fault> {
        match value { "view" => Ok(Self::View), "edit" => Ok(Self::Edit), _ => Err(UNAVAILABLE) }
    }
    pub(crate) fn value(self) -> &'static str {
        match self { Self::View => "view", Self::Edit => "edit", Self::Owner => "owner" }
    }
}

/// Row lock taken on the book while deciding access.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Lock { None, Share, Update }

/// The book's owner and the caller's current role. `None` is the caller's personal book. Effective role is the
/// highest of the organization-wide setting, a direct grant and a grant to a group the caller belongs to now; a
/// book without grants therefore keeps exactly its pre-sharing behavior. Nothing is cached: every request decides
/// again, so removed grants, group withdrawal and suspension take effect on the next request.
pub(crate) async fn access(app: &App, db: &mut PgConnection, who: &Claims, id: Option<Uuid>, lock: Lock)
    -> Result<(Uuid, Role), Fault>
{
    let Some(id) = id else { return Ok((who.sub, Role::Owner)); };
    let locking = match lock { Lock::None => "", Lock::Share => " FOR SHARE", Lock::Update => " FOR UPDATE" };
    let (owner, access, direct): (Uuid, String, Option<String>) = sqlx::query_as(&format!(
        "SELECT b.owner,b.access,(SELECT g.role FROM address_book_grant g
            WHERE g.organization=b.organization AND g.book_id=b.id AND g.grantee=$3)
         FROM address_book b WHERE b.organization=$1 AND b.id=$2{locking}"))
        .bind(&who.organization_id).bind(id).bind(who.sub).fetch_optional(&mut *db).await?.ok_or(MISSING)?;
    if owner == who.sub { return Ok((owner, Role::Owner)); }
    let mut role = [Some(access.as_str()), direct.as_deref()].into_iter().flatten()
        .filter(|value| *value != "private").map(Role::parse).collect::<Result<Vec<_>, _>>()?.into_iter().max();
    if role < Some(Role::Edit) {
        // Ask Authorization only about groups that could raise the role.
        let groups: Vec<(String, String)> = sqlx::query_as(
            "SELECT group_id,role FROM address_book_group_grant WHERE organization=$1 AND book_id=$2 ORDER BY group_id")
            .bind(&who.organization_id).bind(id).fetch_all(&mut *db).await?;
        let mut candidates = Vec::new();
        for (group, value) in groups {
            if Some(Role::parse(&value)?) > role { candidates.push((group, Role::parse(&value)?)); }
        }
        if !candidates.is_empty() {
            let ids: Vec<String> = candidates.iter().map(|(group, _)| group.clone()).collect();
            let matched = sharing::matching_groups(app, who, &ids).await?;
            role = role.max(candidates.into_iter().filter(|(group, _)| matched.contains(group)).map(|(_, role)| role).max());
        }
    }
    Ok((owner, role.ok_or(MISSING)?))
}

/// The owner whose rows hold the book's contacts, after requiring write access when `write` is set.
pub(crate) async fn contact_owner(app: &App, db: &mut PgConnection, who: &Claims, id: Option<Uuid>, write: bool) -> Result<Uuid, Fault> {
    // Keep the sharing decision stable until the contact transaction finishes.
    let (owner, role) = access(app, db, who, id, Lock::Share).await?;
    if write && role < Role::Edit { return Err(DENIED); }
    Ok(owner)
}

async fn listing(app: &App, who: &Claims) -> Result<Response, Fault> {
    let mut db = app.db.acquire().await?;
    let groups = sharing::received(app, &mut db, who).await?;
    let books: Vec<Book> = sqlx::query_as("SELECT b.id,b.name,b.access,b.revision,b.owner=$2 AS owned,
            CASE WHEN b.owner=$2 THEN 'owner'
                 WHEN b.access='edit'
                   OR EXISTS (SELECT FROM address_book_grant g WHERE g.organization=b.organization AND g.book_id=b.id
                       AND g.grantee=$2 AND g.role='edit')
                   OR EXISTS (SELECT FROM address_book_group_grant g WHERE g.organization=b.organization AND g.book_id=b.id
                       AND g.group_id=ANY($3) AND g.role='edit') THEN 'edit'
                 ELSE 'view' END AS role
        FROM address_book b
        WHERE b.organization=$1 AND (b.owner=$2 OR b.access<>'private'
            OR EXISTS (SELECT FROM address_book_grant g WHERE g.organization=b.organization AND g.book_id=b.id AND g.grantee=$2)
            OR EXISTS (SELECT FROM address_book_group_grant g WHERE g.organization=b.organization AND g.book_id=b.id
                AND g.group_id=ANY($3)))
        ORDER BY lower(b.name),b.id LIMIT 501")
        .bind(&who.organization_id).bind(who.sub).bind(&groups).fetch_all(&mut *db).await?;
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

async fn change(app: &App, who: &Claims, method: Method, id: Option<Uuid>, headers: &HeaderMap, body: Bytes) -> Result<Response, Fault> {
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
    let mut tx = app.db.begin().await?;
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
        let revision = owned_revision(app, &mut tx, who, id).await?;
        if Some(revision) != expected { return Err(STALE); }
        sqlx::query_as("UPDATE address_book SET name=$4,access=$5,revision=revision+1
            WHERE organization=$1 AND id=$2 AND owner=$3 RETURNING id,name,access,revision,true AS owned,'owner' AS role")
            .bind(&who.organization_id).bind(id).bind(who.sub).bind(name).bind(input.access.value()).fetch_one(&mut *tx).await?
    } else {
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
            .bind(format!("book-limit/{}",who.organization_id)).execute(&mut *tx).await?;
        let count: i64 = sqlx::query_scalar("SELECT count(*) FROM address_book WHERE organization=$1")
            .bind(&who.organization_id).fetch_one(&mut *tx).await?;
        if count >= 500 { return Err(Fault(StatusCode::CONFLICT,"BOOK_LIMIT","The organization has reached its address-book limit.")); }
        sqlx::query_as("INSERT INTO address_book (organization,id,owner,name,access) VALUES ($1,$2,$3,$4,$5)
            RETURNING id,name,access,revision,true AS owned,'owner' AS role")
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

/// The current revision of a book only its owner may change. Visible non-owners are refused; others never see it.
async fn owned_revision(app: &App, db: &mut PgConnection, who: &Claims, id: Uuid) -> Result<i64, Fault> {
    let (_, role) = access(app, db, who, Some(id), Lock::Update).await?;
    if role != Role::Owner { return Err(DENIED); }
    Ok(sqlx::query_scalar("SELECT revision FROM address_book WHERE organization=$1 AND id=$2")
        .bind(&who.organization_id).bind(id).fetch_one(db).await?)
}

/// Delete an empty book. Its grants go with it; contacts must be moved or deleted first.
async fn remove(app: &App, who: &Claims, id: Option<Uuid>, headers: &HeaderMap, body: Bytes) -> Result<Response, Fault> {
    let id = id.ok_or(INVALID)?;
    if !body.is_empty() { return Err(INVALID); }
    let expected = single(headers, "if-match").ok_or(REVISION)?.strip_prefix('"')
        .and_then(|v| v.strip_suffix('"')).and_then(|v| v.parse::<i64>().ok()).filter(|v| *v > 0).ok_or(INVALID)?;
    let request = single(headers,"idempotency-key").and_then(|v| Uuid::parse_str(v).ok()).ok_or(INVALID)?;
    let digest = Sha256::digest(serde_json::to_vec(&("delete",id,expected)).map_err(|_| INVALID)?);
    let mut tx = app.db.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("books/{}/{request}",who.organization_id)).execute(&mut *tx).await?;
    if let Some((previous, result)) = sqlx::query_as::<_,(Vec<u8>,sqlx::types::Json<Value>)>(
        "SELECT request_digest,result FROM address_book_mutation WHERE organization=$1 AND actor=$2 AND request_id=$3")
        .bind(&who.organization_id).bind(who.sub).bind(request).fetch_optional(&mut *tx).await?
    {
        if previous.as_slice() != digest.as_slice() { return Err(REPLAY); }
        return Ok(Json(result.0).into_response());
    }
    // The row lock waits for contact writes that hold the book FOR SHARE, so the emptiness check is final.
    if owned_revision(app, &mut tx, who, id).await? != expected { return Err(STALE); }
    let occupied: bool = sqlx::query_scalar("SELECT EXISTS (SELECT FROM contact WHERE organization=$1 AND actor=$2 AND book_id=$3)")
        .bind(&who.organization_id).bind(who.sub).bind(id).fetch_one(&mut *tx).await?;
    if occupied {
        return Err(Fault(StatusCode::CONFLICT, "BOOK_NOT_EMPTY", "Move or delete this address book's contacts first."));
    }
    sqlx::query("DELETE FROM address_book WHERE organization=$1 AND id=$2 AND owner=$3")
        .bind(&who.organization_id).bind(id).bind(who.sub).execute(&mut *tx).await?;
    let result = json!({"deleted":true});
    sqlx::query("INSERT INTO address_book_mutation (organization,actor,request_id,book_id,action,request_digest,result)
        VALUES ($1,$2,$3,$4,'delete',$5,$6)")
        .bind(&who.organization_id).bind(who.sub).bind(request).bind(id).bind(digest.as_slice()).bind(&result)
        .execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(result).into_response())
}

pub(crate) async fn handle(State(app): State<Arc<App>>, method: Method, headers: HeaderMap,
    lookup: Result<Query<Lookup>, axum::extract::rejection::QueryRejection>, body: Bytes) -> Result<Response, Fault>
{
    let who = actor(&app, &headers).await?;
    let Query(lookup) = lookup.map_err(|_| INVALID)?;
    if method == Method::GET && lookup.id.is_none() { listing(&app, &who).await }
    else if method == Method::DELETE { remove(&app, &who, lookup.id, &headers, body).await }
    else { change(&app, &who, method, lookup.id, &headers, body).await }
}
