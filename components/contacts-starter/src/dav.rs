use crate::{
    App, Claims, DENIED, Fault, INVALID, MISSING, STALE, UNAUTHORIZED, actor, books::{self, Lock, Role},
    checked_actor, exchange,
};
use axum::{
    Json,
    body::Bytes,
    extract::{OriginalUri, State},
    http::{HeaderMap, Method, StatusCode, header},
    response::{IntoResponse, Response},
};
use quick_xml::{NsReader, events::Event, name::ResolveResult};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{PgConnection, types::Json as DbJson};
use std::{collections::HashMap, sync::Arc};
use uuid::Uuid;

const ROOT: &str = "/dav/carddav/";
const PRIVATE: &str = "/api/v1/plugins/org.example.contacts/dav/";
const DAV: &str = "1, addressbook, sync-collection";
const LIMIT: i64 = 1000;
const CARD_LIMIT: i64 = 30;
const MULTIGET_LIMIT: usize = 100;
const REPORT_BYTES: usize = 3 * 1024 * 1024;
const XML_LIMIT: usize = 256 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Selection {
    books: Vec<String>,
}

fn book_id(name: &str) -> Result<Option<Uuid>, Fault> {
    if name == "personal" {
        return Ok(None);
    }
    Uuid::parse_str(name)
        .ok()
        .filter(|id| !id.is_nil() && id.to_string() == name)
        .map(Some)
        .ok_or(INVALID)
}

pub(crate) async fn eligible(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Json(selection): Json<Selection>,
) -> Result<Json<Value>, Fault> {
    let who = actor(&app, &headers).await?;
    if !(1..=32).contains(&selection.books.len()) {
        return Err(INVALID);
    }
    let mut tx = app.db.begin().await?;
    for name in selection.books {
        let id = book_id(&name)?;
        books::contact_owner(&app, &mut tx, &who, id, false).await?;
    }
    Ok(Json(json!({"allowed":true})))
}

#[derive(Default)]
struct XmlQuery {
    root: String,
    props: Vec<String>,
    hrefs: Vec<String>,
    token: Option<String>,
    limit: Option<i64>,
    filter: Option<(String, String)>,
}

