use super::*;
use axum::extract::Path as RoutePath;
use std::time::{Duration, Instant};
use tokio::sync::Semaphore;

const MAX_STEPS: usize = 32;
const RETAINED_STEPS: i64 = 2048;
const MAX_STEP_BYTES: usize = 4_000_000;
static APPLY_SLOTS: Semaphore = Semaphore::const_new(2);

const RESYNC: Fault = Fault(StatusCode::CONFLICT, "COLLABORATION_RESET",
    "The shared document changed beyond retained editing history.");

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Cursor { version: i64 }

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Push { version: i64, client_id: Uuid, steps: Vec<Value> }

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Presence {
    version: i64, client_id: Uuid, anchor: i32, head: i32,
}

#[derive(sqlx::FromRow)]
struct StateRow {
    actor: Uuid, title: String, revision: i64, collaboration_version: i64, collaboration_floor: i64,
}

fn apply(content: Value, steps: Vec<Value>, actor: Uuid) -> Result<(Value, bool), Fault> {
    let deadline = Instant::now() + Duration::from_millis(700);
    let runtime = rquickjs::Runtime::new().map_err(|_| UNAVAILABLE)?;
    runtime.set_memory_limit(96 * 1024 * 1024);
    runtime.set_max_stack_size(512 * 1024);
    runtime.set_interrupt_handler(Some(Box::new(move || Instant::now() >= deadline)));
    let context = rquickjs::Context::full(&runtime).map_err(|_| UNAVAILABLE)?;
    let source = serde_json::to_string(&content).map_err(|_| INVALID)?;
    let steps = serde_json::to_string(&steps).map_err(|_| INVALID)?;
    let result = context.with(|ctx| -> rquickjs::Result<String> {
        ctx.eval::<(), _>(include_str!("authority.js"))?;
        let apply: rquickjs::Function = ctx.globals().get("applyDocumentSteps")?;
        apply.call((source, steps))
    }).map_err(|_| INVALID)?;
    if result.len() > MAX_CONTENT { return Err(INVALID); }
    let value = serde_json::from_str(&result).map_err(|_| INVALID)?;
    if !validation::document(&value) { return Err(INVALID); }
    let review_valid = validation::review_transition(Some(&content), &value, actor);
    Ok((value, review_valid))
}

pub(super) async fn pull(
    State(app): State<Arc<App>>, RoutePath(id): RoutePath<Uuid>, headers: HeaderMap,
    Query(cursor): Query<Cursor>,
) -> Result<Json<Value>, Fault> {
    let who = actor(&app, &headers).await?;
    if cursor.version < 0 { return Err(INVALID); }
    let mut tx = app.db.begin().await?;
    // Keep the permission and version observations consistent with the returned steps.
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        .execute(&mut *tx).await?;
    let tenant = &who.organization_id;
    let decision=groups::for_document(&app,&mut tx,&who,id).await?;
    let (version, floor, revision, title, role): (i64, i64, i64, String, Option<String>) =
        sqlx::query_as("SELECT collaboration_version,collaboration_floor,revision,title,document_role($1,$2,$3,$4)
                        FROM document WHERE organization=$1 AND id=$2 AND deleted_at IS NULL")
            .bind(tenant).bind(id).bind(who.sub).bind(&decision.matched_group_ids).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
    let role = role.ok_or(MISSING)?;
    if cursor.version < floor || cursor.version > version { return Err(RESYNC); }
    let rows: Vec<(Value, Uuid)> = sqlx::query_as(
        "SELECT step,client_id FROM (
           SELECT step,client_id,version,sum(octet_length(step::text)) OVER (ORDER BY version) AS bytes FROM (
             SELECT step,client_id,version FROM document_step WHERE organization=$1 AND document_id=$2 AND version>$3
             ORDER BY version LIMIT 32
           ) candidates
         ) bounded WHERE bytes<=5000000 ORDER BY version",
    ).bind(tenant).bind(id).bind(cursor.version).fetch_all(&mut *tx).await?;
    if cursor.version < version && rows.is_empty() { return Err(RESYNC); }
    let (steps, client_ids): (Vec<_>, Vec<_>) = rows.into_iter().unzip();
    let presence: Vec<(Uuid, Uuid, i32, i32)> = sqlx::query_as(
        "SELECT p.client_id,p.actor,p.anchor,p.head FROM document_presence p
         WHERE p.organization=$1 AND p.document_id=$2 AND p.version=$3 AND p.expires_at>now()
         AND (document_role($1,$2,p.actor) IN ('owner','editor') OR
               (p.authorization_revision=$4 AND EXISTS (SELECT FROM document_group_grant
                   WHERE organization=$1 AND document_id=$2 AND role='editor')))
         ORDER BY p.client_id LIMIT 50",
    ).bind(tenant).bind(id).bind(version).bind(decision.policy_revision).fetch_all(&mut *tx).await?;
    tx.commit().await?;
    let presence: Vec<_> = presence.into_iter().map(|(client,actor,anchor,head)|
        json!({"clientId":client,"user":{"id":actor,"name":"Collaborator"},"anchor":anchor,"head":head})).collect();
    Ok(Json(json!({"steps":steps,"clientIDs":client_ids,"version":version,"revision":revision,"title":title,
                   "role":role,"presence":presence})))
}

