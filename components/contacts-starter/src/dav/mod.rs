//! CardDAV (RFC 6352) over WebDAV Class 1 and 3 (RFC 4918) with WebDAV ACL (RFC 3744) reporting. Locking (Class 2)
//! is not offered: LOCK, UNLOCK and MKCOL are refused with 405 and every lock-token condition evaluates false.
mod conditions;
mod props;
mod query;
pub(crate) mod xml;

use crate::{
    App, Claims, Fault, INVALID, MISSING, UNAUTHORIZED, UNAVAILABLE, actor,
    books::{self, Lock, Role},
    checked_actor, exchange, vcard,
};
use axum::{
    Json,
    body::Bytes,
    extract::{OriginalUri, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    response::{IntoResponse, Response},
};
use conditions::If;
use props::{HOME, Kind, PRINCIPAL, ROOT, Resource, Wanted};
use query::{Filter, QueryError};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{PgConnection, types::Json as DbJson};
use std::{collections::HashMap, sync::Arc};
use uuid::Uuid;
use xml::{
    CARD_NS, DAV_NS, Element, XmlError, href, multistatus, need_privileges, status_response,
};

const PRIVATE: &str = "/api/v1/plugins/org.fuzzypeanut.contacts/dav/";
const DAV: &str = "1, 3, access-control, addressbook, sync-collection";
const LIMIT: i64 = 1000;
const CARD_LIMIT: i64 = 30;
const MULTIGET_LIMIT: usize = 100;
const REPORT_BYTES: usize = 3 * 1024 * 1024;
const PAGE: i64 = 500;
const FIXED_ALLOW: &str = "OPTIONS, PROPFIND, REPORT";
const BOOK_ALLOW: &str = "OPTIONS, PROPFIND, REPORT, PROPPATCH, ACL";
const CARD_ALLOW: &str =
    "OPTIONS, GET, HEAD, PROPFIND, PROPPATCH, PUT, DELETE, COPY, MOVE, REPORT, ACL";
const UNMAPPED_ALLOW: &str = "OPTIONS, PUT";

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

/// A refused DAV request. Platform faults keep their JSON body, except that every 403 explains the missing
/// privilege with DAV:need-privileges (RFC 3744 §7.1.1).
enum DavError {
    Fault(Fault),
    Condition(StatusCode, String),
    Status(StatusCode),
    NotAllowed(&'static str),
}

impl From<Fault> for DavError {
    fn from(fault: Fault) -> Self {
        Self::Fault(fault)
    }
}
impl From<sqlx::Error> for DavError {
    fn from(_: sqlx::Error) -> Self {
        Self::Fault(UNAVAILABLE)
    }
}
impl From<QueryError> for DavError {
    fn from(error: QueryError) -> Self {
        match error {
            QueryError::Invalid => Self::Fault(INVALID),
            QueryError::Collation => condition(StatusCode::FORBIDDEN, "<C:supported-collation/>"),
            QueryError::Filter => condition(StatusCode::FORBIDDEN, "<C:supported-filter/>"),
        }
    }
}

type Outcome<T> = Result<T, DavError>;

fn condition(status: StatusCode, value: &str) -> DavError {
    DavError::Condition(status, value.to_owned())
}
fn invalid() -> DavError {
    DavError::Fault(INVALID)
}
fn failed() -> DavError {
    DavError::Status(StatusCode::PRECONDITION_FAILED)
}
fn denied(path: &str, privilege: &str) -> DavError {
    DavError::Condition(StatusCode::FORBIDDEN, need_privileges(path, privilege))
}

fn privilege(method: &str) -> &'static str {
    match method {
        "PUT" => "write-content",
        "DELETE" => "unbind",
        "COPY" | "MOVE" => "bind",
        "PROPPATCH" => "write-properties",
        "ACL" => "write-acl",
        _ => "read",
    }
}

impl DavError {
    fn render(self, path: &str, method: &str) -> Response {
        match self {
            Self::Fault(Fault(StatusCode::FORBIDDEN, ..)) => xml::error(
                StatusCode::FORBIDDEN,
                &need_privileges(path, privilege(method)),
            ),
            Self::Fault(fault) => fault.into_response(),
            Self::Condition(status, value) => xml::error(status, &value),
            Self::Status(status) => status.into_response(),
            Self::NotAllowed(allow) => {
                (StatusCode::METHOD_NOT_ALLOWED, [(header::ALLOW, allow)]).into_response()
            }
        }
    }
}

/// A header that may appear at most once.
fn header<'a>(headers: &'a HeaderMap, name: &str) -> Outcome<Option<&'a str>> {
    let mut values = headers.get_all(name).iter();
    let Some(first) = values.next() else {
        return Ok(None);
    };
    if values.next().is_some() {
        return Err(invalid());
    }
    first.to_str().map(Some).map_err(|_| invalid())
}

fn body(bytes: &[u8]) -> Outcome<Option<Element>> {
    xml::parse(bytes).map_err(|error| match error {
        XmlError::TooLarge => Fault(
            StatusCode::PAYLOAD_TOO_LARGE,
            "DAV_REQUEST_LIMIT",
            "The request is too large.",
        )
        .into(),
        XmlError::Invalid => invalid(),
    })
}

/// A PROPFIND body: empty, or a DAV:propfind element.
fn propfind(bytes: &[u8]) -> Outcome<Wanted> {
    let tree = body(bytes)?;
    if tree
        .as_ref()
        .is_some_and(|tree| !tree.is(DAV_NS, "propfind"))
    {
        return Err(invalid());
    }
    Ok(Wanted::within(tree.as_ref())?)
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
    Sha256::digest(format!("{}/{owner}/{book}", who.organization_id).as_bytes())[..16]
        .iter()
        .map(|v| format!("{v:02x}"))
        .collect()
}
fn sync_value(key: &str, version: i64) -> String {
    format!("urn:fp:carddav:{key}:{version}")
}