fn parse_xml(bytes: &[u8]) -> Result<XmlQuery, Fault> {
    if bytes.len() > XML_LIMIT {
        return Err(Fault(StatusCode::PAYLOAD_TOO_LARGE, "DAV_REQUEST_LIMIT", "The request is too large."));
    }
    if bytes.is_empty() {
        return Ok(XmlQuery::default());
    }
    let mut reader = NsReader::from_reader(bytes);
    reader.config_mut().trim_text(true);
    reader.config_mut().expand_empty_elements = true;
    let mut query = XmlQuery::default();
    let mut stack: Vec<String> = Vec::new();
    let mut elements = 0;
    loop {
        match reader.read_resolved_event().map_err(|_| INVALID)? {
            (namespace, Event::Start(node) | Event::Empty(node)) => {
                elements += 1;
                if elements > 4000 || stack.len() > 15 {
                    return Err(INVALID);
                }
                let local = node.local_name();
                let name = std::str::from_utf8(local.as_ref())
                    .map_err(|_| INVALID)?
                    .to_string();
                let expected = match name.as_str() {
                    "propfind" | "prop" | "allprop" | "propname" | "href" | "sync-collection"
                    | "sync-token" | "sync-level" | "limit" | "nresults" => {
                        Some(b"DAV:".as_slice())
                    }
                    "addressbook-query"
                    | "addressbook-multiget"
                    | "address-data"
                    | "filter"
                    | "prop-filter"
                    | "param-filter"
                    | "is-not-defined"
                    | "text-match" => Some(b"urn:ietf:params:xml:ns:carddav".as_slice()),
                    _ => None,
                };
                if let Some(expected) = expected {
                    if !matches!(namespace, ResolveResult::Bound(value) if value.as_ref() == expected)
                    {
                        return Err(INVALID);
                    }
                }
                if stack.is_empty() {
                    if !query.root.is_empty() {
                        return Err(INVALID);
                    }
                    query.root = name.clone();
                }
                if stack.last().map(String::as_str) == Some("prop") {
                    query.props.push(name.clone());
                }
                if name == "prop-filter" {
                    if query.filter.is_some() {
                        return Err(INVALID);
                    }
                    let key = node
                        .try_get_attribute("name")
                        .map_err(|_| INVALID)?
                        .ok_or(INVALID)?;
                    let property = std::str::from_utf8(&key.value)
                        .map_err(|_| INVALID)?
                        .to_ascii_uppercase();
                    if !matches!(property.as_str(), "FN" | "EMAIL" | "TEL") {
                        return Err(INVALID);
                    }
                    query.filter = Some((property, String::new()));
                }
                if matches!(name.as_str(), "param-filter" | "is-not-defined") {
                    return Err(INVALID);
                }
                if name == "text-match" {
                    if node
                        .try_get_attribute("negate-condition")
                        .map_err(|_| INVALID)?
                        .is_some_and(|v| v.value.as_ref() != b"no")
                        || node
                            .try_get_attribute("match-type")
                            .map_err(|_| INVALID)?
                            .is_some_and(|v| v.value.as_ref() != b"contains")
                    {
                        return Err(INVALID);
                    }
                }
                stack.push(name);
            }
            (_, Event::End(_)) => {
                stack.pop().ok_or(INVALID)?;
            }
            (_, Event::Text(value)) => {
                let decoded = value.decode().map_err(|_| INVALID)?;
                if decoded.len() > 1024 {
                    return Err(INVALID);
                }
                match stack.last().map(String::as_str) {
                    Some("href") => query.hrefs.push(decoded.into_owned()),
                    Some("sync-token") => query.token = Some(decoded.into_owned()),
                    Some("nresults") if stack.iter().map(String::as_str).eq(["sync-collection", "limit", "nresults"]) => {
                        if query.limit.is_some() {
                            return Err(INVALID);
                        }
                        query.limit = Some(decoded.parse::<i64>().ok().filter(|limit| *limit > 0).ok_or(INVALID)?);
                    }
                    Some("text-match") => {
                        query.filter.as_mut().ok_or(INVALID)?.1.push_str(&decoded)
                    }
                    _ => {}
                }
            }
            (_, Event::Decl(_) | Event::Comment(_)) => {}
            (_, Event::Eof) => break,
            _ => return Err(INVALID),
        }
    }
    if query.root.is_empty() || !stack.is_empty() || query.hrefs.len() > 1000 {
        return Err(INVALID);
    }
    Ok(query)
}

fn report_limit(query: &XmlQuery) -> i64 {
    let maximum = if query.props.iter().any(|name| name == "address-data") { CARD_LIMIT } else { LIMIT };
    query.limit.unwrap_or(maximum).min(maximum)
}

fn dav_limit() -> Response {
    (
        StatusCode::INSUFFICIENT_STORAGE,
        [(header::CONTENT_TYPE, "application/xml; charset=utf-8")],
        "<D:error xmlns:D=\"DAV:\"><D:number-of-matches-within-limits/></D:error>",
    )
        .into_response()
}

fn xml(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}
fn href(value: &str) -> String {
    format!("<D:href>{}</D:href>", xml(value))
}
fn success(path: &str, props: &str) -> String {
    format!(
        "<D:response>{}<D:propstat><D:prop>{props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>",
        href(path)
    )
}
fn not_found(path: &str) -> String {
    format!(
        "<D:response>{}<D:status>HTTP/1.1 404 Not Found</D:status></D:response>",
        href(path)
    )
}
fn multistatus(contents: String) -> Response {
    (StatusCode::MULTI_STATUS,[(header::CONTENT_TYPE,"application/xml; charset=utf-8")],
    format!("<?xml version=\"1.0\" encoding=\"utf-8\"?><D:multistatus xmlns:D=\"DAV:\" xmlns:C=\"urn:ietf:params:xml:ns:carddav\">{contents}</D:multistatus>")).into_response()
}
fn collection(name: &str) -> String {
    format!("{ROOT}books/{name}/")
}
fn contact_href(name: &str, file: &str) -> String {
    format!("{}{file}", collection(name))
}
fn valid_file(name: &str) -> bool {
    let Some(stem) = name.strip_suffix(".vcf") else {
        return false;
    };
    !stem.is_empty()
        && stem.len() < 192
        && stem
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
}

