use super::*;
use sqlx::PgConnection;

#[derive(Deserialize)]
#[serde(rename_all="camelCase",deny_unknown_fields)]
pub(crate) struct Comment {
    id: Uuid,
    slide_id: Option<String>,
    object_id: Option<String>,
    parent: Option<Uuid>,
    body: Option<String>,
    resolved: Option<bool>,
}

pub(crate) async fn list(db: &mut PgConnection, org: &str, deck: Uuid, slide: &str) -> Result<Value, Fault> {
    if !decks::valid_object_id(slide) { return Err(INVALID); }
    let items: Vec<Value> = sqlx::query_scalar(
        "SELECT jsonb_build_object('id',id,'actor',actor,'slideId',slide_id,'objectId',object_id,
                 'parent',parent,'body',body,'resolved',resolved,'createdAt',created_at)
         FROM deck_comment WHERE organization=$1 AND deck_id=$2 AND slide_id=$3
         ORDER BY created_at,id LIMIT 200",
    ).bind(org).bind(deck).bind(slide).fetch_all(db).await?;
    Ok(json!({"items":items}))
}

pub(crate) async fn apply(db: &mut PgConnection, who: &Claims, owner: Uuid, deck: Uuid, revision: i64, role: &str, comment: Comment) -> Result<&'static str, Fault> {
    let org = &who.organization_id;
    if role == "viewer" || comment.id.is_nil() { return Err(DENIED); }
    if let Some(resolved) = comment.resolved {
        if comment.parent.is_some() || comment.body.is_some() || comment.slide_id.is_some() || comment.object_id.is_some() {
            return Err(INVALID);
        }
        let changed = sqlx::query(
            "UPDATE deck_comment SET resolved=$4 WHERE organization=$1 AND deck_id=$2 AND id=$3
             AND parent IS NULL AND ($5=actor OR $6)",
        ).bind(org).bind(deck).bind(comment.id).bind(resolved).bind(who.sub)
         .bind(matches!(role,"owner"|"editor")).execute(db).await?.rows_affected();
        if changed == 0 { return Err(MISSING); }
        return Ok(if resolved {"resolve-comment"} else {"reopen-comment"});
    }
    let body = comment.body.as_deref().map(str::trim)
        .filter(|body| !body.is_empty() && body.len()<=8192).ok_or(INVALID)?;
    let (slide_id, object_id) = if let Some(parent) = comment.parent {
        if comment.slide_id.is_some() || comment.object_id.is_some() { return Err(INVALID); }
        sqlx::query_as::<_, (String, Option<String>)>(
            "SELECT slide_id,object_id FROM deck_comment WHERE organization=$1 AND deck_id=$2 AND id=$3
             AND parent IS NULL",
        ).bind(org).bind(deck).bind(parent).fetch_optional(&mut *db).await?.ok_or(MISSING)?
    } else {
        let slide = comment.slide_id.filter(|value| decks::valid_object_id(value)).ok_or(INVALID)?;
        let part = delta::part_at(db,org,owner,deck,&format!("slide:{slide}"),revision).await?.ok_or(MISSING)?;
        if let Some(object) = &comment.object_id {
            if !part.get("elements").and_then(Value::as_array)
                .is_some_and(|elements| elements.iter().any(|entry| entry.get("id").and_then(Value::as_str)==Some(object))) {
                return Err(MISSING);
            }
        }
        (slide,comment.object_id)
    };
    let rows = sqlx::query(
        "INSERT INTO deck_comment (organization,deck_id,id,actor,parent,slide_id,object_id,body)
         SELECT $1,$2,$3,$4,$5,$6,$7,$8 WHERE
             (SELECT count(*) FROM deck_comment WHERE organization=$1 AND deck_id=$2 AND slide_id=$6)<200
         ON CONFLICT DO NOTHING",
    ).bind(org).bind(deck).bind(comment.id).bind(who.sub).bind(comment.parent)
     .bind(slide_id).bind(object_id).bind(body).execute(db).await?.rows_affected();
    if rows==0 { return Err(REPLAY); }
    Ok(if comment.parent.is_some() {"reply-comment"} else {"comment"})
}
