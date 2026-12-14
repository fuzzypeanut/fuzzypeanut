//! Named address-book grants: owner-only discovery, listing and changes through the platform recipient directory,
//! and live group-membership checks for books shared with a group.
use crate::{actor, books::{self, Lock, Role}, single, App, Claims, Fault, ACTION, DENIED, INVALID, PLUGIN, REPLAY,
    REVISION, STALE, UNAVAILABLE};
use axum::{Json, body::Bytes, extract::{Query, State}, http::{HeaderMap, Method, StatusCode}};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use uuid::Uuid;

pub(crate) const PATH: &str = "/api/v1/plugins/org.fuzzypeanut.contacts/books/shares";
pub(crate) const SEARCH: &str = "/api/v1/plugins/org.fuzzypeanut.contacts/books/shares/search";
const RESOURCE_TYPE: &str = "address-book";
const PERSON_LIMIT: i64 = 100;
const GROUP_LIMIT: i64 = 32;
const CANDIDATE_LIMIT: usize = 128;
pub(crate) const SHARING_LIMIT: Fault = Fault(StatusCode::UNPROCESSABLE_ENTITY, "SHARING_LIMIT",
    "Too many address books are shared with groups in this organization.");

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GroupDecision { matched_group_ids: Vec<String> }

fn route_check(who: &Claims) -> Value {
    json!({"organizationId":who.organization_id,"action":ACTION,
        "resource":{"organizationId":who.organization_id,"owner":PLUGIN,"type":"platform.route","id":"personal",
            "capabilityVersion":"1.0.0"}})
}

/// The subset of `candidates` the caller currently belongs to, decided by Authorization on every call.
pub(crate) async fn matching_groups(app: &App, who: &Claims, candidates: &[String]) -> Result<Vec<String>, Fault> {
    let mut matching = Vec::new();
    for group_ids in candidates.chunks(32) {
        let body = json!({"check":route_check(who),"groupIds":group_ids});
        let result: GroupDecision = app.authorization.request(Method::POST,
            "/api/v1/authorization/group-membership/check", &who.delegation, Some(&body), None).await
            .map_err(|error| match error {
                fuzzypeanut_sdk::Error::Api { status: 401 | 403, .. } => DENIED,
                _ => UNAVAILABLE,
            })?;
        if result.matched_group_ids.iter().any(|id| !group_ids.contains(id)) { return Err(UNAVAILABLE); }
        matching.extend(result.matched_group_ids);
    }
    Ok(matching)
}