fn sync_key(who: &Claims, owner: Uuid, book: &str) -> String {
    use sha2::{Digest, Sha256};
    hex_prefix(&Sha256::digest(
        format!("{}/{owner}/{book}", who.organization_id).as_bytes(),
    ))
}
fn hex_prefix(bytes: &[u8]) -> String {
    bytes[..16].iter().map(|v| format!("{v:02x}")).collect()
}
fn sync_value(key: &str, version: i64) -> String {
    format!("urn:fp:carddav:{key}:{version}")
}

async fn clock(db: &mut PgConnection, who: &Claims, owner: Uuid, name: &str) -> Result<i64, Fault> {
    Ok(sqlx::query_scalar("SELECT counter FROM dav_book_clock WHERE organization=$1 AND owner=$2 AND book=$3 FOR SHARE")
        .bind(&who.organization_id).bind(owner).bind(name).fetch_optional(db).await?.unwrap_or(0))
}

#[derive(sqlx::FromRow)]
struct Item {
    #[sqlx(flatten)]
    row: exchange::Row,
    filename: String,
    uid: String,
    revision: i64,
}
const FIELDS: &str = "id,name,email,telephone,groups,labels,revision,NULL::text AS original_uid,coalesce(dav_name,id::text||'.vcf') AS filename,coalesce(dav_uid,id::text) AS uid";

fn card(item: &Item) -> String {
    let mut output = String::new();
    exchange::write_vcard(&mut output, &item.row, &item.uid);
    output
}
fn etag(id: Uuid, revision: i64) -> String {
    format!("\"{id}-{revision}\"")
}
fn item_response(name: &str, item: &Item, query: &XmlQuery) -> String {
    let path = contact_href(name, &item.filename);
    let tag = xml(&etag(item.row.id, item.revision));
    let data = if query.props.iter().any(|name| name == "address-data") {
        format!("<C:address-data>{}</C:address-data>", xml(&card(item)))
    } else {
        String::new()
    };
    success(
        &path,
        &format!(
            "<D:getetag>{tag}</D:getetag><D:getcontenttype>text/vcard; charset=utf-8</D:getcontenttype><D:resourcetype/>{data}"
        ),
    )
}