async fn clock(db: &mut PgConnection, who: &Claims, owner: Uuid, name: &str) -> Result<i64, Fault> {
    Ok(sqlx::query_scalar(
        "SELECT counter FROM dav_book_clock WHERE organization=$1 AND owner=$2 AND book=$3 FOR SHARE",
    )
    .bind(&who.organization_id)
    .bind(owner)
    .bind(name)
    .fetch_optional(db)
    .await?
    .unwrap_or(0))
}

/// A selected book the credential may use, with the caller's current role.
struct Book {
    name: String,
    id: Option<Uuid>,
    owner: Uuid,
    role: Role,
}

impl Book {
    fn href(&self) -> String {
        format!("{HOME}{}/", self.name)
    }
}

async fn open_book(
    app: &App,
    db: &mut PgConnection,
    who: &Claims,
    allowed: &[String],
    name: &str,
) -> Outcome<Book> {
    if !allowed.iter().any(|entry| entry == name) {
        return Err(MISSING.into());
    }
    let id = book_id(name)?;
    // The same role function as the browser API decides every collection and item request.
    let (owner, role) = books::access(app, db, who, id, Lock::Share).await?;
    Ok(Book {
        name: name.to_owned(),
        id,
        owner,
        role,
    })
}

#[derive(sqlx::FromRow)]
struct Item {
    #[sqlx(flatten)]
    row: exchange::Row,
    filename: String,
    uid: String,
    revision: i64,
}

fn fields(with_card: bool) -> String {
    let card = if with_card {
        "profile,vcard_source"
    } else {
        "NULL::jsonb AS profile,NULL::jsonb AS vcard_source"
    };
    format!(
        "id,name,email,telephone,groups,labels,revision,NULL::text AS original_uid,\
         coalesce(dav_name,id::text||'.vcf') AS filename,coalesce(dav_uid,id::text) AS uid,{card}"
    )
}

fn etag(item: &Item) -> String {
    format!("\"{}-{}\"", item.row.id, item.revision)
}

fn version(item: &Item) -> &str {
    item.row
        .vcard_source
        .as_ref()
        .map(|source| source.0.version.as_str())
        .unwrap_or("3.0")
}

fn text(lines: &[String]) -> String {
    let mut output = String::new();
    for line in lines {
        vcard::fold(&mut output, line);
    }
    output
}

fn card_text(item: &Item) -> String {
    text(&vcard::lines(&item.row, &item.uid, true))
}

fn card_resource(book: &Book, who: &Claims, item: &Item, wanted: &Wanted) -> Resource {
    let lines = wanted
        .needs_card()
        .then(|| vcard::lines(&item.row, &item.uid, true));
    let data = wanted
        .data
        .as_ref()
        .map(|request| request.render(lines.as_deref().unwrap_or_default(), version(item)));
    Resource {
        href: format!("{}{}", book.href(), item.filename),
        kind: Kind::Card {
            role: book.role,
            owned: book.owner == who.sub,
            etag: etag(item),
            length: lines.as_deref().map(|lines| text(lines).len()),
            data,
        },
    }
}

async fn book_resource(db: &mut PgConnection, who: &Claims, book: &Book) -> Outcome<Resource> {
    let title: String = match book.id {
        Some(id) => {
            sqlx::query_scalar("SELECT name FROM address_book WHERE organization=$1 AND id=$2")
                .bind(&who.organization_id)
                .bind(id)
                .fetch_one(&mut *db)
                .await?
        }
        None => "Personal address book".into(),
    };
    let version = clock(db, who, book.owner, &book.name).await?;
    Ok(Resource {
        href: book.href(),
        kind: Kind::Book {
            title,
            token: sync_value(&sync_key(who, book.owner, &book.name), version),
            role: book.role,
            owned: book.owner == who.sub,
        },
    })
}

async fn item(
    db: &mut PgConnection,
    who: &Claims,
    book: &Book,
    file: &str,
    write: bool,
) -> Outcome<Option<Item>> {
    let locking = if write { " FOR UPDATE" } else { "" };
    let sql = format!(
        "SELECT {} FROM contact WHERE organization=$1 AND actor=$2 AND book_id IS NOT DISTINCT FROM $3
         AND coalesce(dav_name,id::text||'.vcf')=$4{locking}",
        fields(true)
    );
    Ok(sqlx::query_as(&sql)
        .bind(&who.organization_id)
        .bind(book.owner)
        .bind(book.id)
        .bind(file)
        .fetch_optional(db)
        .await?)
}

async fn items(
    db: &mut PgConnection,
    who: &Claims,
    book: &Book,
    files: &[&str],
    with_card: bool,
) -> Outcome<HashMap<String, Item>> {
    let sql = format!(
        "SELECT {} FROM contact WHERE organization=$1 AND actor=$2
         AND book_id IS NOT DISTINCT FROM $3 AND coalesce(dav_name,id::text||'.vcf')=ANY($4)",
        fields(with_card)
    );
    let rows: Vec<Item> = sqlx::query_as(&sql)
        .bind(&who.organization_id)
        .bind(book.owner)
        .bind(book.id)
        .bind(files)
        .fetch_all(db)
        .await?;
    Ok(rows
        .into_iter()
        .map(|row| (row.filename.clone(), row))
        .collect())
}

/// One page of a book in resource-name order, using the unique (owner, book, name) index.
async fn page(
    db: &mut PgConnection,
    who: &Claims,
    book: &Book,
    after: &str,
    with_card: bool,
) -> Outcome<Vec<Item>> {
    let sql = format!(
        "SELECT {} FROM contact WHERE organization=$1 AND actor=$2
         AND coalesce(book_id,'00000000-0000-0000-0000-000000000000'::uuid)=coalesce($3::uuid,'00000000-0000-0000-0000-000000000000'::uuid)
         AND coalesce(dav_name,id::text||'.vcf')>$4 ORDER BY coalesce(dav_name,id::text||'.vcf') LIMIT $5",
        fields(with_card)
    );
    Ok(sqlx::query_as(&sql)
        .bind(&who.organization_id)
        .bind(book.owner)
        .bind(book.id)
        .bind(after)
        .bind(PAGE)
        .fetch_all(db)
        .await?)
}

