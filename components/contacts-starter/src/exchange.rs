use base64::engine::general_purpose::STANDARD;
use crate::{actor, books, single, App, Fault, Fields, INVALID, REPLAY, UNAVAILABLE};
use crate::profile::{Profile, LabeledValue, Label};
use axum::{Json, extract::{Query, State}, http::HeaderMap, response::{IntoResponse, Response}};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{io::Cursor, sync::Arc};
use uuid::Uuid;

pub(crate) const IMPORT: &str = "/api/v1/plugins/org.example.contacts/import";
pub(crate) const EXPORT: &str = "/api/v1/plugins/org.example.contacts/export";
const CHUNK: usize = 100;

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all="lowercase")]
enum Format { Csv, Vcard }

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Transfer {
    book: Option<Uuid>,
    format: Format,
    after: Option<Uuid>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Import {
    text: String,
    confirmation: Option<String>,
    mapping: Option<std::collections::BTreeMap<String, usize>>,
    #[serde(default)]
    inspect: bool,
    #[serde(default)]
    skip_duplicates: bool,
}

const CSV_FIELDS: &[&str] = &["name","email","telephone","given_name","family_name","organization","title","notes",
    "emails","phones","addresses","groups","labels"];

#[derive(Default, Deserialize, Serialize)]
#[serde(default)]
struct CsvRow {
    name: String,
    email: String,
    telephone: String,
    given_name: String,
    family_name: String,
    organization: String,
    title: String,
    notes: String,
    emails: String,
    phones: String,
    addresses: String,
    groups: String,
    labels: String,
}

fn from_cell<T: Default + serde::de::DeserializeOwned>(value: &str) -> Result<T, Fault> {
    if value.is_empty() { Ok(T::default()) }
    else { serde_json::from_str(value).map_err(|_| INVALID) }
}

fn csv_value(value: String) -> String {
    if let Some(raw) = value.strip_prefix('\'') && raw.trim_start().starts_with(['=','+','-','@']) {
        return raw.to_owned();
    }
    value
}

fn csv_reader(text: &str) -> csv::Reader<&[u8]> {
    csv::Reader::from_reader(text.trim_start_matches('\u{feff}').as_bytes())
}

fn csv_columns(reader: &mut csv::Reader<&[u8]>) -> Result<csv::StringRecord, Fault> {
    let columns = reader.headers().map_err(|_| INVALID)?.clone();
    if !(1..=80).contains(&columns.len()) ||
        columns.iter().any(|field| field.len() > 160 || field.chars().any(char::is_control))
    { return Err(INVALID); }
    Ok(columns)
}

fn parse_csv(text: &str, mapping: Option<&std::collections::BTreeMap<String, usize>>) -> Result<Vec<Fields>,Fault> {
    let mut reader = csv_reader(text);
    let mut columns = csv_columns(&mut reader)?;
    if let Some(mapping) = mapping {
        if !["name","given_name","family_name"].iter().any(|field| mapping.contains_key(*field))
            || mapping.keys().any(|field| !CSV_FIELDS.contains(&field.as_str())) {
            return Err(INVALID);
        }
        let mut names = vec!["_ignored"; columns.len()];
        for (field, &index) in mapping {
            let name = names.get_mut(index).ok_or(INVALID)?;
            if *name != "_ignored" { return Err(INVALID); }
            *name = field;
        }
        columns = csv::StringRecord::from(names);
    }
    reader.records().take(CHUNK+1).map(|row| {
            let row: CsvRow = row.map_err(|_| INVALID)?.deserialize(Some(&columns)).map_err(|_| INVALID)?;
            let name = if row.name.trim().is_empty() {
                [row.given_name.trim(),row.family_name.trim()].join(" ").trim().to_owned()
            } else { csv_value(row.name) };
            Fields {
                name, email:csv_value(row.email), telephone:csv_value(row.telephone),
                profile:Some(Profile {given_name:csv_value(row.given_name),family_name:csv_value(row.family_name),
                    organization:csv_value(row.organization),title:csv_value(row.title),notes:csv_value(row.notes),
                    emails:from_cell(&row.emails)?,phones:from_cell(&row.phones)?,
                    addresses:from_cell(&row.addresses)?,photo:None}),
                groups:from_cell(&row.groups)?, labels:from_cell(&row.labels)?, gallery:None,
            }.normalize()
        }).collect()
}

fn unescape_parts(value: &str, separator: char) -> Vec<String> {
    let mut parts = vec![String::new()];
    let mut escaped = false;
    for c in value.chars() {
        if escaped {
            parts.last_mut().unwrap().push(if matches!(c,'n'|'N') {'\n'} else {c});
            escaped = false;
        } else if c == '\\' { escaped = true; }
        else if c == separator { parts.push(String::new()); }
        else { parts.last_mut().unwrap().push(c); }
    }
    if escaped { parts.last_mut().unwrap().push('\\'); }
    parts
}

fn unescape(value: &str) -> String { unescape_parts(value, '\0').remove(0) }

pub(crate) fn parse_vcard(text: &str) -> Result<Vec<Fields>,Fault> {
    Ok(parse_vcard_import(text)?.into_iter().map(|(field, _)| field).collect())
}

fn parse_vcard_import(text: &str) -> Result<Vec<(Fields, Option<String>)>, Fault> {
    ical::VcardParser::new(Cursor::new(text.trim_start_matches('\u{feff}').as_bytes()))
        .take(CHUNK+1).map(|card| {
            let mut fields = Fields {name:String::new(),email:String::new(),telephone:String::new(),
                profile:None,groups:None,labels:None,gallery:None};
            let mut profile = Profile::default();
            let mut uid = None;
            for property in card.map_err(|_| INVALID)?.properties {
                let Some(value) = property.value else { continue };
                let label = property.params.as_ref().and_then(|params| params.iter()
                    .find(|(key,_)| key.eq_ignore_ascii_case("TYPE")))
                    .and_then(|(_,values)| values.iter().find_map(|value| match value.to_ascii_lowercase().as_str() {
                        "home" => Some(Label::Home), "work" => Some(Label::Work),
                        "cell"|"mobile" => Some(Label::Mobile), _=>None
                    })).unwrap_or(Label::Other);
                match property.name.to_ascii_uppercase().as_str() {
                    "UID" if uid.is_none() => {
                        let value = unescape(&value);
                        if value.len() <= 160 && !value.trim().is_empty() && !value.chars().any(char::is_control) {
                            uid = Some(value);
                        }
                    }
                    "FN" => fields.name=unescape(&value),
                    "N" => { let mut parts=unescape_parts(&value,';').into_iter();
                        profile.family_name=parts.next().unwrap_or_default();
                        profile.given_name=parts.next().unwrap_or_default(); }
                    "ORG" => profile.organization=unescape_parts(&value,';').join(" ").trim().into(),
                    "TITLE" => profile.title=unescape(&value),
                    "NOTE" => profile.notes=unescape(&value),
                    "EMAIL" => { let value=unescape(&value);
                        if matches!(label,Label::Other) && fields.email.is_empty(){fields.email=value;}
                        else { profile.emails.push(LabeledValue{label,value}); } }
                    "TEL" => { let value=unescape(value.strip_prefix("tel:").unwrap_or(&value));
                        if matches!(label,Label::Other) && fields.telephone.is_empty(){fields.telephone=value;}
                        else { profile.phones.push(LabeledValue{label,value}); } }
                    "ADR" => profile.addresses.push(LabeledValue{label,value:unescape_parts(&value,';').into_iter()
                        .filter(|part| !part.is_empty()).collect::<Vec<_>>().join("\n")}),
                    "CATEGORIES" => fields.groups=Some(unescape_parts(&value,',')),
                    "X-FP-LABELS" => fields.labels=Some(unescape_parts(&value,',')),
                    _ => {}
                }
            }
            if fields.name.is_empty() { fields.name=format!("{} {}",profile.given_name,profile.family_name); }
            fields.profile=Some(profile);
            Ok((fields.normalize()?, uid))
        }).collect()
}

pub(crate) async fn import(State(app): State<Arc<App>>, headers: HeaderMap, Query(scope): Query<Transfer>,
    Json(input): Json<Import>) -> Result<Response, Fault>
{
    let who = actor(&app,&headers).await?;
    if scope.after.is_some() || input.text.len() > 512 * 1024 { return Err(INVALID); }
    let mut tx = app.db.begin().await?;
    let owner = books::contact_owner(&app,&mut tx,&who,scope.book,true).await?;
    if input.inspect {
        if !matches!(scope.format, Format::Csv) || input.confirmation.is_some() ||
            input.mapping.is_some() || input.skip_duplicates { return Err(INVALID); }
        let columns = csv_columns(&mut csv_reader(&input.text))?;
        return Ok(Json(json!({"columns":columns.iter().collect::<Vec<_>>()})).into_response());
    }
    let fields: Vec<_> = match scope.format {
        Format::Csv => parse_csv(&input.text,input.mapping.as_ref())?.into_iter()
            .map(|field|(field,None)).collect(),
        Format::Vcard if input.mapping.is_none() => parse_vcard_import(&input.text)?,
        Format::Vcard => return Err(INVALID),
    };
    if fields.is_empty() || fields.len() > CHUNK { return Err(INVALID); }
    let digest = Sha256::digest(serde_json::to_vec(&(
        &who.organization_id,who.sub,scope.book,scope.format,&fields,input.skip_duplicates,
    )).map_err(|_| INVALID)?);
    if input.confirmation.is_none() {
        let mut possible = Vec::new();
        let mut known_sources = 0;
        let mut rows = Vec::with_capacity(fields.len());
        for (field, uid) in &fields {
            let (known, possible_match) = conflict(&mut tx,&who.organization_id,owner,scope.book,field,uid).await?;
            if known { known_sources += 1; }
            else if possible_match { possible.push(field.name.clone()); }
            rows.push(json!({"name":field.name,"email":field.email,"telephone":field.telephone,
                             "existingSource":known,"possibleDuplicate":!known&&possible_match}));
        }
        return Ok(Json(json!({"count":fields.len(),"rows":rows,"possibleDuplicates":possible,
            "knownSources":known_sources,"confirmation":URL_SAFE_NO_PAD.encode(digest)})).into_response());
    }
    let legacy_digest = if input.mapping.is_none() && !input.skip_duplicates {
        let legacy_fields:Vec<_> = fields.iter().map(|(field,_)| field).collect();
        Some(Sha256::digest(serde_json::to_vec(&(
            &who.organization_id,who.sub,scope.book,scope.format,legacy_fields,
        )).map_err(|_| INVALID)?))
    } else {
        None
    };
    if input.confirmation.as_deref() != Some(URL_SAFE_NO_PAD.encode(digest).as_str())
        && !legacy_digest.is_some_and(|legacy| input.confirmation.as_deref() == Some(URL_SAFE_NO_PAD.encode(legacy).as_str()))
    { return Err(REPLAY); }
    let request = single(&headers,"idempotency-key").and_then(|v| Uuid::parse_str(v).ok()).ok_or(INVALID)?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("import/{}/{}/{request}",who.organization_id,who.sub)).execute(&mut *tx).await?;
    if let Some((previous,affected))=sqlx::query_as::<_,(Vec<u8>,i32)>("SELECT request_digest,affected FROM contact_import
        WHERE organization=$1 AND actor=$2 AND request_id=$3").bind(&who.organization_id).bind(who.sub).bind(request)
        .fetch_optional(&mut *tx).await?
    {
        if previous.as_slice()!=digest.as_slice() && !legacy_digest.is_some_and(|legacy| previous.as_slice()==legacy.as_slice()) { return Err(REPLAY); }
        return Ok(Json(json!({"affected":affected})).into_response());
    }
    if input.skip_duplicates {
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
            .bind(format!("import-book/{}/{owner}/{}",who.organization_id,
                scope.book.map(|book|book.to_string()).unwrap_or_else(||"personal".into())))
            .execute(&mut *tx).await?;
    }
    let mut affected = 0i32;
    for (field, uid) in fields {
        if input.skip_duplicates &&
            conflict(&mut tx,&who.organization_id,owner,scope.book,&field,&uid).await?.1
        { continue; }
        let inserted = sqlx::query("INSERT INTO contact (organization,actor,id,name,email,telephone,profile,book_id,groups,labels,import_uid)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,coalesce($9,'{}'),coalesce($10,'{}'),$11) ON CONFLICT DO NOTHING")
            .bind(&who.organization_id).bind(owner).bind(Uuid::new_v4()).bind(field.name)
            .bind(field.email).bind(field.telephone).bind(field.profile.map(sqlx::types::Json))
            .bind(scope.book).bind(field.groups).bind(field.labels).bind(uid).execute(&mut *tx).await?;
        affected += inserted.rows_affected() as i32;
    }
    sqlx::query("INSERT INTO contact_import (organization,actor,request_id,book_id,request_digest,affected) VALUES ($1,$2,$3,$4,$5,$6)")
        .bind(&who.organization_id).bind(who.sub).bind(request).bind(scope.book).bind(digest.as_slice())
        .bind(affected).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(json!({"affected":affected})).into_response())
}

