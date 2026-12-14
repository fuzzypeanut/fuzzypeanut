mod audit;
mod library;
mod office;
mod groups;
mod collaboration;
mod comments;
mod sharing;
mod validation;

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

const PLUGIN: &str = "org.fuzzypeanut.documents";
const ACTION: &str = "org.fuzzypeanut.documents.personal";
const PATH: &str = "/api/v1/plugins/org.fuzzypeanut.documents/documents";
const BUNDLE: &str = "/run/fp/workload";
const MAX_CONTENT: usize = 24 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Config {
    database_url: String,
    authorization_origin: String,
    workload_identity: String,
    audit: Option<audit::Config>,
    organization: Option<String>,
    draft_key: Option<String>,
}
struct App {
    db: PgPool,
    authorization: Client,
    principal: String,
    organization: Option<String>,
    readiness: Ed25519KeyPair,
    draft_key: Option<ring::hmac::Key>,
}

#[derive(Deserialize)]
struct Claims {
    sub: Uuid,
    organization_id: String,
    device_protocol: Option<String>,
    device_books: Option<Vec<String>>,
    #[serde(skip)]
    delegation: String,
}

#[derive(Clone, Copy)]
struct Fault(StatusCode, &'static str, &'static str);
const INVALID: Fault = Fault(StatusCode::BAD_REQUEST, "INVALID_REQUEST", "Check the document or request details.");
const UNAUTHORIZED: Fault = Fault(StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED", "Sign in to access Documents.");
const DENIED: Fault = Fault(StatusCode::FORBIDDEN, "ACCESS_DENIED", "Documents access was denied.");
const MISSING: Fault = Fault(StatusCode::NOT_FOUND, "DOCUMENT_NOT_FOUND", "This document could not be found.");
const UNAVAILABLE: Fault = Fault(StatusCode::SERVICE_UNAVAILABLE, "DOCUMENTS_UNAVAILABLE", "Documents is temporarily unavailable.");
const STALE: Fault = Fault(StatusCode::PRECONDITION_FAILED, "STALE_DOCUMENT", "Reload this document before making changes.");
const REVISION: Fault = Fault(StatusCode::PRECONDITION_REQUIRED, "REVISION_REQUIRED", "The document revision is required.");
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
    if app.organization.as_ref().is_some_and(|org| org != &claims.organization_id) {
        return Err(DENIED);
    }
    let resource = ResourceReference {
        organization_id: claims.organization_id.clone(),
        owner: PLUGIN.into(),
        resource_type: "platform.route".into(),
        id: "personal".into(),
        capability_version: "1.0.0".into(),
    };
    // The Authorization authority validates the signature and exact claims of this same proof.
    match app.authorization.authorization(ACTION, &resource, token).await {
        Ok(true) => { claims.delegation = token.to_owned(); Ok(claims) },
        Ok(false) | Err(fuzzypeanut_sdk::Error::Api { status: 401 | 403, .. }) => Err(DENIED),
        Err(_) => Err(UNAVAILABLE),
    }
}

async fn draft_key_for_document(
    State(app): State<Arc<App>>, axum::extract::Path(id): axum::extract::Path<Uuid>, headers: HeaderMap,
) -> Result<Json<Value>,Fault> {
    let who=actor(&app,&headers).await?;
    let mut db=app.db.acquire().await?;
    match groups::access(&app,&mut db,&who,id).await?.as_deref() {
        Some("owner" | "editor") => {},
        Some(_) => return Err(DENIED),
        None => return Err(MISSING),
    }
    let master=app.draft_key.as_ref().ok_or(UNAVAILABLE)?;
    let scope=serde_json::to_vec(&("documents-draft-v1", &who.organization_id, who.sub, id)).map_err(|_| INVALID)?;
    let derived=ring::hmac::sign(master,&scope);
    Ok(Json(json!({"key":URL_SAFE_NO_PAD.encode(derived.as_ref())})))
}

include!("operations.rs");

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Challenge { challenge: Uuid }

