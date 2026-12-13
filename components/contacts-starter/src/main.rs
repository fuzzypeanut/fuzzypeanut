mod books;
mod categories;
mod bulk;
mod exchange;
mod duplicates;
mod suggestions;
mod dav;
mod vcard;
mod profile;
mod gallery;
mod sharing;

use profile::Profile;
use std::{fs, net::SocketAddr, path::Path, sync::Arc};
use anyhow::{Result, ensure};
use axum::{Json, Router, body::Bytes, extract::{DefaultBodyLimit, Query, State},
    http::{HeaderMap, Method, StatusCode, header}, response::{IntoResponse, Response}, routing::any};
use axum_server::tls_rustls::RustlsConfig;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use fuzzypeanut_sdk::{Client, ResourceReference};
use ring::signature::Ed25519KeyPair;
use rustls::{RootCertStore, ServerConfig, pki_types::{CertificateDer, PrivateKeyDer, pem::PemObject},
    server::WebPkiClientVerifier};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, postgres::{PgPoolOptions, PgConnectOptions, PgSslMode}};
use uuid::Uuid;

const PLUGIN: &str = "org.fuzzypeanut.contacts";
const ACTION: &str = "org.fuzzypeanut.contacts.personal";
const PATH: &str = "/api/v1/plugins/org.fuzzypeanut.contacts/contacts";
const BUNDLE: &str = "/run/fp/workload";

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Config {
    database_url: String,
    authorization_origin: String,
    workload_identity: String,
}
struct App {
    db: PgPool,
    authorization: Client,
    principal: String,
    readiness: Ed25519KeyPair,
}

#[derive(Deserialize)]
struct Claims {
    sub: Uuid,
    organization_id: String,
    device_protocol: Option<String>,
    device_books: Option<Vec<String>>,
    /// The verified bearer proof, forwarded only to Authorization for group checks and directory requests.
    #[serde(skip)]
    delegation: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Lookup {
    id: Option<Uuid>,
    cursor: Option<Uuid>,
    q: Option<String>,
    sort: Option<String>,
    book: Option<Uuid>,
    group: Option<String>,
    label: Option<String>,
    groups: Option<String>,
    labels: Option<String>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Fields {
    name: String,
    email: String,
    telephone: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    profile: Option<Profile>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    groups: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    labels: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    gallery: Option<gallery::Gallery>,
}

impl Fields {
    fn normalize(mut self) -> Result<Self, Fault> {
        self.name = self.name.trim().into();
        self.email = self.email.trim().into();
        self.telephone = self.telephone.trim().into();
        if self.name.is_empty() || [(&self.name, 160), (&self.email, 254), (&self.telephone, 60)]
            .into_iter().any(|(value, max)| value.len() > max || value.chars().any(char::is_control))
        {
            return Err(INVALID);
        }
        bulk::normalize_categories(&mut self.groups)?;
        bulk::normalize_categories(&mut self.labels)?;
        if let Some(profile) = &mut self.profile { profile.normalize()?; }
        if let Some(gallery) = &mut self.gallery {
            gallery.normalize()?;
            if self.profile.as_ref().and_then(|profile| profile.photo.as_ref()).is_none() && (!gallery.primary_caption.is_empty() || !gallery.additional.is_empty()) {
                return Err(INVALID);
            }
        }
        Ok(self)
    }
}

#[derive(sqlx::FromRow, Serialize)]
struct Contact {
    id: Uuid,
    name: String,
    email: String,
    telephone: String,
    revision: i64,
}

#[derive(Clone, Copy)]
struct Fault(StatusCode, &'static str, &'static str);
const INVALID: Fault = Fault(StatusCode::BAD_REQUEST, "INVALID_REQUEST", "Check the contact or request details.");
const UNAUTHORIZED: Fault = Fault(StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED", "Sign in to access Contacts.");
const DENIED: Fault = Fault(StatusCode::FORBIDDEN, "ACCESS_DENIED", "Contacts access was denied.");
const MISSING: Fault = Fault(StatusCode::NOT_FOUND, "CONTACT_NOT_FOUND", "This contact could not be found.");
const UNAVAILABLE: Fault = Fault(StatusCode::SERVICE_UNAVAILABLE, "CONTACTS_UNAVAILABLE", "Contacts is temporarily unavailable.");
const STALE: Fault = Fault(StatusCode::PRECONDITION_FAILED, "STALE_CONTACT", "Reload this contact before making changes.");
const REVISION: Fault = Fault(StatusCode::PRECONDITION_REQUIRED, "REVISION_REQUIRED", "The contact revision is required.");
const REPLAY: Fault = Fault(StatusCode::CONFLICT, "REQUEST_CONFLICT", "This request identifier was already used.");

impl IntoResponse for Fault {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"code":self.1,"message":self.2,"requestId":Uuid::new_v4()}))).into_response()
    }
}
impl From<sqlx::Error> for Fault {
    fn from(_: sqlx::Error) -> Self { UNAVAILABLE }
}