/// Groups the caller belongs to among those holding grants on books owned by someone else.
pub(crate) async fn received(app: &App, db: &mut sqlx::PgConnection, who: &Claims) -> Result<Vec<String>, Fault> {
    let candidates: Vec<String> = sqlx::query_scalar("SELECT DISTINCT group_id FROM address_book_group_grant
        WHERE organization=$1 AND owner<>$2 ORDER BY group_id LIMIT $3")
        .bind(&who.organization_id).bind(who.sub).bind(CANDIDATE_LIMIT as i64 + 1).fetch_all(db).await?;
    if candidates.len() > CANDIDATE_LIMIT { return Err(SHARING_LIMIT); }
    matching_groups(app, who, &candidates).await
}

async fn directory(app: &App, who: &Claims, book: Uuid, operation: Value) -> Result<Value, Fault> {
    let claims = who.delegation.split('.').nth(1).ok_or(DENIED)?;
    let claims: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(claims).map_err(|_| DENIED)?).map_err(|_| DENIED)?;
    let delegation_id = claims["jti"].as_str().ok_or(DENIED)?;
    let body = json!({"delegation":who.delegation,"check":route_check(who),"resourceType":RESOURCE_TYPE,
        "resourceId":book,"operation":operation});
    let now = chrono::Utc::now().timestamp();
    let message = format!("{}.{}", URL_SAFE_NO_PAD.encode(br#"{"alg":"EdDSA","typ":"JWT"}"#),
        URL_SAFE_NO_PAD.encode(serde_json::to_vec(&json!({
            "iss":app.principal,"sub":app.principal,"aud":"fp.authorization","iat":now,"nbf":now,"exp":now+5,
            "jti":Uuid::new_v4(),"scope":"authorization:sharing-directory","delegation_id":delegation_id,
            "command_digest":URL_SAFE_NO_PAD.encode(Sha256::digest(serde_json::to_vec(&body).map_err(|_| INVALID)?)),
        })).map_err(|_| INVALID)?));
    let proof = format!("{message}.{}", URL_SAFE_NO_PAD.encode(app.readiness.sign(message.as_bytes())));
    app.authorization.request(Method::POST, "/api/v1/authorization/sharing-directory", &proof, Some(&body), None)
        .await.map_err(|error| match error {
            fuzzypeanut_sdk::Error::Api { status: 400, .. } => INVALID,
            fuzzypeanut_sdk::Error::Api { status: 401 | 403, .. } => DENIED,
            fuzzypeanut_sdk::Error::Api { status: 429, .. } =>
                Fault(StatusCode::TOO_MANY_REQUESTS, "DIRECTORY_RATE_LIMITED", "Wait a moment before searching again."),
            _ => UNAVAILABLE,
        })
}

/// Only the owner manages a book's grants; other visible roles are refused and invisible books stay hidden.
async fn owned(app: &App, db: &mut sqlx::PgConnection, who: &Claims, book: Uuid, lock: Lock) -> Result<(), Fault> {
    let (_, role) = books::access(app, db, who, Some(book), lock).await?;
    if role != Role::Owner { return Err(DENIED); }
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Search { book_id: Uuid, query: String, cursor: Option<String> }

pub(crate) async fn search(State(app): State<Arc<App>>, headers: HeaderMap, body: Bytes) -> Result<Json<Value>, Fault> {
    let who = actor(&app, &headers).await?;
    let search: Search = serde_json::from_slice(&body).map_err(|_| INVALID)?;
    let mut db = app.db.acquire().await?;
    owned(&app, &mut db, &who, search.book_id, Lock::None).await?;
    drop(db);
    let mut page = directory(&app, &who, search.book_id,
        json!({"kind":"search","query":search.query,"cursor":search.cursor})).await?;
    let me = who.sub.to_string();
    page["items"].as_array_mut().ok_or(UNAVAILABLE)?.retain(|item| item["kind"] != "account" || item["id"] != me);
    Ok(Json(page))
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Grant {
    book_id: Uuid,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    grantee_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    group_id: Option<String>,
    role: Option<Role>,
}

fn target(grant: &Grant) -> Value {
    match grant.grantee_id {
        Some(id) => json!({"kind":"account","id":id}),
        None => json!({"kind":"group","id":grant.group_id}),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Resolved {
    #[serde(flatten)]
    grant: Grant,
    #[serde(skip_serializing_if = "Option::is_none")]
    display_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    disambiguator: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Scope { book: Uuid }

pub(crate) async fn list(State(app): State<Arc<App>>, headers: HeaderMap,
    scope: Result<Query<Scope>, axum::extract::rejection::QueryRejection>) -> Result<Json<Value>, Fault>
{
    let who = actor(&app, &headers).await?;
    let Query(Scope { book }) = scope.map_err(|_| INVALID)?;
    let mut tx = app.db.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").execute(&mut *tx).await?;
    owned(&app, &mut tx, &who, book, Lock::None).await?;
    let people: Vec<(Uuid, String)> = sqlx::query_as("SELECT grantee,role FROM address_book_grant
        WHERE organization=$1 AND book_id=$2 ORDER BY grantee").bind(&who.organization_id).bind(book).fetch_all(&mut *tx).await?;
    let groups: Vec<(String, String)> = sqlx::query_as("SELECT group_id,role FROM address_book_group_grant
        WHERE organization=$1 AND book_id=$2 ORDER BY group_id").bind(&who.organization_id).bind(book).fetch_all(&mut *tx).await?;
    let revision: i64 = sqlx::query_scalar("SELECT share_revision FROM address_book WHERE organization=$1 AND id=$2")
        .bind(&who.organization_id).bind(book).fetch_one(&mut *tx).await?;
    tx.commit().await?;
    let mut grants = Vec::with_capacity(people.len() + groups.len());
    for (id, role) in people {
        grants.push(Grant { book_id: book, grantee_id: Some(id), group_id: None, role: Some(Role::parse(&role)?) });
    }
    for (id, role) in groups {
        grants.push(Grant { book_id: book, grantee_id: None, group_id: Some(id), role: Some(Role::parse(&role)?) });
    }
    let mut resolved = Vec::with_capacity(grants.len());
    for batch in grants.chunks(25) {
        let recipients: Vec<_> = batch.iter().map(target).collect();
        // A label the directory cannot resolve now is shown as unavailable; the stored grant stays removable.
        let answer = directory(&app, &who, book, json!({"kind":"resolve","recipients":recipients})).await.ok();
        let labels = answer.as_ref().and_then(|value| value["items"].as_array());
        for (grant, recipient) in batch.iter().zip(recipients) {
            let label = labels.and_then(|rows| rows.iter().find(|row| row["kind"] == recipient["kind"] && row["id"] == recipient["id"]));
            resolved.push(Resolved {
                grant: grant.clone(),
                display_name: label.and_then(|row| row["displayName"].as_str()).map(str::to_owned),
                disambiguator: label.and_then(|row| row["disambiguator"].as_str()).map(str::to_owned),
            });
        }
    }
    Ok(Json(json!({"revision":revision,"grants":resolved})))
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Write { revision: i64, grant: Grant }

pub(crate) async fn change(State(app): State<Arc<App>>, headers: HeaderMap, body: Bytes) -> Result<Json<Value>, Fault> {
    let who = actor(&app, &headers).await?;
    if !single(&headers, "content-type").is_some_and(|value| value.split(';').next() == Some("application/json")) {
        return Err(INVALID);
    }
    let Write { revision: expected, grant } = serde_json::from_slice(&body).map_err(|_| INVALID)?;
    let next = expected.checked_add(1).filter(|_| expected >= 0).ok_or(INVALID)?;
    if single(&headers, "if-match").ok_or(REVISION)? != format!("\"{expected}\"") { return Err(INVALID); }
    let request = single(&headers, "idempotency-key").and_then(|v| Uuid::parse_str(v).ok()).ok_or(INVALID)?;
    if grant.grantee_id.is_some() == grant.group_id.is_some() || grant.grantee_id.is_some_and(|id| id.is_nil())
        || grant.group_id.as_ref().is_some_and(|id| id.is_empty() || id.len() > 128 || id.chars().any(char::is_control))
        || grant.grantee_id == Some(who.sub) || grant.role == Some(Role::Owner)
    {
        return Err(INVALID);
    }
    let digest = Sha256::digest(serde_json::to_vec(&Write { revision: expected, grant: grant.clone() }).map_err(|_| INVALID)?);
    let book = grant.book_id;
    let mut tx = app.db.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("books/{}/{request}", who.organization_id)).execute(&mut *tx).await?;
    // Lock the book row: contact writes hold it FOR SHARE, so a grant change and a write never interleave.
    owned(&app, &mut tx, &who, book, Lock::Update).await?;
    if let Some((previous, result)) = sqlx::query_as::<_, (Vec<u8>, sqlx::types::Json<Value>)>(
        "SELECT request_digest,result FROM address_book_mutation WHERE organization=$1 AND actor=$2 AND request_id=$3")
        .bind(&who.organization_id).bind(who.sub).bind(request).fetch_optional(&mut *tx).await?
    {
        if previous.as_slice() != digest.as_slice() { return Err(REPLAY); }
        return Ok(Json(result.0));
    }
    if grant.role.is_some() {
        // Search results grant nothing: the typed target's eligibility is rechecked on every save.
        let decision = directory(&app, &who, book, json!({"kind":"validate","recipient":target(&grant)})).await?;
        if decision["eligible"] != true { return Err(DENIED); }
    }
    let bumped = sqlx::query("UPDATE address_book SET share_revision=$4 WHERE organization=$1 AND id=$2 AND owner=$3 AND share_revision=$5")
        .bind(&who.organization_id).bind(book).bind(who.sub).bind(next).bind(expected).execute(&mut *tx).await?.rows_affected();
    if bumped == 0 { return Err(STALE); }
    match (&grant.group_id, grant.role) {
        (Some(group), Some(role)) => {
            // The group must be admitted for live membership checks, or the grant could never be honored.
            matching_groups(&app, &who, std::slice::from_ref(group)).await?;
            let allowed: bool = sqlx::query_scalar("SELECT count(*) < $4 OR coalesce(bool_or(group_id=$3),false)
                FROM address_book_group_grant WHERE organization=$1 AND book_id=$2")
                .bind(&who.organization_id).bind(book).bind(group).bind(GROUP_LIMIT).fetch_one(&mut *tx).await?;
            if !allowed { return Err(Fault(StatusCode::CONFLICT, "GRANT_LIMIT", "This address book has 32 group grants.")); }
            sqlx::query("INSERT INTO address_book_group_grant (organization,book_id,owner,group_id,role) VALUES ($1,$2,$3,$4,$5)
                ON CONFLICT (organization,book_id,group_id) DO UPDATE SET role=EXCLUDED.role")
                .bind(&who.organization_id).bind(book).bind(who.sub).bind(group).bind(role.value()).execute(&mut *tx).await?;
        }
        (Some(group), None) => {
            sqlx::query("DELETE FROM address_book_group_grant WHERE organization=$1 AND book_id=$2 AND group_id=$3")
                .bind(&who.organization_id).bind(book).bind(group).execute(&mut *tx).await?;
        }
        (None, Some(role)) => {
            let allowed: bool = sqlx::query_scalar("SELECT count(*) < $4 OR coalesce(bool_or(grantee=$3),false)
                FROM address_book_grant WHERE organization=$1 AND book_id=$2")
                .bind(&who.organization_id).bind(book).bind(grant.grantee_id).bind(PERSON_LIMIT).fetch_one(&mut *tx).await?;
            if !allowed { return Err(Fault(StatusCode::CONFLICT, "GRANT_LIMIT", "This address book has 100 person grants.")); }
            sqlx::query("INSERT INTO address_book_grant (organization,book_id,owner,grantee,role) VALUES ($1,$2,$3,$4,$5)
                ON CONFLICT (organization,book_id,grantee) DO UPDATE SET role=EXCLUDED.role")
                .bind(&who.organization_id).bind(book).bind(who.sub).bind(grant.grantee_id).bind(role.value()).execute(&mut *tx).await?;
        }
        (None, None) => {
            sqlx::query("DELETE FROM address_book_grant WHERE organization=$1 AND book_id=$2 AND grantee=$3")
                .bind(&who.organization_id).bind(book).bind(grant.grantee_id).execute(&mut *tx).await?;
        }
    }
    let result = json!({"revision":next});
    sqlx::query("INSERT INTO address_book_mutation (organization,actor,request_id,book_id,action,request_digest,result)
        VALUES ($1,$2,$3,$4,'share',$5,$6)")
        .bind(&who.organization_id).bind(who.sub).bind(request).bind(book).bind(digest.as_slice()).bind(&result)
        .execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(result))
}