fn truncated(path: &str) -> String {
    status_response(
        path,
        StatusCode::INSUFFICIENT_STORAGE,
        Some("<D:number-of-matches-within-limits/>"),
    )
}

/// The book's cards that match `filter`, at most `limit` of them. Truncation adds a 507 response for the book
/// (RFC 6352 §8.6.2). Reading stops at the first card past the limit.
async fn members(
    db: &mut PgConnection,
    who: &Claims,
    book: &Book,
    wanted: &Wanted,
    filter: &Filter,
    limit: Option<i64>,
) -> Outcome<String> {
    let maximum = if wanted.data.is_some() {
        CARD_LIMIT
    } else {
        LIMIT
    };
    let limit = limit.unwrap_or(maximum).min(maximum);
    let with_card = wanted.needs_card() || !filter.is_empty();
    let (mut output, mut count, mut after, mut cut) = (String::new(), 0, String::new(), false);
    'pages: loop {
        let rows = page(db, who, book, &after, with_card).await?;
        for item in &rows {
            if !filter.is_empty()
                && !filter.matches(&vcard::lines(&item.row, &item.uid, filter.mentions_photo()))
            {
                continue;
            }
            if count == limit || output.len() > REPORT_BYTES {
                cut = true;
                break 'pages;
            }
            output.push_str(&props::response(
                &card_resource(book, who, item, wanted),
                wanted,
            ));
            count += 1;
        }
        match rows.last() {
            Some(last) if rows.len() as i64 == PAGE => after = last.filename.clone(),
            _ => break,
        }
    }
    if cut {
        output.push_str(&truncated(&book.href()));
    }
    Ok(output)
}

fn nresults(parent: &Element, ns: &str) -> Outcome<Option<i64>> {
    let Some(limit) = parent.child(ns, "limit") else {
        return Ok(None);
    };
    let value = limit.child(ns, "nresults").ok_or_else(invalid)?.text.trim();
    value
        .parse::<i64>()
        .ok()
        .filter(|value| *value > 0)
        .map(Some)
        .ok_or_else(invalid)
}

fn propfind_depth(headers: &HeaderMap) -> Outcome<u8> {
    match header(headers, "depth")? {
        Some("0") => Ok(0),
        Some("1") => Ok(1),
        Some("infinity") | None => Err(condition(
            StatusCode::FORBIDDEN,
            "<D:propfind-finite-depth/>",
        )),
        Some(_) => Err(invalid()),
    }
}

fn check_if(test: &Option<If>, request: &str, known: &[(&str, Option<&str>)]) -> Outcome<()> {
    if let Some(test) = test {
        let current = |path: &str| {
            known
                .iter()
                .find(|(p, _)| *p == path)
                .and_then(|(_, tag)| tag.map(str::to_owned))
        };
        if !test.holds(request, current) {
            return Err(failed());
        }
    }
    Ok(())
}

/// If-Match and If-None-Match for a request that changes the resource.
fn check_write(headers: &HeaderMap, current: Option<&str>) -> Outcome<()> {
    if !conditions::if_match(header(headers, "if-match")?, current).map_err(|_| invalid())?
        || conditions::none_match_hit(header(headers, "if-none-match")?, current)
            .map_err(|_| invalid())?
    {
        return Err(failed());
    }
    Ok(())
}

async fn record(
    db: &mut PgConnection,
    who: &Claims,
    book: &str,
    id: Uuid,
    operation: &str,
) -> Outcome<()> {
    sqlx::query("INSERT INTO dav_mutation (organization,actor,book,contact_id,operation) VALUES ($1,$2,$3,$4,$5)")
        .bind(&who.organization_id)
        .bind(who.sub)
        .bind(book)
        .bind(id)
        .bind(operation)
        .execute(db)
        .await?;
    Ok(())
}

pub(crate) async fn handle(
    State(app): State<Arc<App>>,
    OriginalUri(uri): OriginalUri,
    method: Method,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    let public = format!(
        "{ROOT}{}",
        uri.path().strip_prefix(PRIVATE).unwrap_or_default()
    );
    let mut response = match serve(&app, uri.path(), method.as_str(), &headers, &bytes).await {
        Ok(response) => response,
        Err(error) => error.render(&public, method.as_str()),
    };
    response
        .headers_mut()
        .insert("dav", HeaderValue::from_static(DAV));
    response
}

struct Request<'a> {
    app: &'a App,
    who: &'a Claims,
    allowed: &'a [String],
    method: &'a str,
    headers: &'a HeaderMap,
    bytes: &'a [u8],
    test: Option<If>,
    path: String,
}

async fn serve(
    app: &App,
    path: &str,
    method: &str,
    headers: &HeaderMap,
    bytes: &[u8],
) -> Outcome<Response> {
    let who = checked_actor(app, headers).await?;
    let allowed = who
        .device_books
        .as_ref()
        .filter(|_| who.device_protocol.as_deref() == Some("carddav"))
        .ok_or(UNAUTHORIZED)?;
    let suffix = path.strip_prefix(PRIVATE).ok_or(MISSING)?;
    let test = header(headers, "if")?
        .map(conditions::parse_if)
        .transpose()
        .map_err(|_| invalid())?;
    let request = Request {
        app,
        who: &who,
        allowed,
        method,
        headers,
        bytes,
        test,
        path: format!("{ROOT}{suffix}"),
    };
    let mut tx = app.db.begin().await?;
    let response = match suffix {
        "" | "principal/" | "books/" => fixed(&request, &mut tx).await?,
        _ => {
            let tail = suffix.strip_prefix("books/").ok_or(MISSING)?;
            let (name, file) = tail.split_once('/').ok_or(MISSING)?;
            let book = open_book(app, &mut tx, &who, allowed, name).await?;
            if file.is_empty() {
                collection(&request, &mut tx, &book).await?
            } else if valid_file(file) {
                card(&request, &mut tx, &book, file).await?
            } else {
                return Err(MISSING.into());
            }
        }
    };
    tx.commit().await?;
    Ok(response)
}

