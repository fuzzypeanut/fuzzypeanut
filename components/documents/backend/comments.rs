use super::*;
use axum::extract::Path as RoutePath;
use std::collections::{HashMap, HashSet};

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Reply {
    id: String,
    author_id: Uuid,
    body: String,
    created_at: i64,
    edited_at: Option<i64>,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Anchor { from: u32, to: u32 }

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Thread {
    id: String,
    quote: String,
    anchor: Anchor,
    author_id: Uuid,
    body: String,
    created_at: i64,
    edited_at: Option<i64>,
    resolved: bool,
    resolved_at: Option<i64>,
    replies: Vec<Reply>,
}

fn valid_id(id: &str, prefix: u8) -> bool {
    id.len() == 17 && id.as_bytes()[0] == prefix && id.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit)
}

fn valid_body(body: &str) -> bool {
    !body.trim().is_empty() && body.len() <= 8_000 && !body.contains('\0')
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ImportedComment {
    id: String,
    quote: String,
    anchor: Anchor,
    body: String,
}

// ProseMirror counts UTF-16 code units in text, one position for leaf nodes,
// and two boundary positions for non-root containers.
fn node_size(node: &Value) -> usize {
    if let Some(text) = node.get("text").and_then(Value::as_str) {
        return text.encode_utf16().count();
    }
    let kind = node.get("type").and_then(Value::as_str);
    let children = node.get("content").and_then(Value::as_array);
    match kind {
        Some("doc") => children.map_or(0, |nodes| nodes.iter().map(node_size).sum()),
        Some("image" | "hard_break" | "page_break" | "horizontal_rule") => 1,
        _ => 2 + children.map_or(0, |nodes| nodes.iter().map(node_size).sum()),
    }
}

pub(super) async fn insert_imported(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>, who: &Claims, document: Uuid,
    content: &Value, comments: Vec<ImportedComment>,
) -> Result<(), Fault> {
    if comments.is_empty() { return Ok(()); }
    let length = node_size(content);
    let mut seen = HashSet::new();
    if comments.len() > 100 || !comments.iter().all(|comment|
        valid_id(&comment.id, b'c') && seen.insert(&comment.id) && valid_body(&comment.body) &&
        !comment.quote.trim().is_empty() && !comment.quote.contains('\0') && comment.quote.len() <= 800 &&
        comment.anchor.from >= 1 && comment.anchor.from < comment.anchor.to && comment.anchor.to as usize <= length
    ) { return Err(INVALID); }

    let now = chrono::Utc::now().timestamp_millis();
    for comment in comments {
        let thread = Thread {
            id: comment.id, quote: comment.quote, anchor: comment.anchor, author_id: who.sub,
            body: comment.body, created_at: now, edited_at: None, resolved: false,
            resolved_at: None, replies: Vec::new(),
        };
        sqlx::query("INSERT INTO document_comment (organization,document_id,id,version,data) VALUES ($1,$2,$3,1,$4)")
            .bind(&who.organization_id).bind(document).bind(&thread.id).bind(sqlx::types::Json(&thread))
            .execute(&mut **tx).await?;
    }
    Ok(())
}

pub(super) async fn list(
    State(app): State<Arc<App>>, headers: HeaderMap, RoutePath(id): RoutePath<Uuid>,
) -> Result<Json<Value>, Fault> {
    let who = actor(&app, &headers).await?;
    let mut connection=app.db.acquire().await?;
    let decision=groups::for_document(&app,&mut connection,&who,id).await?;
    let role=groups::role(&mut connection,&who,id,&decision).await?;
    if role.is_none() { return Err(MISSING); }
    let items: Vec<(Value,i64)> = sqlx::query_as(
        "SELECT data,version FROM document_comment
         WHERE organization=$1 AND document_id=$2 AND document_role($1,$2,$3,$4) IS NOT NULL
         ORDER BY position LIMIT 100",
    ).bind(&who.organization_id).bind(id).bind(who.sub).bind(&decision.matched_group_ids).fetch_all(&mut *connection).await?;
    Ok(Json(json!({"items":items.into_iter().map(|(thread,version)|
        json!({"thread":thread,"version":version})).collect::<Vec<_>>()})))
}

pub(super) async fn change(
    State(app): State<Arc<App>>, headers: HeaderMap, method: Method,
    RoutePath((id, comment)): RoutePath<(Uuid,String)>, body: Bytes,
) -> Result<Json<Value>, Fault> {
    let who = actor(&app, &headers).await?;
    if !valid_id(&comment,b'c') || body.len()>64*1024 { return Err(INVALID); }
    let expected = single(&headers,"if-match").and_then(|tag| tag.strip_prefix('"'))
        .and_then(|tag| tag.strip_suffix('"')).and_then(|tag| tag.parse::<i64>().ok()).ok_or(REVISION)?;
    let tenant = &who.organization_id;
    let mut tx = app.db.begin().await?;
    sqlx::query("SELECT id FROM document WHERE organization=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE")
        .bind(tenant).bind(id).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
    let role=groups::access(&app,&mut tx,&who,id).await?;
    let role = role.as_deref().ok_or(MISSING)?;
    if role == "viewer" { return Err(DENIED); }
    let existing: Option<(sqlx::types::Json<Thread>,i64)> = sqlx::query_as(
        "SELECT data,version FROM document_comment WHERE organization=$1 AND document_id=$2 AND id=$3",
    ).bind(tenant).bind(id).bind(&comment).fetch_optional(&mut *tx).await?;
    let actor = who.sub;
    let now = chrono::Utc::now().timestamp_millis();
    let next = if method == Method::DELETE {
        let (existing, version) = existing.ok_or(MISSING)?;
        if version != expected { return Err(STALE); }
        if existing.author_id != actor && role != "owner" { return Err(DENIED); }
        sqlx::query("DELETE FROM document_comment WHERE organization=$1 AND document_id=$2 AND id=$3")
            .bind(tenant).bind(id).bind(&comment).execute(&mut *tx).await?;
        json!({"deleted":true})
    } else {
        let mut next: Thread = serde_json::from_slice(&body).map_err(|_| INVALID)?;
        if next.id != comment || !valid_body(&next.body) || next.quote.trim().is_empty()
            || next.quote.len() > 800 || next.quote.contains('\0') || next.anchor.from >= next.anchor.to
            || next.anchor.to > MAX_CONTENT as u32 || next.replies.len() > 40 {
            return Err(INVALID);
        }
        let mut reply_ids = HashSet::new();
        if !next.replies.iter().all(|reply| valid_id(&reply.id,b'r') && valid_body(&reply.body) && reply_ids.insert(&reply.id)) {
            return Err(INVALID);
        }
        let version = if let Some((previous, version)) = existing {
            if version != expected { return Err(STALE); }
            if next.author_id != previous.author_id || next.anchor != previous.anchor || next.quote != previous.quote {
                return Err(DENIED);
            }
            if next.body != previous.body && previous.author_id != actor { return Err(DENIED); }
            next.created_at = previous.created_at;
            next.edited_at = if next.body == previous.body { previous.edited_at } else { Some(now) };
            next.resolved_at = match (previous.resolved, next.resolved) {
                (true,true) => previous.resolved_at,
                (false,true) => Some(now),
                (_,false) => None,
            };
            let mut prior: HashMap<_,_> = previous.replies.iter().map(|reply| (reply.id.as_str(),reply)).collect();
            for reply in &mut next.replies {
                if let Some(old) = prior.remove(reply.id.as_str()) {
                    if reply.author_id != old.author_id || (reply.body != old.body && old.author_id != actor) {
                        return Err(DENIED);
                    }
                    reply.created_at = old.created_at;
                    reply.edited_at = if reply.body == old.body { old.edited_at } else { Some(now) };
                } else {
                    if reply.author_id != actor { return Err(DENIED); }
                    reply.created_at = now;
                    reply.edited_at = None;
                }
            }
            if prior.values().any(|reply| reply.author_id != actor) { return Err(DENIED); }
            version.checked_add(1).ok_or(UNAVAILABLE)?
        } else {
            if expected != 0 { return Err(STALE); }
            if next.author_id != actor || !next.replies.is_empty() || next.resolved { return Err(DENIED); }
            let count: i64 = sqlx::query_scalar("SELECT count(*) FROM document_comment WHERE organization=$1 AND document_id=$2")
                .bind(tenant).bind(id).fetch_one(&mut *tx).await?;
            if count >= 100 { return Err(Fault(StatusCode::CONFLICT,"COMMENT_LIMIT","This document has reached its comment limit.")); }
            next.created_at = now;
            next.edited_at = None;
            next.resolved_at = None;
            1
        };
        sqlx::query(
            "INSERT INTO document_comment (organization,document_id,id,version,data) VALUES ($1,$2,$3,$4,$5)
             ON CONFLICT (organization,document_id,id) DO UPDATE SET version=excluded.version,data=excluded.data")
            .bind(tenant).bind(id).bind(&comment).bind(version).bind(sqlx::types::Json(&next)).execute(&mut *tx).await?;
        json!({"thread":next,"version":version})
    };
    // The review mutation and its metadata-only Audit receipt commit together.
    sqlx::query("INSERT INTO document_mutation (organization,actor,request_id,document_id,action,request_digest,status,result)
                 VALUES ($1,$2,$3,$4,$5,$6,200,'null'::jsonb)")
        .bind(tenant).bind(actor).bind(Uuid::new_v4()).bind(id)
        .bind(if method == Method::DELETE { "remove-comment" } else { "review" })
        .bind(Sha256::digest(&body).as_slice()).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(next))
}
