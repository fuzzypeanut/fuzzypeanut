use super::*;
use chrono::{DateTime, Utc};

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Input {
    id: Option<Uuid>,
    q: Option<String>,
    sort: Option<String>,
    offset: Option<i64>,
    part: Option<String>,
    at: Option<i64>,
    history: Option<bool>,
    view: Option<String>,
    grants: Option<bool>,
    comments: Option<String>,
    sync: Option<bool>,
    draft_key: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Mutation {
    operation: String,
    id: Uuid,
    request_id: Uuid,
    title: Option<String>,
    slide_count: Option<i32>,
    parts: Option<Vec<Part>>,
    source: Option<Uuid>,
    grant: Option<Value>,
    comment: Option<review::Comment>,
    starred: Option<bool>,
    restore: Option<i64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Part {
    key: String,
    body: Option<Value>,
    objects: Option<Vec<delta::ObjectUpdate>>,
}

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
struct Summary {
    id: Uuid,
    title: String,
    revision: i64,
    slide_count: i32,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
    role: String,
    starred: bool,
}

pub(crate) fn valid_object_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 100
        && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte))
}

fn valid_key(key: &str) -> bool {
    if key == "meta" {
        return true;
    }
    key.split_once(':').is_some_and(|(kind, value)| {
        matches!(kind, "slide" | "asset" | "chunk")
            && !value.is_empty()
            && value.len() <= 100
            && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-_:".contains(&byte))
    })
}

fn revision(headers: &HeaderMap) -> Result<i64, Fault> {
    let mut values = headers.get_all(header::IF_MATCH).iter();
    let value = values.next().ok_or(REVISION)?.to_str().map_err(|_| INVALID)?;
    if values.next().is_some() {
        return Err(INVALID);
    }
    value.strip_prefix('"').and_then(|value| value.strip_suffix('"'))
        .and_then(|value| value.parse().ok()).filter(|value| *value > 0).ok_or(INVALID)
}

async fn read(app: &App, who: &Claims, input: Input) -> Result<Value, Fault> {
    if let Some(id) = input.id {
        if input.sync == Some(true) { return live::sync(app,who,id,input.at,None).await; }
        let mut tx = app.db.begin().await?;
        let owner: Uuid = sqlx::query_scalar(
            "SELECT actor FROM deck WHERE organization=$1 AND id=$2 AND NOT deleted FOR SHARE",
        ).bind(&who.organization_id).bind(id).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
        let role = sharing::role(app, &mut tx, who, id).await?;
        if input.draft_key == Some(true) {
            if !matches!(role.as_str(), "owner" | "editor") { return Err(DENIED); }
            let master = app.draft_key.as_ref().ok_or(UNAVAILABLE)?;
            let scope = serde_json::to_vec(&("presentations-draft-v1", &who.organization_id, who.sub, id)).map_err(|_| INVALID)?;
            let key = ring::hmac::sign(master, &scope);
            return Ok(json!({"key": URL_SAFE_NO_PAD.encode(key.as_ref())}));
        }
        let deck: Summary = sqlx::query_as(
            "SELECT id,title,revision,slide_count,created_at,updated_at,$3::text AS role,
             EXISTS (SELECT 1 FROM deck_star WHERE organization=$1 AND deck_id=$2 AND actor=$4) AS starred
             FROM deck WHERE organization=$1 AND id=$2 AND NOT deleted",
        ).bind(&who.organization_id).bind(id).bind(&role).bind(who.sub)
         .fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
        if let Some(slide) = input.comments { return review::list(&mut tx,&who.organization_id,id,&slide).await; }
        if input.grants == Some(true) {
            if role != "owner" { return Err(MISSING); }
            return sharing::grants(app, &mut tx, who, id).await;
        }
        if let Some(key) = input.part {
            if !valid_key(&key) { return Err(INVALID); }
            let at = input.at.unwrap_or(deck.revision);
            if at < 1 || at > deck.revision { return Err(MISSING); }
            let data = sqlx::query_scalar::<_, Option<Value>>(
                "SELECT body FROM deck_part WHERE organization=$1 AND actor=$2 AND deck_id=$3
                 AND part=$4 AND revision <= $5 ORDER BY revision DESC LIMIT 1",
            ).bind(&who.organization_id).bind(owner).bind(id).bind(key).bind(at)
             .fetch_optional(&mut *tx).await?.flatten().ok_or(MISSING)?;
            return Ok(data);
        }
        if input.history == Some(true) {
            let revisions: Vec<Value> = sqlx::query_scalar(
                "SELECT jsonb_build_object('revision',revision,'changedAt',occurred_at,'operation',action)
                 FROM deck_mutation WHERE organization=$1 AND deck_id=$2
                 AND action IN ('create','save','rename','duplicate','restore','import')
                 AND ($3::bigint IS NULL OR revision < $3) ORDER BY revision DESC LIMIT 50",
            ).bind(&who.organization_id).bind(id).bind(input.at)
             .fetch_all(&mut *tx).await?;
            return Ok(json!({"items": revisions}));
        }
        return Ok(json!(deck));
    }
    let offset = input.offset.unwrap_or(0);
    let q = input.q.unwrap_or_default();
    if !(0..=100_000).contains(&offset) || q.len() > 200 { return Err(INVALID); }
    let ordering = match input.sort.as_deref().unwrap_or("recent") {
        "recent" => "updated_at DESC, id DESC",
        "name" => "lower(title), id",
        _ => return Err(INVALID),
    };
    let view = input.view.as_deref().unwrap_or("recent");
    if !matches!(view, "personal" | "recent" | "shared" | "starred") { return Err(INVALID); }
    let groups = if view == "personal" { vec![] } else { sharing::listing_groups(app, who).await? };
    let sql = format!(
        "SELECT id,title,revision,slide_count,created_at,updated_at,role,starred FROM (
           SELECT d.*,deck_role($1,id,$2,$5) AS role,
                  EXISTS (SELECT 1 FROM deck_star WHERE organization=$1 AND deck_id=d.id AND actor=$2) AS starred
           FROM deck d WHERE organization=$1 AND NOT deleted AND strpos(lower(title),lower($3))>0
         ) available WHERE role IS NOT NULL AND CASE $6
           WHEN 'personal' THEN role='owner' WHEN 'shared' THEN role<>'owner'
           WHEN 'starred' THEN starred ELSE true END
         ORDER BY {ordering} LIMIT 25 OFFSET $4"
    );
    let mut records: Vec<Summary> = sqlx::query_as(&sql).bind(&who.organization_id)
        .bind(who.sub).bind(q).bind(offset).bind(groups).bind(view).fetch_all(&app.db).await?;
    let next = (records.len() == 25).then_some(offset + 24);
    records.truncate(24);
    Ok(json!({"items":records,"next":next}))
}