fn options(allow: &'static str) -> Response {
    (StatusCode::NO_CONTENT, [(header::ALLOW, allow)]).into_response()
}

/// The service root, the principal and the address-book home.
async fn fixed(request: &Request<'_>, db: &mut PgConnection) -> Outcome<Response> {
    let resource = Resource::fixed(&request.path).ok_or(MISSING)?;
    check_if(&request.test, &request.path, &[])?;
    match request.method {
        "OPTIONS" => Ok(options(FIXED_ALLOW)),
        "PROPFIND" => {
            let depth = propfind_depth(request.headers)?;
            let wanted = propfind(request.bytes)?;
            let mut output = props::response(&resource, &wanted);
            if depth == 1 {
                match resource.kind {
                    Kind::Root => {
                        for path in [PRINCIPAL, HOME] {
                            output.push_str(&props::response(
                                &Resource::fixed(path).ok_or(UNAVAILABLE)?,
                                &wanted,
                            ));
                        }
                    }
                    Kind::Home => {
                        for name in request.allowed {
                            // A selected book the account can no longer see is omitted; an unavailable decision
                            // fails closed.
                            match open_book(request.app, db, request.who, request.allowed, name)
                                .await
                            {
                                Ok(book) => {
                                    let resource = book_resource(db, request.who, &book).await?;
                                    output.push_str(&props::response(&resource, &wanted));
                                }
                                Err(DavError::Fault(Fault(
                                    StatusCode::NOT_FOUND | StatusCode::FORBIDDEN,
                                    ..,
                                ))) => {}
                                Err(error) => return Err(error),
                            }
                        }
                    }
                    _ => {}
                }
            }
            Ok(multistatus(&output))
        }
        "REPORT" => report(request, db, &resource, None, None).await,
        _ => Err(DavError::NotAllowed(FIXED_ALLOW)),
    }
}

async fn collection(
    request: &Request<'_>,
    db: &mut PgConnection,
    book: &Book,
) -> Outcome<Response> {
    check_if(&request.test, &request.path, &[])?;
    match request.method {
        "OPTIONS" => Ok(options(BOOK_ALLOW)),
        "PROPFIND" => {
            let depth = propfind_depth(request.headers)?;
            let wanted = propfind(request.bytes)?;
            let mut output = props::response(&book_resource(db, request.who, book).await?, &wanted);
            if depth == 1 {
                output.push_str(
                    &members(db, request.who, book, &wanted, &Filter::default(), None).await?,
                );
            }
            Ok(multistatus(&output))
        }
        "REPORT" => {
            let resource = book_resource(db, request.who, book).await?;
            report(request, db, &resource, Some(book), None).await
        }
        "PROPPATCH" => proppatch(request, book),
        "ACL" => Err(denied(&request.path, "write-acl")),
        "DELETE" | "COPY" | "MOVE" => Err(denied(HOME, "unbind")),
        _ => Err(DavError::NotAllowed(BOOK_ALLOW)),
    }
}

async fn card(
    request: &Request<'_>,
    db: &mut PgConnection,
    book: &Book,
    file: &str,
) -> Outcome<Response> {
    let method = request.method;
    let write = matches!(method, "PUT" | "DELETE" | "MOVE");
    let Some(found) = item(db, request.who, book, file, write).await? else {
        return match method {
            "OPTIONS" => Ok(options(UNMAPPED_ALLOW)),
            "PUT" => {
                check_if(&request.test, &request.path, &[])?;
                if book.role < Role::Edit {
                    return Err(denied(&book.href(), "bind"));
                }
                put(request, db, book, file, None).await
            }
            "LOCK" | "UNLOCK" | "MKCOL" => Err(DavError::NotAllowed(UNMAPPED_ALLOW)),
            _ => Err(MISSING.into()),
        };
    };
    let tag = etag(&found);
    if !matches!(method, "COPY" | "MOVE") {
        check_if(&request.test, &request.path, &[(&request.path, Some(&tag))])?;
    }
    match method {
        "OPTIONS" => Ok(options(CARD_ALLOW)),
        "GET" | "HEAD" => {
            if !conditions::if_match(header(request.headers, "if-match")?, Some(&tag))
                .map_err(|_| invalid())?
            {
                return Err(failed());
            }
            if conditions::none_match_hit(header(request.headers, "if-none-match")?, Some(&tag))
                .map_err(|_| invalid())?
            {
                return Ok((StatusCode::NOT_MODIFIED, [(header::ETAG, tag)]).into_response());
            }
            if !accepts(header(request.headers, "accept")?, version(&found)) {
                return Err(condition(
                    StatusCode::FORBIDDEN,
                    "<C:supported-address-data-conversion/>",
                ));
            }
            let output = card_text(&found);
            let headers = [
                (header::ETAG, tag),
                (header::CONTENT_TYPE, "text/vcard; charset=utf-8".to_owned()),
            ];
            // The server drops the body of a HEAD response and keeps its length.
            Ok((headers, output).into_response())
        }
        "PROPFIND" => {
            propfind_depth(request.headers)?;
            let wanted = propfind(request.bytes)?;
            Ok(multistatus(&props::response(
                &card_resource(book, request.who, &found, &wanted),
                &wanted,
            )))
        }
        "REPORT" => {
            let resource = card_resource(book, request.who, &found, &Wanted::within(None)?);
            report(request, db, &resource, Some(book), Some(&found)).await
        }
        "PUT" => {
            if book.role < Role::Edit {
                return Err(denied(&request.path, "write-content"));
            }
            put(request, db, book, file, Some(found)).await
        }
        "DELETE" => {
            if book.role < Role::Edit {
                return Err(denied(&book.href(), "unbind"));
            }
            check_write(request.headers, Some(&tag))?;
            sqlx::query("DELETE FROM contact WHERE organization=$1 AND actor=$2 AND id=$3")
                .bind(&request.who.organization_id)
                .bind(book.owner)
                .bind(found.row.id)
                .execute(&mut *db)
                .await?;
            record(db, request.who, &book.name, found.row.id, "delete").await?;
            Ok(StatusCode::NO_CONTENT.into_response())
        }
        "COPY" | "MOVE" => transfer(request, db, book, found).await,
        "PROPPATCH" => proppatch(request, book),
        "ACL" => Err(denied(&request.path, "write-acl")),
        _ => Err(DavError::NotAllowed(CARD_ALLOW)),
    }
}

