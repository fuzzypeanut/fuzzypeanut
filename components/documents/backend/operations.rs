#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Lookup {
    id: Option<Uuid>,
    after: Option<Uuid>,
    revision: Option<i64>,
    history: Option<bool>,
    operation: Option<Operation>,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Operation { Rename, Duplicate }

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Rename { title: String }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DocumentInput {
    title: String,
    content: Value,
    #[serde(default)]
    imported_comments: Vec<comments::ImportedComment>,
}

#[derive(sqlx::FromRow, Serialize)]
#[serde(rename_all = "camelCase")]
struct Summary {
    id: Uuid,
    title: String,
    revision: i64,
    created_at: chrono::DateTime<chrono::Utc>,
    updated_at: chrono::DateTime<chrono::Utc>,
}

#[derive(sqlx::FromRow, Serialize)]
#[serde(rename_all = "camelCase")]
struct Document {
    #[sqlx(flatten)]
    #[serde(flatten)]
    summary: Summary,
    content: Value,
    role: String,
    collaboration_version: i64,
}

fn single<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let value = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(value)
}

fn json_result(status: StatusCode, value: Value) -> Response {
    let revision = value["revision"].as_i64();
    let mut response = (status, Json(value)).into_response();
    if let Some(revision) = revision {
        response.headers_mut().insert(header::ETAG,
            format!("\"{revision}\"").parse().expect("numeric revision header"));
    }
    response
}

