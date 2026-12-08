use super::*;
use fp_office_provider as office;
use sqlx::{Postgres, Transaction};

impl From<Fault> for office::Fault {
    fn from(error: Fault) -> Self {
        match error.0 {
            StatusCode::NOT_FOUND => office::MISSING,
            _ => Self(error.0,error.1,error.2),
        }
    }
}

impl office::Member for Claims {
    fn organization(&self) -> &str { &self.organization_id }
    fn id(&self) -> Uuid { self.sub }
}

#[derive(Deserialize)]
#[serde(rename_all="camelCase", deny_unknown_fields)]
struct Bundle {
    format: String,
    format_version: i64,
    title: String,
    content: Value,
    #[serde(default)]
    comments: Vec<Value>,
}

impl office::Provider for App {
    type Actor = Claims;
    const PLUGIN: &'static str = PLUGIN;
    const KIND: &'static str = "document";
    const OPEN: &'static str = "/document";
    const MIME: &'static str = "application/vnd.fuzzypeanut.document+json";
    const EXTENSION: &'static str = ".fpdoc";

    fn db(&self) -> &PgPool { &self.db }

    async fn actor(&self, headers: &HeaderMap) -> Result<Claims,office::Fault> {
        Ok(actor(self,headers).await?)
    }

    async fn list(&self, who: &Claims, query: &str, after: Option<Uuid>, count: i64)
        -> Result<Vec<office::Resource>,office::Fault>
    {
        Ok(library::office_listing(self,who,query,after,count).await?)
    }

    async fn resource(&self, tx: &mut Transaction<'_,Postgres>, who: &Claims, id: Uuid)
        -> Result<office::Resource,office::Fault>
    {
        let row: (String,chrono::DateTime<chrono::Utc>) = sqlx::query_as(
            "SELECT title,updated_at FROM document WHERE organization=$1 AND id=$2 AND deleted_at IS NULL FOR SHARE")
            .bind(&who.organization_id).bind(id).fetch_optional(&mut **tx).await?.ok_or(office::MISSING)?;
        let role = groups::access(self,tx,who,id).await?.ok_or(office::MISSING)?;
        Ok(office::Resource{id,title:row.0,updated_at:row.1,role})
    }

    async fn create(&self, tx: &mut Transaction<'_,Postgres>, who: &Claims, title: &str, source: Option<&[u8]>)
        -> Result<office::Resource,office::Fault>
    {
        let (content, action) = if let Some(bytes) = source {
            let bundle: Bundle = serde_json::from_slice(bytes).map_err(|_| office::FAILED)?;
            // Import cannot attribute an existing discussion to its original canonical users.
            // Reject rather than flatten or impersonate them.
            if bundle.format!="fuzzypeanut-document" || bundle.format_version!=1 || bundle.title.is_empty()
                || !bundle.comments.is_empty() || !validation::document(&bundle.content) {
                return Err(office::FAILED);
            }
            (bundle.content,"import")
        } else {
            (json!({"type":"doc","content":[{"type":"paragraph"}]}),"create")
        };
        let id = Uuid::new_v4();
        insert_document(tx,who,id,title,&content,Vec::new()).await.map_err(|error| {
            if source.is_some() && error.0==StatusCode::BAD_REQUEST { office::FAILED } else { error.into() }
        })?;
        record_revision(tx,who,id,who.sub).await?;
        record(tx,who,id,Uuid::new_v4(),action,&Sha256::digest(source.unwrap_or(title.as_bytes())),
            StatusCode::CREATED,&json!({"id":id,"revision":1})).await?;
        self.resource(tx,who,id).await
    }

    async fn render(&self, tx: &mut Transaction<'_,Postgres>, who: &Claims, resource: &office::Resource)
        -> Result<Vec<u8>,office::Fault>
    {
        let content: Value = sqlx::query_scalar("SELECT content FROM document WHERE organization=$1 AND id=$2")
            .bind(&who.organization_id).bind(resource.id).fetch_one(&mut **tx).await?;
        let comments: Vec<Value> = sqlx::query_scalar("SELECT data FROM document_comment
            WHERE organization=$1 AND document_id=$2 ORDER BY position")
            .bind(&who.organization_id).bind(resource.id).fetch_all(&mut **tx).await?;
        let data = serde_json::to_vec(&json!({"format":"fuzzypeanut-document","formatVersion":1,
            "title":resource.title,"content":content,"comments":comments})).map_err(|_| office::UNAVAILABLE)?;
        record(tx,who,resource.id,Uuid::new_v4(),"export",&Sha256::digest(&data),StatusCode::OK,
            &json!({"id":resource.id})).await?;
        Ok(data)
    }
}
