use super::*;

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub(super) struct Selection {
    id: Option<Uuid>,
    version: Option<i64>,
    before: Option<i64>,
    history: bool,
    search: String,
    sort: Sort,
    view: View,
    sheet: Option<String>,
    offset: Option<usize>,
    since: Option<i64>,
    after: Option<Uuid>,
    operation: Option<Operation>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Sort { #[default] Modified, Name }

#[derive(Default, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
enum View { #[default] Personal, Shared, Recent, Starred, #[serde(skip)] Accessible }

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum Operation { Rename, Duplicate, Validate, Sharing, Star, Restore, Edit, Comment, Chunk, Sync, DraftKey, Import }

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Write { title: String, content: Value }
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Rename { title: String }

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
struct Summary {
    id: Uuid, title: String, revision: i64,
    updated_at: chrono::DateTime<chrono::Utc>,
    role: String,
    starred: bool,
    preview: Value,
}

fn unique_header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let value = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(value)
}

pub(super) async fn workbooks(
    State(app): State<Arc<App>>, method: Method, headers: HeaderMap,
    selected: Result<Query<Selection>, axum::extract::rejection::QueryRejection>, bytes: Bytes,
) -> Result<Response, Fault> {
    let who = actor(&app, &headers).await?;
    let Query(selected) = selected.map_err(|_| INVALID)?;
    if matches!(selected.operation,Some(Operation::Import)) {
        let id=selected.id.filter(|id|!id.is_nil()).ok_or(INVALID)?;
        return imports::upload(&app,&who,id,method,selected.offset,&bytes).await;
    }
    if matches!(selected.operation,Some(Operation::DraftKey)) {
        if method!=Method::GET { return Err(INVALID); }
        let id=selected.id.ok_or(INVALID)?;
        let mut db=app.db.acquire().await?;
        if !matches!(sharing::role(&app,&mut db,&who,id).await?.as_str(),"owner"|"editor") { return Err(DENIED); }
        let master=app.draft_key.as_ref().ok_or(UNAVAILABLE)?;
        let scope=serde_json::to_vec(&("spreadsheets-draft-v1",&who.organization_id,who.sub,id)).map_err(|_|INVALID)?;
        let key=ring::hmac::sign(master,&scope);
        return Ok(Json(json!({"key":URL_SAFE_NO_PAD.encode(key.as_ref())})).into_response());
    }
    if matches!(selected.operation,Some(Operation::Sync)) {
        let id=selected.id.ok_or(INVALID)?;
        let position=match method {
            Method::GET if bytes.is_empty()=>None,
            Method::POST=>Some(bytes.as_ref()),
            _=>return Err(INVALID),
        };
        return Ok(Json(live::sync(&app,&who,id,selected.since,position).await?).into_response());
    }
    if method == Method::GET {
        return Ok(Json(read(&app, &who, selected).await?).into_response());
    }

    if method == Method::POST && selected.id.is_none() && matches!(selected.operation,Some(Operation::Validate)) {
        let data: Write = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
        validation::workbook(&data.content)?;
        return Ok(Json(json!({"valid":true})).into_response());
    }

    let requires_revision = !matches!(selected.operation, Some(Operation::Sharing | Operation::Star | Operation::Comment));
    let expected = if selected.id.is_some() && requires_revision {
        Some(unique_header(&headers, "if-match").and_then(|x| x.strip_prefix('"')?.strip_suffix('"')?.parse::<i64>().ok())
            .filter(|x| *x > 0).ok_or(REVISION)?)
    } else { None };
    let action = match (&method, selected.id, selected.operation) {
        (&Method::POST, None, None) => "create",
        (&Method::POST, Some(_), Some(Operation::Duplicate)) => "duplicate",
        (&Method::PUT, Some(_), Some(Operation::Rename)) => "rename",
        (&Method::PUT, Some(_), None) => "save",
        (&Method::PUT, Some(_), Some(Operation::Edit)) => "edit",
        (&Method::POST, Some(_), Some(Operation::Comment)) => "comment",
        (&Method::PUT, Some(_), Some(Operation::Restore)) => "restore",
        (&Method::PUT, Some(_), Some(Operation::Sharing)) => "sharing",
        (&Method::PUT, Some(_), Some(Operation::Star)) => "star",
        (&Method::DELETE, Some(_), Some(Operation::Star)) => "unstar",
        (&Method::DELETE, Some(_), None) => "delete",
        _ => return Err(INVALID),
    };
    if selected.version.is_some() && action != "restore" { return Err(INVALID); }
    if matches!(action, "delete" | "duplicate" | "restore" | "star" | "unstar") && !bytes.is_empty() { return Err(INVALID); }
    let request = unique_header(&headers, "idempotency-key").and_then(|x| Uuid::parse_str(x).ok()).ok_or(INVALID)?;
    let mut digest = Sha256::new();
    digest.update(serde_json::to_vec(&json!([action, selected.id, selected.version, expected])).map_err(|_| INVALID)?);
    digest.update(&bytes);
    let digest = digest.finalize().to_vec();
    let mut tx = app.db.begin().await?;
    let org = &who.organization_id;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("{org}/{}:{request}",who.sub)).execute(&mut *tx).await?;
    let mut resource_role = None;
    let mut current = if let Some(id)=selected.id {
        let row: (Uuid,i64,String,Value,bool,i64) = sqlx::query_as(
            "SELECT actor,revision,title,content,deleted_at IS NOT NULL,checkpoint_revision FROM workbook WHERE organization=$1 AND id=$2 FOR UPDATE")
            .bind(org).bind(id).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
        let role = if row.4 {
            if action != "delete" || row.0 != who.sub { return Err(MISSING); }
            "owner".to_owned()
        } else {
            sharing::role(&app, &mut tx, &who, id).await?
        };
        let allowed = match action {
            "star" | "unstar" => true,
            "comment" => role != "viewer",
            "save" | "edit" => matches!(role.as_str(), "owner" | "editor"),
            _ => role == "owner",
        };
        if !allowed { return Err(DENIED); }
        resource_role = Some(role);
        Some(row)
    } else { None };

    if let Some((old, response)) = sqlx::query_as::<_, (Vec<u8>,Value)>(
        "SELECT request_hash,response FROM workbook_mutation WHERE organization=$1 AND actor=$2 AND request_id=$3")
        .bind(org).bind(who.sub).bind(request).fetch_optional(&mut *tx).await? {
        // Existing Increment 1 request keys did not include the optional source version.
        let same = if selected.version.is_none() && old != digest {
            let mut legacy = Sha256::new();
            legacy.update(serde_json::to_vec(&json!([action, selected.id, expected])).map_err(|_| INVALID)?);
            legacy.update(&bytes);
            old.as_slice() == legacy.finalize().as_slice()
        } else { old == digest };
        if !same { return Err(REPLAY); }
        return Ok(reply(action, response));
    }

    if let Some((_, revision, _, _, deleted,_)) = current.as_ref() {
        if *deleted { return Err(MISSING); }
        if requires_revision && expected != Some(*revision) { return Err(STALE); }
    }
    if let Some(id) = selected.id {
        if matches!(action, "sharing" | "star" | "unstar" | "comment") {
            let (logged, response) = if action == "sharing" {
                (sharing::grant(&app, &mut tx, &who, id, &bytes).await?, json!({"saved":true}))
            } else if action=="comment" {
                let (_,revision,_,snapshot,_,checkpoint)=current.ok_or(MISSING)?;
                let content=edits::materialize(&mut tx,org,id,checkpoint,revision,snapshot).await?;
                comments::change(&mut tx,&who,id,resource_role.as_deref().ok_or(MISSING)?,&content,&bytes).await?
            } else {
                let sql = if action == "star" {
                    "INSERT INTO workbook_star (organization,workbook_id,actor) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING"
                } else {
                    "DELETE FROM workbook_star WHERE organization=$1 AND workbook_id=$2 AND actor=$3"
                };
                sqlx::query(sql).bind(org).bind(id).bind(who.sub).execute(&mut *tx).await?;
                (action,json!({"starred":action=="star"}))
            };
            record(&mut tx, &who,request,id,&digest,logged,&response).await?;
            tx.commit().await?;
            return Ok(reply(action,response));
        }
    }
    let owner = current.as_ref().map_or(who.sub, |r|r.0);
    if let Some((_, revision, _, content, _, checkpoint)) = current.as_mut() {
        if matches!(action,"rename"|"duplicate"|"edit") {
            *content = edits::materialize(&mut tx,org,selected.id.ok_or(INVALID)?,*checkpoint,*revision,content.take()).await?;
        }
    }
    let id = if action == "duplicate" { Uuid::new_v4() } else { selected.id.unwrap_or_else(Uuid::new_v4) };
    let revision = if matches!(action,"create" | "duplicate") { 1 } else { expected.ok_or(INVALID)? + 1 };
    if action == "edit" {
        let (_, _, _, mut content, _, checkpoint) = current.ok_or(MISSING)?;
        let delta = edits::validate_delta(&bytes)?;
        edits::apply(&mut content,delta.clone())?;
        validation::workbook(&content)?;
        let name = title(&content["title"])?;
        let preview = preview(&content);
        let size = serde_json::to_vec(&content).map_err(|_| INVALID)?.len();
        if size>MAX_CONTENT { return Err(Fault(StatusCode::PAYLOAD_TOO_LARGE,"WORKBOOK_LIMIT","This workbook exceeds the current storage limit.")); }

        sqlx::query("INSERT INTO workbook_edit(organization,workbook_id,revision,actor,delta) VALUES ($1,$2,$3,$4,$5)")
            .bind(org).bind(id).bind(revision).bind(who.sub).bind(delta).execute(&mut *tx).await?;
        if revision-checkpoint >= edits::CHECKPOINT_INTERVAL {
            sqlx::query("INSERT INTO workbook_revision(organization,actor,workbook_id,revision,title,content,changed_by) VALUES ($1,$2,$3,$4,$5,$6,$7)")
                .bind(org).bind(owner).bind(id).bind(revision).bind(name).bind(&content).bind(who.sub).execute(&mut *tx).await?;
            sqlx::query("UPDATE workbook SET content=$4,checkpoint_revision=$5,revision=$5 WHERE organization=$1 AND actor=$2 AND id=$3")
                .bind(org).bind(owner).bind(id).bind(&content).bind(revision).execute(&mut *tx).await?;
            edits::compact(&mut tx,org,id,checkpoint,revision).await?;
        }
        sqlx::query("UPDATE workbook SET title=$4,revision=$5,preview=$6,updated_at=now() WHERE organization=$1 AND actor=$2 AND id=$3")
            .bind(org).bind(owner).bind(id).bind(name).bind(revision).bind(preview).execute(&mut *tx).await?;
    } else if action == "delete" {
        sqlx::query("UPDATE workbook SET deleted_at=now(),revision=$4 WHERE organization=$1 AND actor=$2 AND id=$3")
            .bind(org).bind(owner).bind(id).bind(revision).execute(&mut *tx).await?;
    } else {
        if let Some((_, revision, _, _, _, checkpoint))=current.as_ref() {
            if action!="duplicate" && revision>checkpoint {
                edits::compact(&mut tx,org,id,*checkpoint,*revision).await?;
            }
        }
        let (name, mut content) = match action {
            "rename" => {
                let renamed: Rename = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
                (renamed.title, current.ok_or(MISSING)?.3)
            }
            "restore" => {
                let version = selected.version.filter(|revision| *revision > 0).ok_or(INVALID)?;
                let restored = at_revision(&mut tx,org,owner,id,version).await?;
                (restored["title"].as_str().ok_or(INVALID)?.to_owned(),restored)
            }
            "duplicate" => {
                let (_, _, title, content, _, _) = current.ok_or(MISSING)?;
                (format!("Copy of {}",title.chars().take(245).collect::<String>()), content)
            }
            _ => {
                let data: Write = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
                validation::workbook(&data.content)?;
                (data.title,data.content)
            }
        };
        let name = name.trim();
        if name.is_empty() || name.chars().count() > 256 || name.chars().any(char::is_control) { return Err(INVALID); }
        content.as_object_mut().ok_or(INVALID)?.insert("title".into(),json!(name));
        let preview=preview(&content);
        if revision == 1 {
            insert_workbook(&mut tx,org,owner,id,name,&content,&preview).await?;
        } else {
            sqlx::query("UPDATE workbook SET title=$4,content=$5,revision=$6,checkpoint_revision=$6,preview=$7,updated_at=now() WHERE organization=$1 AND actor=$2 AND id=$3")
                .bind(org).bind(owner).bind(id).bind(name).bind(&content).bind(revision).bind(preview).execute(&mut *tx).await?;
        }
        record_revision(&mut tx,&who,owner,id,revision,name,&content).await?;
    }
    let response = json!({"id":id,"revision":revision});
    record(&mut tx,&who,request,id,&digest,action,&response).await?;
    tx.commit().await?;
    Ok(reply(action,response))
}

pub(super) async fn insert_workbook(db: &mut sqlx::PgConnection, org: &str, owner: Uuid, id: Uuid,
    title: &str, content: &Value, preview: &Value) -> Result<(),Fault>
{
    sqlx::query("INSERT INTO workbook (organization,actor,id,title,content,revision,preview) VALUES ($1,$2,$3,$4,$5,1,$6)")
        .bind(org).bind(owner).bind(id).bind(title).bind(content).bind(preview).execute(db).await?;
    Ok(())
}

pub(super) async fn record_revision(db: &mut sqlx::PgConnection, who: &Claims, owner: Uuid,
    id: Uuid, revision: i64, title: &str, content: &Value) -> Result<(),Fault>
{
    sqlx::query("INSERT INTO workbook_revision (organization,actor,workbook_id,revision,title,content,changed_by) VALUES ($1,$2,$3,$4,$5,$6,$7)")
        .bind(&who.organization_id).bind(owner).bind(id).bind(revision).bind(title).bind(content).bind(who.sub).execute(db).await?;
    Ok(())
}

pub(super) fn preview(workbook:&Value) -> Value {
    let mut grid=vec![vec![String::new();4];3];
    let Some(cells)=workbook["sheets"][0]["cells"].as_array() else { return json!([]); };
    let mut visible=0;
    for cell in cells {
        let (Some(r),Some(c))=(cell[0].as_u64(),cell[1].as_u64()) else { continue; };
        if r>=3 || c>=4 { continue; }
        let data=&cell[2];
        let label = if let Some(formula)=data["f"].as_str() { format!("={formula}") }
            else if let Some(text)=data["v"].as_str() { text.to_owned() }
            else if data["v"].is_number() || data["v"].is_boolean() { data["v"].to_string() }
            else { continue; };
        grid[r as usize][c as usize]=label.chars().take(24).collect();
        visible+=1;
        if visible==12 { break; }
    }
    if visible==0 { json!([]) } else { json!(grid) }
}

pub(super) fn title(value: &Value) -> Result<&str,Fault> {
    value.as_str().filter(|name| !name.is_empty() && name.trim()==*name &&
        name.chars().count()<=256 && !name.chars().any(char::is_control)).ok_or(INVALID)
}

async fn at_revision(db: &mut sqlx::PgConnection, tenant: &str, owner: Uuid, id: Uuid, revision: i64)
    -> Result<Value,Fault>
{
    let (base,content): (i64,Value) = sqlx::query_as("SELECT revision,content FROM workbook_revision
        WHERE organization=$1 AND actor=$2 AND workbook_id=$3 AND revision<=$4 ORDER BY revision DESC LIMIT 1")
        .bind(tenant).bind(owner).bind(id).bind(revision).fetch_optional(&mut *db).await?.ok_or(MISSING)?;
    if base != revision {
        let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM workbook_edit_range($1,$2,$3-1,$3))")
            .bind(tenant).bind(id).bind(revision).fetch_one(&mut *db).await?;
        if !exists { return Err(MISSING); }
    }
    edits::materialize(db,tenant,id,base,revision,content).await
}

pub(super) async fn record(tx: &mut sqlx::PgConnection, who: &Claims, request: Uuid, id: Uuid, digest: &[u8],
    action: &str, response: &Value) -> Result<(), Fault>
{
    sqlx::query("INSERT INTO workbook_mutation (organization,actor,request_id,workbook_id,request_hash,action,response,audit_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)")
        .bind(&who.organization_id).bind(who.sub).bind(request).bind(id).bind(digest).bind(action).bind(response)
        .bind(Uuid::new_v4()).execute(tx).await?;
    Ok(())
}

fn reply(action: &str, body: Value) -> Response {
    let status = if matches!(action,"create" | "duplicate") { StatusCode::CREATED } else { StatusCode::OK };
    (status, Json(body)).into_response()
}

async fn read(app: &App, who: &Claims, query: Selection) -> Result<Value,Fault> {
    let db = &app.db;
    let org = &who.organization_id;
    if let Some(id) = query.id {
        let mut tx = db.begin().await?;
        let (owner, current_title, snapshot, revision, checkpoint): (Uuid,String,Value,i64,i64) = sqlx::query_as(
            "SELECT actor,title,content,revision,checkpoint_revision FROM workbook
             WHERE organization=$1 AND id=$2 AND deleted_at IS NULL FOR SHARE")
            .bind(org).bind(id).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
        let role = sharing::role(app, &mut tx, who, id).await?;
        if matches!(query.operation, Some(Operation::Sharing)) {
            if role != "owner" { return Err(DENIED); }
            return sharing::grants(app, &mut tx, who, id).await;
        }
        if matches!(query.operation,Some(Operation::Comment)) {
            return comments::list(&mut tx,who,id,query.sheet.as_deref().ok_or(INVALID)?).await;
        }
        if query.history {
            let entries: Vec<Value> = sqlx::query_scalar(
                "SELECT jsonb_build_object('revision',history.revision,'changedAt',history.changed_at,'actor',history.actor)
                 FROM (
                    SELECT revision,changed_at,actor FROM workbook_edit_history WHERE organization=$1 AND workbook_id=$3
                    UNION ALL
                    SELECT r.revision,r.changed_at,COALESCE(r.changed_by,r.actor) FROM workbook_revision r WHERE
                        r.organization=$1 AND r.actor=$2 AND r.workbook_id=$3 AND NOT EXISTS(
                            SELECT 1 FROM workbook_edit_history e WHERE (e.organization,e.workbook_id,e.revision)=
                                (r.organization,r.workbook_id,r.revision))
                 ) history
                 WHERE ($4::bigint IS NULL OR revision<$4) ORDER BY revision DESC LIMIT 51")
                .bind(org).bind(owner).bind(id).bind(query.before).fetch_all(&mut *tx).await?;
            let after = (entries.len()>50).then(|| entries[49]["revision"].clone());
            return Ok(json!({"items":entries.into_iter().take(50).collect::<Vec<_>>(),"before":after}));
        }
        let (title, content, revision) = if let Some(version) = query.version {
            if version<1 || version>revision { return Err(MISSING); }
            let content=at_revision(&mut tx,org,owner,id,version).await?;
            (content["title"].as_str().ok_or(INVALID)?.to_owned(),content,version)
        } else {
            let content=edits::materialize(&mut tx,org,id,checkpoint,revision,snapshot).await?;
            (current_title,content,revision)
        };
        if matches!(query.operation,Some(Operation::Chunk)) {
            let offset=query.offset.unwrap_or_default();
            if offset>0 && query.version.is_none() { return Err(INVALID); }
            let encoded=serde_json::to_vec(&content).map_err(|_| UNAVAILABLE)?;
            let remaining=encoded.get(offset..).ok_or(INVALID)?;
            let length=remaining.len().min(512*1024);
            return Ok(json!({
                "id":id,"revision":revision,"title":title,"role":role,"offset":offset,
                "nextOffset":(length<remaining.len()).then_some(offset+length),
                "contentChunk":URL_SAFE_NO_PAD.encode(&remaining[..length]),
            }));
        }
        let full=json!({"id":id,"revision":revision,"title":title,"content":content,"role":role});
        if serde_json::to_vec(&full).map_err(|_|UNAVAILABLE)?.len()>4*1024*1024 {
            return Err(Fault(StatusCode::PAYLOAD_TOO_LARGE,"USE_WORKBOOK_CHUNKS","Open this workbook using its bounded loading route."));
        }
        return Ok(full);
    }
    let mut items = listing(app,who,query,26).await?;
    let next = (items.len()>25).then(|| items[24].id);
    items.truncate(25);
    Ok(json!({"items":items,"nextCursor":next}))
}

pub(super) async fn office_listing(app: &App, who: &Claims, search: &str, after: Option<Uuid>, count: i64)
    -> Result<Vec<fp_office_provider::Resource>,Fault>
{
    let query = Selection {view:View::Accessible,search:search.into(),after,..Selection::default()};
    Ok(listing(app,who,query,count).await?.into_iter().map(|row| fp_office_provider::Resource {
        id:row.id,title:row.title,updated_at:row.updated_at,role:row.role,
    }).collect())
}

async fn listing(app: &App, who: &Claims, query: Selection, count: i64) -> Result<Vec<Summary>,Fault> {
    if (query.view != View::Accessible && query.search.len()>256) || query.search.chars().any(char::is_control) { return Err(INVALID); }
    let (cursor, order) = match query.sort {
        Sort::Modified => ("(w.updated_at,w.id)<(c.updated_at,c.id)","w.updated_at DESC,w.id DESC"),
        Sort::Name => ("(lower(w.title),w.id)>(lower(c.title),c.id)","lower(w.title),w.id"),
    };
    let matched = if query.view == View::Personal { Vec::new() } else { sharing::listing_groups(app, who).await? };
    let view = match query.view {
        View::Personal => "w.actor=$2",
        View::Shared => "w.actor<>$2",
        View::Recent => "w.updated_at>=now()-interval '30 days'",
        View::Starred => "star.actor IS NOT NULL",
        View::Accessible => "TRUE",
    };
    let sql = format!("SELECT w.id,w.title,w.revision,w.updated_at,
        workbook_role($1,w.id,$2,$5) AS role,star.actor IS NOT NULL AS starred,w.preview FROM workbook w
        LEFT JOIN workbook_star star ON (star.organization,star.workbook_id,star.actor)=(w.organization,w.id,$2)
        LEFT JOIN workbook c ON c.organization=$1 AND c.id=$4 AND c.deleted_at IS NULL
          AND workbook_role($1,c.id,$2,$5) IS NOT NULL
        WHERE w.organization=$1 AND w.deleted_at IS NULL AND ({view})
          AND workbook_role($1,w.id,$2,$5) IS NOT NULL
          AND ($3='' OR strpos(lower(w.title),lower($3))>0) AND ($4::uuid IS NULL OR {cursor})
        ORDER BY {order} LIMIT $6");
    Ok(sqlx::query_as(&sql).bind(&who.organization_id).bind(who.sub)
        .bind(query.search.trim()).bind(query.after).bind(matched).bind(count).fetch_all(&app.db).await?)
}