/// Whether an Accept header allows the stored vCard version. Only a request that names text/vcard versions, none
/// of them the stored one, is refused; other media ranges are not negotiated.
fn accepts(accept: Option<&str>, version: &str) -> bool {
    let Some(accept) = accept else { return true };
    let (mut acceptable, mut versioned) = (false, false);
    for range in accept.split(',') {
        let mut parts = range.split(';').map(str::trim);
        let media = parts.next().unwrap_or_default().to_ascii_lowercase();
        let mut wanted = None;
        let mut refused = false;
        for part in parts {
            if let Some((key, value)) = part.split_once('=') {
                match key.trim().to_ascii_lowercase().as_str() {
                    "version" => wanted = Some(value.trim().trim_matches('"').to_owned()),
                    "q" => {
                        refused = value
                            .trim()
                            .parse::<f32>()
                            .is_ok_and(|weight| weight == 0.0)
                    }
                    _ => {}
                }
            }
        }
        if refused {
            continue;
        }
        match media.as_str() {
            "text/vcard" | "text/x-vcard" => {
                versioned |= wanted.is_some();
                acceptable |= wanted.is_none_or(|wanted| wanted == version);
            }
            "*/*" | "text/*" => acceptable = true,
            _ => {}
        }
    }
    acceptable || !versioned
}

/// The version parameter of an acceptable vCard Content-Type. A missing header is treated as text/vcard.
fn vcard_type(value: Option<&str>) -> Result<Option<String>, ()> {
    let Some(value) = value else { return Ok(None) };
    let mut parts = value.split(';');
    let media = parts.next().unwrap_or_default().trim().to_ascii_lowercase();
    if media != "text/vcard" && media != "text/x-vcard" {
        return Err(());
    }
    let mut version = None;
    for part in parts {
        let (key, value) = part.split_once('=').ok_or(())?;
        let value = value.trim().trim_matches('"');
        match key.trim().to_ascii_lowercase().as_str() {
            "charset" if !value.eq_ignore_ascii_case("utf-8") => return Err(()),
            "version" => version = Some(value.to_owned()),
            _ => {}
        }
    }
    Ok(version)
}

fn no_uid_conflict(path: &str) -> DavError {
    DavError::Condition(
        StatusCode::CONFLICT,
        format!("<C:no-uid-conflict>{}</C:no-uid-conflict>", href(path)),
    )
}

/// Another card in the book that already uses `uid`, other than those in `except`.
async fn uid_holder(
    db: &mut PgConnection,
    who: &Claims,
    book: &Book,
    uid: &str,
    except: &[Uuid],
) -> Outcome<Option<String>> {
    Ok(sqlx::query_scalar(
        "SELECT coalesce(dav_name,id::text||'.vcf') FROM contact WHERE organization=$1 AND actor=$2
         AND book_id IS NOT DISTINCT FROM $3 AND coalesce(dav_uid,id::text)=$4 AND NOT id=ANY($5) LIMIT 1",
    )
    .bind(&who.organization_id)
    .bind(book.owner)
    .bind(book.id)
    .bind(uid)
    .bind(except)
    .fetch_optional(db)
    .await?)
}

/// Create or replace one card. Conditional headers decide first, then the RFC 6352 §6.3.2.1 preconditions. An ETag
/// is returned only when the stored card is octet-equal to the submitted one (§6.3.2.3).
async fn put(
    request: &Request<'_>,
    db: &mut PgConnection,
    book: &Book,
    file: &str,
    found: Option<Item>,
) -> Outcome<Response> {
    let who = request.who;
    check_write(request.headers, found.as_ref().map(etag).as_deref())?;
    let bytes = request.bytes;
    if bytes.len() > vcard::MAX_BYTES {
        return Err(condition(StatusCode::FORBIDDEN, "<C:max-resource-size/>"));
    }
    let unsupported = || condition(StatusCode::FORBIDDEN, "<C:supported-address-data/>");
    let malformed = || condition(StatusCode::FORBIDDEN, "<C:valid-address-data/>");
    let declared =
        vcard_type(header(request.headers, "content-type")?).map_err(|_| unsupported())?;
    let text = std::str::from_utf8(bytes).map_err(|_| malformed())?;
    let source = vcard::split(text).map_err(|refusal| match refusal {
        vcard::Refusal::Invalid => malformed(),
        vcard::Refusal::Unsupported => unsupported(),
    })?;
    if declared.is_some_and(|declared| declared != source.version) {
        return Err(unsupported());
    }
    let uid = vcard::uid(&source).ok_or_else(malformed)?;
    let mut parsed = exchange::parse_vcard(text).map_err(|_| malformed())?;
    let fields = match (parsed.pop(), parsed.is_empty()) {
        (Some(fields), true) => fields,
        _ => return Err(malformed()),
    };
    let path = format!("{}{file}", book.href());
    if found.as_ref().is_some_and(|found| found.uid != uid) {
        return Err(no_uid_conflict(&path));
    }
    let except: Vec<Uuid> = found.iter().map(|found| found.row.id).collect();
    if let Some(holder) = uid_holder(db, who, book, &uid, &except).await? {
        return Err(no_uid_conflict(&format!("{}{holder}", book.href())));
    }
    let (target, status) = if let Some(found) = found {
        sqlx::query(
            "UPDATE contact SET name=$4,email=$5,telephone=$6,profile=CASE WHEN profile ? 'photo'
            THEN jsonb_set($7,'{photo}',profile->'photo') ELSE $7 END,groups=coalesce($8,groups),labels=coalesce($9,labels),
            revision=revision+1,edited_at=clock_timestamp(),vcard_source=$10 WHERE organization=$1 AND actor=$2 AND id=$3",
        )
        .bind(&who.organization_id)
        .bind(book.owner)
        .bind(found.row.id)
        .bind(fields.name)
        .bind(fields.email)
        .bind(fields.telephone)
        .bind(fields.profile.map(DbJson))
        .bind(fields.groups)
        .bind(fields.labels)
        .bind(DbJson(&source))
        .execute(&mut *db)
        .await?;
        (found.row.id, StatusCode::NO_CONTENT)
    } else {
        let target = Uuid::new_v4();
        let result = sqlx::query(
            "INSERT INTO contact (organization,actor,id,name,email,telephone,profile,book_id,groups,labels,dav_name,dav_uid,vcard_source)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,coalesce($9,'{}'),coalesce($10,'{}'),$11,$12,$13) ON CONFLICT DO NOTHING",
        )
        .bind(&who.organization_id)
        .bind(book.owner)
        .bind(target)
        .bind(fields.name)
        .bind(fields.email)
        .bind(fields.telephone)
        .bind(fields.profile.map(DbJson))
        .bind(book.id)
        .bind(fields.groups)
        .bind(fields.labels)
        .bind(file)
        .bind(&uid)
        .bind(DbJson(&source))
        .execute(&mut *db)
        .await?;
        if result.rows_affected() != 1 {
            return Err(Fault(
                StatusCode::CONFLICT,
                "DAV_UID_CONFLICT",
                "The contact UID or URL is already in use.",
            )
            .into());
        }
        (target, StatusCode::CREATED)
    };
    record(db, who, &book.name, target, "put").await?;
    let stored = item(db, who, book, file, false).await?.ok_or(UNAVAILABLE)?;
    let mut response = status.into_response();
    if card_text(&stored).as_bytes() == bytes {
        response.headers_mut().insert(
            header::ETAG,
            HeaderValue::from_str(&etag(&stored)).map_err(|_| UNAVAILABLE)?,
        );
    }
    Ok(response)
}