pub(super) async fn push(
    State(app): State<Arc<App>>, RoutePath(id): RoutePath<Uuid>, headers: HeaderMap, body: Bytes,
) -> Result<Json<Value>, Fault> {
    let who = actor(&app, &headers).await?;
    if body.len() > MAX_STEP_BYTES { return Err(INVALID); }
    let push: Push = serde_json::from_slice(&body).map_err(|_| INVALID)?;
    if push.version < 0 || push.client_id.is_nil() || !(1..=MAX_STEPS).contains(&push.steps.len()) {
        return Err(INVALID);
    }
    let request = single(&headers,"idempotency-key").and_then(|v| Uuid::parse_str(v).ok()).ok_or(INVALID)?;
    let tenant = &who.organization_id;
    let permit = APPLY_SLOTS.try_acquire().map_err(|_| UNAVAILABLE)?;
    let mut tx = app.db.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("{tenant}/{}/{request}",who.sub)).execute(&mut *tx).await?;
    let row: StateRow = sqlx::query_as(
        "SELECT actor,title,revision,collaboration_version,collaboration_floor FROM document
         WHERE organization=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE")
        .bind(tenant).bind(id).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
    let role=groups::access(&app,&mut tx,&who,id).await?;
    match role.as_deref() {
        Some("owner" | "editor") => {},
        Some(_) => return Err(DENIED),
        None => return Err(MISSING),
    }
    let mut hash = Sha256::new();
    hash.update(b"collaboration");
    hash.update(id.as_bytes());
    hash.update(&body);
    let digest = hash.finalize();
    let prior: Option<(Vec<u8>,Value)> = sqlx::query_as(
        "SELECT request_digest,result FROM document_mutation WHERE organization=$1 AND actor=$2 AND request_id=$3")
        .bind(tenant).bind(who.sub).bind(request).fetch_optional(&mut *tx).await?;
    if let Some((previous,result)) = prior {
        if previous.as_slice() != digest.as_slice() { return Err(REPLAY); }
        return Ok(Json(result));
    }
    if push.version < row.collaboration_floor || push.version > row.collaboration_version { return Err(RESYNC); }
    if push.version != row.collaboration_version { return Ok(Json(json!({"accepted":false}))); }
    // A client ID belongs to a specific actor; otherwise a peer could forge confirmations.
    let client_actor: Option<Uuid> = sqlx::query_scalar(
        "INSERT INTO document_collaborator (organization,document_id,client_id,actor) VALUES ($1,$2,$3,$4)
         ON CONFLICT (organization,document_id,client_id) DO UPDATE SET last_seen=now()
         WHERE document_collaborator.actor=excluded.actor RETURNING actor",
    ).bind(tenant).bind(id).bind(push.client_id).bind(who.sub).fetch_optional(&mut *tx).await?;
    if client_actor.is_none() { return Err(DENIED); }
    let content: Value = sqlx::query_scalar("SELECT content FROM document WHERE organization=$1 AND id=$2")
        .bind(tenant).bind(id).fetch_one(&mut *tx).await?;
    let steps = push.steps.clone();
    let author = who.sub;
    let (content, review_valid) = tokio::task::spawn_blocking(move || apply(content, steps, author)).await.map_err(|_| UNAVAILABLE)??;
    if !review_valid && !retained_review_version(&mut tx, tenant, id, &content).await? { return Err(INVALID); }
    drop(permit);
    let version = row.collaboration_version.checked_add(push.steps.len() as i64).ok_or(UNAVAILABLE)?;
    let revision = row.revision.checked_add(1).ok_or(UNAVAILABLE)?;
    let floor = row.collaboration_floor.max(version.saturating_sub(RETAINED_STEPS));
    sqlx::query("UPDATE document SET content=$3,revision=$4,collaboration_version=$5,collaboration_floor=$6,
                 updated_at=clock_timestamp() WHERE organization=$1 AND id=$2")
        .bind(tenant).bind(id).bind(&content).bind(revision).bind(version).bind(floor).execute(&mut *tx).await?;
    sqlx::query("INSERT INTO document_step (organization,document_id,version,client_id,step)
                 SELECT $1,$2,$3+ordinality,$4,step FROM jsonb_array_elements($5::jsonb) WITH ORDINALITY AS rows(step,ordinality)")
        .bind(tenant).bind(id).bind(push.version).bind(push.client_id).bind(json!(push.steps)).execute(&mut *tx).await?;
    let size_floor: i64 = sqlx::query_scalar(
        "SELECT coalesce(max(version) FILTER (WHERE used>16777216),0) FROM (
           SELECT version,sum(pg_column_size(step)) OVER (ORDER BY version DESC) AS used
           FROM document_step WHERE organization=$1 AND document_id=$2 AND version>$3
         ) retained")
        .bind(tenant).bind(id).bind(floor).fetch_one(&mut *tx).await?;
    let floor = floor.max(size_floor);
    if size_floor > 0 {
        sqlx::query("UPDATE document SET collaboration_floor=$3 WHERE organization=$1 AND id=$2")
            .bind(tenant).bind(id).bind(floor).execute(&mut *tx).await?;
    }
    sqlx::query("DELETE FROM document_step WHERE organization=$1 AND document_id=$2 AND version <= $3")
        .bind(tenant).bind(id).bind(floor).execute(&mut *tx).await?;
    sqlx::query("INSERT INTO document_revision (organization,actor,document_id,version,title,content,changed_by)
                 VALUES ($1,$2,$3,$4,$5,$6,$7)")
        .bind(tenant).bind(row.actor).bind(id).bind(revision).bind(row.title).bind(content).bind(who.sub)
        .execute(&mut *tx).await?;
    sqlx::query("DELETE FROM document_collaborator c WHERE organization=$1 AND document_id=$2
                 AND last_seen<now()-interval '1 day' AND NOT EXISTS(
                   SELECT FROM document_step s WHERE (s.organization,s.document_id,s.client_id)=(c.organization,c.document_id,c.client_id))")
        .bind(tenant).bind(id).execute(&mut *tx).await?;
    let result = json!({"accepted":true,"version":version,"revision":revision});
    sqlx::query("INSERT INTO document_mutation (organization,actor,request_id,document_id,action,request_digest,status,result)
                 VALUES ($1,$2,$3,$4,'collaborate',$5,200,$6)")
        .bind(tenant).bind(who.sub).bind(request).bind(id).bind(digest.as_slice()).bind(&result)
        .execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(result))
}

pub(super) async fn presence(
    State(app): State<Arc<App>>, RoutePath(id): RoutePath<Uuid>, headers: HeaderMap,
    Json(presence): Json<Presence>,
) -> Result<Json<Value>, Fault> {
    let who = actor(&app, &headers).await?;
    if presence.client_id.is_nil() || presence.version < 0 ||
        !(0..=MAX_CONTENT as i32).contains(&presence.anchor) || !(0..=MAX_CONTENT as i32).contains(&presence.head) {
        return Err(INVALID);
    }
    let tenant = &who.organization_id;
    let mut tx = app.db.begin().await?;
    let version: i64 = sqlx::query_scalar(
        "SELECT collaboration_version FROM document WHERE organization=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE")
        .bind(tenant).bind(id).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
    let decision=groups::for_document(&app,&mut tx,&who,id).await?;
    let role=groups::role(&mut tx,&who,id,&decision).await?;
    match role.as_deref() {
        Some("owner" | "editor") => {},
        Some(_) => return Err(DENIED),
        None => return Err(MISSING),
    }
    if version != presence.version { return Ok(Json(json!({"published":false}))); }
    sqlx::query("DELETE FROM document_presence WHERE organization=$1 AND document_id=$2 AND expires_at<=now()")
        .bind(tenant).bind(id).execute(&mut *tx).await?;
    sqlx::query(
        "INSERT INTO document_presence (organization,document_id,client_id,actor,version,anchor,head,expires_at,authorization_revision)
         SELECT $1,$2,$3,$4,$5,$6,$7,now()+interval '3 seconds',$8
         WHERE (SELECT count(*) FROM document_presence WHERE organization=$1 AND document_id=$2)<50
            OR EXISTS(SELECT 1 FROM document_presence WHERE organization=$1 AND document_id=$2 AND client_id=$3)
         ON CONFLICT (organization,document_id,client_id) DO UPDATE SET
            version=excluded.version,anchor=excluded.anchor,head=excluded.head,expires_at=excluded.expires_at,authorization_revision=excluded.authorization_revision
         WHERE document_presence.actor=excluded.actor",
    ).bind(tenant).bind(id).bind(presence.client_id).bind(who.sub).bind(version)
        .bind(presence.anchor).bind(presence.head).bind(decision.policy_revision).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(json!({"published":true})))
}