async fn actor(app: &App, headers: &HeaderMap) -> Result<Claims, Fault> {
    let who = checked_actor(app,headers).await?;
    if who.device_protocol.is_some() || who.device_books.is_some() {return Err(UNAUTHORIZED)}
    Ok(who)
}

async fn checked_actor(app: &App, headers: &HeaderMap) -> Result<Claims, Fault> {
    let mut auth = headers.get_all(header::AUTHORIZATION).iter();
    let token = auth.next().and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer ")).filter(|value| value.len() <= 4096)
        .ok_or(UNAUTHORIZED)?;
    if auth.next().is_some() || headers.contains_key(header::COOKIE) {
        return Err(UNAUTHORIZED);
    }
    let (_, claims) = token.split_once('.').and_then(|(first, tail)| tail.split_once('.').map(|(claims, _)| (first, claims)))
        .ok_or(UNAUTHORIZED)?;
    let bytes = URL_SAFE_NO_PAD.decode(claims).map_err(|_| UNAUTHORIZED)?;
    let mut claims: Claims = serde_json::from_slice(&bytes).map_err(|_| UNAUTHORIZED)?;
    let resource = ResourceReference {
        organization_id: claims.organization_id.clone(),
        owner: PLUGIN.into(),
        resource_type: "platform.route".into(),
        id: "personal".into(),
        capability_version: "1.0.0".into(),
    };
    // The Authorization authority validates the signature and exact claims of this same proof.
    match app.authorization.authorization(ACTION, &resource, token).await {
        Ok(true) => {
            claims.delegation = token.to_owned();
            Ok(claims)
        }
        Ok(false) | Err(fuzzypeanut_sdk::Error::Api { status: 401 | 403, .. }) => Err(DENIED),
        Err(_) => Err(UNAVAILABLE),
    }
}

fn result(status: StatusCode, value: Option<Value>) -> Response {
    match value {
        Some(value) => (status, Json(value)).into_response(),
        None => status.into_response(),
    }
}