/// PROPPATCH: the service keeps no dead properties and every live property is protected, so each named property
/// fails with 403 and the request changes nothing (RFC 4918 §9.2).
fn proppatch(request: &Request<'_>, book: &Book) -> Outcome<Response> {
    if book.role < Role::Edit {
        return Err(denied(&request.path, "write-properties"));
    }
    let tree = body(request.bytes)?.ok_or_else(invalid)?;
    if !tree.is(DAV_NS, "propertyupdate") {
        return Err(invalid());
    }
    let (mut protected, mut dead) = (String::new(), String::new());
    for change in &tree.children {
        if !(change.is(DAV_NS, "set") || change.is(DAV_NS, "remove")) {
            return Err(invalid());
        }
        let prop = change.child(DAV_NS, "prop").ok_or_else(invalid)?;
        for (ns, name) in prop.names() {
            let target = if props::protected(&ns, &name) {
                &mut protected
            } else {
                &mut dead
            };
            target.push_str(&xml::element(&ns, &name, ""));
        }
    }
    if protected.is_empty() && dead.is_empty() {
        return Err(invalid());
    }
    let forbidden = xml::status_line(StatusCode::FORBIDDEN);
    let mut output = format!("<D:response>{}", href(&request.path));
    if !protected.is_empty() {
        output.push_str(&format!(
            "<D:propstat><D:prop>{protected}</D:prop>{forbidden}<D:error><D:cannot-modify-protected-property/></D:error></D:propstat>"
        ));
    }
    if !dead.is_empty() {
        output.push_str(&format!(
            "<D:propstat><D:prop>{dead}</D:prop>{forbidden}</D:propstat>"
        ));
    }
    output.push_str("</D:response>");
    Ok(multistatus(&output))
}

/// COPY and MOVE of one card into a selected book (RFC 4918 §9.8, §9.9). MOVE keeps the contact's identity; the
/// change trigger records a deletion at the old location for sync.
async fn transfer(
    request: &Request<'_>,
    db: &mut PgConnection,
    book: &Book,
    found: Item,
) -> Outcome<Response> {
    let who = request.who;
    let moving = request.method == "MOVE";
    let destination = header(request.headers, "destination")?.ok_or_else(invalid)?;
    let target = conditions::path_of(destination);
    // Anything outside this service's address books is another server as far as this request is concerned.
    let rest = target
        .strip_prefix(HOME)
        .ok_or(DavError::Status(StatusCode::BAD_GATEWAY))?;
    let (name, target_file) = rest.split_once('/').ok_or_else(invalid)?;
    if !valid_file(target_file) {
        return Err(if target_file.is_empty() {
            denied(HOME, "bind")
        } else {
            invalid()
        });
    }
    let overwrite = match header(request.headers, "overwrite")? {
        None | Some("T") => true,
        Some("F") => false,
        Some(_) => return Err(invalid()),
    };
    if moving && book.role < Role::Edit {
        return Err(denied(&book.href(), "unbind"));
    }
    let to = open_book(request.app, db, who, request.allowed, name).await?;
    if to.role < Role::Edit {
        return Err(denied(&to.href(), "bind"));
    }
    let target_path = format!("{}{target_file}", to.href());
    if target_path == request.path {
        return Err(DavError::Status(StatusCode::FORBIDDEN));
    }
    let existing = item(db, who, &to, target_file, true).await?;
    let source_tag = etag(&found);
    let target_tag = existing.as_ref().map(etag);
    check_if(
        &request.test,
        &request.path,
        &[
            (&request.path, Some(&source_tag)),
            (&target_path, target_tag.as_deref()),
        ],
    )?;
    check_write(request.headers, Some(&source_tag))?;
    if existing.is_some() && !overwrite {
        return Err(failed());
    }
    let mut except: Vec<Uuid> = existing.iter().map(|item| item.row.id).collect();
    if moving {
        except.push(found.row.id);
    }
    if let Some(holder) = uid_holder(db, who, &to, &found.uid, &except).await? {
        return Err(no_uid_conflict(&format!("{}{holder}", to.href())));
    }
    if let Some(existing) = &existing {
        sqlx::query("DELETE FROM contact WHERE organization=$1 AND actor=$2 AND id=$3")
            .bind(&who.organization_id)
            .bind(to.owner)
            .bind(existing.row.id)
            .execute(&mut *db)
            .await?;
        record(db, who, &to.name, existing.row.id, "delete").await?;
    }
    if moving {
        sqlx::query(
            "UPDATE contact SET actor=$4,book_id=$5,dav_name=$6,
                import_uid=CASE WHEN book_id IS NOT DISTINCT FROM $5 AND actor=$4 THEN import_uid END,
                edited_at=clock_timestamp()
             WHERE organization=$1 AND actor=$2 AND id=$3",
        )
        .bind(&who.organization_id)
        .bind(book.owner)
        .bind(found.row.id)
        .bind(to.owner)
        .bind(to.id)
        .bind(target_file)
        .execute(&mut *db)
        .await?;
        record(db, who, &book.name, found.row.id, "move-from").await?;
        record(db, who, &to.name, found.row.id, "move-to").await?;
    } else {
        let copy = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO contact (organization,actor,id,name,email,telephone,profile,book_id,groups,labels,photo_gallery,
                dav_name,dav_uid,vcard_source)
             SELECT organization,$4,$5,name,email,telephone,profile,$6,groups,labels,photo_gallery,$7,
                coalesce(dav_uid,id::text),vcard_source
             FROM contact WHERE organization=$1 AND actor=$2 AND id=$3",
        )
        .bind(&who.organization_id)
        .bind(book.owner)
        .bind(found.row.id)
        .bind(to.owner)
        .bind(copy)
        .bind(to.id)
        .bind(target_file)
        .execute(&mut *db)
        .await?;
        record(db, who, &to.name, copy, "copy").await?;
    }
    Ok(if existing.is_some() {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::CREATED
    }
    .into_response())
}

