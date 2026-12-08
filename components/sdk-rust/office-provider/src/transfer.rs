use super::*;

static CONVERSIONS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Start {
    name: String,
    content_type: String,
    title: Option<String>,
    size: i64,
}

#[derive(sqlx::FromRow)]
struct Import {
    id: Uuid,
    name: String,
    content_type: String,
    title: String,
    size: i32,
    received: i32,
    resource: Option<Uuid>,
    expires_at: DateTime<Utc>,
}

impl Import {
    fn json(&self) -> Value {
        json!({"id":self.id,"name":self.name,"size":self.size,"received":self.received,
            "chunkSize":CHUNK,"expiresAt":self.expires_at})
    }
}

async fn import(tx: &mut Transaction<'_, Postgres>, who: &impl Member, id: Uuid) -> Result<Option<Import>, Fault> {
    Ok(sqlx::query_as("SELECT id,name,content_type,title,size,received,resource,expires_at FROM office_import
        WHERE organization=$1 AND actor=$2 AND id=$3 AND expires_at>now() FOR UPDATE")
        .bind(who.organization()).bind(who.id()).bind(id).fetch_optional(&mut **tx).await?)
}

pub(super) async fn begin<P: Provider>(State(app): State<Arc<P>>, headers: HeaderMap, input: Result<Json<Start>, JsonRejection>) -> Result<Response, Fault> {
    let who = app.actor(&headers).await?;
    let id = request_key(&headers)?;
    let Json(input) = input.map_err(|_| INVALID)?;
    let name = &input.name;
    if name.is_empty() || name.chars().count()>255 || name.chars().any(|c| c.is_control() || matches!(c,'/'|'\\')) {
        return Err(INVALID);
    }
    if input.size > i64::from(MAX_BYTES) { return Err(TOO_LARGE); }
    if input.size <= 0 { return Err(INVALID); }
    let mime = input.content_type.trim();
    // Files may detect native JSON as plain text. Extension and native schema still apply.
    if !name.to_ascii_lowercase().ends_with(P::EXTENSION)
        || ![P::MIME, "application/json", "application/octet-stream", "text/plain"].contains(&mime) { return Err(FORMAT); }
    let default_title = &name[..name.len()-P::EXTENSION.len()];
    let title = title(input.title.as_deref().unwrap_or(default_title))?;
    let mut tx = app.db().begin().await?;
    lock(&mut tx, &who, "import").await?;
    let row = if let Some(row) = import(&mut tx, &who, id).await? {
        if &row.name != name || row.content_type != mime || row.title != title || i64::from(row.size) != input.size {
            return Err(CONFLICT);
        }
        if let Some(id) = row.resource { app.resource(&mut tx,&who,id).await?; }
        row
    } else {
        let count: i64 = sqlx::query_scalar("SELECT count(*) FROM office_import
            WHERE organization=$1 AND actor=$2 AND resource IS NULL AND expires_at>now()")
            .bind(who.organization()).bind(who.id()).fetch_one(&mut *tx).await?;
        if count>=8 { return Err(LIMIT); }
        sqlx::query("DELETE FROM office_import WHERE organization=$1 AND actor=$2 AND id=$3 AND expires_at<=now()")
            .bind(who.organization()).bind(who.id()).bind(id).execute(&mut *tx).await?;
        sqlx::query_as("INSERT INTO office_import (organization,actor,id,name,content_type,title,size)
            VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id,name,content_type,title,size,received,resource,expires_at")
            .bind(who.organization()).bind(who.id()).bind(id).bind(name).bind(mime).bind(title).bind(input.size as i32)
            .fetch_one(&mut *tx).await?
    };
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(row.json())).into_response())
}

pub(super) async fn inspect<P: Provider>(State(app): State<Arc<P>>, headers: HeaderMap, args: Result<Query<Id>, QueryRejection>) -> Result<Json<Value>, Fault> {
    let who = app.actor(&headers).await?;
    let Query(args) = args.map_err(|_| INVALID)?;
    let mut tx = app.db().begin().await?;
    let row = import(&mut tx,&who,args.id).await?.ok_or(MISSING)?;
    if let Some(id) = row.resource { app.resource(&mut tx,&who,id).await?; }
    Ok(Json(row.json()))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Part { id: Uuid, offset: i32, sha256: String }

fn hash(data: &[u8]) -> String { format!("{:x}", Sha256::digest(data)) }

fn valid_chunk(part: &Part, body: &[u8], size: i32) -> bool {
    part.offset>=0 && part.offset<size && part.offset % CHUNK == 0
        && body.len() == (size - part.offset).min(CHUNK) as usize
        && part.sha256 == hash(body)
}

pub(super) async fn append<P: Provider>(State(app): State<Arc<P>>, headers: HeaderMap, args: Result<Query<Part>, QueryRejection>, body: Bytes) -> Result<Json<Value>, Fault> {
    let who = app.actor(&headers).await?;
    let Query(part) = args.map_err(|_| INVALID)?;
    if body.len()>CHUNK as usize { return Err(TOO_LARGE); }
    if headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()) != Some("application/octet-stream") {
        return Err(FORMAT);
    }
    let mut tx = app.db().begin().await?;
    let mut row = import(&mut tx,&who,part.id).await?.ok_or(MISSING)?;
    if row.resource.is_some() || part.offset>row.received { return Err(CONFLICT); }
    if !valid_chunk(&part, &body, row.size) { return Err(INVALID); }
    if part.offset<row.received {
        let prior: Vec<u8> = sqlx::query_scalar("SELECT body FROM office_import_chunk
            WHERE organization=$1 AND actor=$2 AND id=$3 AND offset_bytes=$4")
            .bind(who.organization()).bind(who.id()).bind(row.id).bind(part.offset).fetch_one(&mut *tx).await?;
        if prior.as_slice()!=body.as_ref() { return Err(CONFLICT); }
        return Ok(Json(row.json()));
    }
    sqlx::query("INSERT INTO office_import_chunk(organization,actor,id,offset_bytes,body) VALUES ($1,$2,$3,$4,$5)")
        .bind(who.organization()).bind(who.id()).bind(row.id).bind(part.offset).bind(body.as_ref()).execute(&mut *tx).await?;
    row.received += body.len() as i32;
    sqlx::query("UPDATE office_import SET received=$4 WHERE organization=$1 AND actor=$2 AND id=$3")
        .bind(who.organization()).bind(who.id()).bind(row.id).bind(row.received).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(row.json()))
}

pub(super) async fn cancel<P: Provider>(State(app): State<Arc<P>>, headers: HeaderMap, args: Result<Query<Id>, QueryRejection>) -> Result<Json<Value>, Fault> {
    let who = app.actor(&headers).await?;
    let Query(args) = args.map_err(|_| INVALID)?;
    let mut tx = app.db().begin().await?;
    let row = import(&mut tx,&who,args.id).await?.ok_or(MISSING)?;
    if row.resource.is_some() { return Err(CONFLICT); }
    sqlx::query("DELETE FROM office_import WHERE organization=$1 AND actor=$2 AND id=$3")
        .bind(who.organization()).bind(who.id()).bind(row.id).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(json!({"cancelled":true})))
}

