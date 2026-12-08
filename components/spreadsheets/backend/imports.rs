use super::*;

const CHUNK: usize = 512 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Part {data:String}

pub(super) async fn upload(app:&App,who:&Claims,id:Uuid,method:Method,offset:Option<usize>,bytes:&[u8])
    -> Result<Response,Fault>
{
    let tenant=&who.organization_id;
    let mut tx=app.db.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("workbook-upload/{tenant}/{}",who.sub)).execute(&mut *tx).await?;
    sqlx::query("DELETE FROM workbook_upload WHERE organization=$1 AND actor=$2 AND updated_at<now()-interval '1 day'")
        .bind(tenant).bind(who.sub).execute(&mut *tx).await?;
    let existing:Option<(i32,bool)>=sqlx::query_as(
        "SELECT received,completed FROM workbook_upload WHERE organization=$1 AND actor=$2 AND id=$3 FOR UPDATE",
    ).bind(tenant).bind(who.sub).bind(id).fetch_optional(&mut *tx).await?;
    let result=match (method,offset) {
        (Method::GET,None) if bytes.is_empty()=> {
            let (received,completed)=existing.ok_or(MISSING)?;
            json!({"id":id,"received":received,"completed":completed})
        }
        (Method::PUT,Some(offset))=> {
            if bytes.len()>CHUNK*2 || offset>=MAX_CONTENT { return Err(INVALID); }
            let part:Part=serde_json::from_slice(bytes).map_err(|_|INVALID)?;
            let data=URL_SAFE_NO_PAD.decode(part.data).map_err(|_|INVALID)?;
            if data.is_empty() || data.len()>CHUNK || offset+data.len()>MAX_CONTENT {
                return Err(INVALID);
            }
            let (received,completed)=existing.unwrap_or((0,false));
            if completed {return Err(REPLAY);}
            let offset=offset as i32;
            if received<offset || offset as usize % CHUNK != 0 {return Err(STALE);}
            if received>offset {
                let previous: Vec<u8> = sqlx::query_scalar("SELECT body FROM workbook_upload_chunk
                    WHERE organization=$1 AND actor=$2 AND upload_id=$3 AND offset_bytes=$4")
                    .bind(tenant).bind(who.sub).bind(id).bind(offset).fetch_optional(&mut *tx).await?.ok_or(REPLAY)?;
                if previous!=data {return Err(REPLAY);}
                return Ok(Json(json!({"id":id,"received":received,"completed":false})).into_response());
            }
            if existing.is_none() {
                let count:i64=sqlx::query_scalar("SELECT count(*) FROM workbook_upload WHERE organization=$1 AND actor=$2 AND NOT completed")
                    .bind(tenant).bind(who.sub).fetch_one(&mut *tx).await?;
                if count>=2 {return Err(Fault(StatusCode::CONFLICT,"IMPORT_LIMIT","Finish or cancel an existing workbook import."));}
                sqlx::query("INSERT INTO workbook_upload(organization,actor,id) VALUES ($1,$2,$3)")
                    .bind(tenant).bind(who.sub).bind(id).execute(&mut *tx).await?;
            }
            let next=offset+data.len() as i32;
            sqlx::query("INSERT INTO workbook_upload_chunk(organization,actor,upload_id,offset_bytes,body) VALUES ($1,$2,$3,$4,$5)")
                .bind(tenant).bind(who.sub).bind(id).bind(offset).bind(data).execute(&mut *tx).await?;
            sqlx::query("UPDATE workbook_upload SET received=$4,updated_at=now() WHERE organization=$1 AND actor=$2 AND id=$3")
                .bind(tenant).bind(who.sub).bind(id).bind(next).execute(&mut *tx).await?;
            json!({"id":id,"received":next,"completed":false})
        }
        (Method::POST,Some(length)) if bytes.is_empty()=> {
            let (received,completed)=existing.ok_or(MISSING)?;
            if length!=received as usize {return Err(STALE);}
            if completed { return Ok(Json(json!({"id":id,"revision":1})).into_response()); }
            let parts:Vec<Vec<u8>>=sqlx::query_scalar("SELECT body FROM workbook_upload_chunk
                WHERE organization=$1 AND actor=$2 AND upload_id=$3 ORDER BY offset_bytes")
                .bind(tenant).bind(who.sub).bind(id).fetch_all(&mut *tx).await?;
            let snapshot=parts.concat();
            if snapshot.len()!=length {return Err(UNAVAILABLE);}
            let document:Value=serde_json::from_slice(&snapshot).map_err(|_|INVALID)?;
            validation::workbook(&document)?;
            let title=books::title(&document["title"])?;
            sqlx::query("INSERT INTO workbook(organization,actor,id,title,content,revision,preview) VALUES ($1,$2,$3,$4,$5,1,$6)")
                .bind(tenant).bind(who.sub).bind(id).bind(title).bind(&document).bind(books::preview(&document)).execute(&mut *tx).await?;
            sqlx::query("INSERT INTO workbook_revision(organization,actor,workbook_id,revision,title,content) VALUES ($1,$2,$3,1,$4,$5)")
                .bind(tenant).bind(who.sub).bind(id).bind(title).bind(&document).execute(&mut *tx).await?;
            sqlx::query("DELETE FROM workbook_upload_chunk WHERE organization=$1 AND actor=$2 AND upload_id=$3")
                .bind(tenant).bind(who.sub).bind(id).execute(&mut *tx).await?;
            sqlx::query("UPDATE workbook_upload SET completed=true,updated_at=now() WHERE organization=$1 AND actor=$2 AND id=$3")
                .bind(tenant).bind(who.sub).bind(id).execute(&mut *tx).await?;
            let result=json!({"id":id,"revision":1});
            books::record(&mut tx,who,id,id,&Sha256::digest(&snapshot),"import",&result).await?;
            result
        }
        (Method::DELETE,None) if bytes.is_empty()=> {
            sqlx::query("DELETE FROM workbook_upload WHERE organization=$1 AND actor=$2 AND id=$3 AND NOT completed")
                .bind(tenant).bind(who.sub).bind(id).execute(&mut *tx).await?;
            json!({"cancelled":true})
        }
        _=>return Err(INVALID),
    };
    tx.commit().await?;
    Ok(Json(result).into_response())
}