async fn items(
    db: &mut PgConnection,
    who: &Claims,
    owner: Uuid,
    book: Option<Uuid>,
    filenames: &[&str],
    with_card: bool,
) -> Result<HashMap<String, Item>, Fault> {
    let profile = if with_card { "profile" } else { "NULL::jsonb AS profile" };
    let sql = format!("SELECT {FIELDS},{profile} FROM contact WHERE organization=$1 AND actor=$2
        AND book_id IS NOT DISTINCT FROM $3 AND coalesce(dav_name,id::text||'.vcf')=ANY($4)");
    let rows: Vec<Item> = sqlx::query_as(&sql)
        .bind(&who.organization_id)
        .bind(owner)
        .bind(book)
        .bind(filenames)
        .fetch_all(db)
        .await?;
    Ok(rows.into_iter().map(|row| (row.filename.clone(), row)).collect())
}

async fn item(
    db: &mut PgConnection,
    who: &Claims,
    owner: Uuid,
    id: Option<Uuid>,
    file: &str,
    write: bool,
) -> Result<Option<Item>, Fault> {
    let locking = if write { " FOR UPDATE" } else { "" };
    let sql=format!("SELECT {FIELDS},profile FROM contact WHERE organization=$1 AND actor=$2 AND book_id IS NOT DISTINCT FROM $3
       AND coalesce(dav_name,id::text||'.vcf')=$4{locking}");
    Ok(sqlx::query_as(&sql)
        .bind(&who.organization_id)
        .bind(owner)
        .bind(id)
        .bind(file)
        .fetch_optional(db)
        .await?)
}

async fn collection_info(
    db: &mut PgConnection,
    who: &Claims,
    owner: Uuid,
    role: Role,
    name: &str,
    id: Option<Uuid>,
) -> Result<String, Fault> {
    let title: String = if let Some(id) = id {
        sqlx::query_scalar("SELECT name FROM address_book WHERE organization=$1 AND id=$2")
            .bind(&who.organization_id)
            .bind(id)
            .fetch_one(&mut *db)
            .await?
    } else {
        "Personal address book".into()
    };
    let version = clock(db, who, owner, name).await?;
    let token = sync_value(&sync_key(who, owner, name), version);
    let write = if role >= Role::Edit {
        "<D:privilege><D:write-content/></D:privilege><D:privilege><D:bind/></D:privilege><D:privilege><D:unbind/></D:privilege>"
    } else {
        ""
    };
    Ok(success(
        &collection(name),
        &format!(
            "<D:displayname>{}</D:displayname><D:resourcetype><D:collection/><C:addressbook/></D:resourcetype><D:sync-token>{token}</D:sync-token><D:current-user-privilege-set><D:privilege><D:read/></D:privilege>{write}</D:current-user-privilege-set>        <C:supported-address-data><C:address-data-type content-type=\"text/vcard\" version=\"3.0\"/></C:supported-address-data>        <D:supported-report-set><D:supported-report><D:report><C:addressbook-query/></D:report></D:supported-report>        <D:supported-report><D:report><C:addressbook-multiget/></D:report></D:supported-report>        <D:supported-report><D:report><D:sync-collection/></D:report></D:supported-report></D:supported-report-set>",
            xml(&title)
        ),
    ))
}

async fn report(
    db: &mut PgConnection,
    who: &Claims,
    owner: Uuid,
    name: &str,
    id: Option<Uuid>,
    query: XmlQuery,
) -> Result<Response, Fault> {
    let mut contents = String::new();
    match query.root.as_str() {
        "addressbook-multiget" => {
            if query.hrefs.len() > MULTIGET_LIMIT {
                return Ok(dav_limit());
            }
            let base = collection(name);
            let files = query.hrefs.iter().map(|path| path
                    .strip_prefix(&base)
                    .filter(|name| valid_file(name))
                    .ok_or(INVALID)).collect::<Result<Vec<_>,_>>()?;
            let found = items(db, who, owner, id, &files, query.props.iter().any(|name| name == "address-data")).await?;
            for (path, file) in query.hrefs.iter().zip(files) {
                match found.get(file) {
                    Some(found) => contents.push_str(&item_response(name, found, &query)),
                    None => contents.push_str(&not_found(path)),
                }
                if contents.len() > REPORT_BYTES {
                    return Ok(dav_limit());
                }
            }
        }
        "sync-collection" => {
            let limit = report_limit(&query);
            let key = sync_key(who, owner, name);
            let version = clock(db, who, owner, name).await?;
            let after = query
                .token
                .as_deref()
                .map(|value| {
                    value
                        .strip_prefix(&format!("urn:fp:carddav:{key}:"))
                        .and_then(|v| v.parse::<i64>().ok())
                        .filter(|v| *v >= 0 && *v <= version)
                        .ok_or(Fault(
                            StatusCode::FORBIDDEN,
                            "INVALID_SYNC_TOKEN",
                            "Start a new address book sync.",
                        ))
                })
                .transpose()?;
            {
                let initial = after.is_none();
                let after = after.unwrap_or(0);
                let changes:Vec<(String,bool,i64)>=sqlx::query_as("SELECT name,deleted,counter FROM (
                    SELECT DISTINCT ON(name) name,deleted,counter FROM dav_change WHERE organization=$1 AND owner=$2 AND book=$3
                    AND counter>$4 AND counter<=$5 ORDER BY name,counter DESC
                ) latest WHERE NOT $6 OR NOT deleted ORDER BY counter LIMIT $7")
                    .bind(&who.organization_id).bind(owner).bind(name).bind(after).bind(version).bind(initial)
                    .bind(limit+1).fetch_all(&mut *db).await?;
                let next = if changes.len() as i64 > limit {
                    changes[limit as usize - 1].2
                } else {
                    version
                };
                let page = &changes[..changes.len().min(limit as usize)];
                let files: Vec<_> = page.iter().filter(|(_, deleted, _)| !deleted)
                    .map(|(file, _, _)| file.as_str()).collect();
                let found = items(db, who, owner, id, &files, query.props.iter().any(|name| name == "address-data")).await?;
                for (file, removed, _) in page {
                    if *removed {
                        contents.push_str(&not_found(&contact_href(name, file)));
                    } else if let Some(found) = found.get(file) {
                        contents.push_str(&item_response(name, found, &query));
                    }
                }
                if next < version {
                    contents.push_str(&format!("<D:response>{}<D:status>HTTP/1.1 507 Insufficient Storage</D:status><D:error><D:number-of-matches-within-limits/></D:error></D:response>",href(&collection(name))));
                }
                contents.push_str(&format!(
                    "<D:sync-token>{}</D:sync-token>",
                    sync_value(&key, next)
                ));
            }
        }
        "addressbook-query" | "propfind" | "" => {
            contents.push_str(&list_items(db, who, owner, name, id, &query).await?);
        }
        _ => return Err(INVALID),
    }
    Ok(multistatus(contents))
}

async fn list_items(
    db: &mut PgConnection,
    who: &Claims,
    owner: Uuid,
    name: &str,
    id: Option<Uuid>,
    query: &XmlQuery,
) -> Result<String, Fault> {
    let (field, text) = query
        .filter
        .as_ref()
        .map(|(key, value)| (key.as_str(), value.as_str()))
        .unwrap_or(("", ""));
    let pattern = format!(
        "%{}%",
        text.replace('!', "!!")
            .replace('%', "!%")
            .replace('_', "!_")
    );
    let profile = if query.props.iter().any(|name| name == "address-data") { "profile" } else { "NULL::jsonb AS profile" };
    let sql=format!("SELECT {FIELDS},{profile} FROM contact WHERE organization=$1 AND actor=$2 AND book_id IS NOT DISTINCT FROM $3
        AND ($4='' OR ($4='FN' AND name ILIKE $5 ESCAPE '!') OR ($4='EMAIL' AND (
            email ILIKE $5 ESCAPE '!' OR EXISTS (SELECT FROM jsonb_array_elements(coalesce(profile->'emails','[]')) e WHERE e->>'value' ILIKE $5 ESCAPE '!')))
        OR ($4='TEL' AND (telephone ILIKE $5 ESCAPE '!' OR EXISTS (SELECT FROM jsonb_array_elements(coalesce(profile->'phones','[]')) e WHERE e->>'value' ILIKE $5 ESCAPE '!'))))
        ORDER BY filename LIMIT $6");
    let limit = report_limit(query);
    let rows: Vec<Item> = sqlx::query_as(&sql)
        .bind(&who.organization_id)
        .bind(owner)
        .bind(id)
        .bind(field)
        .bind(pattern)
        .bind(limit + 1)
        .fetch_all(db)
        .await?;
    if rows.len() as i64 > limit {
        return Err(Fault(
            StatusCode::INSUFFICIENT_STORAGE,
            "DAV_RESULT_LIMIT",
            "Narrow the address book query.",
        ));
    }
    Ok(rows
        .into_iter()
        .map(|item| item_response(name, &item, query))
        .collect())
}

async fn write_item(
    db: &mut PgConnection,
    who: &Claims,
    owner: Uuid,
    book: &str,
    id: Option<Uuid>,
    file: &str,
    method: &Method,
    headers: &HeaderMap,
    bytes: &[u8],
) -> Result<Response, Fault> {
    let found = item(db, who, owner, id, file, true).await?;
    let current = found.as_ref().map(|item| etag(item.row.id, item.revision));
    let supplied = crate::single(headers, "if-match");
    let absent = crate::single(headers, "if-none-match");
    if let Some(current) = &current {
        if supplied != Some(current.as_str()) && supplied != Some("*") {
            return Err(STALE);
        }
        if absent == Some("*") || absent == Some(current.as_str()) {
            return Err(STALE);
        }
    } else if supplied.is_some() {
        return Err(STALE);
    }
    if method == Method::DELETE {
        let found = found.ok_or(MISSING)?;
        sqlx::query("DELETE FROM contact WHERE organization=$1 AND actor=$2 AND id=$3")
            .bind(&who.organization_id)
            .bind(owner)
            .bind(found.row.id)
            .execute(&mut *db)
            .await?;
        record(db, who, book, found.row.id, "delete").await?;
        return Ok(StatusCode::NO_CONTENT.into_response());
    }
    let text = std::str::from_utf8(bytes).map_err(|_| INVALID)?;
    let mut parsed = exchange::parse_vcard(text)?;
    if parsed.len() != 1 {
        return Err(INVALID);
    }
    let fields = parsed.pop().ok_or(INVALID)?;
    let mut cards = ical::VcardParser::new(std::io::Cursor::new(bytes));
    let parsed = cards.next().ok_or(INVALID)?.map_err(|_| INVALID)?;
    let uid = parsed
        .properties
        .into_iter()
        .find(|prop| prop.name.eq_ignore_ascii_case("UID"))
        .and_then(|prop| prop.value)
        .filter(|value| {
            !value.is_empty()
                && value.len() <= 128
                && value
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._:-@".contains(&c))
        })
        .ok_or(INVALID)?;
    let (target, revision, status) = if let Some(found) = found {
        if found.uid != uid {
            return Err(Fault(
                StatusCode::CONFLICT,
                "DAV_UID_CONFLICT",
                "The contact UID cannot change.",
            ));
        }
        let revision = found.revision + 1;
        sqlx::query("UPDATE contact SET name=$4,email=$5,telephone=$6,profile=CASE WHEN profile ? 'photo'
            THEN jsonb_set($7,'{photo}',profile->'photo') ELSE $7 END,groups=coalesce($8,groups),labels=coalesce($9,labels),
            revision=$10,edited_at=clock_timestamp() WHERE organization=$1 AND actor=$2 AND id=$3")
            .bind(&who.organization_id).bind(owner).bind(found.row.id).bind(fields.name).bind(fields.email)
            .bind(fields.telephone).bind(fields.profile.map(DbJson)).bind(fields.groups).bind(fields.labels).bind(revision)
            .execute(&mut *db).await?;
        (found.row.id, revision, StatusCode::NO_CONTENT)
    } else {
        let target = Uuid::new_v4();
        let result=sqlx::query("INSERT INTO contact (organization,actor,id,name,email,telephone,profile,book_id,groups,labels,dav_name,dav_uid)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,coalesce($9,'{}'),coalesce($10,'{}'),$11,$12) ON CONFLICT DO NOTHING")
            .bind(&who.organization_id).bind(owner).bind(target).bind(fields.name).bind(fields.email).bind(fields.telephone)
            .bind(fields.profile.map(DbJson)).bind(id).bind(fields.groups).bind(fields.labels).bind(file).bind(uid)
            .execute(&mut *db).await?;
        if result.rows_affected() != 1 {
            return Err(Fault(
                StatusCode::CONFLICT,
                "DAV_UID_CONFLICT",
                "The contact UID or URL is already in use.",
            ));
        }
        (target, 1, StatusCode::CREATED)
    };
    record(db, who, book, target, "put").await?;
    Ok((status, [(header::ETAG, etag(target, revision))]).into_response())
}

async fn record(
    db: &mut PgConnection,
    who: &Claims,
    book: &str,
    id: Uuid,
    operation: &str,
) -> Result<(), Fault> {
    sqlx::query("INSERT INTO dav_mutation (organization,actor,book,contact_id,operation) VALUES ($1,$2,$3,$4,$5)")
        .bind(&who.organization_id).bind(who.sub).bind(book).bind(id).bind(operation).execute(db).await?;
    Ok(())
}

pub(crate) async fn handle(
    State(app): State<Arc<App>>,
    OriginalUri(uri): OriginalUri,
    method: Method,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    match serve(app, uri.path(), method, headers, bytes).await {
        Ok(mut response) => {
            response
                .headers_mut()
                .insert("dav", header::HeaderValue::from_static(DAV));
            response
        }
        Err(error) => error.into_response(),
    }
}
async fn serve(
    app: Arc<App>,
    path: &str,
    method: Method,
    headers: HeaderMap,
    bytes: Bytes,
) -> Result<Response, Fault> {
    let who = checked_actor(&app, &headers).await?;
    let allowed = who
        .device_books
        .as_ref()
        .filter(|_| who.device_protocol.as_deref() == Some("carddav"))
        .ok_or(UNAUTHORIZED)?;
    let suffix = path.strip_prefix(PRIVATE).ok_or(MISSING)?;
    let method_name = method.as_str();
    if method_name == "OPTIONS" {
        return Ok((
            StatusCode::NO_CONTENT,
            [(
                header::ALLOW,
                "OPTIONS, PROPFIND, REPORT, GET, HEAD, PUT, DELETE",
            )],
        )
            .into_response());
    }
    let mut tx = app.db.begin().await?;
    let response = if suffix.is_empty() || matches!(suffix, "principal/" | "books/") {
        if method_name != "PROPFIND" {
            return Err(MISSING);
        }
        let query = parse_xml(&bytes)?;
        if !query.root.is_empty() && query.root != "propfind" {
            return Err(INVALID);
        }
        let path = format!("{ROOT}{suffix}");
        let principal_url = href(&format!("{ROOT}principal/"));
        let principal = if suffix == "principal/" {
            format!("<D:principal-URL>{principal_url}</D:principal-URL>")
        } else {
            String::new()
        };
        let resource_type = if suffix == "principal/" { "<D:principal/>" } else { "<D:collection/>" };
        let mut output = success(
            &path,
            &format!(
                "<D:resourcetype>{resource_type}</D:resourcetype>{principal}<D:current-user-principal>{principal_url}</D:current-user-principal><C:addressbook-home-set>{}</C:addressbook-home-set>",
                href(&format!("{ROOT}books/"))
            ),
        );
        if suffix == "books/" && crate::single(&headers, "depth") == Some("1") {
            for name in allowed {
                let id = book_id(name)?;
                // A selected book the account can no longer see is omitted; an unavailable decision fails closed.
                match books::access(&app, &mut tx, &who, id, Lock::Share).await {
                    Ok((owner, role)) => output.push_str(&collection_info(&mut tx, &who, owner, role, name, id).await?),
                    Err(Fault(StatusCode::NOT_FOUND | StatusCode::FORBIDDEN, ..)) => {}
                    Err(error) => return Err(error),
                }
            }
        }
        multistatus(output)
    } else {
        let tail = suffix.strip_prefix("books/").ok_or(MISSING)?;
        let (name, file) = tail.split_once('/').ok_or(MISSING)?;
        if !allowed.iter().any(|entry| entry == name) {
            return Err(MISSING);
        }
        let id = book_id(name)?;
        // The same role function as the browser API decides every collection and item request.
        let (owner, role) = books::access(&app, &mut tx, &who, id, Lock::Share).await?;
        if matches!(method_name, "PUT" | "DELETE") && role < Role::Edit {
            return Err(DENIED);
        }
        if file.is_empty() {
            let query = parse_xml(&bytes)?;
            match method_name {
                "PROPFIND" => {
                    let mut output = collection_info(&mut tx, &who, owner, role, name, id).await?;
                    if crate::single(&headers, "depth") == Some("1") {
                        output.push_str(&list_items(&mut tx, &who, owner, name, id, &query).await?);
                    }
                    multistatus(output)
                }
                "REPORT" => report(&mut tx, &who, owner, name, id, query).await?,
                _ => return Err(MISSING),
            }
        } else {
            if !valid_file(file) {
                return Err(MISSING);
            }
            match method_name {
                "GET" | "HEAD" | "PROPFIND" => {
                    let found = item(&mut tx, &who, owner, id, file, false)
                        .await?
                        .ok_or(MISSING)?;
                    let tag = etag(found.row.id, found.revision);
                    if method_name == "PROPFIND" {
                        multistatus(item_response(name, &found, &parse_xml(&bytes)?))
                    } else if crate::single(&headers, "if-none-match") == Some(tag.as_str()) {
                        (StatusCode::NOT_MODIFIED, [(header::ETAG, tag)]).into_response()
                    } else {
                        (
                            [
                                (header::ETAG, tag),
                                (
                                    header::CONTENT_TYPE,
                                    String::from("text/vcard; charset=utf-8"),
                                ),
                            ],
                            if method_name == "HEAD" {
                                String::new()
                            } else {
                                card(&found)
                            },
                        )
                            .into_response()
                    }
                }
                "PUT" | "DELETE" => {
                    write_item(
                        &mut tx, &who, owner, name, id, file, &method, &headers, &bytes,
                    )
                    .await?
                }
                _ => return Err(MISSING),
            }
        }
    };
    tx.commit().await?;
    Ok(response)
}
