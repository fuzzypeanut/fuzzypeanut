use crate::{actor,books,App,Fault,INVALID};
use axum::{Json,extract::{Query,State},http::HeaderMap,response::{IntoResponse,Response}};
use serde::{Deserialize,Serialize};
use serde_json::json;
use std::sync::Arc;
use uuid::Uuid;

pub(crate) const PATH:&str="/api/v1/plugins/org.fuzzypeanut.contacts/suggestions";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Lookup { book:Option<Uuid>, q:String }

#[derive(Serialize,sqlx::FromRow)]
#[serde(rename_all="camelCase")]
struct Suggestion { contact_id:Uuid, name:String, email:String }

pub(crate) async fn find(State(app):State<Arc<App>>,headers:HeaderMap,Query(query):Query<Lookup>)->Result<Response,Fault>{
    let who=actor(&app,&headers).await?;
    let phrase=query.q.trim();
    if !(2..=160).contains(&phrase.len()) || phrase.chars().any(char::is_control) {return Err(INVALID)}
    let pattern=format!("%{}%",phrase.replace('!',"!!").replace('%',"!%").replace('_',"!_"));
    let mut tx=app.db.begin().await?;
    let owner=books::contact_owner(&app,&mut tx,&who,query.book,false).await?;
    let items:Vec<Suggestion>=sqlx::query_as("SELECT c.id AS contact_id,c.name,address.email FROM contact c
        CROSS JOIN LATERAL (
          SELECT DISTINCT email FROM (
            SELECT c.email AS email UNION ALL
            SELECT value->>'value' FROM jsonb_array_elements(coalesce(c.profile->'emails','[]'))
          ) candidates WHERE email<>'' AND (c.name ILIKE $4 ESCAPE '!' OR email ILIKE $4 ESCAPE '!')
        ) address WHERE c.organization=$1 AND c.actor=$2 AND c.book_id IS NOT DISTINCT FROM $3
        ORDER BY lower(c.name),c.id,address.email LIMIT 20")
        .bind(&who.organization_id).bind(owner).bind(query.book).bind(pattern).fetch_all(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(json!({"items":items})).into_response())
}
