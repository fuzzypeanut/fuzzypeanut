use super::*;
use base64::engine::general_purpose::STANDARD;
use fp_office_provider as office;
use sqlx::{Postgres, Transaction};
use std::collections::{HashMap, HashSet};

const ASSET_BLOCK: usize = 900_000;
const CONTRACT_LIMIT: usize = office::MAX_BYTES as usize;

impl From<Fault> for office::Fault {
    fn from(error: Fault) -> Self {
        if error.0 == StatusCode::NOT_FOUND { office::MISSING } else { Self(error.0,error.1,error.2) }
    }
}

impl office::Member for Claims {
    fn organization(&self) -> &str { &self.organization_id }
    fn id(&self) -> Uuid { self.sub }
}

impl office::Provider for App {
    type Actor = Claims;
    const PLUGIN: &'static str = PLUGIN;
    const KIND: &'static str = "presentation";
    const OPEN: &'static str = "/presentation";
    const MIME: &'static str = "application/json";
    const EXTENSION: &'static str = ".fpslides";

    fn db(&self) -> &PgPool { &self.db }

    async fn actor(&self, headers: &HeaderMap) -> Result<Claims,office::Fault> {
        Ok(actor(self,headers).await?)
    }

    async fn list(&self, who: &Claims, query: &str, after: Option<Uuid>, count: i64)
        -> Result<Vec<office::Resource>,office::Fault>
    {
        let groups = sharing::listing_groups(self, who).await?;
        Ok(sqlx::query_as(
            "SELECT id,title,updated_at,role FROM (
                SELECT id,title,updated_at,deck_role($1,id,$2,$5) AS role FROM deck
                WHERE organization=$1 AND NOT deleted AND strpos(lower(title),lower($3))>0
                  AND ($4::uuid IS NULL OR id>$4)
             ) available WHERE role IS NOT NULL ORDER BY id LIMIT $6")
            .bind(&who.organization_id).bind(who.sub).bind(query).bind(after).bind(groups).bind(count)
            .fetch_all(&self.db).await?)
    }