async fn list_or_open(app: &App, who: &Claims, query: Lookup) -> Result<Response, Fault> {
    if query.operation.is_some() { return Err(INVALID); }
    let db=&app.db;
    let decision=if let Some(id)=query.id {
        let mut connection=db.acquire().await?;
        groups::for_document(app,&mut connection,who,id).await?
    } else { groups::Decision::default() };
    let binding_scope = (&who.organization_id, who.sub);
    if query.history == Some(true) || query.revision.is_some() {
        let id = query.id.ok_or(INVALID)?;
        let role: Option<String> = sqlx::query_scalar("SELECT document_role($1,$2,$3)")
            .bind(binding_scope.0).bind(id).bind(binding_scope.1).fetch_one(db).await?;
        match role.as_deref() {
            Some("owner" | "editor") => {},
            Some(_) => return Err(DENIED),
            None => return Err(MISSING),
        }
    }
    if query.history == Some(true) {
        let id = query.id.filter(|_| query.after.is_none()).ok_or(INVALID)?;
        let before = query.revision.unwrap_or(i64::MAX);
        let known: bool = sqlx::query_scalar("SELECT EXISTS(SELECT FROM document
            WHERE organization=$1 AND id=$3 AND document_role($1,$3,$2,$4) IS NOT NULL)")
            .bind(binding_scope.0).bind(binding_scope.1).bind(id).bind(&decision.matched_group_ids).fetch_one(db).await?;
        if !known { return Err(MISSING); }
        let rows: Vec<(i64, chrono::DateTime<chrono::Utc>, Uuid)> = sqlx::query_as(
            "SELECT r.version,r.occurred_at,r.changed_by FROM document_revision r
             JOIN document d ON (r.organization,r.actor,r.document_id)=(d.organization,d.actor,d.id)
             WHERE d.organization=$1 AND d.id=$3 AND document_role($1,$3,$2,$4) IN ('owner','editor') AND r.version<$5
             ORDER BY r.version DESC LIMIT 101")
            .bind(binding_scope.0).bind(binding_scope.1).bind(id).bind(&decision.matched_group_ids).bind(before).fetch_all(db).await?;
        let next = (rows.len() > 100).then(|| rows[99].0);
        let items: Vec<_> = rows.into_iter().take(100).map(|(version, date, author)| json!({"version":version,"createdAt":date,"actorId":author})).collect();
        return Ok(Json(json!({"items":items,"nextVersion":next})).into_response());
    }
    match (query.id, query.after, query.revision) {
        (None, after, None) => {
            let mut rows: Vec<Summary> = sqlx::query_as(
                "SELECT id,title,revision,created_at,updated_at FROM document
                 WHERE organization=$1 AND actor=$2 AND deleted_at IS NULL
                   AND ($3::uuid IS NULL OR id>$3) ORDER BY id LIMIT 51")
                .bind(binding_scope.0).bind(binding_scope.1).bind(after).fetch_all(db).await?;
            let next = (rows.len() > 50).then(|| rows[49].id);
            rows.truncate(50);
            Ok(Json(json!({"items":rows,"nextCursor":next})).into_response())
        }
        (Some(id), None, None) => {
            let doc: Document = sqlx::query_as(
                "SELECT id,title,revision,created_at,updated_at,content,collaboration_version,document_role($1,$3,$2,$4) AS role FROM document
                 WHERE organization=$1 AND id=$3 AND document_role($1,$3,$2,$4) IS NOT NULL")
                .bind(binding_scope.0).bind(binding_scope.1).bind(id).bind(&decision.matched_group_ids).fetch_optional(db).await?.ok_or(MISSING)?;
            Ok(json_result(StatusCode::OK, json!(doc)))
        }
        (Some(id), None, Some(version)) if version > 0 => {
            let revision: (String, Value, chrono::DateTime<chrono::Utc>, Uuid) = sqlx::query_as(
                "SELECT r.title,r.content,r.occurred_at,r.changed_by FROM document_revision r
                 JOIN document d ON (r.organization,r.actor,r.document_id)=(d.organization,d.actor,d.id)
                 WHERE d.organization=$1 AND d.id=$3 AND document_role($1,$3,$2,$4) IN ('owner','editor') AND r.version=$5")
                .bind(binding_scope.0).bind(binding_scope.1).bind(id).bind(&decision.matched_group_ids).bind(version)
                .fetch_optional(db).await?.ok_or(MISSING)?;
            Ok(json_result(StatusCode::OK, json!({"revision":version,"title":revision.0,"content":revision.1,"createdAt":revision.2,"actorId":revision.3})))
        }
        _ => Err(INVALID),
    }
}

async fn retained_review_version(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>, organization: &str, id: Uuid, content: &Value,
) -> Result<bool, Fault> {
    // The ordinary version-history window bounds exceptional attribution checks.
    sqlx::query_scalar("SELECT EXISTS (SELECT FROM (
        SELECT content FROM document_revision WHERE organization=$1 AND document_id=$2
        ORDER BY version DESC LIMIT 100
    ) revisions WHERE content=$3)")
        .bind(organization).bind(id).bind(content).fetch_one(&mut **tx).await.map_err(Into::into)
}

fn valid_title(title: String) -> Result<String, Fault> {
    let title = title.trim();
    if title.is_empty() || title.len() > 256 || title.chars().any(char::is_control) {
        return Err(INVALID);
    }
    Ok(title.to_owned())
}

async fn mutate(app: &App, who: &Claims, method: Method, query: Lookup, headers: &HeaderMap, body: Bytes) -> Result<Response, Fault> {
    if query.after.is_some() || query.revision.is_some() || query.history.is_some() {
        return Err(INVALID);
    }
    let request = single(headers, "idempotency-key").and_then(|value| Uuid::parse_str(value).ok()).ok_or(INVALID)?;
    let (action, expected) = match (&method, query.id, &query.operation) {
        (&Method::POST, None, None) => ("create", None),
        (&Method::PUT | &Method::DELETE, Some(_), None)
        | (&Method::PUT, Some(_), Some(Operation::Rename))
        | (&Method::POST, Some(_), Some(Operation::Duplicate)) => {
            let revision = single(headers, "if-match").ok_or(REVISION)?
                .strip_prefix('"').and_then(|value| value.strip_suffix('"'))
                .and_then(|value| value.parse::<i64>().ok()).filter(|value| *value > 0).ok_or(INVALID)?;
            let action = match (&method, &query.operation) {
                (_, Some(Operation::Rename)) => "rename",
                (_, Some(Operation::Duplicate)) => "duplicate",
                (&Method::PUT, _) => "edit",
                _ => "delete",
            };
            (action, Some(revision))
        }
        _ => return Err(INVALID),
    };
    let mut rename = None;
    let input = if matches!(action, "delete" | "duplicate") {
        if !body.is_empty() { return Err(INVALID); }
        None
    } else {
        if body.len() > MAX_CONTENT || !single(headers, "content-type").is_some_and(|v| v.split(';').next() == Some("application/json")) {
            return Err(INVALID);
        }
        if action == "rename" {
            let input: Rename = serde_json::from_slice(&body).map_err(|_| INVALID)?;
            rename = Some(valid_title(input.title)?);
            None
        } else {
        let mut input: DocumentInput = serde_json::from_slice(&body).map_err(|_| INVALID)?;
        input.title = valid_title(input.title)?;
        if !validation::document(&input.content) || (action != "create" && !input.imported_comments.is_empty()) { return Err(INVALID); }
        Some(input)
        }
    };
    let scope = (&who.organization_id, who.sub);
    let mut hash = Sha256::new();
    hash.update(serde_json::to_vec(&(action, query.id, expected)).map_err(|_| INVALID)?);
    hash.update(&body);
    let digest = hash.finalize();
    let mut tx = app.db.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("{}/{}/{request}", scope.0, scope.1)).execute(&mut *tx).await?;
    let source = query.id.unwrap_or_else(Uuid::new_v4);
    let mut owner = who.sub;
    let mut current = None;
    if expected.is_some() {
        let (source_owner, revision, deleted): (Uuid, i64, bool) = sqlx::query_as(
            "SELECT actor,revision,deleted_at IS NOT NULL FROM document WHERE organization=$1 AND id=$2 FOR UPDATE")
            .bind(scope.0).bind(source).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
        // Re-evaluate after obtaining the row lock shared by grants and writes.
        let role = groups::access(app,&mut tx,who,source).await?;
        let role = if deleted && action == "delete" && source_owner == who.sub {
            "owner"
        } else {
            role.as_deref().ok_or(MISSING)?
        };
        if (action == "delete" && role != "owner") ||
            (matches!(action, "edit" | "rename") && !matches!(role, "owner" | "editor")) {
            return Err(DENIED);
        }
        current = Some((revision,deleted));
        if action != "duplicate" { owner = source_owner; }
    }
    let prior: Option<(Vec<u8>, i16, Value)> = sqlx::query_as(
        "SELECT request_digest,status,result FROM document_mutation WHERE organization=$1 AND actor=$2 AND request_id=$3")
        .bind(scope.0).bind(scope.1).bind(request).fetch_optional(&mut *tx).await?;
    if let Some((previous,status,response)) = prior {
        if previous.as_slice() != digest.as_slice() {
            return Err(REPLAY);
        }
        return Ok(json_result(StatusCode::from_u16(status as u16).map_err(|_| UNAVAILABLE)?, response));
    }
    if let Some((revision,deleted)) = current {
        if deleted { return Err(MISSING); }
        if Some(revision) != expected { return Err(STALE); }
    }
    let id = if action == "duplicate" { Uuid::new_v4() } else { source };
    let new_revision = match action {
        "create" | "duplicate" => 1,
        _ => expected.and_then(|n| n.checked_add(1)).ok_or(UNAVAILABLE)?,
    };
    match action {
        "create" => {
            let input = input.ok_or(INVALID)?;
            insert_document(&mut tx,who,id,&input.title,&input.content,input.imported_comments).await?;
        }
        "duplicate" => {
            let (title, content): (String, Value) = sqlx::query_as("SELECT title,content FROM document WHERE organization=$1 AND id=$2")
                .bind(scope.0).bind(source).fetch_one(&mut *tx).await?;
            let mut title = format!("Copy of {title}");
            let end = title.floor_char_boundary(title.len().min(256));
            title.truncate(end);
            sqlx::query("INSERT INTO document (organization,actor,id,title,content) VALUES ($1,$2,$3,$4,$5)")
                .bind(scope.0).bind(owner).bind(id).bind(title).bind(content).execute(&mut *tx).await?;
        }
        "edit" => {
            let input = input.ok_or(INVALID)?;
            let previous: Value = sqlx::query_scalar("SELECT content FROM document WHERE organization=$1 AND id=$2")
                .bind(scope.0).bind(id).fetch_one(&mut *tx).await?;
            if !validation::review_transition(Some(&previous), &input.content, who.sub) {
                // Authorized restoration may recover old review metadata exactly as recorded.
                if !retained_review_version(&mut tx, scope.0, id, &input.content).await? { return Err(INVALID); }
            }
            sqlx::query("UPDATE document SET title=$3,content=$4,revision=$5,updated_at=clock_timestamp(),
                         collaboration_version=collaboration_version+1,collaboration_floor=collaboration_version+1
                         WHERE organization=$1 AND id=$2")
                .bind(scope.0).bind(id).bind(input.title).bind(input.content).bind(new_revision)
                .execute(&mut *tx).await?;
            sqlx::query("DELETE FROM document_step WHERE organization=$1 AND document_id=$2")
                .bind(scope.0).bind(id).execute(&mut *tx).await?;
        }
        "rename" => {
            sqlx::query("UPDATE document SET title=$3,revision=$4,updated_at=clock_timestamp() WHERE organization=$1 AND id=$2")
                .bind(scope.0).bind(id).bind(rename.ok_or(INVALID)?).bind(new_revision).execute(&mut *tx).await?;
        }
        "delete" => {
            sqlx::query("UPDATE document SET deleted_at=clock_timestamp() WHERE organization=$1 AND id=$2")
                .bind(scope.0).bind(id).execute(&mut *tx).await?;
        }
        _ => return Err(INVALID),
    }
    let (status, response) = if action == "delete" { (StatusCode::OK, json!({"deleted":true})) } else {
        record_revision(&mut tx,who,id,owner).await?;
        let status = if matches!(action, "create" | "duplicate") { StatusCode::CREATED } else { StatusCode::OK };
        (status, json!({"id":id,"revision":new_revision}))
    };
    record(&mut tx,who,id,request,action,digest.as_slice(),status,&response).await?;
    tx.commit().await?;
    Ok(json_result(status, response))
}

async fn insert_document(tx: &mut sqlx::Transaction<'_,sqlx::Postgres>, who: &Claims,
    id: Uuid, title: &str, content: &Value, imported_comments: Vec<comments::ImportedComment>) -> Result<(),Fault>
{
    if !validation::review_transition(None,content,who.sub) { return Err(INVALID); }
    sqlx::query("INSERT INTO document (organization,actor,id,title,content) VALUES ($1,$2,$3,$4,$5)")
        .bind(&who.organization_id).bind(who.sub).bind(id).bind(title).bind(content).execute(&mut **tx).await?;
    comments::insert_imported(tx,who,id,content,imported_comments).await?;
    Ok(())
}

async fn record_revision(db: &mut sqlx::PgConnection, who: &Claims, id: Uuid, owner: Uuid) -> Result<(),Fault> {
    sqlx::query("INSERT INTO document_revision (organization,actor,document_id,version,title,content,changed_by)
                 SELECT organization,actor,id,revision,title,content,$4 FROM document
                 WHERE organization=$1 AND actor=$2 AND id=$3")
        .bind(&who.organization_id).bind(owner).bind(id).bind(who.sub).execute(db).await?;
    Ok(())
}

async fn record(db: &mut sqlx::PgConnection, who: &Claims, id: Uuid, request: Uuid,
    action: &str, digest: &[u8], status: StatusCode, result: &Value) -> Result<(),Fault>
{
    sqlx::query("INSERT INTO document_mutation (organization,actor,request_id,document_id,action,request_digest,status,result)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8)")
        .bind(&who.organization_id).bind(who.sub).bind(request).bind(id).bind(action).bind(digest)
        .bind(status.as_u16() as i16).bind(result).execute(db).await?;
    Ok(())
}

async fn documents(State(app): State<Arc<App>>, method: Method, headers: HeaderMap,
    query: Result<Query<Lookup>, axum::extract::rejection::QueryRejection>, body: Bytes) -> Result<Response, Fault>
{
    let who = actor(&app, &headers).await?;
    let Query(query) = query.map_err(|_| INVALID)?;
    if method == Method::GET {
        list_or_open(&app, &who, query).await
    } else {
        mutate(&app, &who, method, query, &headers, body).await
    }
}