async fn write(app: &App, who: &Claims, headers: &HeaderMap, body: Bytes) -> Result<Value, Fault> {
    let mutation: Mutation = serde_json::from_slice(&body).map_err(|_| INVALID)?;
    let action = mutation.operation.as_str();
    if !matches!(action, "create" | "save" | "rename" | "delete" | "duplicate" | "share" | "comment" | "star" | "restore")
        || mutation.id.is_nil() || mutation.request_id.is_nil() {
        return Err(INVALID);
    }
    if (action=="share") != mutation.grant.is_some() || (action=="comment") != mutation.comment.is_some()
        || (action=="star") != mutation.starred.is_some() || (action=="restore") != mutation.restore.is_some() {
        return Err(INVALID);
    }
    let title = mutation.title.as_deref().map(str::trim);
    if title.is_some_and(|value| value.is_empty() || value.chars().count() > 160 || value.chars().any(char::is_control))
        || mutation.slide_count.is_some_and(|value| !(1..=1000).contains(&value)) {
        return Err(INVALID);
    }
    let mut parts = mutation.parts.unwrap_or_default();
    let mut keys = std::collections::HashSet::new();
    if parts.len() > 128 || parts.iter().any(|part| !valid_key(&part.key) || !keys.insert(part.key.clone())) {
        return Err(INVALID);
    }
    let needs_revision = !matches!(action, "create" | "duplicate" | "share" | "comment" | "star");
    let expected = if needs_revision { Some(revision(headers)?) } else { None };
    let digest = Sha256::digest([body.as_ref(), &expected.unwrap_or(0).to_be_bytes()].concat());
    let mut tx = app.db.begin().await?;
    let org = &who.organization_id;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("presentations:{org}:{}:{}", who.sub, mutation.request_id)).execute(&mut *tx).await?;
    let previous: Option<(Vec<u8>, Uuid, i64)> = sqlx::query_as(
        "SELECT digest,deck_id,revision FROM deck_mutation WHERE organization=$1 AND actor=$2 AND request_id=$3",
    ).bind(org).bind(who.sub).bind(mutation.request_id).fetch_optional(&mut *tx).await?;
    if let Some((existing, id, revision)) = previous {
        if existing != digest.as_slice() { return Err(REPLAY); }
        if action != "delete" {
            sqlx::query("SELECT id FROM deck WHERE organization=$1 AND id=$2 AND NOT deleted FOR SHARE")
                .bind(org).bind(id).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
            sharing::role(app, &mut tx, who, id).await?;
        }
        return Ok(json!({"id":id,"revision":revision}));
    }
    let id = mutation.id;
    let mut owner = who.sub;
    let mut audited = action;
    let next = if matches!(action, "share"|"comment"|"star") {
        if title.is_some() || !parts.is_empty() || mutation.source.is_some() || mutation.slide_count.is_some() { return Err(INVALID); }
        let (actual_owner,current): (Uuid,i64) = sqlx::query_as(
            "SELECT actor,revision FROM deck WHERE organization=$1 AND id=$2 AND NOT deleted FOR UPDATE",
        ).bind(org).bind(id).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
        let role = sharing::role(app,&mut tx,who,id).await?;
        if let Some(grant) = mutation.grant {
            if role!="owner" { return Err(DENIED); }
            audited = sharing::grant(app,&mut tx,who,id,&serde_json::to_vec(&grant).map_err(|_|INVALID)?).await?;
        } else if let Some(comment) = mutation.comment {
            audited = review::apply(&mut tx,who,actual_owner,id,current,&role,comment).await?;
        } else if mutation.starred==Some(true) {
            sqlx::query("INSERT INTO deck_star (organization,deck_id,actor) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING")
                .bind(org).bind(id).bind(who.sub).execute(&mut *tx).await?;
        } else {
            sqlx::query("DELETE FROM deck_star WHERE organization=$1 AND deck_id=$2 AND actor=$3")
                .bind(org).bind(id).bind(who.sub).execute(&mut *tx).await?;
        }
        current
    } else if let Some(expected) = expected {
        if mutation.source.is_some() || (action != "save" && !parts.is_empty())
            || (action == "rename" && title.is_none()) {
            return Err(INVALID);
        }
        let (actual_owner, current): (Uuid,i64) = sqlx::query_as(
            "SELECT actor,revision FROM deck WHERE organization=$1 AND id=$2 AND NOT deleted FOR UPDATE",
        ).bind(org).bind(id).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
        owner = actual_owner;
        let role = sharing::role(app, &mut tx, who, id).await?;
        if role != "owner" && (role != "editor" || !matches!(action,"save"|"restore")) { return Err(DENIED); }
        if expected > current || (current != expected && action != "save") { return Err(STALE); }
        for part in &mut parts {
            if let Some(objects) = part.objects.take() {
                if !part.key.starts_with("slide:") || part.body.is_some() { return Err(INVALID); }
                let base = delta::part_at(&mut tx,org,owner,id,&part.key,expected).await?.ok_or(STALE)?;
                let head = delta::part_at(&mut tx,org,owner,id,&part.key,current).await?.ok_or(STALE)?;
                part.body = Some(delta::merge_objects(base,head,objects)?);
            } else if current != expected {
                let base = delta::part_at(&mut tx,org,owner,id,&part.key,expected).await?;
                let head = delta::part_at(&mut tx,org,owner,id,&part.key,current).await?;
                if base != head { return Err(STALE); }
            }
        }
        if current != expected && (title.is_some() || mutation.slide_count.is_some())
            && !keys.contains("meta") { return Err(STALE); }
        if action == "rename" {
            let mut meta = delta::part_at(&mut tx,org,owner,id,"meta",current).await?.ok_or(MISSING)?;
            meta.as_object_mut().ok_or(INVALID)?.insert("title".into(), json!(title));
            parts.push(Part {key:"meta".into(), body:Some(meta), objects:None});
        }
        if let Some(target) = mutation.restore {
            if target<1 || target>current || !parts.is_empty() || title.is_some() || mutation.slide_count.is_some() {
                return Err(INVALID);
            }
            let meta = delta::part_at(&mut tx,org,owner,id,"meta",target).await?.ok_or(MISSING)?;
            let count = meta.get("slideIds").and_then(Value::as_array).map(Vec::len)
                .filter(|count| (1..=1000).contains(count)).ok_or(INVALID)?;
            let original = meta.get("title").and_then(Value::as_str)
                .filter(|title| !title.is_empty() && title.chars().count()<=160).ok_or(INVALID)?;
            sqlx::query("UPDATE deck SET title=$4,slide_count=$5 WHERE organization=$1 AND actor=$2 AND id=$3")
                .bind(org).bind(owner).bind(id).bind(original).bind(count as i32).execute(&mut *tx).await?;
            sqlx::query(
                "INSERT INTO deck_part (organization,actor,deck_id,part,revision,body)
                 SELECT $1,$2,$3,head.part,$5,old.body
                 FROM (SELECT DISTINCT ON (part) part,body FROM deck_part
                       WHERE organization=$1 AND actor=$2 AND deck_id=$3 ORDER BY part,revision DESC) head
                 LEFT JOIN (SELECT DISTINCT ON (part) part,body FROM deck_part
                       WHERE organization=$1 AND actor=$2 AND deck_id=$3 AND revision <= $4
                       ORDER BY part,revision DESC) old USING(part)
                 WHERE old.body IS DISTINCT FROM head.body",
            ).bind(org).bind(owner).bind(id).bind(target).bind(current+1).execute(&mut *tx).await?;
        }
        sqlx::query_scalar::<_, i64>(
            "UPDATE deck SET title=COALESCE($4,title), slide_count=COALESCE($5,slide_count),
               deleted=$6, updated_at=now(), revision=revision+1
             WHERE organization=$1 AND actor=$2 AND id=$3 RETURNING revision",
        ).bind(org).bind(owner).bind(id).bind(title).bind(mutation.slide_count).bind(action == "delete")
         .fetch_one(&mut *tx).await?
    } else {
        let title = title.ok_or(INVALID)?;
        let source = if action == "duplicate" {
            if !parts.is_empty() { return Err(INVALID); }
            let source = mutation.source.ok_or(INVALID)?;
            let (rev, count) = sqlx::query_as::<_, (i64, i32)>(
                "SELECT revision,slide_count FROM deck WHERE organization=$1 AND actor=$2 AND id=$3 AND NOT deleted",
            ).bind(org).bind(who.sub).bind(source).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
            Some((source, rev, count))
        } else {
            if mutation.source.is_some() || !keys.contains("meta") || parts.iter().any(|part| part.objects.is_some()) {
                return Err(INVALID);
            }
            None
        };
        let count = source.map(|(_, _, count)| count).or(mutation.slide_count).ok_or(INVALID)?;
        if sqlx::query(
            "INSERT INTO deck (organization,actor,id,title,slide_count) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
        ).bind(org).bind(who.sub).bind(id).bind(title).bind(count).execute(&mut *tx).await?.rows_affected() == 0 {
            return Err(REPLAY);
        }
        if let Some((source, rev, _)) = source {
            sqlx::query(
                "INSERT INTO deck_part (organization,actor,deck_id,part,revision,body)
                 SELECT $1,$2,$3,part,1,body FROM (
                     SELECT DISTINCT ON (part) part,body FROM deck_part
                     WHERE organization=$1 AND actor=$2 AND deck_id=$4 AND revision <= $5
                     ORDER BY part,revision DESC
                 ) snapshot WHERE body IS NOT NULL",
            ).bind(org).bind(who.sub).bind(id).bind(source).bind(rev).execute(&mut *tx).await?;
        }
        1
    };
    for part in parts {
        sqlx::query(
            "INSERT INTO deck_part (organization,actor,deck_id,part,revision,body) VALUES ($1,$2,$3,$4,$5,$6)",
        ).bind(org).bind(owner).bind(id).bind(part.key).bind(next).bind(part.body).execute(&mut *tx).await?;
    }
    sqlx::query(
        "INSERT INTO deck_mutation (organization,actor,request_id,digest,deck_id,action,revision)
         VALUES ($1,$2,$3,$4,$5,$6,$7)",
    ).bind(org).bind(who.sub).bind(mutation.request_id).bind(digest.as_slice()).bind(id).bind(audited)
     .bind(next).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(json!({"id":id,"revision":next}))
}

pub(crate) async fn serve(
    State(app): State<Arc<App>>, Query(input): Query<Input>, method: Method, headers: HeaderMap, payload: Bytes,
) -> Result<Json<Value>, Fault> {
    let who = actor(&app, &headers).await?;
    if method == Method::GET {
        Ok(Json(read(&app, &who, input).await?))
    } else if method == Method::POST && input.sync==Some(true) {
        if payload.len()>8192 { return Err(INVALID); }
        let selection=serde_json::from_slice(&payload).map_err(|_|INVALID)?;
        Ok(Json(live::sync(&app,&who,input.id.ok_or(INVALID)?,input.at,Some(selection)).await?))
    } else if method == Method::POST {
        Ok(Json(write(&app, &who, &headers, payload).await?))
    } else {
        Err(Fault(StatusCode::METHOD_NOT_ALLOWED, "METHOD_NOT_ALLOWED", "This method is unavailable."))
    }
}