    async fn resource(&self, tx: &mut Transaction<'_,Postgres>, who: &Claims, id: Uuid)
        -> Result<office::Resource,office::Fault>
    {
        let (title,updated_at) = sqlx::query_as(
            "SELECT title,updated_at FROM deck WHERE organization=$1 AND id=$2 AND NOT deleted FOR SHARE")
            .bind(&who.organization_id).bind(id).fetch_optional(&mut **tx).await?.ok_or(office::MISSING)?;
        let role = sharing::role(self,tx,who,id).await?;
        Ok(office::Resource{id,title,updated_at,role})
    }

    async fn create(&self, tx: &mut Transaction<'_,Postgres>, who: &Claims, title: &str, source: Option<&[u8]>)
        -> Result<office::Resource,office::Fault>
    {
        if title.chars().count()>160 { return Err(office::INVALID); }
        let id = Uuid::new_v4();
        let mut deck = match source {
            Some(data) => {
                let envelope: Envelope = serde_json::from_slice(data).map_err(|_|office::FAILED)?;
                if envelope.format != "fuzzypeanut-presentation" || envelope.version != 1 {
                    return Err(office::FAILED);
                }
                envelope.presentation
            }
            None => empty_deck(),
        };
        let meta = deck.as_object_mut().ok_or(office::FAILED)?;
        meta.insert("id".into(),json!(id));
        meta.insert("title".into(),json!(title));
        validate(&deck)?;
        let (count,parts) = split(deck)?;
        sqlx::query("INSERT INTO deck (organization,actor,id,title,slide_count) VALUES ($1,$2,$3,$4,$5)")
            .bind(&who.organization_id).bind(who.sub).bind(id).bind(title).bind(count)
            .execute(&mut **tx).await?;
        for (key,body) in parts {
            sqlx::query("INSERT INTO deck_part (organization,actor,deck_id,part,revision,body) VALUES ($1,$2,$3,$4,1,$5)")
                .bind(&who.organization_id).bind(who.sub).bind(id).bind(key).bind(body)
                .execute(&mut **tx).await?;
        }
        record(tx,who,id,1,if source.is_some() {"import"} else {"create"},source.unwrap_or(title.as_bytes())).await?;
        self.resource(tx,who,id).await
    }

    async fn render(&self, tx: &mut Transaction<'_,Postgres>, who: &Claims, resource: &office::Resource)
        -> Result<Vec<u8>,office::Fault>
    {
        let (owner,revision): (Uuid,i64) = sqlx::query_as(
            "SELECT actor,revision FROM deck WHERE organization=$1 AND id=$2 AND NOT deleted")
            .bind(&who.organization_id).bind(resource.id).fetch_one(&mut **tx).await?;
        let mut remaining = CONTRACT_LIMIT;
        let mut load = Snapshot {tx,org:&who.organization_id,owner,id:resource.id,revision,remaining:&mut remaining};
        let mut meta = load.part("meta").await?;
        let header = meta.as_object_mut().ok_or(office::UNAVAILABLE)?;
        let slide_ids = header.remove("slideIds").ok_or(office::UNAVAILABLE)?;
        let asset_ids = header.remove("assetIds").ok_or(office::UNAVAILABLE)?;
        let mut slides = Vec::new();
        for id in ids(&slide_ids)? {
            slides.push(load.part(&format!("slide:{id}")).await?);
        }
        let mut assets = HashMap::new();
        for id in ids(&asset_ids)? {
            let mut asset = load.part(&format!("asset:{id}")).await?;
            let fields = asset.as_object_mut().ok_or(office::UNAVAILABLE)?;
            let chunks = fields.remove("chunks").and_then(|value|value.as_u64())
                .filter(|count|(1..=CONTRACT_LIMIT.div_ceil(ASSET_BLOCK) as u64).contains(count)).ok_or(office::TOO_LARGE)?;
            let mut data = String::new();
            for seq in 0..chunks {
                let chunk = load.part(&format!("chunk:{id}:{seq}")).await?;
                data.push_str(chunk.as_str().ok_or(office::UNAVAILABLE)?);
            }
            fields.insert("data".into(),json!(data));
            assets.insert(id,asset);
        }
        header.insert("title".into(),json!(resource.title));
        header.insert("slides".into(),json!(slides));
        header.insert("assets".into(),json!(assets));
        validate(&meta).map_err(|_|office::Fault(StatusCode::CONFLICT,"EXPORT_UNSUPPORTED",
            "This deck contains unsupported native file content. The original remains available."))?;
        let data = serde_json::to_vec(&Envelope {format:"fuzzypeanut-presentation".into(),version:1,presentation:meta})
            .map_err(|_|office::UNAVAILABLE)?;
        if data.len()>CONTRACT_LIMIT { return Err(office::TOO_LARGE); }
        record(tx,who,resource.id,revision,"export",&data).await?;
        Ok(data)
    }
}

struct Snapshot<'a,'db> {
    tx: &'a mut Transaction<'db,Postgres>,
    org: &'a str,
    owner: Uuid,
    id: Uuid,
    revision: i64,
    remaining: &'a mut usize,
}

impl Snapshot<'_,'_> {
    async fn part(&mut self, key: &str) -> Result<Value,office::Fault> {
        let row: (Option<Value>, i32) = sqlx::query_as(
            "SELECT CASE WHEN octet_length(body::text)<=$6 THEN body END,
                    COALESCE(octet_length(body::text),0)
               FROM deck_part WHERE organization=$1 AND actor=$2 AND deck_id=$3 AND part=$4 AND revision<=$5
               ORDER BY revision DESC LIMIT 1")
            .bind(self.org).bind(self.owner).bind(self.id).bind(key).bind(self.revision).bind(*self.remaining as i32)
            .fetch_optional(&mut **self.tx).await?.ok_or(office::UNAVAILABLE)?;
        *self.remaining = self.remaining.checked_sub(row.1 as usize).ok_or(office::TOO_LARGE)?;
        row.0.ok_or(office::UNAVAILABLE)
    }
}

async fn record(tx: &mut Transaction<'_,Postgres>, who: &Claims, id: Uuid, revision: i64, action: &str, source: &[u8])
    -> Result<(),office::Fault>
{
    sqlx::query("INSERT INTO deck_mutation (organization,actor,request_id,digest,deck_id,action,revision) VALUES ($1,$2,$3,$4,$5,$6,$7)")
        .bind(&who.organization_id).bind(who.sub).bind(Uuid::new_v4()).bind(Sha256::digest(source).as_slice())
        .bind(id).bind(action).bind(revision).execute(&mut **tx).await?;
    Ok(())
}

#[derive(Deserialize,Serialize)]
#[serde(deny_unknown_fields)]
struct Envelope { format: String, version: u8, presentation: Value }

fn empty_deck() -> Value {
    let time = chrono::Utc::now();
    json!({"schema":1,"size":{"w":960,"h":540},
      "theme":{"id":"simple-light","name":"Simple Light","colors":{
        "dk1":"#202124","lt1":"#ffffff","dk2":"#3c4043","lt2":"#f1f3f4",
        "accent1":"#1a73e8","accent2":"#e8710a","accent3":"#188038","accent4":"#d93025",
        "accent5":"#9334e6","accent6":"#12b5cb","hlink":"#1a73e8"
      },"fonts":{"heading":"Roboto","body":"Roboto"}},
      "masters":[{"id":"master","name":"Master","background":{"color":"theme:lt1"},"elements":[]}],
      "layouts":[{"id":"blank","name":"Blank","masterId":"master","elements":[]}],
      "slides":[{"id":"first","layoutId":"blank","elements":[],"background":null,
        "notes":"","hidden":false,"transition":{"type":"none","duration":500},"animations":[]}],
      "assets":{},"guides":{"x":[],"y":[]},"meta":{"created":time,"modified":time}})
}

fn ids(value: &Value) -> Result<Vec<&str>,office::Fault> {
    let mut seen = HashSet::new();
    value.as_array().filter(|items|items.len()<=1000).ok_or(office::FAILED)?.iter().map(|item|
        item.as_str().filter(|id|decks::valid_object_id(id) && seen.insert(*id)).ok_or(office::FAILED)
    ).collect()
}

fn collection(value: &Value) -> Result<&[Value],office::Fault> {
    value.as_array().filter(|items|items.len()<=1000).map(Vec::as_slice).ok_or(office::FAILED)
}

fn identity(value: &Value) -> Result<&str,office::Fault> {
    value["id"].as_str().filter(|id|decks::valid_object_id(id)).ok_or(office::FAILED)
}

fn optional_number(node: &Value, key: &str) -> bool {
    node.get(key).is_none_or(Value::is_number)
}

fn text_body(body: &Value) -> bool {
    let style = |value: &Value| value.is_object() && optional_number(value,"size")
        && ["font","color","highlight","link"].iter().all(|key| value.get(key).is_none_or(Value::is_string));
    body["insets"].as_array().is_some_and(|items|items.len()==4 && items.iter().all(Value::is_number))
        && style(&body["defaults"]) && optional_number(body,"fitScale")
        && collection(&body["paragraphs"]).is_ok_and(|paragraphs|paragraphs.iter().all(|paragraph|
            ["level","lineHeight","spaceBefore","spaceAfter"].iter().all(|key|optional_number(paragraph,key))
                && collection(&paragraph["runs"]).is_ok_and(|runs|runs.iter().all(|run|
                    style(run) && run["text"].is_string()))))
}

fn safe_palette(theme: &Value) -> bool {
    theme["colors"].as_object().is_some_and(|colors| colors.values().all(|value|
        value.as_str().is_some_and(|color| color.eq_ignore_ascii_case("transparent") ||
            color.strip_prefix('#').is_some_and(|hex| (3..=8).contains(&hex.len()) &&
                hex.bytes().all(|digit|digit.is_ascii_hexdigit())))))
        && ["heading","body"].iter().all(|font|theme["fonts"][font].is_string())
}

fn validate(deck: &Value) -> Result<(),office::Fault> {
    if deck["schema"] != 1 || !safe_palette(&deck["theme"])
        || !["x","y"].iter().all(|key|collection(&deck["guides"][key]).is_ok_and(|items|items.iter().all(Value::is_number)))
        || !["w","h"].iter().all(|key|
        deck["size"][key].as_f64().is_some_and(|value|(1.0..=10000.0).contains(&value))) {
        return Err(office::FAILED);
    }
    let assets = deck["assets"].as_object().filter(|assets|assets.len()<=1000).ok_or(office::FAILED)?;
    for (key,asset) in assets {
        if identity(asset)? != key || !raster(asset) { return Err(office::FAILED); }
    }
    let mut master_ids = HashSet::new();
    let mut layout_ids = HashSet::new();
    let mut slide_ids = HashSet::new();
    let all = [(collection(&deck["masters"])?,&mut master_ids,""),
               (collection(&deck["layouts"])?,&mut layout_ids,"masterId"),
               (collection(&deck["slides"])?,&mut slide_ids,"layoutId")];
    for (items, seen, reference) in all {
        if items.is_empty() { return Err(office::FAILED); }
        for item in items {
            if !seen.insert(identity(item)?) || (reference!="" && item[reference].as_str().is_none()) {
                return Err(office::FAILED);
            }
            if let Some(asset) = item["background"]["image"].as_str() {
                if !assets.contains_key(asset) { return Err(office::FAILED); }
            }
            let mut objects = HashSet::new();
            for element in collection(&item["elements"])? {
                if !objects.insert(identity(element)?) || !["x","y","w","h","rotation","opacity"].iter().all(|key|element[key].is_number()) {
                    return Err(office::FAILED);
                }
                match element["type"].as_str() {
                    Some("shape") if element["stroke"]["width"].is_number() && text_body(&element["text"]) => {}
                    Some("image") if element["stroke"]["width"].is_number()
                        && element["assetId"].as_str().is_some_and(|id|assets.contains_key(id)) => {}
                    Some("line") if element["stroke"]["width"].is_number() => {}
                    Some("table") if element["borderWidth"].is_number() && collection(&element["colWidths"])?.iter().all(Value::is_number)
                        && collection(&element["rows"])?.iter().all(|row|row["h"].is_number() && collection(&row["cells"]).is_ok_and(|cells|cells.iter().all(|cell|text_body(&cell["text"])))) => {}
                    Some("chart") if element["fontSize"].is_number() && collection(&element["categories"])?.iter().all(Value::is_string)
                        && collection(&element["series"])?.iter().all(|series|series["name"].is_string() && collection(&series["values"]).is_ok_and(|values|values.iter().all(Value::is_number))) => {}
                    _ => return Err(office::FAILED),
                }
            }
        }
    }
    if collection(&deck["layouts"])?.iter().any(|row|!master_ids.contains(row["masterId"].as_str().unwrap_or_default()))
        || collection(&deck["slides"])?.iter().any(|row|!layout_ids.contains(row["layoutId"].as_str().unwrap_or_default())) {
        return Err(office::FAILED);
    }
    Ok(())
}

fn raster(asset: &Value) -> bool {
    let Some(data) = asset["data"].as_str() else { return false };
    let Some((prefix,body)) = data.split_once(";base64,") else { return false };
    let Some(mime) = prefix.strip_prefix("data:") else { return false };
    if asset["mime"].as_str()!=Some(mime) || !asset["w"].is_number() || !asset["h"].is_number() { return false; }
    let Ok(bytes) = STANDARD.decode(body) else { return false };
    match mime {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => bytes.starts_with(b"\xff\xd8\xff"),
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "image/webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12)==Some(b"WEBP"),
        "image/bmp" => bytes.starts_with(b"BM"),
        _ => false,
    }
}

fn split(mut deck: Value) -> Result<(i32,Vec<(String,Value)>),office::Fault> {
    let meta = deck.as_object_mut().ok_or(office::FAILED)?;
    let slides = meta.remove("slides").and_then(|value|match value { Value::Array(items)=>Some(items),_=>None }).ok_or(office::FAILED)?;
    let assets = meta.remove("assets").and_then(|value|match value { Value::Object(items)=>Some(items),_=>None }).ok_or(office::FAILED)?;
    let slide_count = slides.len() as i32;
    let mut parts = Vec::new();
    meta.insert("slideIds".into(),json!(slides.iter().map(identity).collect::<Result<Vec<_>,_>>()?));
    meta.insert("assetIds".into(),json!(assets.keys().collect::<Vec<_>>()));
    for slide in slides {
        // Each editable slide must remain individually saveable through the native editor.
        if serde_json::to_vec(&slide).map_err(|_|office::FAILED)?.len()>2_500_000 { return Err(office::TOO_LARGE); }
        parts.push((format!("slide:{}",identity(&slide)?),slide));
    }
    for (id,mut asset) in assets {
        let metadata = asset.as_object_mut().ok_or(office::FAILED)?;
        let payload = metadata.remove("data").ok_or(office::FAILED)?;
        let data = payload.as_str().ok_or(office::FAILED)?;
        metadata.insert("chunks".into(),json!(data.len().div_ceil(ASSET_BLOCK)));
        for (seq,chunk) in data.as_bytes().chunks(ASSET_BLOCK).enumerate() {
            let chunk = std::str::from_utf8(chunk).map_err(|_|office::FAILED)?;
            parts.push((format!("chunk:{id}:{seq}"),json!(chunk)));
        }
        parts.push((format!("asset:{id}"),asset));
    }
    if serde_json::to_vec(&deck).map_err(|_|office::FAILED)?.len()>2_500_000 { return Err(office::TOO_LARGE); }
    parts.push(("meta".into(),deck));
    Ok((slide_count,parts))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_roundtrip_parts_keep_editable_content_and_asset_ids() {
        let mut deck = empty_deck();
        deck["slides"][0]["notes"] = json!("Notes for the speaker");
        deck["slides"][0]["background"] = json!({"color":"#344455","image":"picture"});
        deck["assets"]["picture"] = json!({"id":"picture","w":1,"h":1,"mime":"image/png",
            "data":"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2xsAAAAASUVORK5CYII="});
        validate(&deck).unwrap();
        let (count, parts) = split(deck.clone()).unwrap();
        let parts: HashMap<_,_> = parts.into_iter().collect();
        assert_eq!(count,1);
        assert_eq!(parts["slide:first"],deck["slides"][0]);
        assert_eq!(parts["chunk:picture:0"],deck["assets"]["picture"]["data"]);
        assert_eq!(parts["meta"]["assetIds"],json!(["picture"]));
    }

    #[test]
    fn rejects_invalid_links_between_parts_and_remote_css_or_assets() {
        let mut deck = empty_deck();
        deck["slides"][0]["layoutId"] = json!("unknown");
        assert!(validate(&deck).is_err());
        let mut deck = empty_deck();
        deck["theme"]["colors"]["accent1"] = json!("url(https://example.test/image.png)");
        assert!(validate(&deck).is_err());
        let mut deck = empty_deck();
        deck["assets"]["picture"] = json!({"id":"picture","w":1,"h":1,"mime":"image/png",
            "data":"https://example.test/image.png"});
        assert!(validate(&deck).is_err());
    }
}