async fn read(app: &App, db: &mut sqlx::PgConnection, who: &Claims, query: Lookup) -> Result<Response, Fault> {
    let owner = books::contact_owner(app, db, who, query.book, false).await?;
    if let Some(id) = query.id {
        if query.cursor.is_some() || query.q.is_some() || query.sort.is_some() || query.group.is_some() || query.label.is_some() || query.groups.is_some() || query.labels.is_some() { return Err(INVALID); }
        #[derive(sqlx::FromRow, Serialize)]
        struct Detail {
            #[sqlx(flatten)]
            #[serde(flatten)]
            contact: Contact,
            profile: Option<sqlx::types::Json<Profile>>,
            gallery: Option<sqlx::types::Json<gallery::Gallery>>,
            groups: Vec<String>,
            labels: Vec<String>,
        }
        let contact: Detail = sqlx::query_as(
            "WITH RECURSIVE chain(id,depth) AS (
                SELECT $3::uuid,0
                UNION ALL
                SELECT m.target_id,chain.depth+1 FROM chain JOIN contact_merge m ON m.source_id=chain.id
                WHERE m.organization=$1 AND m.owner=$2 AND m.book_id IS NOT DISTINCT FROM $4 AND chain.depth<50
            ) SELECT c.id,c.name,c.email,c.telephone,c.revision,c.profile,c.photo_gallery AS gallery,c.groups,c.labels
              FROM contact c JOIN chain ON c.id=chain.id
              WHERE c.organization=$1 AND c.actor=$2 AND c.book_id IS NOT DISTINCT FROM $4
              ORDER BY chain.depth DESC LIMIT 1")
            .bind(&who.organization_id).bind(owner).bind(id).bind(query.book).fetch_optional(&mut *db).await?.ok_or(MISSING)?;
        return Ok(([(header::ETAG, format!("\"{}\"", contact.contact.revision))], Json(contact)).into_response());
    }
    let search = query.q.as_deref().unwrap_or_default().trim();
    if search.len() > 160 || search.chars().any(char::is_control) { return Err(INVALID); }
    let sort = query.sort.as_deref().unwrap_or("name");
    let (key, cursor_type, direction, compare) = match sort {
        "name" => ("lower(name)", "text", "ASC", ">"),
        "name-desc" => ("lower(name)", "text", "DESC", "<"),
        "recent" => ("edited_at", "timestamptz", "DESC", "<"),
        _ => return Err(INVALID),
    };
    let group = categories::filters(query.group, query.groups)?;
    let label = categories::filters(query.label, query.labels)?;
    let filter = Sha256::digest(serde_json::to_vec(&(search, sort, query.book, &group, &label)).map_err(|_| INVALID)?);
    let after: Option<(String, Uuid)> = match query.cursor {
        Some(cursor) => Some(sqlx::query_as("SELECT sort_key,after_id FROM contact_cursor
            WHERE id=$1 AND organization=$2 AND actor=$3 AND expires_at>clock_timestamp() AND filter_digest=$4")
            .bind(cursor).bind(&who.organization_id).bind(who.sub).bind(filter.as_slice())
            .fetch_optional(&mut *db).await?.ok_or(INVALID)?),
        None => None,
    };
    let pattern = format!("%{}%", search.replace('!', "!!").replace('%', "!%").replace('_', "!_"));
    let after_clause = if after.is_some() { format!("AND ({key},id) {compare} ($7::text::{cursor_type},$8)") } else { String::new() };
    // The trigram-indexed search text holds every field tested below, so it narrows the rows first and the exact
    // per-field predicate decides. With no search the pattern parameter is unused.
    let search_clause = if search.is_empty() { "AND $4::text='%%'" } else {
        "AND contact_search_text(name,email,telephone,profile) ILIKE $4 ESCAPE '!'
        AND (name ILIKE $4 ESCAPE '!' OR email ILIKE $4 ESCAPE '!' OR telephone ILIKE $4 ESCAPE '!'
            OR profile->>'givenName' ILIKE $4 ESCAPE '!' OR profile->>'familyName' ILIKE $4 ESCAPE '!'
            OR profile->>'organization' ILIKE $4 ESCAPE '!' OR profile->>'title' ILIKE $4 ESCAPE '!'
            OR EXISTS (SELECT FROM jsonb_array_elements(coalesce(profile->'emails','[]') || coalesce(profile->'phones','[]')) AS field
                WHERE field->>'value' ILIKE $4 ESCAPE '!'))"
    };
    // The planner cannot estimate or index `book_id IS NOT DISTINCT FROM $3`; name the default book explicitly.
    let book_clause = if query.book.is_none() { "book_id IS NULL AND $3::uuid IS NULL" } else { "book_id=$3" };
    let statement = format!("SELECT id,name,email,telephone,revision,{key}::text AS sort_key FROM contact
        WHERE organization=$1 AND actor=$2 AND {book_clause}
        {search_clause}
        AND groups @> $5::text[] AND labels @> $6::text[]
        {after_clause} ORDER BY {key} {direction},id {direction} LIMIT 51");
    #[derive(sqlx::FromRow)]
    struct Row {
        #[sqlx(flatten)]
        contact: Contact,
        sort_key: String,
    }
    let mut query = sqlx::query_as::<_,Row>(&statement)
        .bind(&who.organization_id).bind(owner).bind(query.book).bind(pattern).bind(group).bind(label);
    if let Some((key, id)) = after { query = query.bind(key).bind(id); }
    let mut rows = query.fetch_all(&mut *db).await?;
    let mut next = None;
    if rows.len() == 51 {
        rows.pop();
        let cursor = Uuid::new_v4();
        let last = rows.last().ok_or(UNAVAILABLE)?;
        sqlx::query("DELETE FROM contact_cursor WHERE expires_at <= clock_timestamp()").execute(&mut *db).await?;
        sqlx::query("INSERT INTO contact_cursor (id,organization,actor,after_id,sort_key,filter_digest) VALUES ($1,$2,$3,$4,$5,$6)")
            .bind(cursor).bind(&who.organization_id).bind(who.sub).bind(last.contact.id).bind(&last.sort_key)
            .bind(filter.as_slice()).execute(&mut *db).await?;
        next = Some(cursor);
    }
    let contacts: Vec<_> = rows.into_iter().map(|row| row.contact).collect();
    Ok(Json(json!({"items":contacts,"nextCursor":next})).into_response())
}

fn single<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let value = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(value)
}

async fn mutate(app: &App, who: &Claims, method: Method, query: Lookup, headers: &HeaderMap, body: Bytes) -> Result<Response, Fault> {
    if query.cursor.is_some() || query.q.is_some() || query.sort.is_some() || query.group.is_some() || query.label.is_some() || query.groups.is_some() || query.labels.is_some() { return Err(INVALID); }
    let request = single(headers,"idempotency-key").and_then(|value| Uuid::parse_str(value).ok()).ok_or(INVALID)?;
    let (id, revision, action) = match method {
        Method::POST if query.id.is_none() => (None, None, "create"),
        Method::PUT | Method::DELETE if query.id.is_some() => {
            let revision = single(headers, "if-match").ok_or(REVISION)?
                .strip_prefix('"').and_then(|value| value.strip_suffix('"')).and_then(|value| value.parse::<i64>().ok())
                .filter(|value| *value > 0).ok_or(INVALID)?;
            (query.id, Some(revision), if method == Method::PUT { "edit" } else { "delete" })
        }
        _ => return Err(INVALID),
    };
    let fields = if method == Method::DELETE {
        if !body.is_empty() { return Err(INVALID); }
        None
    } else {
        if !single(headers, "content-type").is_some_and(|value| value.split(';').next() == Some("application/json")) {
            return Err(INVALID);
        }
        let fields: Fields = serde_json::from_slice(&body).map_err(|_| INVALID)?;
        Some(fields.normalize()?)
    };
    let payload = match query.book {
        Some(book) => serde_json::to_vec(&(action, id, revision, &fields, book)),
        None => serde_json::to_vec(&(action, id, revision, &fields)),
    }.map_err(|_| INVALID)?;
    let digest = Sha256::digest(payload);
    let mut tx = app.db.begin().await?;
    let owner = books::contact_owner(app, &mut tx, who, query.book, true).await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("{}/{}/{request}", who.organization_id, who.sub)).execute(&mut *tx).await?;
    let prior: Option<(Vec<u8>, i16, Option<sqlx::types::Json<Value>>)> = sqlx::query_as(
        "SELECT request_digest,status,result FROM contact_mutation WHERE organization=$1 AND actor=$2 AND request_id=$3")
        .bind(&who.organization_id).bind(who.sub).bind(request).fetch_optional(&mut *tx).await?;
    if let Some((previous, status, response)) = prior {
        if previous.as_slice() != digest.as_slice() { return Err(REPLAY); }
        return Ok(result(StatusCode::from_u16(status as u16).map_err(|_| UNAVAILABLE)?, response.map(|value| value.0)));
    }

    let (contact, status, response) = match (id, fields) {
        (None, Some(fields)) => {
            let contact = Uuid::new_v4();
            sqlx::query("INSERT INTO contact (organization,actor,id,name,email,telephone,profile,book_id,groups,labels,photo_gallery) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,coalesce($9,'{}'),coalesce($10,'{}'),$11)")
                .bind(&who.organization_id).bind(owner).bind(contact).bind(fields.name)
                .bind(fields.email).bind(fields.telephone).bind(fields.profile.map(sqlx::types::Json)).bind(query.book).bind(fields.groups).bind(fields.labels).bind(fields.gallery.map(sqlx::types::Json)).execute(&mut *tx).await?;
            (contact, StatusCode::CREATED, Some(json!({"id":contact,"revision":1})))
        }
        (Some(contact), fields) => {
            let current: i64 = sqlx::query_scalar("SELECT revision FROM contact WHERE organization=$1 AND actor=$2 AND id=$3 AND book_id IS NOT DISTINCT FROM $4 FOR UPDATE")
                .bind(&who.organization_id).bind(owner).bind(contact).bind(query.book).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
            if Some(current) != revision { return Err(STALE); }
            if let Some(fields) = fields {
                let next = current.checked_add(1).ok_or(UNAVAILABLE)?;
                sqlx::query("UPDATE contact SET name=$4,email=$5,telephone=$6,revision=$7,profile=coalesce($8,profile),edited_at=clock_timestamp(),groups=coalesce($10,groups),labels=coalesce($11,labels),photo_gallery=coalesce($12,photo_gallery) WHERE organization=$1 AND actor=$2 AND id=$3 AND book_id IS NOT DISTINCT FROM $9")
                    .bind(&who.organization_id).bind(owner).bind(contact).bind(fields.name)
                    .bind(fields.email).bind(fields.telephone).bind(next).bind(fields.profile.map(sqlx::types::Json)).bind(query.book).bind(fields.groups).bind(fields.labels).bind(fields.gallery.map(sqlx::types::Json)).execute(&mut *tx).await?;
                (contact, StatusCode::OK, Some(json!({"id":contact,"revision":next})))
            } else {
                sqlx::query("DELETE FROM contact WHERE organization=$1 AND actor=$2 AND id=$3 AND book_id IS NOT DISTINCT FROM $4")
                    .bind(&who.organization_id).bind(owner).bind(contact).bind(query.book).execute(&mut *tx).await?;
                (contact, StatusCode::OK, Some(json!({"deleted":true})))
            }
        }
        _ => return Err(INVALID),
    };
    sqlx::query("INSERT INTO contact_mutation (organization,actor,request_id,action,contact_id,request_digest,status,result)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)")
        .bind(&who.organization_id).bind(who.sub).bind(request).bind(action).bind(contact)
        .bind(digest.as_slice()).bind(status.as_u16() as i16).bind(response.as_ref().map(sqlx::types::Json))
        .execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(result(status, response))
}

