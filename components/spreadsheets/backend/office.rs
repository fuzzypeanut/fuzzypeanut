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

impl office::Provider for App {
    type Actor = Claims;
    const PLUGIN: &'static str = PLUGIN;
    const KIND: &'static str = "spreadsheet";
    const OPEN: &'static str = "/workbook";
    const MIME: &'static str = "application/json";
    const EXTENSION: &'static str = ".json";

    fn db(&self) -> &PgPool { &self.db }

    async fn actor(&self, headers: &HeaderMap) -> Result<Claims,office::Fault> {
        Ok(actor(self,headers).await?)
    }

    async fn list(&self, who: &Claims, query: &str, after: Option<Uuid>, count: i64)
        -> Result<Vec<office::Resource>,office::Fault>
    {
        Ok(books::office_listing(self,who,query,after,count).await?)
    }

    async fn resource(&self, tx: &mut Transaction<'_,Postgres>, who: &Claims, id: Uuid)
        -> Result<office::Resource,office::Fault>
    {
        let row: (String,chrono::DateTime<chrono::Utc>) = sqlx::query_as(
            "SELECT title,updated_at FROM workbook WHERE organization=$1 AND id=$2 AND deleted_at IS NULL FOR SHARE")
            .bind(&who.organization_id).bind(id).fetch_optional(&mut **tx).await?.ok_or(office::MISSING)?;
        let role = sharing::role(self,tx,who,id).await?;
        Ok(office::Resource{id,title:row.0,updated_at:row.1,role})
    }

    async fn create(&self, tx: &mut Transaction<'_,Postgres>, who: &Claims, title: &str, source: Option<&[u8]>)
        -> Result<office::Resource,office::Fault>
    {
        let (mut content, action) = if let Some(bytes) = source {
            let value = serde_json::from_slice(bytes).map_err(|_| office::FAILED)?;
            validation::workbook(&value).map_err(|_| office::FAILED)?;
            (value,"import")
        } else {
            (json!({"format":"fuzzypeanut-sheets","version":1,"title":title,"names":[],"sheets":[{
                "id":format!("s_{}",Uuid::new_v4().simple()),"name":"Sheet1","cells":[],"meta":{
                    "merges":[],"condFormats":[],"validations":[],"charts":[],"filter":null,
                    "comments":[],"frozen":{"rows":0,"cols":0},"tabColor":null,"gridlines":true,
                    "dims":{"rows":1000,"cols":26},"rowSizes":[],"colSizes":[],"hiddenRows":[],"hiddenCols":[]
                }
            }]}),"create")
        };
        content["title"] = json!(title);
        let id = Uuid::new_v4();
        books::insert_workbook(tx,&who.organization_id,who.sub,id,title,&content,&books::preview(&content)).await?;
        books::record_revision(tx,who,who.sub,id,1,title,&content).await?;
        books::record(tx,who,Uuid::new_v4(),id,&Sha256::digest(source.unwrap_or(title.as_bytes())),action,
            &json!({"id":id,"revision":1})).await?;
        self.resource(tx,who,id).await
    }

    async fn render(&self, tx: &mut Transaction<'_,Postgres>, who: &Claims, resource: &office::Resource)
        -> Result<Vec<u8>,office::Fault>
    {
        let (snapshot, revision, checkpoint): (Value,i64,i64) = sqlx::query_as(
            "SELECT content,revision,checkpoint_revision FROM workbook WHERE organization=$1 AND id=$2")
            .bind(&who.organization_id).bind(resource.id).fetch_one(&mut **tx).await?;
        let has_discussions: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT FROM workbook_thread WHERE organization=$1 AND workbook_id=$2)")
            .bind(&who.organization_id).bind(resource.id).fetch_one(&mut **tx).await?;
        if has_discussions {
            return Err(office::Fault(StatusCode::CONFLICT,"EXPORT_UNSUPPORTED",
                "The native workbook file cannot carry shared discussions. The original workbook remains available."));
        }
        let workbook = edits::materialize(tx,&who.organization_id,resource.id,checkpoint,revision,snapshot).await?;
        let data = serde_json::to_vec(&workbook).map_err(|_| office::UNAVAILABLE)?;
        books::record(tx,who,Uuid::new_v4(),resource.id,&Sha256::digest(&data),"export",&json!({"id":resource.id})).await?;
        Ok(data)
    }
}