async fn report(
    request: &Request<'_>,
    db: &mut PgConnection,
    resource: &Resource,
    book: Option<&Book>,
    found: Option<&Item>,
) -> Outcome<Response> {
    let tree = body(request.bytes)?.ok_or_else(invalid)?;
    if !props::reports(resource.kind.scope())
        .iter()
        .any(|(ns, name)| tree.is(ns, name))
    {
        return Err(condition(StatusCode::FORBIDDEN, "<D:supported-report/>"));
    }
    let who = request.who;
    match (tree.ns.as_str(), tree.name.as_str(), book) {
        (CARD_NS, "addressbook-query", Some(book)) => {
            let wanted = Wanted::within(Some(&tree))?;
            let filter = Filter::parse(tree.child(CARD_NS, "filter"))?;
            let limit = nresults(&tree, CARD_NS)?;
            let depth = match header(request.headers, "depth")? {
                None | Some("0") => 0,
                Some("1" | "infinity") => 1,
                Some(_) => return Err(invalid()),
            };
            let output = match found {
                // Depth 0 on a card examines that card; on the collection it examines only the collection, which
                // is not an address object.
                Some(found) => {
                    if filter.matches(&vcard::lines(&found.row, &found.uid, filter.mentions_photo())) {
                        props::response(&card_resource(book, who, found, &wanted), &wanted)
                    } else {
                        String::new()
                    }
                }
                None if depth == 0 => String::new(),
                None => members(db, who, book, &wanted, &filter, limit).await?,
            };
            Ok(multistatus(&output))
        }
        (CARD_NS, "addressbook-multiget", Some(book)) => {
            let wanted = Wanted::within(Some(&tree))?;
            let hrefs: Vec<&str> = tree.all(DAV_NS, "href").map(|href| href.text.trim()).collect();
            if hrefs.len() > MULTIGET_LIMIT {
                return Err(condition(StatusCode::INSUFFICIENT_STORAGE, "<D:number-of-matches-within-limits/>"));
            }
            let base = book.href();
            let files: Vec<Option<&str>> = hrefs
                .iter()
                .map(|path| conditions::path_of(path).strip_prefix(base.as_str()).filter(|file| valid_file(file)))
                .collect();
            let requested: Vec<&str> = files.iter().flatten().copied().collect();
            let found = items(db, who, book, &requested, wanted.needs_card()).await?;
            let mut output = String::new();
            for (path, file) in hrefs.iter().zip(files) {
                match file.and_then(|file| found.get(file)) {
                    Some(item) => output.push_str(&props::response(&card_resource(book, who, item, &wanted), &wanted)),
                    None => output.push_str(&status_response(path, StatusCode::NOT_FOUND, None)),
                }
                if output.len() > REPORT_BYTES {
                    return Err(condition(StatusCode::INSUFFICIENT_STORAGE, "<D:number-of-matches-within-limits/>"));
                }
            }
            Ok(multistatus(&output))
        }
        (DAV_NS, "sync-collection", Some(book)) => sync(db, who, book, &tree).await,
        (DAV_NS, "expand-property", _) => Ok(multistatus(&props::expand(resource, &tree.children, 0)?)),
        (DAV_NS, "acl-principal-prop-set", _) => Err(denied(&resource.href, "read-acl")),
        (DAV_NS, "principal-search-property-set", _) => Ok((
            [(header::CONTENT_TYPE, "application/xml; charset=utf-8")],
            "<?xml version=\"1.0\" encoding=\"utf-8\"?><D:principal-search-property-set xmlns:D=\"DAV:\">\
             <D:principal-search-property><D:prop><D:displayname/></D:prop>\
             <D:description xml:lang=\"en\">Display name</D:description></D:principal-search-property>\
             </D:principal-search-property-set>",
        )
            .into_response()),
        (DAV_NS, "principal-match", _) => {
            let wanted = Wanted::within(Some(&tree))?;
            let own = tree.child(DAV_NS, "self");
            let property = tree.child(DAV_NS, "principal-property");
            let output = match (own, property, book) {
                (Some(_), None, None) => props::response(&Resource::fixed(PRINCIPAL).ok_or(UNAVAILABLE)?, &wanted),
                (Some(_), None, Some(_)) => String::new(),
                (None, Some(property), Some(book)) => {
                    let owner = property.children.len() == 1 && property.children[0].is(DAV_NS, "owner");
                    match found {
                        _ if !owner || book.owner != who.sub => String::new(),
                        Some(found) => props::response(&card_resource(book, who, found, &wanted), &wanted),
                        None => members(db, who, book, &wanted, &Filter::default(), None).await?,
                    }
                }
                (None, Some(_), None) => String::new(),
                _ => return Err(invalid()),
            };
            Ok(multistatus(&output))
        }
        (DAV_NS, "principal-property-search", _) => {
            let all = match tree.attr("test") {
                None | Some("anyof") => false,
                Some("allof") => true,
                Some(_) => return Err(invalid()),
            };
            let mut searches = Vec::new();
            for search in tree.all(DAV_NS, "property-search") {
                let names = search.child(DAV_NS, "prop").ok_or_else(invalid)?.names();
                let pattern = search.child(DAV_NS, "match").ok_or_else(invalid)?.text.to_lowercase();
                if names.is_empty() {
                    return Err(invalid());
                }
                searches.push((names, pattern));
            }
            if searches.is_empty() || searches.len() > 8 {
                return Err(invalid());
            }
            let wanted = Wanted::within(Some(&tree))?;
            let principal = Resource::fixed(PRINCIPAL).ok_or(UNAVAILABLE)?;
            let hit = |(names, pattern): &(Vec<(String, String)>, String)| {
                names.iter().any(|(ns, name)| {
                    props::text(&principal, ns, name).is_some_and(|value| value.to_lowercase().contains(pattern.as_str()))
                })
            };
            let matched = if all { searches.iter().all(hit) } else { searches.iter().any(hit) };
            Ok(multistatus(&if matched { props::response(&principal, &wanted) } else { String::new() }))
        }
        _ => Err(condition(StatusCode::FORBIDDEN, "<D:supported-report/>")),
    }
}