async fn conflict(
    db: &mut sqlx::PgConnection, organization: &str, owner: Uuid, book: Option<Uuid>,
    field: &Fields, uid: &Option<String>,
) -> Result<(bool, bool), Fault> {
    Ok(sqlx::query_as("SELECT
        EXISTS (SELECT FROM contact WHERE organization=$1 AND actor=$2 AND book_id IS NOT DISTINCT FROM $3 AND import_uid=$4),
        EXISTS (SELECT FROM contact WHERE organization=$1 AND actor=$2 AND book_id IS NOT DISTINCT FROM $3
             AND (lower(name)=lower($5) OR ($6<>'' AND lower(email)=lower($6))))")
        .bind(organization).bind(owner).bind(book).bind(uid).bind(&field.name).bind(&field.email)
        .fetch_one(db).await?)
}

#[derive(sqlx::FromRow)]
pub(crate) struct Row {pub(crate) id:Uuid,pub(crate) name:String,pub(crate) email:String,pub(crate) telephone:String,pub(crate) profile:Option<sqlx::types::Json<Profile>>,
    pub(crate) groups:Vec<String>,pub(crate) labels:Vec<String>,pub(crate) original_uid:Option<String>}

fn csv_cell(mut value:String)->String {
    if value.trim_start().starts_with(['=','+','-','@']) { value.insert(0,'\''); }
    value
}

fn make_csv(rows:Vec<Row>,header:bool)->Result<String,Fault> {
    let mut writer = csv::WriterBuilder::new().has_headers(false).from_writer(Vec::new());
    if header { writer.write_record(["name","email","telephone","given_name","family_name","organization","title","notes",
        "emails","phones","addresses","groups","labels"]).map_err(|_| UNAVAILABLE)?; }
    for row in rows {
        let profile=row.profile.map(|v|v.0).unwrap_or_default();
        writer.serialize(CsvRow {
            name:csv_cell(row.name),email:csv_cell(row.email),telephone:csv_cell(row.telephone),
            given_name:csv_cell(profile.given_name),family_name:csv_cell(profile.family_name),
            organization:csv_cell(profile.organization),title:csv_cell(profile.title),notes:csv_cell(profile.notes),
            emails:serde_json::to_string(&profile.emails).map_err(|_| UNAVAILABLE)?,
            phones:serde_json::to_string(&profile.phones).map_err(|_| UNAVAILABLE)?,
            addresses:serde_json::to_string(&profile.addresses).map_err(|_| UNAVAILABLE)?,
            groups:serde_json::to_string(&row.groups).map_err(|_| UNAVAILABLE)?,
            labels:serde_json::to_string(&row.labels).map_err(|_| UNAVAILABLE)?,
        }).map_err(|_| UNAVAILABLE)?;
    }
    String::from_utf8(writer.into_inner().map_err(|_| UNAVAILABLE)?).map_err(|_| UNAVAILABLE)
}

fn escape(value:&str)->String {
    value.replace('\\',"\\\\").replace('\n',"\\n").replace(';',"\\;").replace(',',"\\,")
}
fn push_line(output:&mut String,name:&str,value:&str){
    if value.is_empty(){return}
    let line=format!("{name}:{value}");
    let mut size=0;
    for c in line.chars(){
        if size+c.len_utf8()>75 {output.push_str("\r\n ");size=1;}
        output.push(c);
        size+=c.len_utf8();
    }
    output.push_str("\r\n");
}
pub(crate) fn make_vcard(rows:Vec<Row>)->String{
    let mut output=String::new();
    for row in rows {
        let generated = row.id.to_string();
        write_vcard(&mut output,&row,row.original_uid.as_deref().unwrap_or(&generated));
    }
    output
}

fn vcard_photo(photo: &str) -> Option<String> {
    let pixels = STANDARD.decode(photo).ok()?;
    let mut data = Vec::new();
    let mut encoder = png::Encoder::new(&mut data, 128, 128);
    encoder.set_color(png::ColorType::Rgb);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder.write_header().ok()?;
    writer.write_image_data(&pixels).ok()?;
    writer.finish().ok()?;
    Some(STANDARD.encode(data))
}

pub(crate) fn write_vcard(output:&mut String,row:&Row,uid:&str) {
        let empty=Profile::default();
        let profile=row.profile.as_ref().map(|value|&value.0).unwrap_or(&empty);
        output.push_str("BEGIN:VCARD\r\nVERSION:3.0\r\n");
        push_line(output,"UID",&escape(uid));
        push_line(output,"FN",&escape(&row.name));
        push_line(output,"N",&format!("{};{};;;",escape(&profile.family_name),escape(&profile.given_name)));
        for (key,value) in [("ORG",&profile.organization),("TITLE",&profile.title),("NOTE",&profile.notes),
            ("EMAIL",&row.email),("TEL",&row.telephone)] {push_line(output,key,&escape(value));}
        for (key,list) in [("EMAIL",&profile.emails),("TEL",&profile.phones),("ADR",&profile.addresses)] {
            for entry in list {
                let label=match entry.label {Label::Home=>"HOME",Label::Work=>"WORK",Label::Mobile=>"CELL",Label::Other=>"OTHER"};
                let name=format!("{key};TYPE={label}");
                let value=if key=="ADR" {format!(";;{};;;;",escape(&entry.value))}else{escape(&entry.value)};
                push_line(output,&name,&value);
            }
        }
        push_line(output,"CATEGORIES",&row.groups.iter().map(|value|escape(value)).collect::<Vec<_>>().join(","));
        push_line(output,"X-FP-LABELS",&row.labels.iter().map(|value|escape(value)).collect::<Vec<_>>().join(","));
        if let Some(photo) = profile.photo.as_deref().and_then(vcard_photo) {
            push_line(output,"PHOTO;ENCODING=b;TYPE=PNG",&photo);
        }
        output.push_str("END:VCARD\r\n");
}

pub(crate) async fn export(State(app): State<Arc<App>>, headers:HeaderMap, Query(scope):Query<Transfer>) -> Result<Response,Fault> {
    let who=actor(&app,&headers).await?;
    let mut tx=app.db.begin().await?;
    let owner=books::contact_owner(&app,&mut tx,&who,scope.book,false).await?;
    let (profile, page_size) = match scope.format {
        Format::Csv => ("profile-'photo'", CHUNK),
        Format::Vcard => ("profile", 20),
    };
    let sql = format!("SELECT id,name,email,telephone,{profile} AS profile,groups,labels,import_uid AS original_uid FROM contact
        WHERE organization=$1 AND actor=$2 AND book_id IS NOT DISTINCT FROM $3 AND ($4::uuid IS NULL OR id>$4) ORDER BY id LIMIT $5");
    let mut rows:Vec<Row>=sqlx::query_as(&sql)
        .bind(&who.organization_id).bind(owner).bind(scope.book).bind(scope.after)
        .bind((page_size + 1) as i64).fetch_all(&mut *tx).await?;
    tx.commit().await?;
    let next=if rows.len()>page_size{rows.pop();rows.last().map(|r|r.id)} else {None};
    let text=match scope.format {Format::Csv=>make_csv(rows,scope.after.is_none())?,Format::Vcard=>make_vcard(rows)};
    Ok(Json(json!({"text":text,"next":next})).into_response())
}