async fn contacts(State(app): State<Arc<App>>, method: Method, headers: HeaderMap,
    query: Result<Query<Lookup>, axum::extract::rejection::QueryRejection>, body: Bytes) -> Result<Response, Fault>
{
    let who = actor(&app, &headers).await?;
    let Query(query) = query.map_err(|_| INVALID)?;
    if method == Method::GET {
        let mut tx = app.db.begin().await?;
        let result = read(&app, &mut tx, &who, query).await?;
        tx.commit().await?;
        Ok(result)
    } else {
        mutate(&app, &who, method, query, &headers, body).await
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Challenge { challenge: Uuid }

async fn health(State(app): State<Arc<App>>) -> Result<StatusCode, Fault> {
    sqlx::query("SELECT id FROM contact LIMIT 0").execute(&app.db).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn readiness(State(app): State<Arc<App>>, Json(challenge): Json<Challenge>) -> Result<Json<Value>, Fault> {
    health(State(app.clone())).await?;
    let now = chrono::Utc::now().timestamp();
    let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"EdDSA","typ":"JWT"}"#);
    let claims = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&json!({
        "iss":app.principal,"sub":app.principal,"aud":"fp.identity","iat":now,"nbf":now,
        "exp":now+5,"jti":challenge.challenge,"scope":"identity:workload-readiness"
    })).map_err(|_| UNAVAILABLE)?);
    let message = format!("{header}.{claims}");
    let signature = URL_SAFE_NO_PAD.encode(app.readiness.sign(message.as_bytes()));
    Ok(Json(json!({"proof":format!("{message}.{signature}")})))
}