async fn health(State(app): State<Arc<App>>) -> Result<StatusCode, Fault> {
    sqlx::query("SELECT id FROM document LIMIT 0").execute(&app.db).await?;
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
    let options = config.database_url.parse::<PgConnectOptions>()?.ssl_mode(PgSslMode::VerifyFull).ssl_root_cert(&ca_path);
    let db = PgPoolOptions::new().max_connections(8).connect_with(options).await?;
    let authorization = Client::new(&config.authorization_origin, &fs::read(&ca_path)?)
        .map_err(|_| anyhow::anyhow!("invalid Authorization configuration"))?;
    ensure!(config.workload_identity.starts_with("fp.workload."), "invalid workload identity");
    let readiness_key = Ed25519KeyPair::from_pkcs8_maybe_unchecked(&fs::read(bundle.join("readiness.pk8"))?)
        .map_err(|_| anyhow::anyhow!("invalid readiness key"))?;
    ensure!(config.audit.is_some() == config.organization.is_some(), "Audit and organization must be configured together");
    if let Some(audit) = config.audit {
        let organization = config.organization.clone().ok_or_else(|| anyhow::anyhow!("missing Audit organization"))?;
        let delivery = audit::Delivery::new(audit, organization, &fs::read(&ca_path)?)?;
        tokio::spawn(delivery.run(db.clone()));
    }
    let mut roots = RootCertStore::empty();
    for cert in CertificateDer::pem_file_iter(ca_path)? { roots.add(cert?)?; }
    let client = WebPkiClientVerifier::builder(Arc::new(roots)).build()?;
    let certs = CertificateDer::pem_file_iter(bundle.join("tls.crt"))?.collect::<Result<Vec<_>, _>>()?;
    let key = PrivateKeyDer::from_pem_file(bundle.join("tls.key"))?;
    let tls = ServerConfig::builder().with_client_cert_verifier(client).with_single_cert(certs, key)?;
    let draft_key = config.draft_key.map(|encoded| -> Result<_> {
        let key=URL_SAFE_NO_PAD.decode(encoded)?;
        ensure!(key.len()==32,"invalid draft protection key");
        Ok(ring::hmac::Key::new(ring::hmac::HMAC_SHA256,&key))
    }).transpose()?;
    tokio::spawn(fp_office_provider::expire_transfers(db.clone()));
    let app = Router::new()
        .merge(fp_office_provider::router::<App>())
        .route("/api/v1/plugins/org.fuzzypeanut.documents/draft-key/{id}", axum::routing::get(draft_key_for_document))
        .route(PATH, any(documents))
        .route("/api/v1/plugins/org.fuzzypeanut.documents/collaboration/{id}", axum::routing::get(collaboration::pull).post(collaboration::push).put(collaboration::presence))
        .route("/api/v1/plugins/org.fuzzypeanut.documents/comments/{id}", axum::routing::get(comments::list))
        .route("/api/v1/plugins/org.fuzzypeanut.documents/comments/{id}/{comment}", axum::routing::put(comments::change).delete(comments::change))
        .route("/api/v1/plugins/org.fuzzypeanut.documents/sharing/{id}/recipients",
            axum::routing::post(sharing::search).layer(DefaultBodyLimit::max(4096)))
        .route("/api/v1/plugins/org.fuzzypeanut.documents/sharing/{id}", axum::routing::get(sharing::list).put(sharing::change))
        .route("/api/v1/plugins/org.fuzzypeanut.documents/library", axum::routing::get(library::listing))
        .route("/api/v1/plugins/org.fuzzypeanut.documents/stars/{id}", axum::routing::put(library::star).delete(library::star))
        .route("/health", axum::routing::get(health))
        .route("/.well-known/fp/readiness", axum::routing::post(readiness))
        .layer(DefaultBodyLimit::max(MAX_CONTENT + 4096))
        .with_state(Arc::new(App { db, authorization, principal: config.workload_identity, readiness: readiness_key, organization: config.organization, draft_key }));
    axum_server::bind_rustls(SocketAddr::from(([0,0,0,0],8080)), RustlsConfig::from_config(Arc::new(tls)))
        .serve(app.into_make_service()).await?;
    Ok(())
}
