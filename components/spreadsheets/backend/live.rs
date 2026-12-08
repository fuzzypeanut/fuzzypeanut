use super::*;
use sqlx::PgConnection;

#[derive(Deserialize,Serialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
struct Position {sheet_id:String,row:u32,col:u32,r2:u32,c2:u32}

pub(super) async fn sync(app:&App,who:&Claims,id:Uuid,since:Option<i64>,presence:Option<&[u8]>) -> Result<Value,Fault> {
    let tenant=&who.organization_id;
    let mut tx=app.db.begin().await?;
    let revision:i64=sqlx::query_scalar(
        "SELECT revision FROM workbook WHERE organization=$1 AND id=$2 AND deleted_at IS NULL FOR SHARE",
    ).bind(tenant).bind(id).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
    let role=sharing::role(app,&mut tx,who,id).await?;
    if let Some(raw)=presence {
        if raw.len()>1024 { return Err(INVALID); }
        let selection:Position=serde_json::from_slice(raw).map_err(|_| INVALID)?;
        if selection.sheet_id.is_empty() || selection.sheet_id.len()>128 ||
            selection.sheet_id.chars().any(|c| !c.is_ascii_alphanumeric() && c!='_' && c!='-') ||
            selection.row>=1_048_576 || selection.r2>=1_048_576 || selection.col>=16_384 || selection.c2>=16_384 {
            return Err(INVALID);
        }
        sqlx::query("DELETE FROM workbook_presence WHERE organization=$1 AND workbook_id=$2 AND expires_at<=now()")
            .bind(tenant).bind(id).execute(&mut *tx).await?;
        sqlx::query("INSERT INTO workbook_presence (organization,workbook_id,actor,selection,expires_at)
            VALUES ($1,$2,$3,$4,now()+interval '4 seconds')
            ON CONFLICT (organization,workbook_id,actor)
            DO UPDATE SET selection=excluded.selection,expires_at=excluded.expires_at")
            .bind(tenant).bind(id).bind(who.sub).bind(json!(selection)).execute(&mut *tx).await?;
    }
    let peers:Vec<Value>=sqlx::query_scalar("SELECT jsonb_build_object('actor',actor,'selection',selection)
        FROM workbook_presence WHERE organization=$1 AND workbook_id=$2 AND actor<>$3 AND expires_at>now()
        ORDER BY actor LIMIT 32").bind(tenant).bind(id).bind(who.sub).fetch_all(&mut *tx).await?;
    let since=since.unwrap_or(revision);
    if since<1 || since>revision { return Err(INVALID); }
    let (edits,reset)=changes(&mut tx,tenant,id,since,revision).await?;
    tx.commit().await?;
    Ok(json!({"revision":revision,"role":role,"peers":peers,"edits":edits,"reset":reset}))
}

async fn changes(db:&mut PgConnection,tenant:&str,id:Uuid,since:i64,revision:i64)
    -> Result<(Vec<Value>,bool),Fault>
{
    let end=revision.min(since+3);
    if end==since { return Ok((Vec::new(),false)); }
    let edits:Vec<(i64,Value)>=sqlx::query_as(
        "SELECT revision,jsonb_build_object('revision',revision,'actor',actor,'delta',delta)
         FROM workbook_edit_range($1,$2,$3,$4) ORDER BY revision",
    ).bind(tenant).bind(id).bind(since).bind(end).fetch_all(db).await?;
    let complete=edits.len() as i64==end-since &&
        edits.iter().enumerate().all(|(offset,(number,_))| *number==since+1+offset as i64);
    if !complete { return Ok((Vec::new(),true)); }
    Ok((edits.into_iter().map(|(_,value)|value).collect(),false))
}