/// RFC 6578 sync-collection: changes since a token, oldest first, at most the limit per page.
async fn sync(
    db: &mut PgConnection,
    who: &Claims,
    book: &Book,
    tree: &Element,
) -> Outcome<Response> {
    let wanted = Wanted::within(Some(tree))?;
    let maximum = if wanted.data.is_some() {
        CARD_LIMIT
    } else {
        LIMIT
    };
    let limit = nresults(tree, DAV_NS)?.unwrap_or(maximum).min(maximum);
    let key = sync_key(who, book.owner, &book.name);
    let version = clock(db, who, book.owner, &book.name).await?;
    let token = tree
        .child(DAV_NS, "sync-token")
        .map(|token| token.text.trim())
        .filter(|token| !token.is_empty());
    let after = token
        .map(|value| {
            value
                .strip_prefix(&format!("urn:fp:carddav:{key}:"))
                .and_then(|v| v.parse::<i64>().ok())
                .filter(|v| *v >= 0 && *v <= version)
                .ok_or_else(|| condition(StatusCode::FORBIDDEN, "<D:valid-sync-token/>"))
        })
        .transpose()?;
    let initial = after.is_none();
    let changes: Vec<(String, bool, i64)> = sqlx::query_as(
        "SELECT name,deleted,counter FROM (
            SELECT DISTINCT ON(name) name,deleted,counter FROM dav_change WHERE organization=$1 AND owner=$2 AND book=$3
            AND counter>$4 AND counter<=$5 ORDER BY name,counter DESC
        ) latest WHERE NOT $6 OR NOT deleted ORDER BY counter LIMIT $7",
    )
    .bind(&who.organization_id)
    .bind(book.owner)
    .bind(&book.name)
    .bind(after.unwrap_or(0))
    .bind(version)
    .bind(initial)
    .bind(limit + 1)
    .fetch_all(&mut *db)
    .await?;
    let next = if changes.len() as i64 > limit {
        changes[limit as usize - 1].2
    } else {
        version
    };
    let page = &changes[..changes.len().min(limit as usize)];
    let files: Vec<&str> = page
        .iter()
        .filter(|(_, deleted, _)| !deleted)
        .map(|(file, _, _)| file.as_str())
        .collect();
    let found = items(db, who, book, &files, wanted.needs_card()).await?;
    let mut output = String::new();
    for (file, removed, _) in page {
        match found.get(file) {
            Some(item) if !removed => output.push_str(&props::response(
                &card_resource(book, who, item, &wanted),
                &wanted,
            )),
            _ => output.push_str(&status_response(
                &format!("{}{file}", book.href()),
                StatusCode::NOT_FOUND,
                None,
            )),
        }
    }
    if next < version {
        output.push_str(&truncated(&book.href()));
    }
    output.push_str(&format!(
        "<D:sync-token>{}</D:sync-token>",
        sync_value(&key, next)
    ));
    Ok(multistatus(&output))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn xml_accept_versions() {
        assert!(accepts(None, "3.0"));
        assert!(accepts(
            Some("text/vcard;q=0.8, text/vcard;version=4.0"),
            "3.0"
        ));
        assert!(!accepts(Some("text/vcard;version=4.0"), "3.0"));
        assert!(accepts(Some("text/vcard; version=4.0"), "4.0"));
        assert!(accepts(Some("text/vcard;version=4.0, */*;q=0.1"), "3.0"));
        assert!(!accepts(Some("text/vcard;version=4.0, */*;q=0"), "3.0"));
        assert!(accepts(Some("application/json"), "3.0"));
    }

    #[test]
    fn xml_vcard_content_type() {
        assert_eq!(vcard_type(None), Ok(None));
        assert_eq!(vcard_type(Some("text/vcard; charset=utf-8")), Ok(None));
        assert_eq!(
            vcard_type(Some("text/vcard;version=4.0")),
            Ok(Some("4.0".into()))
        );
        assert!(vcard_type(Some("application/json")).is_err());
        assert!(vcard_type(Some("text/vcard; charset=iso-8859-1")).is_err());
    }

    #[test]
    fn xml_resource_names() {
        assert!(
            valid_file("a-b_c.d.vcf")
                && !valid_file(".vcf")
                && !valid_file("a b.vcf")
                && !valid_file("a.ics")
        );
    }
}