pub(super) async fn complete<P: Provider>(State(app): State<Arc<P>>, headers: HeaderMap, args: Result<Query<Id>, QueryRejection>) -> Result<Response, Fault> {
    let who = app.actor(&headers).await?;
    let Query(args) = args.map_err(|_| INVALID)?;
    let _slot = CONVERSIONS.try_acquire().map_err(|_| UNAVAILABLE)?;
    let mut tx = app.db().begin().await?;
    let transfer = import(&mut tx,&who,args.id).await?.ok_or(MISSING)?;
    let row = if let Some(id) = transfer.resource {
        app.resource(&mut tx,&who,id).await?
    } else {
        if transfer.received != transfer.size { return Err(CONFLICT); }
        let parts: Vec<Vec<u8>> = sqlx::query_scalar("SELECT body FROM office_import_chunk
            WHERE organization=$1 AND actor=$2 AND id=$3 ORDER BY offset_bytes")
            .bind(who.organization()).bind(who.id()).bind(transfer.id).fetch_all(&mut *tx).await?;
        let data = parts.concat();
        if data.len()!=transfer.size as usize { return Err(UNAVAILABLE); }
        let row = app.create(&mut tx,&who,&transfer.title,Some(&data)).await?;
        sqlx::query("UPDATE office_import SET resource=$4 WHERE organization=$1 AND actor=$2 AND id=$3")
            .bind(who.organization()).bind(who.id()).bind(transfer.id).bind(row.id).execute(&mut *tx).await?;
        sqlx::query("DELETE FROM office_import_chunk WHERE organization=$1 AND actor=$2 AND id=$3")
            .bind(who.organization()).bind(who.id()).bind(transfer.id).execute(&mut *tx).await?;
        row
    };
    tx.commit().await?;
    Ok((StatusCode::CREATED,Json(resource_json::<P>(&who,&row))).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all="camelCase",deny_unknown_fields)]
pub(super) struct StartExport { id: Uuid, content_type: String }

fn chunks(size: i32) -> i32 { (size+CHUNK-1)/CHUNK }

fn export_name<P: Provider>(source: &str) -> String {
    let name: String = source.chars().take(255-P::EXTENSION.len()).map(|c| {
        if c.is_control() || matches!(c,'/'|'\\'|':'|'*'|'?'|'"'|'<'|'>'|'|') { '_' } else { c }
    }).collect();
    let name = &name[..name.floor_char_boundary(name.len().min(255-P::EXTENSION.len()))];
    let name = name.trim_matches(|c: char| c=='.' || c.is_whitespace());
    format!("{}{}",if name.is_empty() { P::KIND } else { name },P::EXTENSION)
}

pub(super) async fn export<P: Provider>(State(app): State<Arc<P>>, headers: HeaderMap, input: Result<Json<StartExport>,JsonRejection>) -> Result<Response,Fault> {
    let who = app.actor(&headers).await?;
    let Json(input) = input.map_err(|_| INVALID)?;
    if input.content_type!=P::MIME { return Err(FORMAT); }
    let _slot = CONVERSIONS.try_acquire().map_err(|_| UNAVAILABLE)?;
    let mut tx = app.db().begin().await?;
    lock(&mut tx,&who,"export").await?;
    let row = app.resource(&mut tx,&who,input.id).await?;
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM office_export
        WHERE organization=$1 AND actor=$2 AND expires_at>now()")
        .bind(who.organization()).bind(who.id()).fetch_one(&mut *tx).await?;
    if count>=8 { return Err(LIMIT); }
    let body = app.render(&mut tx,&who,&row).await?;
    if body.is_empty() || body.len()>MAX_BYTES as usize { return Err(TOO_LARGE); }
    let size = body.len() as i32;
    let id = Uuid::new_v4();
    let expires: DateTime<Utc> = sqlx::query_scalar("INSERT INTO office_export(organization,actor,id,resource,body)
        VALUES ($1,$2,$3,$4,$5) RETURNING expires_at")
        .bind(who.organization()).bind(who.id()).bind(id).bind(row.id).bind(&body).fetch_one(&mut *tx).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED,Json(json!({"id":id,"name":export_name::<P>(&row.title),"contentType":P::MIME,
        "size":size,"chunks":chunks(size),"sha256":hash(&body),"expiresAt":expires}))).into_response())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Sequence { id: Uuid, seq: i32 }

pub(super) async fn chunk<P: Provider>(State(app): State<Arc<P>>, headers: HeaderMap, args: Result<Query<Sequence>,QueryRejection>) -> Result<Json<Value>,Fault> {
    let who = app.actor(&headers).await?;
    let Query(args) = args.map_err(|_| INVALID)?;
    let mut tx = app.db().begin().await?;
    let (id,size): (Uuid,i32) = sqlx::query_as("SELECT resource,octet_length(body) FROM office_export
        WHERE organization=$1 AND actor=$2 AND id=$3 AND expires_at>now() FOR SHARE")
        .bind(who.organization()).bind(who.id()).bind(args.id).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
    app.resource(&mut tx,&who,id).await?;
    let count = chunks(size);
    if !(0..count).contains(&args.seq) { return Err(MISSING); }
    let offset = args.seq * CHUNK;
    let data: Vec<u8> = sqlx::query_scalar("SELECT substring(body FROM $4 FOR $5) FROM office_export
        WHERE organization=$1 AND actor=$2 AND id=$3")
        .bind(who.organization()).bind(who.id()).bind(args.id)
        .bind(offset+1).bind((size-offset).min(CHUNK)).fetch_one(&mut *tx).await?;
    Ok(Json(json!({"seq":args.seq,"chunks":count,"size":data.len(),"data":STANDARD.encode(&data)})))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_alignment_size_and_digest_of_all_parts() {
        let bytes = vec![42;CHUNK as usize];
        let mut part = Part { id:Uuid::new_v4(),offset:0,sha256:hash(&bytes) };
        let size = CHUNK + 5;
        assert!(valid_chunk(&part,&bytes,size));
        part.offset = 1;
        assert!(!valid_chunk(&part,&bytes,size));
        part.offset = CHUNK;
        part.sha256 = hash(b"hello");
        assert!(valid_chunk(&part,b"hello",size));
        assert!(!valid_chunk(&part,b"bye!!",size));
        assert!(!valid_chunk(&part,b"hell",size));
        assert_eq!(chunks(size),2);
    }
}
