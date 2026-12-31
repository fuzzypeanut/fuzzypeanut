mod carddav;
mod browser;
mod capability;
mod connection;
mod held;
mod places;
mod readiness;
mod sealed;
mod services;
mod upload;

use axum::{
    Router,
    body::{Body, Bytes},
    extract::{Request, State},
    http::{HeaderMap, Method, StatusCode, header},
    response::{IntoResponse, Response},
};
use axum_server::tls_rustls::{RustlsAcceptor, RustlsConfig};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use futures_util::stream;
use reqwest::{Certificate, Client, Identity, Url, redirect::Policy};
use ring::{digest::{SHA256, digest}, signature::Ed25519KeyPair};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    env, fs, io,
    net::{SocketAddr, ToSocketAddrs},
    process::ExitCode,
    sync::{Arc, Mutex, Weak},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{sync::{OwnedSemaphorePermit, Semaphore, mpsc, watch}, time::{Instant, timeout, timeout_at}};
use upload::{PACE, Pace, Upload};
use uuid::Uuid;

type Result<T> = std::result::Result<T, StatusCode>;

const DENIED: StatusCode = StatusCode::FORBIDDEN;
const UNAVAILABLE: StatusCode = StatusCode::SERVICE_UNAVAILABLE;
const INVALID: StatusCode = StatusCode::BAD_REQUEST;
const CHECK_TIMEOUT: Duration = Duration::from_secs(2);
const CHECK_INTERVAL: Duration = Duration::from_secs(1);
/// How long after its last confirmation an unanswered check is repeated. A withdrawal must end a transfer in five seconds.
const CONFIRMATION_LIMIT: Duration = Duration::from_millis(4500);
const REQUEST_LIMIT: usize = 4 * 1024 * 1024;
const PROOF_REPLY_LIMIT: usize = 16 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct AuthorityConfig {
    origin: String,
    ca_file: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct KeyConfig {
    issuer: String,
    key_id: String,
    private_key_file: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct WorkloadConfig {
    origin: String,
    ca_file: String,
    client_identity_file: String,
    candidate: String,
    image: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct FederationConfig {
    providers: Vec<FederationProvider>,
    #[serde(default)]
    account_linking: bool,
    #[serde(default)]
    account_migration: bool,
    #[serde(default)]
    account_unlinking: bool,
    #[serde(default)]
    provider_administration: bool,
}

/// One deployment-approved OIDC adapter. The browser selects it only by ID.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct FederationProvider {
    id: String,
    origin: String,
    ca_file: String,
    authorization_origin: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct AuditConfig {
    origin: String,
    ca_file: String,
    key: KeyConfig,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Config {
    public_origin: String,
    #[serde(default)]
    administration_only: bool,
    application_origin: Option<String>,
    registry: AuthorityConfig,
    identity: AuthorityConfig,
    authorization: AuthorityConfig,
    registry_key: KeyConfig,
    identity_key: KeyConfig,
    /// Signs only questions about calls between applications. With it, the private listener for them opens (PRD 0100).
    service_key: Option<KeyConfig>,
    /// Certificate and key of that listener in one PEM file, if it has a name of its own.
    services_identity_file: Option<String>,
    /// Statically configured workloads, written by the installer for applications it enrolled itself.
    #[serde(default)]
    workloads: BTreeMap<String, WorkloadConfig>,
    /// Trust anchor and client identity for workloads the deployment controller enrolled. With both set, a route
    /// whose workload has no static entry is forwarded to the host and port the Registry resolves (PRD 0031).
    workload_ca_file: Option<String>,
    workload_client_identity_file: Option<String>,
    /// DNS suffix of workload service names, such as `fp-workloads.svc.cluster.local` on Kubernetes.
    workload_domain: Option<String>,
    local_auth: Option<AuthorityConfig>,
    local_provider_id: Option<String>,
    federation: Option<FederationConfig>,
    audit: Option<AuditConfig>,
    session_key: Option<KeyConfig>,
    session_revocation_key: Option<KeyConfig>,
    membership_key: Option<KeyConfig>,
    account_administration_key: Option<KeyConfig>,
    #[serde(default)]
    local_enrollment: bool,
    #[serde(default)]
    account_role_administration: bool,
    #[serde(default)]
    authentication_policy_administration: bool,
    registry_catalog_key: Option<KeyConfig>,
    registry_uninstall_target: Option<String>,
    #[serde(default)]
    registry_package_admission: bool,
    /// The deployment controller's X25519 input key, raw and unpadded base64url, to which administrator-entered plugin
    /// secrets are sealed (PRD 0031 increment 6).
    controller_input_key: Option<String>,
    /// When the first certificate of the installation expires (RFC 3339), written by the installer at every start. The
    /// Administrative Shell announces it.
    certificates_expire_at: Option<String>,
}

struct Peer {
    origin: Url,
    client: Client,
}

impl Peer {
    fn new(origin: &str, ca_file: &str, client_identity_file: Option<&str>) -> Result<Self> {
        let origin = origin_url(origin)?;
        let pem = fs::read(ca_file).map_err(|_| UNAVAILABLE)?;
        let ca = Certificate::from_pem(&pem).map_err(|_| UNAVAILABLE)?;
        let mut builder = Client::builder()
            .https_only(true)
            .tls_built_in_root_certs(false)
            .add_root_certificate(ca)
            .no_proxy()
            .redirect(Policy::none())
            .connect_timeout(Duration::from_secs(1));
        if let Some(file) = client_identity_file {
            let pem = fs::read(file).map_err(|_| UNAVAILABLE)?;
            builder = builder.identity(Identity::from_pem(&pem).map_err(|_| UNAVAILABLE)?);
        }
        Ok(Self { origin, client: builder.build().map_err(|_| UNAVAILABLE)? })
    }

    fn url(&self, path: &str, query: Option<&str>) -> Url {
        let mut url = self.origin.clone();
        url.set_path(path);
        url.set_query(query);
        url
    }
}

fn origin_url(text: &str) -> Result<Url> {
    let url = Url::parse(text).map_err(|_| INVALID)?;
    if url.scheme() != "https" || url.host_str().is_none() || !url.username().is_empty()
        || url.password().is_some() || url.path() != "/" || url.query().is_some() || url.fragment().is_some()
    {
        return Err(INVALID);
    }
    Ok(url)
}

struct Signer {
    issuer: String,
    key_id: String,
    key: Ed25519KeyPair,
}

impl Signer {
    fn load(config: KeyConfig) -> Result<Self> {
        if !identifier(&config.issuer) || !identifier(&config.key_id) {
            return Err(INVALID);
        }
        let bytes = fs::read(config.private_key_file).map_err(|_| UNAVAILABLE)?;
        let key = Ed25519KeyPair::from_pkcs8_maybe_unchecked(&bytes).map_err(|_| INVALID)?;
        Ok(Self { issuer: config.issuer, key_id: config.key_id, key })
    }

    fn proof(&self, audience: &str, scope: &str, extra: Value) -> Result<String> {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|_| UNAVAILABLE)?.as_secs();
        let mut claims = self.claims(now, audience, scope);
        let claims_object = claims.as_object_mut().ok_or(UNAVAILABLE)?;
        claims_object.extend(extra.as_object().ok_or(UNAVAILABLE)?.clone());
        if matches!(audience, "fp.audit" | "fp.identity" | "fp.authorization") {
            claims_object.insert("nbf".into(), json!(now));
        }
        self.sign("JWT", &claims)
    }

    /// States the address of a client to the credential provider, which limits failed attempts for each. Type, audience
    /// and scope are used for nothing else, so no receiver takes this for another proof or another proof for this.
    fn client_address(&self, address: std::net::IpAddr) -> Result<String> {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|_| UNAVAILABLE)?.as_secs();
        let mut claims = self.claims(now, "fp.auth", "auth:client-address");
        claims["address"] = json!(address);
        self.sign("fp-client-address+jwt", &claims)
    }

    fn claims(&self, now: u64, audience: &str, scope: &str) -> Value {
        json!({"iss":self.issuer,"sub":self.issuer,"aud":audience,"iat":now,"exp":now+4,"scope":scope})
    }

    fn sign(&self, kind: &str, claims: &Value) -> Result<String> {
        let header = json!({"alg":"EdDSA","typ":kind,"kid":self.key_id});
        let message = format!("{}.{}", URL_SAFE_NO_PAD.encode(header.to_string()),
            URL_SAFE_NO_PAD.encode(claims.to_string()));
        let signature = self.key.sign(message.as_bytes());
        Ok(format!("{message}.{}", URL_SAFE_NO_PAD.encode(signature.as_ref())))
    }
}

struct Workload {
    peer: Peer,
    candidate: String,
    image: String,
}

/// Transport to controller-enrolled workloads. Clients are cached per workload identity and origin; the Registry
/// binding is still resolved and rechecked for every request and interval.
struct DynamicWorkloads {
    ca_file: String,
    client_identity_file: String,
    domain: Option<String>,
    peers: Mutex<BTreeMap<String, Arc<Workload>>>,
}

const DYNAMIC_PEER_CACHE: usize = 256;

impl DynamicWorkloads {
    fn peer(&self, identity: &str, destination: &Value) -> Result<Arc<Workload>> {
        let host = destination["host"].as_str().filter(|host| workload_host(host)).ok_or(UNAVAILABLE)?;
        let port = destination["port"].as_u64().filter(|port| (1024..=65535).contains(port)).ok_or(UNAVAILABLE)?;
        let candidate = destination["candidate"].as_str()
            .filter(|value| value.strip_prefix("sha256:").is_some_and(hex_digest)).ok_or(UNAVAILABLE)?;
        let image = destination["image"].as_str()
            .filter(|value| value.rsplit_once("@sha256:").is_some_and(|(_, hash)| hex_digest(hash))).ok_or(UNAVAILABLE)?;
        let origin = match &self.domain {
            Some(domain) => format!("https://{host}.{domain}:{port}/"),
            None => format!("https://{host}:{port}/"),
        };
        let mut peers = self.peers.lock().map_err(|_| UNAVAILABLE)?;
        if let Some(known) = peers.get(identity)
            && known.peer.origin.as_str() == origin && known.candidate == candidate && known.image == image
        {
            return Ok(known.clone());
        }
        let peer = Peer::new(&origin, &self.ca_file, Some(&self.client_identity_file))?;
        let workload = Arc::new(Workload { peer, candidate: candidate.into(), image: image.into() });
        if peers.len() >= DYNAMIC_PEER_CACHE {
            peers.clear();
        }
        peers.insert(identity.into(), workload.clone());
        Ok(workload)
    }
}

/// A controller workload service name: `fp-` and 32 lowercase hex digits.
fn workload_host(host: &str) -> bool {
    host.strip_prefix("fp-").is_some_and(|hash| {
        hash.len() == 32 && hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

struct App {
    public_origin: String,
    application_origin: Option<String>,
    administration_only: bool,
    registry: Peer,
    identity: Peer,
    authorization: Peer,
    registry_key: Signer,
    identity_key: Signer,
    service_key: Option<Signer>,
    services_identity_file: Option<String>,
    calls: Arc<services::Budget>,
    workloads: BTreeMap<String, Arc<Workload>>,
    dynamic: Option<DynamicWorkloads>,
    places: places::Places,
    streams: Streams,
    uploads: Streams,
    answers: Streams,
    exports: Streams,
    held: Streams,
    pages: held::Pages,
    modules: held::Modules,
    readiness: readiness::Checks,
    pace: Pace,
    local_auth: Option<Peer>,
    local_provider_id: Option<String>,
    /// Configured OIDC adapters by provider ID, each with its approved authorization origin.
    federation: BTreeMap<String, (Peer, Url)>,
    adapters: places::Adapters,
    federated_account_linking: bool,
    federated_account_migration: bool,
    federated_account_unlinking: bool,
    provider_administration: bool,
    audit: Option<(Peer, Signer)>,
    session_key: Option<Signer>,
    session_revocation_key: Option<Signer>,
    membership_key: Option<Signer>,
    account_administration_key: Option<Signer>,
    local_enrollment: bool,
    account_role_administration: bool,
    authentication_policy_administration: bool,
    registry_catalog_key: Option<Signer>,
    registry_uninstall_target: Option<String>,
    registry_package_admission: bool,
    controller_input_key: Option<Vec<u8>>,
    certificates_expire_at: Option<String>,
}

impl App {
    fn load(config: Config) -> Result<Self> {
        let pages = match env::var("FP_SHELL_DIST") {
            Ok(root) => held::Pages::load(root.as_ref()).map_err(|error| {
                eprintln!("Gateway cannot read the files of the Shell: {error}");
                UNAVAILABLE
            })?,
            Err(_) => held::Pages::default(),
        };
        let public_url = origin_url(&config.public_origin)?;
        let application_origin = if config.administration_only {
            let application = origin_url(config.application_origin.as_deref().ok_or(INVALID)?)?;
            if application.host_str() == public_url.host_str() { return Err(INVALID); }
            Some(application.origin().ascii_serialization())
        } else { None };
        let public_origin = public_url.origin().ascii_serialization();
        let registry = Peer::new(&config.registry.origin, &config.registry.ca_file, None)?;
        let identity = Peer::new(&config.identity.origin, &config.identity.ca_file, None)?;
        let authorization = Peer::new(&config.authorization.origin, &config.authorization.ca_file, None)?;
        let registry_key = Signer::load(config.registry_key)?;
        let identity_key = Signer::load(config.identity_key)?;
        // The Gateway of the administrators carries no calls of applications.
        if config.administration_only && config.service_key.is_some()
            || config.service_key.is_none() && config.services_identity_file.is_some() { return Err(INVALID); }
        let services_identity_file = config.services_identity_file;
        let service_key = config.service_key.map(Signer::load).transpose()?;
        let mut workloads = BTreeMap::new();
        for (name, config) in config.workloads {
            if !name.strip_prefix("fp.workload.").is_some_and(hex_digest)
                || !config.candidate.strip_prefix("sha256:").is_some_and(hex_digest)
                || !config.image.rsplit_once("@sha256:").is_some_and(|(_, hash)| hex_digest(hash))
            {
                return Err(INVALID);
            }
            let peer = Peer::new(&config.origin, &config.ca_file, Some(&config.client_identity_file))?;
            workloads.insert(name, Arc::new(Workload { peer, candidate: config.candidate, image: config.image }));
        }
        let dynamic = match (config.workload_ca_file, config.workload_client_identity_file) {
            (Some(ca_file), Some(client_identity_file)) => {
                if config.workload_domain.as_deref().is_some_and(|domain| domain.len() > 200
                    || !domain.split('.').all(|label| !label.is_empty() && label.len() <= 63
                        && label.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')))
                {
                    return Err(INVALID);
                }
                // Fail at startup, not at the first request, when the transport files are unusable.
                Peer::new("https://fp-00000000000000000000000000000000:8080/", &ca_file, Some(&client_identity_file))?;
                Some(DynamicWorkloads { ca_file, client_identity_file, domain: config.workload_domain,
                    peers: Mutex::new(BTreeMap::new()) })
            }
            (None, None) if config.workload_domain.is_none() => None,
            _ => return Err(INVALID),
        };
        let local_auth = config.local_auth.map(|peer| Peer::new(&peer.origin, &peer.ca_file, None)).transpose()?;
        let federated_account_linking = config.federation.as_ref().is_some_and(|value| value.account_linking);
        let federated_account_unlinking = config.federation.as_ref().is_some_and(|value| value.account_unlinking);
        let federated_account_migration = config.federation.as_ref().is_some_and(|value| value.account_migration);
        let provider_administration = config.federation.as_ref().is_some_and(|value| value.provider_administration);
        if provider_administration && !config.authentication_policy_administration { return Err(INVALID); }
        let mut federation = BTreeMap::new();
        if let Some(config) = config.federation {
            if config.providers.is_empty() || config.providers.len() > 16 { return Err(INVALID); }
            for provider in config.providers {
                if !identifier(&provider.id) || federation.contains_key(&provider.id) { return Err(INVALID); }
                federation.insert(provider.id, (Peer::new(&provider.origin, &provider.ca_file, None)?,
                    origin_url(&provider.authorization_origin)?));
            }
        }
        let audit = config.audit.map(|config| {
            Ok::<_, StatusCode>((Peer::new(&config.origin, &config.ca_file, None)?, Signer::load(config.key)?))
        }).transpose()?;
        let session_key = config.session_key.map(Signer::load).transpose()?;
        if config.local_provider_id.as_ref().is_some_and(|id| local_auth.is_none() || session_key.is_none()
            || !identifier(id) || federation.contains_key(id)) { return Err(INVALID); }
        let session_revocation_key = config.session_revocation_key.map(Signer::load).transpose()?;
        let membership_key = config.membership_key.map(Signer::load).transpose()?;
        if !config.administration_only && (config.account_administration_key.is_some() || config.registry_catalog_key.is_some()) {
            return Err(INVALID);
        }
        let account_administration_key = config.account_administration_key.map(Signer::load).transpose()?;
        let registry_catalog_key = config.registry_catalog_key.map(Signer::load).transpose()?;
        if config.registry_package_admission && registry_catalog_key.is_none() { return Err(INVALID); }
        let controller_input_key = config.controller_input_key.map(|key| {
            URL_SAFE_NO_PAD.decode(key).ok().filter(|key| key.len() == 32 && config.registry_package_admission).ok_or(INVALID)
        }).transpose()?;
        if config.registry_uninstall_target.as_deref().is_some_and(|target|
            registry_catalog_key.is_none() || !matches!(target,"compose" | "kubernetes")) { return Err(INVALID); }
        // Appointing an administrator needs fresh authentication: fp_auth password and TOTP, or, with no fp_auth, a
        // fresh sign-in at the single configured OIDC adapter (PRD 0041 step-up).
        if config.account_role_administration && (account_administration_key.is_none()
            || (local_auth.is_none() && federation.len() != 1)) {
            return Err(INVALID);
        }
        if config.authentication_policy_administration && account_administration_key.is_none() { return Err(INVALID); }
        Ok(Self { public_origin, application_origin, administration_only:config.administration_only, registry, identity, authorization, registry_key, identity_key, service_key, services_identity_file, calls: Arc::default(), local_auth, federation, audit, session_key, session_revocation_key, membership_key,
            local_provider_id:config.local_provider_id,
            account_administration_key, local_enrollment:config.local_enrollment,
            account_role_administration:config.account_role_administration,
            authentication_policy_administration:config.authentication_policy_administration,
            registry_catalog_key, registry_uninstall_target:config.registry_uninstall_target,
            registry_package_admission:config.registry_package_admission, controller_input_key,
            certificates_expire_at:config.certificates_expire_at.filter(|_| config.administration_only),
            federated_account_linking, federated_account_unlinking, federated_account_migration, provider_administration,
            workloads, dynamic, places: places::Places::new(), adapters: places::Adapters::new(), streams: Streams::new(WEBDAV), uploads: Streams::new(UPLOADS), answers: Streams::new(ANSWERS),
            exports: Streams::new(EXPORTS), held: Streams::new(held::HELD), pages, modules: held::Modules::default(),
            readiness: readiness::Checks::default(), pace: PACE })
    }
}

fn hex_digest(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn identifier(value: &str) -> bool {
    !value.is_empty() && value.len() <= 128
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}

fn canonical_path(path: &str) -> bool {
    let Some((major, suffix)) = path.strip_prefix("/api/v").and_then(|p| p.split_once('/')) else {
        return false;
    };
    path.len() <= 2048 && major.parse::<u32>().is_ok_and(|number| number > 0 && number.to_string() == major)
        && suffix.starts_with("plugins/") && path[1..].split('/').all(|part| !part.is_empty() && !matches!(part, "." | "..")
            && part.bytes().all(|b| b.is_ascii_alphanumeric() || b"-._~".contains(&b)))
}

fn unique_header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let value = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(value)
}

fn session(headers: &HeaderMap) -> Option<String> {
    let mut handles = headers.get_all(header::COOKIE).iter().filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';')).filter_map(|part| part.trim().split_once('='))
        .filter(|(name, _)| *name == "__Host-fp_session").map(|(_, value)| value);
    let first = handles.next()?;
    if handles.next().is_some() || first.len() != 43 || URL_SAFE_NO_PAD.decode(first).ok()?.len() != 32 {
        return None;
    }
    Some(first.into())
}

async fn json_reply(request: reqwest::RequestBuilder) -> Result<Value> {
    bounded_json_reply(request, PROOF_REPLY_LIMIT).await
}

async fn bounded_json_reply(request: reqwest::RequestBuilder, limit: usize) -> Result<Value> {
    distinct_reply(request, limit).await.map_err(plain)
}

/// Identity's answer to a check. Its refusal for want of a place is BUSY, which a catalog check does not repeat.
/// Every caller turns BUSY into UNAVAILABLE with `plain` before anything else sees it.
async fn identity_reply(request: reqwest::RequestBuilder) -> Result<Value> {
    distinct_reply(request, PROOF_REPLY_LIMIT).await
}

const BUSY: StatusCode = StatusCode::TOO_MANY_REQUESTS;

fn plain(error: StatusCode) -> StatusCode {
    if error == BUSY { UNAVAILABLE } else { error }
}

async fn distinct_reply(request: reqwest::RequestBuilder, limit: usize) -> Result<Value> {
    let (client, request) = request.build_split();
    let request = request.map_err(|_| UNAVAILABLE)?;
    let mut call = UpstreamCall::new(request.url());
    let mut response = client.execute(request).await.map_err(|error| call.failed(
        if error.is_connect() { "could not be reached" } else { "ended the connection" }))?;
    if !response.status().is_success() {
        return Err(match response.status().as_u16() {
            401 | 403 | 404 | 409 => { call.answered = true; DENIED }
            503 if response.headers().contains_key(header::RETRY_AFTER) => { call.failed("had no free place"); BUSY }
            status => call.failed(&format!("answered {status}")),
        });
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| call.failed("ended its answer early"))? {
        if body.len() + chunk.len() > limit {
            return Err(call.failed("sent too long an answer"));
        }
        body.extend_from_slice(&chunk);
    }
    call.answered = true;
    serde_json::from_slice(&body).map_err(|_| call.failed("sent an answer that is not JSON"))
}

/// One request to another service. The Gateway's own answer is a plain 503 whichever service failed, so the log names
/// it: host, path without its query, and time, never a body, header or proof.
struct UpstreamCall {
    name: String,
    started: Instant,
    answered: bool,
}

impl UpstreamCall {
    fn new(url: &Url) -> Self {
        Self { name: format!("{}{}", url.host_str().unwrap_or_default(), url.path()), started: Instant::now(), answered: false }
    }

    fn failed(&mut self, reason: &str) -> StatusCode {
        self.answered = true;
        eprintln!("Gateway upstream {} {reason} after {} ms", self.name, self.started.elapsed().as_millis());
        UNAVAILABLE
    }
}

impl Drop for UpstreamCall {
    /// A caller whose time is up drops the request. A shorter wait is a check that another one made unnecessary, or a
    /// client that left.
    fn drop(&mut self) {
        if !self.answered && self.started.elapsed() >= Duration::from_secs(1) { self.failed("gave no answer"); }
    }
}

/// Everything that `checks` asks other services, within CHECK_TIMEOUT for all of it. Each call can be quick enough and
/// all together too slow, and then no call has a line in the log.
async fn within_limit<T>(checks: impl Future<Output = Result<T>>) -> Result<T> {
    timeout(CHECK_TIMEOUT, checks).await.unwrap_or_else(|_| {
        eprintln!("Gateway gave up a request: its checks together took longer than {} ms", CHECK_TIMEOUT.as_millis());
        Err(UNAVAILABLE)
    })
}

struct Access {
    app: Arc<App>,
    org: String,
    method: Method,
    path: String,
    handle: String,
    /// Set when the request addressed a capability instead of its provider.
    capability: Option<capability::Capability>,
}

impl Access {
    /// The live binding of the path. For a capability it must still be the provider's offered route.
    async fn route(&self) -> Result<Value> {
        let Some(capability) = &self.capability else { return self.resolve().await };
        let bound = capability.resolve(&self.app, &self.org).await?;
        let binding = self.resolve().await?;
        if bound.serves(&binding) { Ok(binding) } else { Err(DENIED) }
    }

    async fn resolve(&self) -> Result<Value> {
        let hash: String = digest(&SHA256, self.path.as_bytes()).as_ref().iter()
            .map(|byte| format!("{byte:02x}")).collect();
        let proof = self.app.registry_key.proof("fp.registry", "registry:resolve-route",
            json!({"org":self.org,"request":self.method.as_str(),"fence":hash}))?;
        let registry = &self.app.registry;
        json_reply(registry.client.post(registry.url("/internal/v1/registry/routes/resolve", None))
            .bearer_auth(proof).json(&json!({"organization":self.org,
                "method":self.method.as_str(),"path":self.path}))).await
    }

    fn peer(&self, binding: &Value) -> Result<(Arc<Workload>, String)> {
        let destination = &binding["destination"];
        let identity = destination["workloadIdentity"].as_str()
            .filter(|name| name.strip_prefix("fp.workload.").is_some_and(hex_digest)).ok_or(UNAVAILABLE)?;
        if let Some(peer) = self.app.workloads.get(identity) {
            if destination["candidate"] != peer.candidate || destination["image"] != peer.image {
                return Err(UNAVAILABLE);
            }
            return Ok((peer.clone(), identity.to_owned()));
        }
        let dynamic = self.app.dynamic.as_ref().ok_or(UNAVAILABLE)?;
        Ok((dynamic.peer(identity, destination)?, identity.to_owned()))
    }

    /// The delegated proof, and when the readiness check that it rests on began.
    async fn authorize(&self, binding: &Value) -> Result<(String, Instant)> { self.delegated(binding, true, None).await }

    /// Like `authorize`. With UNTIL, for a page's catalog, the workload's readiness is waited for only until then
    /// ([`readiness::Checks::ready_by`]), and SILENT says that it hangs. Session, permission and route are asked anew in any
    /// case, but after SILENT the caller must ask for the route once more.
    async fn authorize_by(&self, binding: &Value, until: Option<Instant>) -> Result<(String, Instant)> {
        self.delegated(binding, true, until).await
    }

    /// Without ON_BEHALF the application can answer this request and nothing more: Identity gives it no delegation for
    /// another application in exchange. UNTIL is as for `authorize_by`.
    async fn delegated(&self, binding: &Value, on_behalf: bool, until: Option<Instant>) -> Result<(String, Instant)> {
        let identity = &self.app.identity;
        let route = &binding["route"];
        let owner = route["pluginId"].as_str().ok_or(UNAVAILABLE)?;
        let id = route["routeId"].as_str().ok_or(UNAVAILABLE)?;
        let action = route["permission"].as_str().ok_or(UNAVAILABLE)?;
        let delegate = self.app.identity_key.proof("fp.identity", "identity:delegate",
            json!({"jti":Uuid::new_v4().to_string()}))?;
        let mut wanted = json!({"handle":self.handle, "organizationId":self.org,
            "action":action,"resourceOwner":owner,"resourceType":"platform.route",
            "resourceId":id,"capabilityVersion":"1.0.0"});
        if !on_behalf { wanted["onBehalf"] = json!(false); }
        let delegated = identity_reply(identity.client.post(identity.url("/internal/v1/identity/delegations", None))
            .bearer_auth(delegate).json(&wanted)).await?;
        let delegated = delegated["proof"].as_str().ok_or(UNAVAILABLE)?;
        let ready = self.check_delegation(binding,delegated,until).await?;
        Ok((delegated.to_owned(), ready))
    }

    fn route_check(&self, binding: &Value) -> Result<Value> {
        let route = &binding["route"];
        let owner = route["pluginId"].as_str().ok_or(UNAVAILABLE)?;
        let id = route["routeId"].as_str().ok_or(UNAVAILABLE)?;
        let action = route["permission"].as_str().ok_or(UNAVAILABLE)?;
        Ok(json!({"organizationId":self.org,"action":action,
                "resource":{"organizationId":self.org,"owner":owner,"type":"platform.route",
                    "id":id,"capabilityVersion":"1.0.0"}}))
    }

    /// Permission, then the workload's readiness, then the route again. Returns when the readiness check began.
    async fn check_delegation(&self,binding:&Value,delegated:&str,until:Option<Instant>) -> Result<Instant> {
        self.permitted(binding, delegated).await?;
        let ready = self.workload_ready_by(binding, until).await?;
        if self.route().await? != *binding {
            return Err(DENIED);
        }
        Ok(ready)
    }

    async fn permitted(&self, binding: &Value, delegated: &str) -> Result<()> {
        let authority = &self.app.authorization;
        let decision = json_reply(authority.client.post(authority.url("/api/v1/authorization/check", None))
            .bearer_auth(delegated).json(&self.route_check(binding)?)).await?;
        if decision["decision"] != "allow" {
            return Err(DENIED);
        }
        Ok(())
    }

    /// When the shared check began that the bound workload still answers with its own identity.
    async fn workload_ready(&self, binding: &Value) -> Result<Instant> { self.workload_ready_by(binding, None).await }

    /// Like `workload_ready`, but waited for only until UNTIL ([`readiness::Checks::ready_by`]).
    async fn workload_ready_by(&self, binding: &Value, until: Option<Instant>) -> Result<Instant> {
        let (workload, principal) = self.peer(binding)?;
        let app = self.app.clone();
        let subject = readiness::Subject::new(&principal, &workload);
        let check = move |heard| async move { proven(&app, &workload, &principal, &heard).await };
        match until {
            Some(until) => self.app.readiness.ready_by(until, subject, check).await,
            None => self.app.readiness.ready(subject, check).await,
        }
    }

    /// Whether the bound workload answers a new challenge with its own identity. This never uses a shared check.
    async fn ready(&self, binding: &Value) -> Result<()> {
        let (workload,principal) = self.peer(binding)?;
        proven(&self.app, &workload, &principal, &readiness::Heard::default()).await.map_err(plain)
    }

    async fn check(&self, binding: &Value) -> Result<(String, Confirmation)> {
        self.distinct_check(binding).await.map_err(plain)
    }

    /// Like `check`, but BUSY when Identity had no free place. For `recheck`.
    async fn distinct_check(&self, binding: &Value) -> Result<(String, Confirmation)> {
        let started = Instant::now();
        let checked = within_limit(self.authorize(binding)).await;
        match &checked {
            Ok((proof, _)) => self.app.places.note(&self.handle, account(proof)),
            Err(DENIED) => self.app.places.note(&self.handle, None),
            Err(_) => {}
        }
        let (proof, ready) = checked?;
        Ok((proof, Confirmation::new(started).resting_on(ready)))
    }
}

/// Whether WORKLOAD answers a new challenge with a proof of its own identity that Identity accepts. HEARD tells when the
/// workload itself has answered or could not be reached.
async fn proven(app: &App, workload: &Workload, principal: &str, heard: &readiness::Heard) -> Result<()> {
    let identity = &app.identity;
    let challenge = Uuid::new_v4().to_string();
    let readiness = json_reply(workload.peer.client.post(workload.peer.url("/.well-known/fp/readiness", None))
        .json(&json!({"challenge":challenge}))).await;
    heard.set();
    let readiness = readiness?;
    let proof = readiness["proof"].as_str().ok_or(UNAVAILABLE)?;
    let ready = identity_reply(identity.client.post(identity.url("/internal/v1/identity/workloads/readiness-proof", None))
        .bearer_auth(proof).json(&json!({"workload":principal,"challenge":challenge}))).await?;
    if ready["workload"] != principal || ready["challenge"] != challenge {
        return Err(UNAVAILABLE);
    }
    Ok(())
}

/// When the last successful check, or the shared readiness check it rests on, began, and when the next one is due.
#[derive(Clone, Copy)]
struct Confirmation {
    since: Instant,
    due: Instant,
}

impl Confirmation {
    fn new(since: Instant) -> Self {
        // A check slower than the interval still leaves a moment to move data before the next one.
        Self { since, due: (since + CHECK_INTERVAL).max(Instant::now() + Duration::from_millis(50)) }
    }

    /// CONFIRMATION_LIMIT counts from the older of the two; the next check is due as before.
    fn resting_on(self, ready: Instant) -> Self {
        Self { since: self.since.min(ready), ..self }
    }
}

/// How long an open transfer leaves Identity alone after it had no free place.
const BUSY_PAUSE: Duration = Duration::from_secs(1);

/// Check again. A refusal ends at once; a check without an answer is repeated until CONFIRMATION_LIMIT, and one for
/// which Identity was BUSY after a longer pause. This never returns BUSY.
async fn recheck<F: Future<Output = Result<(String, Confirmation)>>>(last: Confirmation, check: impl Fn() -> F) -> Result<Confirmation> {
    let limit = last.since + CONFIRMATION_LIMIT;
    loop {
        let pause = match timeout_at(limit, check()).await.map_err(|_| UNAVAILABLE)? {
            Ok((_, next)) => return Ok(next),
            Err(BUSY) => BUSY_PAUSE,
            Err(UNAVAILABLE) => Duration::from_millis(100),
            Err(refused) => return Err(refused),
        };
        tokio::time::sleep_until((Instant::now() + pause).min(limit)).await;
        if Instant::now() >= limit { return Err(UNAVAILABLE); }
    }
}

/// Open WebDAV requests, uploads that are large or slow, and answers of applications have their own slots, so slow
/// clients leave those of the Shells and other requests free. One device, one account with several devices, and one
/// organization with several accounts can each take only a part.
struct Streams {
    limits: Limits,
    all: Arc<Semaphore>,
    shares: Mutex<BTreeMap<Share, Weak<Semaphore>>>,
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
enum Share {
    Device(Uuid),
    Account(Uuid),
    Organization(String),
}

#[derive(Clone, Copy)]
struct Limits {
    all: usize,
    organization: usize,
    account: usize,
    device: usize,
}

const WEBDAV: Limits = Limits { all: 64, organization: 48, account: 32, device: 16 };
/// Each of them can hold REQUEST_LIMIT of memory for minutes. The memory limit of the container allows for that. Files
/// sends two parts at a time from one page.
const UPLOADS: Limits = Limits { all: 24, organization: 16, account: 6, device: 0 };

/// Answers of applications that are open or awaited. A slow download holds one as long as the client takes data.
/// A connected device has half of its account's, so that the member's pages still work.
const ANSWERS: Limits = Limits { all: 128, organization: 96, account: 32, device: 16 };

/// Audit exports. The Gateway holds each of them whole, up to AUDIT_EXPORT_LIMIT, until the browser has taken it. An
/// administrator has one at a time.
const EXPORTS: Limits = Limits { all: 4, organization: 4, account: 1, device: 0 };

impl Limits {
    fn of(&self, share: &Share) -> usize {
        match share {
            Share::Device(_) => self.device,
            Share::Account(_) => self.account,
            Share::Organization(_) => self.organization,
        }
    }
}

impl Streams {
    fn new(limits: Limits) -> Self {
        Self { limits, all: Arc::new(Semaphore::new(limits.all)), shares: Mutex::new(BTreeMap::new()) }
    }

    /// What a request needs a slot of. DEVICE is a connected device or a member's session, where those have a limit.
    fn shares(&self, device: Option<Uuid>, account: Uuid, organization: &str) -> Result<Vec<Arc<Semaphore>>> {
        let mut shares = self.shares.lock().map_err(|_| UNAVAILABLE)?;
        shares.retain(|_, slots| slots.strong_count() > 0);
        let wanted = device.map(Share::Device).into_iter().chain([Share::Account(account), Share::Organization(organization.to_owned())]);
        Ok(wanted.map(|share| {
            shares.get(&share).and_then(Weak::upgrade).unwrap_or_else(|| {
                let slots = Arc::new(Semaphore::new(self.limits.of(&share)));
                shares.insert(share, Arc::downgrade(&slots));
                slots
            })
        }).chain([self.all.clone()]).collect())
    }

    fn open(&self, device: Option<Uuid>, account: Uuid, organization: &str) -> Result<Vec<OwnedSemaphorePermit>> {
        self.shares(device, account, organization)?.into_iter()
            .map(|slots| slots.try_acquire_owned().map_err(|_| { places::refused(); UNAVAILABLE })).collect()
    }

    /// For requests that are over soon, such as many small ones of one page.
    async fn wait(&self, device: Option<Uuid>, account: Uuid, organization: &str) -> Result<Vec<OwnedSemaphorePermit>> {
        let shares = self.shares(device, account, organization)?;
        timeout(Duration::from_secs(1), async {
            let mut permits = Vec::with_capacity(shares.len());
            for slots in shares { permits.push(slots.acquire_owned().await.map_err(|_| UNAVAILABLE)?); }
            Ok(permits)
        }).await.map_err(|_| { places::refused(); UNAVAILABLE })?
    }
}

/// What an open transfer still depends on. Every kind is checked again every CHECK_INTERVAL until it ends.
enum Authority {
    Session(Access),
    /// A connected device's credential and the route it was admitted to.
    Device(carddav::Admission),
    Audit(browser::AuditReader),
    /// An answer that was complete when it was authorized. Every client gets the same bytes if it is SHARED.
    Held { until: Instant, shared: bool },
    #[cfg(test)]
    Fixture(Arc<std::sync::atomic::AtomicBool>),
    /// Reads the authority at once and answers after the current delay in milliseconds.
    #[cfg(test)]
    Slow(Arc<std::sync::atomic::AtomicBool>, Arc<std::sync::atomic::AtomicU64>),
}

impl Authority {
    /// May be BUSY, so it is for `recheck` only.
    async fn check(&self, binding: &Value) -> Result<(String, Confirmation)> {
        match self {
            Self::Session(access) => access.distinct_check(binding).await,
            Self::Device(admission) => admission.distinct_check(binding).await,
            Self::Audit(reader) => reader.check().await,
            Self::Held { until, .. } => {
                let now = Instant::now();
                if now < *until { Ok((String::new(), Confirmation::new(now))) } else { Err(StatusCode::REQUEST_TIMEOUT) }
            }
            #[cfg(test)]
            Self::Fixture(valid) => if valid.load(std::sync::atomic::Ordering::Acquire) {
                Ok((String::new(), Confirmation::new(Instant::now())))
            } else {
                Err(DENIED)
            },
            #[cfg(test)]
            Self::Slow(valid, delay) => {
                use std::sync::atomic::Ordering::AcqRel;
                let started = Instant::now();
                let answer = valid.load(std::sync::atomic::Ordering::Acquire);
                tokio::time::sleep(Duration::from_millis(delay.fetch_or(0, AcqRel))).await;
                if answer { Ok((String::new(), Confirmation::new(started))) } else { Err(DENIED) }
            }
        }
    }
}

/// The account of a delegated proof that Identity has just issued over its authenticated connection.
fn account(proof: &str) -> Option<Uuid> {
    let claims: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(proof.split('.').nth(1)?).ok()?).ok()?;
    Uuid::parse_str(claims["sub"].as_str()?).ok()
}

struct Transfer {
    authority: Authority,
    binding: Value,
    upstream: reqwest::Response,
    confirmed: Confirmation,
    buffered: Bytes,
    /// Of the client's connection, when it carries nothing but this response.
    refusal: Option<connection::Refusal>,
    slots: Vec<OwnedSemaphorePermit>,
}

/// The refusal that a transfer may reset. An HTTP/2 connection carries other responses too.
fn refusal(parts: &axum::http::request::Parts) -> Option<connection::Refusal> {
    (parts.version < axum::http::Version::HTTP_2).then(|| parts.extensions.get().cloned()).flatten()
}

/// How long an authorized client may leave one chunk waiting, or send nothing of an upload, before its transfer, and
/// the slots it holds, end.
const IDLE_LIMIT: Duration = Duration::from_secs(30);

/// How long an application may send nothing in the middle of an answer. Files gives its object storage 30 seconds for a
/// request and 20 for repeating it, and no application waits longer for a service while it sends.
const SILENCE_LIMIT: Duration = Duration::from_secs(120);

/// Until when a transfer's authority was last confirmed. `None`: it ended.
type Confirmed = watch::Sender<Option<Instant>>;

impl Transfer {
    /// Drops what the client has not received. A client that has the whole answer may already use the connection for
    /// its next request.
    fn reset(&self, confirmed: &Confirmed) {
        if let Some(refusal) = self.refusal.as_ref().filter(|_| !confirmed.is_closed()) { refusal.reset(); }
    }

    async fn renew(&mut self, confirmed: &Confirmed) -> Result<()> {
        self.confirmed = match recheck(self.confirmed, || self.authority.check(&self.binding)).await {
            Ok(next) => next,
            Err(ended) => {
                self.reset(confirmed);
                return Err(ended);
            }
        };
        confirmed.send_replace(Some(self.confirmed.due));
        Ok(())
    }

    async fn chunk(&mut self, confirmed: &Confirmed) -> Result<Option<Bytes>> {
        let silence = Instant::now() + SILENCE_LIMIT;
        loop {
            if self.buffered.is_empty() && Instant::now() >= silence {
                self.reset(confirmed);
                return Err(StatusCode::GATEWAY_TIMEOUT);
            }
            if Instant::now() >= self.confirmed.due {
                self.renew(confirmed).await?;
            }
            if !self.buffered.is_empty() {
                let max = self.buffered.len().min(16 * 1024);
                let piece = self.buffered.split_to(max);
                if matches!(self.authority, Authority::Held { shared: true, .. }) { return Ok(Some(piece)); }
                // A copy, because a piece that waits for the client would keep all of BUFFERED, also after the slots are free.
                return Ok(Some(Bytes::copy_from_slice(&piece)));
            }
            match timeout_at(self.confirmed.due.min(silence), self.upstream.chunk()).await {
                Ok(Ok(Some(chunk))) => self.buffered = chunk,
                Ok(Ok(None)) => return Ok(None),
                Ok(Err(_)) => return Err(UNAVAILABLE),
                Err(_) => {}
            }
        }
    }

    /// Wait for the client while the authority is still checked. A slow client is not a withdrawn one.
    async fn wait<T>(&mut self, confirmed: &Confirmed, client: impl Future<Output = T>) -> Result<T> {
        let idle = Instant::now() + IDLE_LIMIT;
        tokio::pin!(client);
        loop {
            tokio::select! {
                biased;
                _ = tokio::time::sleep_until(self.confirmed.due) => self.renew(confirmed).await?,
                done = &mut client => return Ok(done),
                _ = tokio::time::sleep_until(idle) => {
                    // Nobody checks the authority after this, so the client must not go on reading.
                    self.reset(confirmed);
                    return Err(StatusCode::REQUEST_TIMEOUT);
                }
            }
        }
    }

    /// Every chunk to the client, then the authority's checks until the client has taken the last one.
    /// Closes the body cleanly, by dropping SENDER, only once the provider's reply is complete.
    async fn run(&mut self, sender: &mut Option<mpsc::Sender<Bytes>>, confirmed: &Confirmed) -> Result<()> {
        while let Some(client) = sender.as_ref() {
            let chunk = tokio::select! {
                biased;
                _ = client.closed() => return Ok(()),
                chunk = self.chunk(confirmed) => chunk?,
            };
            let Some(bytes) = chunk else { break };
            match self.wait(confirmed, client.reserve()).await? {
                Ok(permit) => permit.send(bytes),
                Err(_) => return Ok(()),
            }
        }
        *sender = None;
        self.wait(confirmed, confirmed.closed()).await
    }
}

/// A part of an answer on its way through the connection, which may queue it. WAITING ends when the last one is gone.
struct Piece {
    data: Bytes,
    _waiting: Option<mpsc::Sender<()>>,
}

impl AsRef<[u8]> for Piece {
    fn as_ref(&self) -> &[u8] { &self.data }
}

fn stream_body(mut transfer: Transfer) -> Body {
    let (sender, receiver) = mpsc::channel(1);
    let (waiting, mut sent) = mpsc::channel(1);
    // Only the parts count, so a client that stopped asking for them does not keep the slots after a refusal.
    let queue = waiting.downgrade();
    let (confirmed, authority) = watch::channel(Some(transfer.confirmed.due));
    tokio::spawn(async move {
        // On an error the upstream is dropped even when the client has stopped polling the body.
        // The end is marked before the body closes, so the client never takes a refused transfer for a complete one.
        let mut sender = Some(sender);
        if transfer.run(&mut sender, &confirmed).await.is_err() {
            confirmed.send_replace(None);
        }
        // The answer has ended for the server, but its last parts can wait in the queue of the connection.
        let slots = std::mem::take(&mut transfer.slots);
        drop((sender, transfer, waiting));
        let _ = timeout(IDLE_LIMIT, sent.recv()).await;
        drop(slots);
    });
    Body::from_stream(stream::unfold(Some((receiver, authority, queue)), |state| async move {
        let (mut receiver, mut authority, queue) = state?;
        let chunk = receiver.recv().await;
        loop {
            let until = *authority.borrow_and_update();
            match until {
                None => break,
                Some(until) if chunk.is_none() || Instant::now() < until => {
                    return chunk.map(|data| (Ok(Bytes::from_owner(Piece { data, _waiting: queue.upgrade() })),
                        Some((receiver, authority, queue))));
                }
                // The chunk is ready but its check is due: hold it until the authority is confirmed again.
                Some(_) => if authority.changed().await.is_err() { break },
            }
        }
        Some((Err(io::Error::other("gateway authorization ended")), None))
    }))
}

fn matches_request_origin(parts: &axum::http::request::Parts, public_origin: &str) -> bool {
    match (parts.uri.scheme_str(), parts.uri.authority()) {
        (None, None) => true,
        (Some("https"), Some(authority)) if parts.version == axum::http::Version::HTTP_2 => {
            // HTTP/2 sends the scheme and authority in pseudo-headers for ordinary requests.
            // Only the configured ingress may be used, and routing still uses the canonical path.
            origin_url(&format!("https://{authority}"))
                .is_ok_and(|url| url.origin().ascii_serialization() == public_origin)
        }
        _ => false,
    }
}

#[derive(Debug)]
struct ForwardFailure {
    status: StatusCode,
    dispatched: bool,
}

impl From<StatusCode> for ForwardFailure {
    fn from(status: StatusCode) -> Self {
        Self { status, dispatched: false }
    }
}

fn mutation(method: &Method) -> bool {
    matches!(*method, Method::POST | Method::PUT | Method::PATCH | Method::DELETE)
}

impl ForwardFailure {
    fn after_dispatch(status: StatusCode) -> Self {
        Self { status, dispatched: true }
    }

    fn response(self, mutation: bool) -> Response {
        let headers = [(header::CACHE_CONTROL, "no-store")];
        if !mutation {
            return (self.status, headers).into_response();
        }
        let code = if self.dispatched {
            "OPERATION_OUTCOME_UNKNOWN"
        } else if matches!(self.status, StatusCode::FORBIDDEN | StatusCode::UNAUTHORIZED) {
            "OPERATION_DENIED"
        } else {
            "OPERATION_NOT_DISPATCHED"
        };
        (self.status, headers, axum::Json(json!({"code":code}))).into_response()
    }
}

async fn forward(app: Arc<App>, request: Request) -> std::result::Result<Response, ForwardFailure> {
    let (parts, body) = request.into_parts();
    let path = parts.uri.path().to_owned();
    let addressed = capability::Capability::parse(&path);
    if !(addressed.is_some() || canonical_path(&path)) || !matches_request_origin(&parts, &app.public_origin)
        || !matches!(parts.method, Method::GET | Method::HEAD | Method::POST | Method::PUT | Method::PATCH | Method::DELETE | Method::OPTIONS)
        || parts.headers.contains_key(header::UPGRADE)
    {
        return Err(INVALID.into());
    }
    if !matches!(parts.method, Method::GET | Method::HEAD | Method::OPTIONS)
        && unique_header(&parts.headers, "origin") != Some(app.public_origin.as_str())
    {
        return Err(DENIED.into());
    }
    let org = unique_header(&parts.headers, "x-fp-organization").filter(|v| identifier(v)).ok_or(INVALID)?;
    let handle = session(&parts.headers).ok_or(StatusCode::UNAUTHORIZED)?;
    let mut slots = app.places.open(&handle).await?;
    let (path, capability) = match addressed {
        Some((capability, suffix)) => {
            let bound = within_limit(capability.resolve(&app, org)).await?;
            let path = format!("{}{suffix}", bound.path);
            if !canonical_path(&path) { return Err(INVALID.into()); }
            (path, Some(capability))
        }
        None => (path, None),
    };
    let refusal = refusal(&parts);
    let access = Access { app, org: org.into(), method: parts.method, path, handle, capability };
    let binding = within_limit(access.route()).await?;
    let mut upload = Upload::new(body, access.app.pace, REQUEST_LIMIT);
    let small = upload.small().await?;
    if !small {
        // Until now anybody can have sent this. Only a member with access may go on, in slots of their own. This proof
        // is not used for the request.
        let (proof, _) = access.check(&binding).await?;
        slots = access.app.uploads.open(None, account(&proof).ok_or(UNAVAILABLE)?, org)?;
        access.app.places.recognize(&access.handle, parts.extensions.get());
        upload.rest().await?;
    }
    // The access that counts is that after the last byte.
    let (mut proof, mut confirmed) = access.check(&binding).await?;
    // The answer's slot is taken before the application gets the request, so no answer is lost for want of one.
    let waiting = Instant::now();
    let answer = access.app.answers.wait(None, account(&proof).ok_or(UNAVAILABLE)?, org).await?;
    // The application needs most of the proof's few seconds, so a request that had to wait gets a new one.
    if waiting.elapsed() > Duration::from_millis(100) { (proof, confirmed) = access.check(&binding).await?; }
    if small { slots.clear(); }
    slots.extend(answer);
    let (workload, _) = access.peer(&binding)?;
    let peer = &workload.peer;
    let mut upstream = peer.client.request(access.method.clone(), peer.url(&access.path, parts.uri.query()))
        .bearer_auth(proof).body(upload.into_data());
    for name in [header::ACCEPT, header::CONTENT_TYPE, header::RANGE, header::IF_NONE_MATCH, header::IF_MATCH,
        header::HeaderName::from_static("idempotency-key")] {
        let mut values = parts.headers.get_all(&name).iter();
        if let Some(value) = values.next() {
            if values.next().is_some() { return Err(INVALID.into()); }
            upstream = upstream.header(name, value);
        }
    }
    let mut in_flight = Box::pin(upstream.send());
    let late = Instant::now() + access.app.pace.answer;
    let upstream = loop {
        tokio::select! {
            biased;
            _ = tokio::time::sleep_until(late) => return Err(ForwardFailure::after_dispatch(StatusCode::GATEWAY_TIMEOUT)),
            _ = tokio::time::sleep_until(confirmed.due) => {
                confirmed = recheck(confirmed, || access.distinct_check(&binding)).await.map_err(ForwardFailure::after_dispatch)?;
            }
            result = &mut in_flight => break result.map_err(|_| ForwardFailure::after_dispatch(StatusCode::BAD_GATEWAY))?,
        }
    };
    if upstream.status().is_redirection() && upstream.status() != StatusCode::NOT_MODIFIED {
        return Err(ForwardFailure::after_dispatch(StatusCode::BAD_GATEWAY));
    }
    let (_, confirmed) = access.check(&binding).await.map_err(ForwardFailure::after_dispatch)?;
    let mut response = Response::builder().status(upstream.status())
        .header(header::CACHE_CONTROL, "no-store")
        .header("x-content-type-options", "nosniff")
        .header("content-security-policy", "default-src 'none'; sandbox");
    for name in [header::CONTENT_TYPE, header::CONTENT_RANGE, header::ETAG] {
        if let Some(value) = upstream.headers().get(&name) {
            response = response.header(name, value);
        }
    }
    let body = stream_body(Transfer { authority: Authority::Session(access), binding, upstream,
        confirmed, buffered: Bytes::new(), refusal, slots });
    response.body(body).map_err(|_| ForwardFailure::after_dispatch(UNAVAILABLE))
}

async fn proxy(State(app): State<Arc<App>>, request: Request) -> Response {
    if app.administration_only { return StatusCode::NOT_FOUND.into_response(); }
    let mutation = mutation(request.method());
    match forward(app, request).await {
        Ok(response) => response,
        Err(failure) => failure.response(mutation),
    }
}

// The suite can name a single ingress interface by its Compose network alias.
// Never fall back to a wildcard listener on a missing or ambiguous interface.
fn listener(address: impl ToSocketAddrs) -> std::result::Result<SocketAddr, &'static str> {
    let mut resolved = address.to_socket_addrs().map_err(|_| "could not be resolved as a host and port")?;
    let first = resolved.next().ok_or("resolved to no addresses")?;
    if resolved.any(|next| next != first) {
        return Err("resolved to multiple addresses. Select a single ingress address and port");
    }
    Ok(first)
}

fn router(app: Arc<App>) -> Router {
    Router::new()
        .route("/", axum::routing::get(browser::shell))
        .route("/apps/{organization}/{plugin}", axum::routing::get(browser::workspace))
        .route("/apps/{organization}/{plugin}/{*tail}", axum::routing::get(browser::workspace))
        .route("/assets/{asset}", axum::routing::get(browser::shell))
        .route("/api/v1/ui/{organization}/{plugin}/{digest}", axum::routing::get(browser::module_asset))
        .route("/api/v1/registry/contributions", axum::routing::get(browser::applications))
        .route("/api/v1/registry/settings/{plugin}", axum::routing::get(browser::application_settings))
        .route("/api/v1/account/settings-access", axum::routing::get(browser::settings::history))
        .route("/api/v1/admin/application-diagnosis/{member}", axum::routing::get(browser::settings::diagnostic_apps))
        .route("/api/v1/admin/application-diagnosis/{member}/{plugin}", axum::routing::get(browser::settings::diagnose))
        .route("/api/v1/admin/application-diagnosis/{member}/{plugin}/{setting}", axum::routing::post(browser::settings::test))
        .route("/api/v1/admin/application-settings/{level}", axum::routing::get(browser::settings::list))
        .route("/api/v1/admin/application-settings/{level}/{plugin}",
            axum::routing::get(browser::settings::manage).put(browser::settings::manage))
        .route("/api/v1/services/providers", axum::routing::get(browser::connections::providers))
        .route("/api/v1/services/grants", axum::routing::get(browser::connections::list).post(browser::connections::create))
        .route("/api/v1/services/grants/{grant}", axum::routing::delete(browser::connections::withdraw))
        .route("/api/v1/admin/connections", axum::routing::get(browser::connections::admin_list))
        .route("/api/v1/admin/connections/{grant}", axum::routing::delete(browser::connections::admin_withdraw))
        .route("/api/v1/admin/connections/{grant}/confirm", axum::routing::post(browser::connections::confirm))
        .route("/api/v1/session/organizations", axum::routing::get(browser::organizations))
        .route("/api/v1/session", axum::routing::get(browser::current))
        .route("/api/v1/session/appearance", axum::routing::get(browser::appearance).put(browser::appearance))
        .route("/api/v1/session/personal-appearance", axum::routing::get(browser::appearance).put(browser::appearance))
        .route("/api/v1/admin/organization-members/addition", axum::routing::get(browser::admin_policy).post(browser::admin_policy))
        .route("/api/v1/admin/organization-members", axum::routing::get(browser::admin_policy).delete(browser::admin_policy))
        .route("/api/v1/session/organization-appearance", axum::routing::get(browser::organization_appearance))
        .route("/api/v1/admin/server-appearance", axum::routing::get(browser::admin_policy).put(browser::admin_policy))
        .route("/api/v1/admin/organization-appearance", axum::routing::get(browser::admin_policy).put(browser::admin_policy))
        .route("/api/v1/admin/organization-profile", axum::routing::get(browser::admin_policy).put(browser::admin_policy))
        .route("/api/v1/admin/groups", axum::routing::get(browser::admin_policy).post(browser::admin_policy).put(browser::admin_policy).delete(browser::admin_policy))
        .route("/api/v1/admin/group-permissions", axum::routing::get(browser::admin_policy))
        .route("/api/v1/admin/group-permissions/catalog", axum::routing::get(browser::admin_policy))
        .route("/api/v1/admin/application-access/permissions", axum::routing::get(browser::admin_policy))
        .route("/api/v1/admin/application-access", axum::routing::get(browser::admin_policy).put(browser::admin_policy))
        .route("/api/v1/admin/server-authentication-policy", axum::routing::get(browser::admin_policy).put(browser::admin_policy))
        .route("/api/v1/admin/authentication-policy", axum::routing::get(browser::admin_policy).put(browser::admin_policy))
        .route("/api/v1/admin/authentication-providers", axum::routing::get(browser::admin_policy))
        .route("/api/v1/admin/authentication-providers/{provider}", axum::routing::put(browser::admin_policy))
        .route("/api/v1/admin/authentication-providers/{provider}/activate", axum::routing::put(browser::admin_policy))
        .route("/api/v1/admin/authentication-providers/{provider}/test-sign-in", axum::routing::post(browser::admin_policy))
        .route("/api/v1/admin/authentication-providers/{provider}/test-discovery", axum::routing::post(browser::admin_policy))
        .route("/api/v1/admin/plugins", axum::routing::get(browser::admin_policy).put(browser::admin_policy))
        .route("/api/v1/admin/plugins/uninstall", axum::routing::get(browser::admin_policy).put(browser::admin_policy))
        .route("/api/v1/admin/plugins/purge", axum::routing::get(browser::admin_policy).put(browser::admin_policy))
        .route("/api/v1/admin/plugins/admission", axum::routing::post(browser::admin_policy))
        .route("/api/v1/admin/sources", axum::routing::get(browser::admin_policy).put(browser::admin_policy).delete(browser::admin_policy))
        .route(browser::CAPABILITY_PROVIDERS, axum::routing::get(browser::admin_policy).put(browser::admin_policy))
        .route("/api/v1/admin/publishers", axum::routing::get(browser::admin_policy).put(browser::admin_policy))
        .route("/api/v1/admin/plugins/available", axum::routing::get(browser::admin_policy).put(browser::admin_policy))
        .route("/api/v1/admin/plugins/available/upgrade", axum::routing::put(browser::admin_policy))
        .route("/api/v1/admin/application-actions", axum::routing::get(browser::admin_policy).put(browser::admin_policy))
        .route("/api/v1/admin/plugins/install", axum::routing::get(browser::admin_policy).put(browser::admin_policy))
        .route("/api/v1/admin/plugins/upgrade", axum::routing::get(browser::admin_policy).put(browser::admin_policy))
        .route("/api/v1/admin/plugins/rollback", axum::routing::get(browser::admin_policy).put(browser::admin_policy))
        .route("/api/v1/admin/plugins/enable", axum::routing::get(browser::admin_policy).put(browser::admin_policy))
        .route("/api/v1/admin/accounts/lookup", axum::routing::post(browser::admin_account))
        .route("/api/v1/admin/accounts", axum::routing::post(browser::admin_account))
        .route("/api/v1/admin/accounts/invitations", axum::routing::post(browser::admin_account))
        .route("/api/v1/admin/accounts/administrators", axum::routing::post(browser::local_auth))
        .route("/api/v1/admin/accounts/administrators/step-up", axum::routing::post(browser::begin_administrator_step_up))
        .route("/api/v1/admin/accounts/authenticator-reset", axum::routing::post(browser::local_auth))
        .route("/api/v1/admin/accounts/status", axum::routing::put(browser::admin_account))
        .route("/api/v1/admin/audit/access", axum::routing::get(browser::audit_access))
        .route("/api/v1/admin/audit", axum::routing::get(browser::read_audit))
        .route("/api/v1/admin/audit/export", axum::routing::get(browser::export_audit))
        .route("/.well-known/carddav", axum::routing::any(carddav::discover))
        .route("/dav/carddav/", axum::routing::any(carddav::forward))
        .route("/dav/carddav", axum::routing::any(carddav::discover))
        .route("/dav/carddav/{*tail}", axum::routing::any(carddav::forward))
        .route("/.well-known/caldav", axum::routing::any(carddav::discover))
        .route("/dav/caldav/", axum::routing::any(carddav::forward))
        .route("/dav/caldav", axum::routing::any(carddav::discover))
        .route("/dav/caldav/{*tail}", axum::routing::any(carddav::forward))
        .route("/dav/webdav/", axum::routing::any(carddav::forward))
        .route("/dav/webdav", axum::routing::any(carddav::discover))
        .route("/dav/webdav/{*tail}", axum::routing::any(carddav::forward))
        .route("/api/v1/auth/local/devices", axum::routing::post(carddav::issue))
        .route("/api/v1/devices", axum::routing::post(carddav::manage))
        .route("/api/v1/auth/methods", axum::routing::get(browser::authentication_methods))
        .route("/api/v1/auth/oidc/begin", axum::routing::post(browser::begin_federation))
        .route("/api/v1/auth/oidc/link", axum::routing::post(browser::begin_federation))
        .route("/api/v1/auth/oidc/unlink", axum::routing::post(browser::begin_federation))
        .route("/api/v1/auth/oidc/migrate", axum::routing::post(browser::begin_federation))
        .route("/api/v1/auth/oidc/invitation", axum::routing::post(browser::begin_federated_invitation))
        .route("/api/v1/auth/oidc/callback", axum::routing::get(browser::complete_federation))
        .route("/api/v1/auth/local/login", axum::routing::post(browser::local_auth))
        .route("/api/v1/auth/local/logout", axum::routing::post(browser::logout))
        .route("/api/v1/auth/local/recover", axum::routing::post(browser::local_auth))
        .route("/api/v1/auth/local/recovery-codes/rotate", axum::routing::post(browser::local_auth))
        .route("/api/v1/auth/local/authenticator/replace", axum::routing::post(browser::local_auth))
        .route("/api/v1/auth/local/authenticator/replace/confirm", axum::routing::post(browser::local_auth))
        .route("/api/v1/auth/local/authenticator/replace/cancel", axum::routing::post(browser::local_auth))
        .route("/api/v1/auth/local/passkeys/remove-all", axum::routing::post(browser::local_auth))
        .route("/api/v1/auth/local/passkeys/list", axum::routing::post(browser::local_auth))
        .route("/api/v1/auth/local/passkeys/remove", axum::routing::post(browser::local_auth))
        .route("/api/v1/auth/local/password/change", axum::routing::post(browser::local_auth))
        .route("/api/v1/auth/local/enrollment/setup", axum::routing::post(browser::local_auth))
        .route("/api/v1/auth/local/enrollment/finish", axum::routing::post(browser::local_auth))
        .route("/api/v1/auth/local/passkeys/begin", axum::routing::post(browser::local_auth))
        .route("/api/v1/auth/local/passkeys/finish", axum::routing::post(browser::local_auth))
        .route("/api/v1/auth/local/passkeys/enroll", axum::routing::post(browser::local_auth))
        .route("/api/v1/auth/local/passkeys/enroll/finish", axum::routing::post(browser::local_auth))
        .route_layer(axum::middleware::from_fn_with_state(app.clone(), held::bounded))
        // Only the private listener carries calls between applications.
        .route("/internal/v1/services/{*tail}", axum::routing::any(|| async { StatusCode::NOT_FOUND }))
        .fallback(proxy)
        // Nothing outside of this layer may answer a request itself: it counts the request as begun, and a request that
        // is not counted looks like a head that never ends.
        .layer(axum::middleware::from_fn(connection::bounded))
        .layer(axum::middleware::from_fn_with_state(app.clone(), places::recognize)).with_state(app)
}

async fn serve() -> Result<()> {
    rustls::crypto::ring::default_provider().install_default().map_err(|_| UNAVAILABLE)?;
    let file = env::var("FP_GATEWAY_CONFIG_FILE").map_err(|_| INVALID)?;
    let bytes = fs::read(file).map_err(|_| UNAVAILABLE)?;
    let app = Arc::new(App::load(serde_json::from_slice(&bytes).map_err(|_| INVALID)?)?);
    let addr = listener(env::var("FP_GATEWAY_LISTEN").unwrap_or_else(|_| "0.0.0.0:8443".into()))
        .map_err(|reason| {
            eprintln!("FP_GATEWAY_LISTEN {reason}");
            INVALID
        })?;
    let tls = RustlsConfig::from_pem_file("/run/fp/tls.crt", "/run/fp/tls.key").await.map_err(|_| INVALID)?;
    if app.service_key.is_some() {
        let private = listener(env::var("FP_GATEWAY_SERVICES_LISTEN").unwrap_or_else(|_| "0.0.0.0:8445".into())).map_err(|reason| {
            eprintln!("FP_GATEWAY_SERVICES_LISTEN {reason}");
            INVALID
        })?;
        // Applications know this listener by a name of its own, so an installation gives it its own certificate.
        let tls = match &app.services_identity_file {
            Some(file) => RustlsConfig::from_pem_file(file, file).await.map_err(|_| {
                eprintln!("servicesIdentityFile holds no usable certificate and key");
                INVALID
            })?,
            None => tls.clone(),
        };
        let mut server = axum_server::bind(private).acceptor(RustlsAcceptor::new(tls).acceptor(connection::Connections::workloads()));
        connection::limit(server.http_builder(), connection::KEPT_TIME);
        server.http_builder().http1().max_buf_size(16 * 1024);
        let calls = Router::new().fallback(services::handle).layer(axum::middleware::from_fn(connection::bounded)).with_state(app.clone());
        tokio::spawn(async move {
            // Without this listener no application reaches another one, and nothing else would show it.
            let _ = server.serve(calls.into_make_service()).await;
            eprintln!("Gateway lost its listener for calls between applications");
            std::process::exit(1);
        });
    }
    let mut server = axum_server::bind(addr).acceptor(RustlsAcceptor::new(tls).acceptor(connection::Connections::default()));
    connection::limit(server.http_builder(), connection::KEPT_TIME);
    server.serve(router(app).into_make_service()).await.map_err(|_| UNAVAILABLE)
}

#[tokio::main]
async fn main() -> ExitCode {
    connection::raise_open_files();
    match serve().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(status) => {
            eprintln!("Gateway startup failed ({})", status.as_u16());
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod dynamic_tests {
    use super::{DynamicWorkloads, listener, workload_host};
    use serde_json::json;
    use std::{collections::BTreeMap, sync::Mutex};

    const CANDIDATE: &str = "sha256:2d1c3a92d1f9b66221343557138347611dc9ab51e9c94c0f2f7fb42e0f9aad91";
    const IMAGE: &str = "registry.example/plugin@sha256:81db34b9582d1915398680a246fbe6c9f9c6dcb6ddc362cefe43f9f1ccafb5e2";

    #[test]
    fn listener_preserves_explicit_addresses_and_requires_a_port() {
        for address in ["0.0.0.0:8443", "127.0.0.1:443", "[::1]:8443"] {
            assert_eq!(listener(address).unwrap().to_string(), address);
        }
        for address in ["", "fp-admin-ingress", "127.0.0.1:65536"] {
            assert!(listener(address).is_err(), "{address}");
        }
    }

    #[test]
    fn listener_distinguishes_missing_and_ambiguous_ingress_without_falling_back() {
        let ipv4 = "192.0.2.1:8443".parse::<std::net::SocketAddr>().unwrap();
        let ipv6 = "[2001:db8::1]:8443".parse().unwrap();
        assert_eq!(listener(&[ipv4, ipv4][..]).unwrap(), ipv4);
        assert_eq!(listener(&[][..]).unwrap_err(), "resolved to no addresses");
        for pair in [[ipv4, ipv6], [ipv6, ipv4]] {
            assert!(listener(&pair[..]).unwrap_err().contains("multiple addresses"));
        }
    }

    #[test]
    fn workload_hosts_are_controller_service_names_only() {
        assert!(workload_host("fp-b0a1bd99dbc7ffcf725647386decdb00"));
        for invalid in ["fp-B0A1BD99DBC7FFCF725647386DECDB00", "fp-b0a1", "identity", "fp-b0a1bd99dbc7ffcf725647386decdb00.evil",
            "fp-b0a1bd99dbc7ffcf725647386decdb00:1", "b0a1bd99dbc7ffcf725647386decdb00"] {
            assert!(!workload_host(invalid), "{invalid}");
        }
    }

    #[test]
    fn destinations_outside_the_resolved_shape_are_refused_before_any_connection() {
        let dynamic = DynamicWorkloads { ca_file: "/nonexistent".into(), client_identity_file: "/nonexistent".into(),
            domain: None, peers: Mutex::new(BTreeMap::new()) };
        let valid = json!({"host":"fp-b0a1bd99dbc7ffcf725647386decdb00","port":8080,"candidate":CANDIDATE,"image":IMAGE});
        for (field, value) in [("host", json!("postgres")), ("host", json!("fp-b0a1bd99dbc7ffcf725647386decdb00@x")),
            ("port", json!(80)), ("port", json!(70000)), ("port", json!("8080")), ("candidate", json!("sha256:x")),
            ("image", json!("registry.example/plugin:latest"))]
        {
            let mut destination = valid.clone();
            destination[field] = value;
            assert!(dynamic.peer("fp.workload.x", &destination).is_err(), "{field}");
        }
        // The valid shape gets as far as loading the transport files, which do not exist here.
        assert!(dynamic.peer("fp.workload.x", &valid).is_err());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::StreamExt;
    use std::sync::atomic::{AtomicBool, Ordering};

    const SIZE: usize = 200 * 1024;

    fn transfer(valid: &Arc<AtomicBool>, slots: &Arc<Semaphore>) -> axum::body::BodyDataStream {
        let upstream = reqwest::Response::from(axum::http::Response::new(vec![7_u8; SIZE]));
        stream_body(Transfer { authority: Authority::Fixture(valid.clone()), binding: Value::Null, upstream,
            confirmed: Confirmation::new(Instant::now()), buffered: Bytes::new(), refusal: None,
            slots: vec![slots.clone().try_acquire_owned().unwrap()] }).into_data_stream()
    }

    #[tokio::test]
    async fn a_client_slower_than_the_check_interval_gets_the_whole_body() {
        let (valid, slots) = (Arc::new(AtomicBool::new(true)), Arc::new(Semaphore::new(1)));
        let mut body = transfer(&valid, &slots);
        let mut received = 0;
        while let Some(chunk) = body.next().await {
            received += chunk.unwrap().len();
            // Two pauses, each across a due check: with chunks waiting, and with only the last one left.
            if received == 32 * 1024 || received == SIZE - 8 * 1024 { tokio::time::sleep(CHECK_INTERVAL * 3 / 2).await; }
        }
        assert_eq!(received, SIZE);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(slots.available_permits(), 1);
    }

    #[tokio::test]
    async fn a_withdrawn_transfer_ends_with_an_error_and_frees_its_slot_while_the_client_is_stalled() {
        let (valid, slots) = (Arc::new(AtomicBool::new(true)), Arc::new(Semaphore::new(1)));
        let mut body = transfer(&valid, &slots);
        assert!(body.next().await.unwrap().is_ok());
        valid.store(false, Ordering::Release);
        assert_eq!(slots.available_permits(), 0);
        tokio::time::sleep(CHECK_INTERVAL * 3 / 2).await;
        assert_eq!(slots.available_permits(), 1);
        // The chunk that was waiting is not delivered, and the end is an error rather than a complete body.
        assert!(body.next().await.unwrap().is_err());
        assert!(body.next().await.is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn an_answer_keeps_its_slot_while_the_connection_queues_it() {
        for sent in [true, false] {
            let (valid, slots) = (Arc::new(AtomicBool::new(true)), Arc::new(Semaphore::new(1)));
            let queued: Vec<_> = transfer(&valid, &slots).map(|piece| piece.unwrap()).collect().await;
            assert_eq!(queued.iter().map(Bytes::len).sum::<usize>(), SIZE);
            tokio::time::sleep(IDLE_LIMIT / 2).await;
            assert_eq!(slots.available_permits(), 0);
            // It ends when everything is sent, or when the client takes nothing.
            if sent { drop(queued); } else { tokio::time::sleep(IDLE_LIMIT / 2).await; }
            tokio::time::sleep(Duration::from_millis(50)).await;
            assert_eq!(slots.available_permits(), 1);
        }
    }

    #[tokio::test]
    async fn a_refused_answer_keeps_its_slot_while_the_connection_queues_it() {
        let (valid, slots) = (Arc::new(AtomicBool::new(true)), Arc::new(Semaphore::new(1)));
        let mut body = transfer(&valid, &slots);
        let queued = body.next().await.unwrap().unwrap();
        valid.store(false, Ordering::Release);
        tokio::time::sleep(CHECK_INTERVAL * 3 / 2).await;
        assert_eq!(slots.available_permits(), 0);
        // The client learns of it at once.
        assert!(body.next().await.unwrap().is_err());
        drop(queued);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(slots.available_permits(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn an_application_that_falls_silent_loses_its_slot_and_a_slow_one_does_not() {
        let slots = Arc::new(Semaphore::new(1));
        for (pause, whole) in [(SILENCE_LIMIT * 3 / 4, true), (SILENCE_LIMIT * 5 / 4, false)] {
            let parts = stream::unfold(0, move |sent| async move {
                if sent == 4 { return None; }
                if sent > 0 { tokio::time::sleep(pause).await; }
                Some((Ok::<_, io::Error>(Bytes::from_static(b"part")), sent + 1))
            });
            let start = Instant::now();
            let body = stream_body(Transfer { authority: Authority::Fixture(Arc::new(AtomicBool::new(true))), binding: Value::Null,
                upstream: axum::http::Response::new(reqwest::Body::wrap_stream(parts)).into(),
                confirmed: Confirmation::new(Instant::now()), buffered: Bytes::new(), refusal: None,
                slots: vec![slots.clone().try_acquire_owned().unwrap()] });
            let received: Vec<_> = body.into_data_stream().map(|part| part.is_ok()).collect().await;
            assert_eq!((received.len(), received.iter().all(|part| *part)), if whole { (4, true) } else { (2, false) });
            assert_eq!(start.elapsed().as_secs(), if whole { pause.as_secs() * 3 } else { SILENCE_LIMIT.as_secs() });
            tokio::time::sleep(Duration::from_millis(50)).await;
            assert_eq!(slots.available_permits(), 1);
        }
    }

    #[tokio::test]
    async fn an_unanswered_check_is_repeated_until_the_limit_and_a_refusal_is_not() {
        let attempts = std::sync::atomic::AtomicUsize::new(0);
        let start = Instant::now();
        let last = Confirmation::new(start);
        let answer = |reply: fn(Instant) -> Result<()>| {
            attempts.fetch_add(1, Ordering::Relaxed);
            async move { reply(start).map(|()| (String::new(), Confirmation::new(Instant::now()))) }
        };
        assert_eq!(recheck(last, || answer(|_| Err(DENIED))).await.err(), Some(DENIED));
        assert_eq!(attempts.load(Ordering::Relaxed), 1);
        // Unavailable for longer than one check may take, then answered.
        let recovered = |start: Instant| if start.elapsed() < CHECK_TIMEOUT + CHECK_INTERVAL { Err(UNAVAILABLE) } else { Ok(()) };
        assert!(recheck(last, || answer(recovered)).await.unwrap().since > last.since);
        assert_eq!(recheck(last, || answer(|_| Err(UNAVAILABLE))).await.err(), Some(UNAVAILABLE));
        assert!((CONFIRMATION_LIMIT..Duration::from_secs(5)).contains(&start.elapsed()));
        // A check that never answers ends there too.
        let last = Confirmation::new(Instant::now() - (CONFIRMATION_LIMIT - Duration::from_millis(100)));
        assert_eq!(recheck(last, std::future::pending).await.err(), Some(UNAVAILABLE));
    }

    #[tokio::test(start_paused = true)]
    async fn a_busy_identity_is_left_alone_for_a_second_and_never_longer_than_the_limit() {
        for (error, attempts) in [(BUSY, 5), (UNAVAILABLE, 45)] {
            let (asked, start) = (std::sync::atomic::AtomicUsize::new(0), Instant::now());
            let check = || { asked.fetch_add(1, Ordering::Relaxed); async move { Err(error) } };
            assert_eq!(recheck(Confirmation::new(start), check).await.err(), Some(UNAVAILABLE));
            assert_eq!((asked.load(Ordering::Relaxed), start.elapsed().as_millis() / 10), (attempts, 450));
        }
        // It answers again before the limit.
        let start = Instant::now();
        let check = || async move { if start.elapsed() < BUSY_PAUSE { Err(BUSY) } else { Ok((String::new(), Confirmation::new(Instant::now()))) } };
        assert!(recheck(Confirmation::new(start), check).await.is_ok());
        assert_eq!(start.elapsed().as_secs(), 1);
    }

    /// Serves one endless download on real sockets, to a client that takes 16 MiB at full speed, so that every queue
    /// grows, and then 400 KiB each second. The client's own receive buffer is small: what is in there has arrived.
    /// Returns how long after the withdrawal it still received data, how much, and how the connection ended.
    async fn withdrawn_download(reset: bool) -> (Duration, usize, io::Result<usize>) {
        use std::{io::{Read, Write}, sync::atomic::AtomicU64};
        let (valid, delay) = (Arc::new(AtomicBool::new(true)), Arc::new(AtomicU64::new(0)));
        let authority = (valid.clone(), delay.clone());
        let router = Router::new().fallback(move |request: Request| {
            let (parts, _) = request.into_parts();
            let (valid, delay) = authority.clone();
            async move {
                let endless = stream::repeat_with(|| Ok::<_, io::Error>(Bytes::from(vec![7_u8; 64 * 1024])));
                let upstream = axum::http::Response::new(reqwest::Body::wrap_stream(endless)).into();
                stream_body(Transfer { authority: Authority::Slow(valid, delay), binding: Value::Null, upstream,
                    confirmed: Confirmation::new(Instant::now()), buffered: Bytes::new(),
                    refusal: if reset { refusal(&parts) } else { None }, slots: Vec::new() })
            }
        });
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(axum_server::from_tcp(listener).unwrap().acceptor(connection::Connections::default()).serve(router.into_make_service()));
        let withdraw = move || {
            // The check that is in flight at the withdrawal has read the old authority, and answers late.
            delay.store(1800, Ordering::Release);
            std::thread::sleep(CHECK_INTERVAL + Duration::from_millis(100));
            valid.store(false, Ordering::Release);
            std::time::Instant::now()
        };
        tokio::task::spawn_blocking(move || {
            let client = socket2::Socket::new(socket2::Domain::IPV4, socket2::Type::STREAM, None).unwrap();
            client.set_recv_buffer_size(64 * 1024).unwrap();
            client.connect(&address.into()).unwrap();
            let mut client = std::net::TcpStream::from(client);
            client.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
            client.write_all(b"GET / HTTP/1.1\r\nHost: x\r\n\r\n").unwrap();
            let mut data = vec![0_u8; 16 * 1024];
            for _ in 0..1024 { client.read_exact(&mut data).unwrap(); }
            let withdrawing = std::thread::spawn(withdraw);
            let mut arrivals = Vec::new();
            let end = loop {
                match client.read(&mut data) {
                    Ok(0) => break Ok(0),
                    Ok(size) => arrivals.push((std::time::Instant::now(), size)),
                    Err(error) => break Err(error),
                }
                std::thread::sleep(Duration::from_millis(40));
            };
            let withdrawn = withdrawing.join().unwrap();
            let after: usize = arrivals.iter().filter(|(at, _)| *at > withdrawn).map(|(_, size)| size).sum();
            (arrivals.last().unwrap().0.saturating_duration_since(withdrawn), after, end)
        }).await.unwrap()
    }

    /// A download with a refusal that nobody has connected to a socket.
    fn unconnected(upstream: reqwest::Body, valid: bool, delay: u64) -> (Body, connection::Refusal) {
        let refusal = connection::Refusal::default();
        let authority = Authority::Slow(Arc::new(AtomicBool::new(valid)), Arc::new(delay.into()));
        (stream_body(Transfer { authority, binding: Value::Null, upstream: axum::http::Response::new(upstream).into(),
            confirmed: Confirmation::new(Instant::now()), buffered: Bytes::new(), refusal: Some(refusal.clone()),
            slots: Vec::new() }), refusal)
    }

    #[tokio::test(start_paused = true)]
    async fn a_client_that_stops_reading_is_reset_when_its_transfer_ends() {
        let endless = stream::repeat_with(|| Ok::<_, io::Error>(Bytes::from_static(&[7; 1024])));
        let (_body, refusal) = unconnected(reqwest::Body::wrap_stream(endless), true, 0);
        tokio::time::sleep(IDLE_LIMIT - Duration::from_secs(1)).await;
        assert!(!refusal.is_reset());
        tokio::time::sleep(Duration::from_secs(2)).await;
        assert!(refusal.is_reset());
    }

    /// The client has the whole first answer and sends its second request while a check of the first is still running.
    #[tokio::test]
    async fn a_late_refusal_leaves_the_next_request_of_the_connection_alone() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let router = Router::new().fallback(|request: Request| async move {
            let (parts, _) = request.into_parts();
            if parts.uri.path() == "/second" {
                tokio::time::sleep(Duration::from_millis(1500)).await;
                return Body::from("answered");
            }
            // The check begins after 1 s and refuses after 1.8 s.
            let transfer = Transfer { authority: Authority::Slow(Arc::new(AtomicBool::new(false)), Arc::new(800.into())),
                binding: Value::Null, upstream: axum::http::Response::new("whole").into(),
                confirmed: Confirmation::new(Instant::now()), buffered: Bytes::new(), refusal: refusal(&parts), slots: Vec::new() };
            assert!(transfer.refusal.is_some());
            let body = stream_body(transfer).into_data_stream();
            // The end of the answer leaves after 1.3 s, like that of an answer that waited for its client.
            Body::from_stream(stream::unfold((body, false), |(mut body, started)| async move {
                if started { tokio::time::sleep(Duration::from_millis(1300)).await; }
                body.next().await.map(|chunk| (chunk, (body, true)))
            }))
        });
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(axum_server::from_tcp(listener).unwrap().acceptor(connection::Connections::default()).serve(router.into_make_service()));
        let mut client = tokio::net::TcpStream::connect(address).await.unwrap();
        let mut received = Vec::new();
        for (path, end) in [("/first", "0\r\n\r\n"), ("/second", "answered")] {
            client.write_all(format!("GET {path} HTTP/1.1\r\nHost: x\r\n\r\n").as_bytes()).await.unwrap();
            received.clear();
            while !received.ends_with(end.as_bytes()) {
                assert!(client.read_buf(&mut received).await.unwrap() > 0, "{path}: {}", String::from_utf8_lossy(&received));
            }
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_slow_client_receives_nothing_that_was_queued_when_its_transfer_was_refused() {
        let (last, size, end) = withdrawn_download(true).await;
        println!("last byte {last:?} after the withdrawal, {size} bytes, then {end:?}");
        assert_eq!(end.unwrap_err().kind(), io::ErrorKind::ConnectionReset);
        assert!(last < Duration::from_secs(5), "{last:?}");
    }

    #[test]
    fn no_device_account_or_organization_can_take_every_stream() {
        let (streams, slow, member) = (Streams::new(WEBDAV), Some(Uuid::new_v4()), Uuid::new_v4());
        let mut held: Vec<_> = (0..WEBDAV.device).map(|_| streams.open(slow, member, "one").unwrap()).collect();
        assert_eq!(streams.open(slow, member, "one").err(), Some(UNAVAILABLE));
        held.pop();
        held.push(streams.open(slow, member, "one").unwrap());
        // More devices of the same account.
        while let Ok(slots) = streams.open(Some(Uuid::new_v4()), member, "one") { held.push(slots); }
        assert_eq!(held.len(), WEBDAV.account);
        // More accounts of the same organization.
        while let Ok(slots) = streams.open(Some(Uuid::new_v4()), Uuid::new_v4(), "one") { held.push(slots); }
        assert_eq!(held.len(), WEBDAV.organization);
        // A refused request keeps no slot, and another organization is still served, within the total.
        while let Ok(slots) = streams.open(Some(Uuid::new_v4()), Uuid::new_v4(), "two") { held.push(slots); }
        assert_eq!(held.len(), WEBDAV.all);
        held.clear();
        assert_eq!(streams.all.available_permits(), WEBDAV.all);
        assert!(streams.open(slow, member, "one").is_ok());
    }
}
