use crate::{actor, books, bulk, App, Fault, INVALID};
use axum::{Json, extract::{Query, State}, http::HeaderMap};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

pub(crate) const PATH: &str = "/api/v1/plugins/org.fuzzypeanut.contacts/categories";

pub(crate) fn filters(single: Option<String>, multiple: Option<String>) -> Result<Vec<String>, Fault> {
    let values = match (single, multiple) {
        (Some(_), Some(_)) => return Err(INVALID),
        (Some(value), None) => vec![bulk::normalize_category(&value)?],
        (None, Some(values)) => values.split(',').map(bulk::normalize_category).collect::<Result<_,_>>()?,
        (None, None) => Vec::new(),
    };
    let mut normalized = Some(values);
    bulk::normalize_categories(&mut normalized)?;
    Ok(normalized.unwrap_or_default())
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Kind { Group, Label }

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Search {
    book: Option<Uuid>,
    kind: Kind,
    q: Option<String>,
}

pub(crate) async fn suggest(
    State(app): State<Arc<App>>, headers: HeaderMap, Query(search): Query<Search>,
) -> Result<Json<Value>, Fault> {
    let who = actor(&app, &headers).await?;
    let text = search.q.as_deref().unwrap_or("").trim();
    if text.len() > 60 || text.chars().any(char::is_control) { return Err(INVALID); }
    let pattern = format!("%{}%", text.replace('!', "!!").replace('%', "!%").replace('_', "!_"));
    let categories = match search.kind { Kind::Group => "groups", Kind::Label => "labels" };
    let mut tx = app.db.begin().await?;
    let owner = books::contact_owner(&app,&mut tx,&who, search.book, false).await?;
    let sql = format!("SELECT DISTINCT names.name FROM contact CROSS JOIN LATERAL unnest({categories}) AS names(name)
        WHERE organization=$1 AND actor=$2 AND book_id IS NOT DISTINCT FROM $3 AND names.name ILIKE $4 ESCAPE '!'
        ORDER BY names.name LIMIT 20");
    let items: Vec<String> = sqlx::query_scalar(&sql).bind(&who.organization_id).bind(owner)
        .bind(search.book).bind(pattern).fetch_all(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(json!({"items":items})))
}