#[tokio::main]
async fn main() -> Result<()> {
    rustls::crypto::ring::default_provider().install_default().map_err(|_| anyhow::anyhow!("TLS provider unavailable"))?;
    if std::env::args().nth(1).as_deref() == Some("migrate") {
        let path = std::env::var("FP_DATABASE_URL_FILE")?;
        let options = fs::read_to_string(path)?.trim().parse::<PgConnectOptions>()?.ssl_mode(PgSslMode::VerifyFull);
        let db = PgPoolOptions::new().max_connections(2).connect_with(options).await?;
        sqlx::migrate!().run(&db).await?;
        return Ok(());
    }
    let bundle = Path::new(BUNDLE);
    let config: Config = serde_json::from_slice(&fs::read(bundle.join("application.json"))?)?;
    let ca_path = bundle.join("gateway-ca.crt");
    // Search plans depend on how selective the pattern is, so plan each search with its actual values.
    let options = config.database_url.parse::<PgConnectOptions>()?.ssl_mode(PgSslMode::VerifyFull).ssl_root_cert(&ca_path)
        .options([("plan_cache_mode", "force_custom_plan")]);
    let db = PgPoolOptions::new().max_connections(8).connect_with(options).await?;
    let authorization = Client::new(&config.authorization_origin, &fs::read(&ca_path)?)
        .map_err(|_| anyhow::anyhow!("invalid Authorization configuration"))?;
    ensure!(config.workload_identity.starts_with("fp.workload."), "invalid workload identity");
    let readiness_key = Ed25519KeyPair::from_pkcs8_maybe_unchecked(&fs::read(bundle.join("readiness.pk8"))?)
        .map_err(|_| anyhow::anyhow!("invalid readiness key"))?;
    let mut roots = RootCertStore::empty();
    for cert in CertificateDer::pem_file_iter(ca_path)? { roots.add(cert?)?; }
    let client = WebPkiClientVerifier::builder(Arc::new(roots)).build()?;
    let certs = CertificateDer::pem_file_iter(bundle.join("tls.crt"))?.collect::<Result<Vec<_>, _>>()?;
    let key = PrivateKeyDer::from_pem_file(bundle.join("tls.key"))?;
    let tls = ServerConfig::builder().with_client_cert_verifier(client).with_single_cert(certs, key)?;
    let app = Router::new()
        .route(PATH, any(contacts).layer(DefaultBodyLimit::max(320 * 1024)))
        .route(books::PATH, any(books::handle))
        .route(sharing::PATH, axum::routing::get(sharing::list).post(sharing::change))
        .route(sharing::SEARCH, axum::routing::post(sharing::search).layer(DefaultBodyLimit::max(4096)))
        .route(categories::PATH, axum::routing::get(categories::suggest))
        .route(bulk::PATH, axum::routing::post(bulk::handle))
        .route(exchange::IMPORT, axum::routing::post(exchange::import).layer(DefaultBodyLimit::max(1024 * 1024)))
        .route(exchange::EXPORT, axum::routing::get(exchange::export))
        .route(duplicates::DUPLICATES, axum::routing::get(duplicates::list))
        .route(duplicates::MERGE, axum::routing::post(duplicates::merge))
        .route("/api/v1/plugins/org.fuzzypeanut.contacts/device-books", axum::routing::post(dav::eligible))
        .route("/api/v1/plugins/org.fuzzypeanut.contacts/dav/", any(dav::handle).layer(DefaultBodyLimit::max(256 * 1024)))
        .route("/api/v1/plugins/org.fuzzypeanut.contacts/dav/{*tail}", any(dav::handle).layer(DefaultBodyLimit::max(256 * 1024)))
        .route(suggestions::PATH, axum::routing::get(suggestions::find))
        .route("/health", axum::routing::get(health))
        .route("/.well-known/fp/readiness", axum::routing::post(readiness))
        .layer(DefaultBodyLimit::max(96 * 1024))
        .with_state(Arc::new(App { db, authorization, principal: config.workload_identity, readiness: readiness_key }));
    axum_server::bind_rustls(SocketAddr::from(([0,0,0,0],8080)), RustlsConfig::from_config(Arc::new(tls)))
        .serve(app.into_make_service()).await?;
    Ok(())
}
