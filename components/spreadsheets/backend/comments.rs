use super::*;
use sqlx::PgConnection;

const LIMIT: Fault = Fault(StatusCode::CONFLICT,"COMMENT_LIMIT","This discussion has reached its current comment limit.");

#[derive(Deserialize,Serialize)]
#[serde(deny_unknown_fields)]
struct Anchor {r1:u32,c1:u32,r2:u32,c2:u32}
impl Anchor {
    fn valid(&self) -> bool { self.r1<=self.r2 && self.r2<1_048_576 && self.c1<=self.c2 && self.c2<16_384 }
}

#[derive(Deserialize)]
#[serde(tag="action",rename_all="lowercase",deny_unknown_fields)]
enum Change {
    Add {sheet:String,anchor:Anchor,text:String},
    Reply {thread:Uuid,text:String},
    Resolve {thread:Uuid,resolved:bool},
}

fn text(value:&str) -> Result<&str,Fault> {
    let value=value.trim();
    if value.is_empty() || value.len()>2048 || value.chars().any(|ch| ch.is_control() && ch!='\n' && ch!='\t') {
        Err(INVALID)
    } else { Ok(value) }
}

pub(super) async fn list(db:&mut PgConnection,who:&Claims,id:Uuid,sheet:&str) -> Result<Value,Fault> {
    if sheet.is_empty() || sheet.len()>128 { return Err(INVALID); }
    let threads: Vec<Value> = sqlx::query_scalar(
        "SELECT jsonb_build_object('id',t.id,'anchor',t.anchor,'author',t.author,'text',t.body,
             'resolved',t.resolved,'createdAt',t.created_at,'replies',COALESCE((
                 SELECT jsonb_agg(jsonb_build_object('id',r.id,'author',r.author,'text',r.body,'createdAt',r.created_at)
                    ORDER BY r.created_at,r.id) FROM workbook_reply r
                 WHERE (r.organization,r.workbook_id,r.thread_id)=(t.organization,t.workbook_id,t.id)
             ),'[]'::jsonb))
         FROM workbook_thread t WHERE organization=$1 AND workbook_id=$2 AND sheet=$3
         ORDER BY created_at,id LIMIT 40",
    ).bind(&who.organization_id).bind(id).bind(sheet).fetch_all(db).await?;
    Ok(json!({"threads":threads}))
}

pub(super) async fn change(db:&mut PgConnection,who:&Claims,id:Uuid,role:&str,workbook:&Value,bytes:&[u8])
    -> Result<(&'static str,Value),Fault>
{
    if bytes.len()>12_288 { return Err(INVALID); }
    if role=="viewer" { return Err(DENIED); }
    let tenant=&who.organization_id;
    match serde_json::from_slice(bytes).map_err(|_| INVALID)? {
        Change::Add {sheet,anchor,text:body} => {
            if !anchor.valid() || !workbook["sheets"].as_array().is_some_and(|sheets| sheets.iter().any(|entry|entry["id"]==sheet)) {
                return Err(INVALID);
            }
            let thread=Uuid::new_v4();
            let result=sqlx::query("INSERT INTO workbook_thread(organization,workbook_id,id,sheet,anchor,author,body)
                SELECT $1,$2,$3,$4,$5,$6,$7 WHERE
                (SELECT count(*) FROM workbook_thread WHERE organization=$1 AND workbook_id=$2 AND sheet=$4)<40")
                .bind(tenant).bind(id).bind(thread).bind(sheet).bind(json!(anchor)).bind(who.sub)
                .bind(text(&body)?).execute(db).await?;
            if result.rows_affected()==0 { return Err(LIMIT); }
            Ok(("comment",json!({"id":thread})))
        }
        Change::Reply {thread,text:body} => {
            let (resolved,): (bool,) = sqlx::query_as("SELECT resolved FROM workbook_thread WHERE organization=$1 AND workbook_id=$2 AND id=$3")
                .bind(tenant).bind(id).bind(thread).fetch_optional(&mut *db).await?.ok_or(MISSING)?;
            if resolved { return Err(REPLAY); }
            let reply=Uuid::new_v4();
            let result=sqlx::query("INSERT INTO workbook_reply(organization,workbook_id,thread_id,id,author,body)
                SELECT $1,$2,$3,$4,$5,$6 WHERE
                (SELECT count(*) FROM workbook_reply WHERE organization=$1 AND workbook_id=$2 AND thread_id=$3)<16")
                .bind(tenant).bind(id).bind(thread).bind(reply).bind(who.sub).bind(text(&body)?).execute(db).await?;
            if result.rows_affected()==0 { return Err(LIMIT); }
            Ok(("reply",json!({"id":reply})))
        }
        Change::Resolve {thread,resolved} => {
            let result=sqlx::query("UPDATE workbook_thread SET resolved=$4 WHERE organization=$1 AND workbook_id=$2 AND id=$3 AND
                (author=$5 OR $6)")
                .bind(tenant).bind(id).bind(thread).bind(resolved).bind(who.sub)
                .bind(matches!(role,"owner"|"editor")).execute(db).await?;
            if result.rows_affected()==0 { return Err(MISSING); }
            Ok(("resolve",json!({"id":thread,"resolved":resolved})))
        }
    }
}
