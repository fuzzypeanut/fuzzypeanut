use crate::{actor, books, single, App, Contact, Fault, Fields, INVALID, MISSING, REPLAY, STALE, UNAVAILABLE};
use crate::profile::Profile;
use axum::{Json, extract::{Query, State}, http::HeaderMap, response::{IntoResponse, Response}};
use serde::{Deserialize,Serialize};
use serde_json::json;
use sha2::{Digest,Sha256};
use std::{collections::BTreeSet,sync::Arc};
use uuid::Uuid;

pub(crate) const DUPLICATES: &str = "/api/v1/plugins/org.fuzzypeanut.contacts/duplicates";
pub(crate) const MERGE: &str = "/api/v1/plugins/org.fuzzypeanut.contacts/merge";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Scope { book: Option<Uuid> }

pub(crate) async fn list(State(app): State<Arc<App>>, headers: HeaderMap, Query(scope): Query<Scope>) -> Result<Response, Fault> {
    let who=actor(&app,&headers).await?;
    let mut tx=app.db.begin().await?;
    let owner=books::contact_owner(&app,&mut tx,&who,scope.book,false).await?;
    let pairs:Vec<(Uuid,Uuid)>=sqlx::query_as("WITH scoped AS (
        SELECT id,lower(name) AS name, nullif(lower(email),'') AS email FROM contact
        WHERE organization=$1 AND actor=$2 AND book_id IS NOT DISTINCT FROM $3
    ), adjacent AS (
        SELECT id,lead(id) OVER (PARTITION BY name ORDER BY id) AS next FROM scoped
        UNION
        SELECT id,lead(id) OVER (PARTITION BY email ORDER BY id) AS next FROM scoped WHERE email IS NOT NULL
    ) SELECT id,next FROM adjacent WHERE next IS NOT NULL ORDER BY id,next LIMIT 50")
        .bind(&who.organization_id).bind(owner).bind(scope.book).fetch_all(&mut *tx).await?;
    let mut results=Vec::new();
    for (left,right) in pairs {
        let rows:Vec<Contact>=sqlx::query_as("SELECT id,name,email,telephone,revision FROM contact
            WHERE organization=$1 AND actor=$2 AND book_id IS NOT DISTINCT FROM $3 AND id=ANY($4) ORDER BY id")
            .bind(&who.organization_id).bind(owner).bind(scope.book).bind(vec![left,right]).fetch_all(&mut *tx).await?;
        if rows.len()==2 {results.push(rows);}
    }
    tx.commit().await?;
    Ok(Json(json!({"pairs":results})).into_response())
}

#[derive(Deserialize,Serialize,Eq,PartialEq,Ord,PartialOrd)]
#[serde(rename_all="camelCase")]
enum Choice { Name, Email, Telephone, Profile }

#[derive(Deserialize,Serialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
pub(crate) struct Merge {
    survivor: Uuid,
    survivor_revision: i64,
    duplicate: Uuid,
    duplicate_revision: i64,
    take_from_duplicate: BTreeSet<Choice>,
}

#[derive(sqlx::FromRow)]
struct Row {
    #[sqlx(flatten)]
    contact: Contact,
    profile: Option<sqlx::types::Json<Profile>>,
    gallery: Option<sqlx::types::Json<crate::gallery::Gallery>>,
    groups:Vec<String>,
    labels:Vec<String>,
}

pub(crate) async fn merge(State(app): State<Arc<App>>, headers:HeaderMap, Query(scope):Query<Scope>,
    Json(input):Json<Merge>) -> Result<Response,Fault>
{
    let who=actor(&app,&headers).await?;
    if input.survivor==input.duplicate || input.survivor_revision<1 || input.duplicate_revision<1 {return Err(INVALID)}
    let request=single(&headers,"idempotency-key").and_then(|v|Uuid::parse_str(v).ok()).ok_or(INVALID)?;
    let digest=Sha256::digest(serde_json::to_vec(&(scope.book,&input)).map_err(|_|INVALID)?);
    let mut tx=app.db.begin().await?;
    let owner=books::contact_owner(&app,&mut tx,&who,scope.book,true).await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("merge/{}/{}/{request}",who.organization_id,who.sub)).execute(&mut *tx).await?;
    if let Some((previous,revision))=sqlx::query_as::<_,(Vec<u8>,i64)>(
        "SELECT request_digest,revision FROM contact_merge WHERE organization=$1 AND actor=$2 AND request_id=$3")
        .bind(&who.organization_id).bind(who.sub).bind(request).fetch_optional(&mut *tx).await?
    {
        if previous.as_slice()!=digest.as_slice(){return Err(REPLAY)}
        return Ok(Json(json!({"id":input.survivor,"revision":revision})).into_response())
    }
    let mut rows:Vec<Row>=sqlx::query_as("SELECT id,name,email,telephone,revision,profile,photo_gallery AS gallery,groups,labels FROM contact
        WHERE organization=$1 AND actor=$2 AND book_id IS NOT DISTINCT FROM $3 AND id=ANY($4) ORDER BY id FOR UPDATE")
        .bind(&who.organization_id).bind(owner).bind(scope.book).bind(vec![input.survivor,input.duplicate])
        .fetch_all(&mut *tx).await?;
    if rows.len()!=2 {return Err(MISSING)}
    let mut duplicate=rows.pop().ok_or(MISSING)?;
    let mut survivor=rows.pop().ok_or(MISSING)?;
    if survivor.contact.id!=input.survivor {std::mem::swap(&mut survivor,&mut duplicate);}
    if survivor.contact.revision!=input.survivor_revision || duplicate.contact.revision!=input.duplicate_revision {return Err(STALE)}
    let mut groups=survivor.groups;
    groups.extend(duplicate.groups);
    let mut labels=survivor.labels;
    labels.extend(duplicate.labels);
    for items in [&mut groups,&mut labels]{items.sort();items.dedup();}
    let choice=&input.take_from_duplicate;
    let survivor_photos = survivor.gallery.take().map(|value|value.0).unwrap_or_default()
        .into_photos(survivor.profile.as_mut().and_then(|value|value.0.photo.take()));
    let duplicate_photos = duplicate.gallery.take().map(|value|value.0).unwrap_or_default()
        .into_photos(duplicate.profile.as_mut().and_then(|value|value.0.photo.take()));
    let (preferred, other) = if choice.contains(&Choice::Profile) {
        (duplicate_photos, survivor_photos)
    } else {
        (survivor_photos, duplicate_photos)
    };
    let mut photos = preferred;
    for photo in other {
        if !photos.iter().any(|existing|existing.pixels==photo.pixels && existing.caption==photo.caption) {
            photos.push(photo);
        }
    }
    if photos.len() > crate::gallery::MAX_PHOTOS {
        return Err(Fault(axum::http::StatusCode::CONFLICT, "PHOTO_LIMIT", "Keep at most four photographs across the two contacts before merging."));
    }
    let (primary, gallery) = crate::gallery::Gallery::from_photos(photos);
    let mut profile = if choice.contains(&Choice::Profile) { duplicate.profile } else { survivor.profile }.map(|p|p.0);
    if primary.is_some() { profile.get_or_insert_with(Profile::default).photo = primary; }
    let fields=Fields {
        name:if choice.contains(&Choice::Name){duplicate.contact.name}else{survivor.contact.name},
        email:if choice.contains(&Choice::Email){duplicate.contact.email}else{survivor.contact.email},
        telephone:if choice.contains(&Choice::Telephone){duplicate.contact.telephone}else{survivor.contact.telephone},
        profile, gallery:Some(gallery),
        groups:Some(groups),labels:Some(labels),
    }.normalize()?;
    let revision=input.survivor_revision.checked_add(1).ok_or(UNAVAILABLE)?;
    sqlx::query("UPDATE contact SET name=$4,email=$5,telephone=$6,profile=$7,groups=$8,labels=$9,revision=$10,edited_at=clock_timestamp(),photo_gallery=$12
        WHERE organization=$1 AND actor=$2 AND id=$3 AND book_id IS NOT DISTINCT FROM $11")
        .bind(&who.organization_id).bind(owner).bind(input.survivor).bind(fields.name).bind(fields.email)
        .bind(fields.telephone).bind(fields.profile.map(sqlx::types::Json)).bind(fields.groups)
        .bind(fields.labels).bind(revision).bind(scope.book).bind(fields.gallery.map(sqlx::types::Json)).execute(&mut *tx).await?;
    sqlx::query("DELETE FROM contact WHERE organization=$1 AND actor=$2 AND id=$3 AND book_id IS NOT DISTINCT FROM $4")
        .bind(&who.organization_id).bind(owner).bind(input.duplicate).bind(scope.book).execute(&mut *tx).await?;
    sqlx::query("INSERT INTO contact_merge (organization,owner,actor,request_id,book_id,source_id,target_id,request_digest,revision)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)")
        .bind(&who.organization_id).bind(owner).bind(who.sub).bind(request).bind(scope.book)
        .bind(input.duplicate).bind(input.survivor).bind(digest.as_slice()).bind(revision).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(json!({"id":input.survivor,"revision":revision})).into_response())
}
