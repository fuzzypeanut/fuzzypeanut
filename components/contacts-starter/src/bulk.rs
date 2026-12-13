use crate::{actor, books, single, App, Fault, INVALID, MISSING, REPLAY, STALE};
use axum::{Json, extract::{Query, State}, http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response}};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::sync::Arc;
use uuid::Uuid;

pub(crate) const PATH: &str = "/api/v1/plugins/org.fuzzypeanut.contacts/bulk";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Scope { book: Option<Uuid> }

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Selected { id: Uuid, revision: i64 }

#[derive(Deserialize, Serialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum Operation {
    Delete,
    AddGroup { name: String },
    RemoveGroup { name: String },
    AddLabel { name: String },
    RemoveLabel { name: String },
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Change { selection: Vec<Selected>, operation: Operation }

pub(crate) fn normalize_category(name: &str) -> Result<String, Fault> {
    let name = name.trim();
    if name.is_empty() || name.len() > 60 || name.chars().any(|c| c.is_control() || c == ',') {
        return Err(INVALID);
    }
    Ok(name.to_owned())
}

pub(crate) fn normalize_categories(values: &mut Option<Vec<String>>) -> Result<(), Fault> {
    if let Some(values) = values {
        if values.len() > 20 { return Err(INVALID); }
        for name in values.iter_mut() { *name = normalize_category(name)?; }
        values.sort();
        values.dedup();
    }
    Ok(())
}

pub(crate) async fn handle(State(app): State<Arc<App>>, headers: HeaderMap,
    scope: Result<Query<Scope>, axum::extract::rejection::QueryRejection>,
    change: Result<Json<Change>, axum::extract::rejection::JsonRejection>) -> Result<Response, Fault>
{
    let who = actor(&app, &headers).await?;
    let Query(scope) = scope.map_err(|_| INVALID)?;
    let Json(mut change) = change.map_err(|_| INVALID)?;
    let request = single(&headers,"idempotency-key").and_then(|v| Uuid::parse_str(v).ok()).ok_or(INVALID)?;
    change.selection.sort_unstable_by_key(|row| row.id);
    if !(1..=100).contains(&change.selection.len()) || change.selection.iter().any(|row| row.revision < 1)
        || change.selection.windows(2).any(|pair| pair[0].id == pair[1].id)
    { return Err(INVALID); }
    let (action, column, add, name) = match &change.operation {
        Operation::Delete => ("delete", "", false, String::new()),
        Operation::AddGroup {name} => ("add-group", "groups", true, normalize_category(name)?),
        Operation::RemoveGroup {name} => ("remove-group", "groups", false, normalize_category(name)?),
        Operation::AddLabel {name} => ("add-label", "labels", true, normalize_category(name)?),
        Operation::RemoveLabel {name} => ("remove-label", "labels", false, normalize_category(name)?),
    };
    let digest = Sha256::digest(serde_json::to_vec(&(scope.book,&change.selection,action,&name)).map_err(|_| INVALID)?);
    let mut tx = app.db.begin().await?;
    let owner = books::contact_owner(&app,&mut tx,&who,scope.book,true).await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("bulk/{}/{}/{request}", who.organization_id, who.sub)).execute(&mut *tx).await?;
    if let Some((previous, count)) = sqlx::query_as::<_,(Vec<u8>,i32)>(
        "SELECT request_digest,affected FROM contact_bulk_mutation WHERE organization=$1 AND actor=$2 AND request_id=$3")
        .bind(&who.organization_id).bind(who.sub).bind(request).fetch_optional(&mut *tx).await?
    {
        if previous.as_slice() != digest.as_slice() { return Err(REPLAY); }
        return Ok(Json(json!({"affected":count})).into_response());
    }
    let ids:Vec<_> = change.selection.iter().map(|item| item.id).collect();
    let rows:Vec<(Uuid,i64,Vec<String>,Vec<String>)> = sqlx::query_as(
        "SELECT id,revision,groups,labels FROM contact WHERE organization=$1 AND actor=$2 AND book_id IS NOT DISTINCT FROM $3
         AND id=ANY($4) ORDER BY id FOR UPDATE")
        .bind(&who.organization_id).bind(owner).bind(scope.book).bind(&ids).fetch_all(&mut *tx).await?;
    if rows.len() != ids.len() { return Err(MISSING); }
    if rows.iter().zip(&change.selection).any(|(row, selected)| row.1 != selected.revision) { return Err(STALE); }
    let affected = if matches!(change.operation,Operation::Delete) {
        sqlx::query("DELETE FROM contact WHERE organization=$1 AND actor=$2 AND book_id IS NOT DISTINCT FROM $3 AND id=ANY($4)")
            .bind(&who.organization_id).bind(owner).bind(scope.book).bind(&ids).execute(&mut *tx).await?.rows_affected()
    } else {
        if add && rows.iter().any(|row| {
            let values = if column == "groups" { &row.2 } else { &row.3 };
            values.len() >= 20 && !values.contains(&name)
        }) { return Err(Fault(StatusCode::CONFLICT,"CATEGORY_LIMIT","A selected contact has reached its group or label limit.")); }
        let (update, condition) = if add {
            ("array_append", format!("NOT ($5=ANY({column}))"))
        } else {
            ("array_remove", format!("$5=ANY({column})"))
        };
        let sql = format!("UPDATE contact SET {column}={update}({column},$5),revision=revision+1,edited_at=clock_timestamp()
            WHERE organization=$1 AND actor=$2 AND book_id IS NOT DISTINCT FROM $3 AND id=ANY($4) AND {condition}");
        sqlx::query(&sql).bind(&who.organization_id).bind(owner).bind(scope.book).bind(&ids)
            .bind(&name).execute(&mut *tx).await?.rows_affected()
    };
    let affected = affected as i32;
    sqlx::query("INSERT INTO contact_bulk_mutation (organization,actor,request_id,book_id,action,request_digest,affected)
        VALUES ($1,$2,$3,$4,$5,$6,$7)")
        .bind(&who.organization_id).bind(who.sub).bind(request).bind(scope.book).bind(action)
        .bind(digest.as_slice()).bind(affected).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(json!({"affected":affected})).into_response())
}
