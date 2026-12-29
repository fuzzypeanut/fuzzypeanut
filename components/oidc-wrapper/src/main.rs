mod connections;
mod pool;
mod provider;

use anyhow::{Context, Result, bail, ensure};
use axum::{
    Json,Router,
    extract::{OriginalUri,Query,State,rejection::QueryRejection},
    http::{HeaderMap,HeaderValue,StatusCode,header},
    response::{IntoResponse,Response},
    routing::{get,post},
};
use axum_server::tls_rustls::RustlsConfig;
use chrono::{DateTime,Utc};
use jsonwebtoken::{Algorithm,EncodingKey,Header,encode};
use provider::{COMPLETE_TIME,Provider,Verified,fixed_origin};
use base64::Engine;
use reqwest::{Client,Url};
use serde::Deserialize;
use serde_json::{Value,json};
use sha2::{Digest,Sha256};
use sqlx::{PgPool,postgres::{PgConnectOptions,PgPoolOptions,PgSslMode}};
use std::{env,fs,net::SocketAddr,str::FromStr,sync::Arc,time::Duration};
use uuid::Uuid;

const FLOW_COOKIE: &str = "__Host-fp_oidc";

struct App {
    db: PgPool,
    provider: Provider,
    browser: String,
    identity: Url,
    identity_client: Client,
    proof_key: EncodingKey,
    proof_key_id: Option<String>,
    workload: String,
    provider_id: String,
    account_linking: bool,
    provider_administration: bool,
    profile: Uuid,
    capacity: tokio::sync::Semaphore,
    used: Used,
}

/// How long a return takes at most. The Gateway waits ten seconds. An invitation asks Identity twice, within this time.
const ANSWER_TIME: Duration = Duration::from_secs(9);

/// The browser flows that were consumed in the last minute. Every answer retires the cookie of its flow. So whoever comes
/// back with the cookie of a consumed flow, for example after a reload, did not get the answer, and the sign-in or the
/// change may have taken effect. Another process does not know these flows and refuses the return like an unknown one.
#[derive(Default)]
struct Used(std::sync::Mutex<Vec<([u8;32],std::time::Instant)>>);

impl Used {
    const KEPT: Duration = Duration::from_secs(60);
    const LIMIT: usize = 1024;

    fn note(&self,state: [u8;32]) {
        let Ok(mut used) = self.0.lock() else { return };
        used.retain(|(_,at)| at.elapsed() < Self::KEPT);
        if used.len() == Self::LIMIT { used.remove(0); }
        used.push((state,std::time::Instant::now()));
    }

    fn recently(&self,state: &[u8;32]) -> bool {
        self.0.lock().is_ok_and(|used| used.iter().any(|(other,at)| other == state && at.elapsed() < Self::KEPT))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
struct Session {
    actor_id: Uuid,
    expires_at: DateTime<Utc>,
    handle: String,
}

impl App {
    fn proof(&self, subject: &str, scope: &str, link_session: Option<&str>) -> Result<String> {
        self.proof_with(subject,scope,link_session.is_some(),json!({"link_session_digest":link_session}))
    }

    /// A proof for Identity; a short (five-second) one for every command bound to a browser session or invitation.
    fn proof_with(&self, subject: &str, scope: &str, short: bool, extra: Value) -> Result<String> {
        let now = Utc::now().timestamp();
        let mut header = Header::new(Algorithm::EdDSA);
        header.kid = self.proof_key_id.clone();
        let mut claims = json!({
            "iss":self.workload,"aud":"fp.identity","scope":scope,
            "sub":subject,"upstream_issuer":self.provider.issuer,"provider_id":self.provider_id,
            "iat":now,"nbf":now,"exp":now+if short {5} else {30},"jti":Uuid::new_v4()
        });
        if let (Some(claims), Value::Object(extra)) = (claims.as_object_mut(), extra) { claims.extend(extra); }
        Ok(encode(&header,&claims,&self.proof_key)?)
    }

    /// PRD 0041: binds the verified subject to the account invited by the token with this digest.
    async fn accept_invitation(&self, subject: &str, invitation: &str) -> Result<StatusCode> {
        let proof = self.proof_with(subject,"identity:accept-federated-invitation",true,
            json!({"invitation_digest":invitation}))?;
        let result = self.identity_client.post(self.identity.join("/internal/v1/identity/invitations/accept-federated")?)
            .bearer_auth(proof).send().await?;
        Ok(result.status())
    }

    /// PRD 0041: the administrator change the step-up authorized, bound to the initiating session.
    async fn step_up(&self, verified: &Verified, session_digest: &str, command: &StepUp) -> Result<StatusCode> {
        let body = serde_json::to_vec(&json!({"sessionDigest":session_digest,"accountId":command.account_id,
            "assigned":command.assigned,"revision":command.revision,"requestId":command.request_id}))?;
        let digest = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(&body));
        let proof = self.proof_with(&verified.subject,"identity:step-up-account-administrators",true,
            json!({"account_command_digest":digest,"auth_time":verified.auth_time}))?;
        let result = self.identity_client.post(self.identity.join("/internal/v1/identity/accounts/administrators/step-up")?)
            .bearer_auth(proof).header(header::CONTENT_TYPE,"application/json").body(body).send().await?;
        Ok(result.status())
    }

    /// None when Identity refused the session.
    async fn exchange(&self, subject: &str) -> Result<Option<Session>> {
        let proof = self.proof(subject,"identity:establish",None)?;
        let response = self.identity_client.post(self.identity.join("/internal/v1/identity/sessions")?)
            .bearer_auth(proof).send().await?;
        if response.status().is_client_error() { return Ok(None); }
        ensure!(response.status() == StatusCode::CREATED,"no session from Identity");
        let session: Session = response.json().await?;
        ensure!(session.handle.len() == 43 && session.handle.bytes().all(|b|
            b.is_ascii_alphanumeric() || b"_-".contains(&b)) && session.expires_at > Utc::now(),"invalid session");
        Ok(Some(session))
    }

    async fn change_binding(&self, subject: &str, session_hash: &str, change: Binding) -> Result<StatusCode> {
        let (scope,path) = match change {
            Binding::Unlink => ("identity:unlink-federated-account","/internal/v1/identity/bindings/unlink-federated"),
            Binding::Link => ("identity:link-federated-account","/internal/v1/identity/bindings/link-federated"),
            Binding::Migrate => ("identity:migrate-federated-account","/internal/v1/identity/bindings/migrate-federated"),
        };
        let proof = self.proof(subject,scope,Some(session_hash))?;
        let result = self.identity_client.post(self.identity.join(path)?)
            .bearer_auth(proof).send().await?;
        Ok(result.status())
    }
}

/// The binding change a session-bound flow requests at its callback.
#[derive(Clone,Copy,PartialEq)]
enum Binding { Link, Unlink, Migrate }

impl Binding {
    fn outcome(self) -> &'static str {
        match self { Binding::Link => "linked", Binding::Unlink => "unlinked", Binding::Migrate => "migrated" }
    }
}

fn response(status: StatusCode,payload: Value) -> Response {
    (status,[(header::CACHE_CONTROL,"no-store"),(header::REFERRER_POLICY,"no-referrer")],Json(payload)).into_response()
}

fn failure(status: StatusCode,code: &str) -> Response {
    response(status,json!({"code":code,"message":"Federated authentication rejected","requestId":Uuid::new_v4()}))
}

fn unavailable() -> Response {
    failure(StatusCode::SERVICE_UNAVAILABLE,"AUTHENTICATION_UNAVAILABLE")
}

/// The answer when Identity did not do what it was asked. Without a clear refusal the change may have taken effect.
fn undone(outcome: Result<StatusCode>) -> Response {
    match outcome {
        Ok(status) if !status.is_server_error() => unavailable(),
        _ => failure(StatusCode::BAD_GATEWAY,"RESULT_UNKNOWN"),
    }
}

fn digest(value: &str) -> [u8;32] {
    Sha256::digest(value.as_bytes()).into()
}

fn cookie_digest(headers: &HeaderMap) -> Option<[u8;32]> {
    let mut values = headers.get_all(header::COOKIE).iter().filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';')).filter_map(|part| part.trim().split_once('='))
        .filter(|(name,_)| *name == FLOW_COOKIE).map(|(_,value)| value);
    let value = values.next()?;
    if values.next().is_some() || !(22..=128).contains(&value.len()) {
        return None;
    }
    Some(digest(value))
}

async fn begin(State(app): State<Arc<App>>,headers: HeaderMap) -> Response {
    start_flow(app,headers,Pending::default()).await
}

fn link_session(headers: &HeaderMap) -> Option<&str> {
    let values = headers.get_all("x-fp-link-session");
    let mut hashes = values.iter();
    let hash = hashes.next()?.to_str().ok()?;
    (hashes.next().is_none() && hash.len()==64 && hash.bytes().all(|b| b.is_ascii_hexdigit())).then_some(hash)
}

async fn begin_link(State(app): State<Arc<App>>,OriginalUri(uri): OriginalUri,headers: HeaderMap) -> Response {
    if !app.account_linking { return failure(StatusCode::NOT_FOUND,"UNSUPPORTED_CAPABILITY"); }
    let Some(hash) = link_session(&headers).map(str::to_owned) else {
        return failure(StatusCode::FORBIDDEN,"ACCESS_DENIED");
    };
    let change = match uri.path() {
        "/internal/v1/oidc/unlink/begin" => Binding::Unlink,
        "/internal/v1/oidc/migrate/begin" => Binding::Migrate,
        _ => Binding::Link,
    };
    start_flow(app,headers,Pending { link:Some(hash), change:Some(change), ..Pending::default() }).await
}

async fn begin_sign_in_test(State(app): State<Arc<App>>,headers: HeaderMap) -> Response {
    let Some(hash) = link_session(&headers).map(str::to_owned) else {
        return failure(StatusCode::FORBIDDEN,"ACCESS_DENIED");
    };
    start_flow(app,headers,Pending { link:Some(hash), ..Pending::default() }).await
}

/// PRD 0041: a sign-in that accepts the invitation whose token the Gateway forwards in `x-fp-invitation`. Only the
/// token's SHA-256 digest is kept.
async fn begin_invitation(State(app): State<Arc<App>>,headers: HeaderMap) -> Response {
    let values = headers.get_all("x-fp-invitation");
    let mut tokens = values.iter();
    let token = tokens.next().and_then(|value| value.to_str().ok()).filter(|token| token.len() == 43
        && token.bytes().all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b)));
    let (Some(token),None) = (token,tokens.next()) else { return failure(StatusCode::BAD_REQUEST,"INVALID_REQUEST") };
    let invitation = hex(&digest(token));
    start_flow(app,headers,Pending { invitation:Some(invitation), ..Pending::default() }).await
}

/// The administrator change a step-up authorizes (PRD 0041).
#[derive(Deserialize,serde::Serialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
struct StepUp {
    account_id: Uuid,
    assigned: bool,
    revision: i64,
    request_id: Uuid,
}

/// PRD 0041: a fresh IdP sign-in (`prompt=login`, `max_age`) that authorizes one administrator change for the
/// initiating session.
async fn begin_step_up(State(app): State<Arc<App>>,headers: HeaderMap,body: axum::body::Bytes) -> Response {
    let Some(hash) = link_session(&headers).map(str::to_owned) else {
        return failure(StatusCode::FORBIDDEN,"ACCESS_DENIED");
    };
    let Ok(command) = serde_json::from_slice::<StepUp>(&body) else { return failure(StatusCode::BAD_REQUEST,"INVALID_REQUEST") };
    if !(1..=9_007_199_254_740_991).contains(&command.revision) { return failure(StatusCode::BAD_REQUEST,"INVALID_REQUEST"); }
    let Ok(command) = serde_json::to_string(&command) else { return unavailable() };
    start_flow(app,headers,Pending { link:Some(hash), step_up:Some(command), ..Pending::default() }).await
}

/// What a browser flow does at its callback. A session-bound flow without a binding change or step-up is a provider
/// sign-in test.
#[derive(Default)]
struct Pending {
    link: Option<String>,
    change: Option<Binding>,
    invitation: Option<String>,
    step_up: Option<String>,
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Starts a browser flow.
async fn start_flow(app: Arc<App>, headers: HeaderMap, pending: Pending) -> Response {
    let test_sign_in = pending.link.is_some() && pending.change.is_none() && pending.step_up.is_none();
    if headers.get_all(header::ORIGIN).iter().count() != 1
        || headers.get(header::ORIGIN).and_then(|value| value.to_str().ok()) != Some(app.browser.as_str()) {
        return failure(StatusCode::FORBIDDEN,"ACCESS_DENIED");
    }
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let Ok(flow) = app.provider.begin(pending.step_up.is_some()).await else { return unavailable() };
    let change = pending.change;
    if sqlx::query("INSERT INTO authentication_flow (state_digest,nonce,verifier,link_session_digest,unlink,test_sign_in,migrate,
            invitation_digest,step_up) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)")
        .bind(digest(&flow.state).as_slice()).bind(flow.nonce).bind(flow.verifier).bind(pending.link)
        .bind(change==Some(Binding::Unlink)).bind(test_sign_in).bind(change==Some(Binding::Migrate))
        .bind(pending.invitation).bind(pending.step_up)
        .execute(&app.db).await.is_err() {
        return unavailable();
    }
    let cookie = format!("{FLOW_COOKIE}={}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=300",flow.state);
    let Ok(cookie) = HeaderValue::from_str(&cookie) else { return unavailable() };
    let mut res = response(StatusCode::OK,json!({"authorizationUrl":flow.destination.as_str()}));
    res.headers_mut().insert(header::SET_COOKIE,cookie);
    res
}

#[derive(Deserialize)]
struct Callback {
    code: Option<String>,
    state: String,
    iss: Option<String>,
    error: Option<String>,
}

/// A consumed browser flow.
#[derive(sqlx::FromRow)]
struct Flow {
    nonce: String,
    verifier: String,
    link_session_digest: Option<String>,
    unlink: bool,
    test_sign_in: bool,
    migrate: bool,
    invitation_digest: Option<String>,
    step_up: Option<String>,
}

async fn complete(State(app): State<Arc<App>>,headers: HeaderMap,supplied: Result<Query<Callback>,QueryRejection>) -> Response {
    let Ok(Query(params)) = supplied else { return failure(StatusCode::BAD_REQUEST,"INVALID_REQUEST") };
    let Some(cookie) = cookie_digest(&headers) else { return failure(StatusCode::UNAUTHORIZED,"AUTHENTICATION_REQUIRED") };
    let until = tokio::time::Instant::now()+ANSWER_TIME;
    let state = digest(&params.state);
    // Both values are SHA-256 digests of unpredictable browser state.
    if cookie != state || params.iss.as_ref().is_some_and(|issuer| *issuer != app.provider.issuer) {
        return failure(StatusCode::UNAUTHORIZED,"AUTHENTICATION_REQUIRED");
    }
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let flow = sqlx::query_as::<_,Flow>("DELETE FROM authentication_flow WHERE state_digest=$1
        AND expires_at>clock_timestamp()
        RETURNING nonce,verifier,link_session_digest,unlink,test_sign_in,migrate,invitation_digest,step_up")
        .bind(state.as_slice()).fetch_optional(&app.db).await;
    let flow = match flow {
        Ok(Some(value)) => value,
        Ok(None) => {
            let refused = failure(StatusCode::UNAUTHORIZED,"AUTHENTICATION_REQUIRED");
            return if app.used.recently(&state) { with_result(refused,"x-fp-flow-result","used") } else { refused };
        }
        Err(_) => return unavailable(),
    };
    app.used.note(state);
    // The provider alone has less time than this, so whatever is still open at the end is open at Identity.
    let mut res = tokio::time::timeout_at(until,finish(&app,&headers,params,flow)).await
        .unwrap_or_else(|late| undone(Err(late.into())));
    // The flow is consumed, so every outcome, refusals included, retires its browser cookie.
    res.headers_mut().append(header::SET_COOKIE,
        HeaderValue::from_static("__Host-fp_oidc=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0"));
    res
}

fn with_result(mut res: Response, name: &'static str, value: &'static str) -> Response {
    res.headers_mut().insert(header::HeaderName::from_static(name),HeaderValue::from_static(value));
    res
}

async fn finish(app: &App,headers: &HeaderMap,params: Callback,flow: Flow) -> Response {
    let Flow { nonce,verifier,link_session_digest:link,unlink,test_sign_in,migrate,invitation_digest,step_up } = flow;
    if link.as_deref().is_some_and(|expected| (!test_sign_in && step_up.is_none() && !app.account_linking)
        || link_session(headers)!=Some(expected)) {
        return failure(StatusCode::FORBIDDEN,"ACCESS_DENIED");
    }
    let Some(code) = params.code.filter(|code| params.error.is_none() && !code.is_empty() && code.len() <= 4096) else {
        return failure(StatusCode::UNAUTHORIZED,"AUTHENTICATION_REQUIRED");
    };
    let verified = match tokio::time::timeout(COMPLETE_TIME,app.provider.complete(code,nonce,verifier)).await {
        Ok(Ok(verified)) => verified,
        Ok(Err(_)) => return failure(StatusCode::UNAUTHORIZED,"AUTHENTICATION_REQUIRED"),
        // Nothing has reached Identity yet.
        Err(_) => return failure(StatusCode::GATEWAY_TIMEOUT,"PROVIDER_TIMEOUT"),
    };
    let subject = verified.subject.as_str();
    if test_sign_in {
        if app.provider_administration {
            let Ok(proof) = app.proof(&app.profile.to_string(),"identity:record-provider-test",link.as_deref())
                else { return unavailable(); };
            let Ok(url) = app.identity.join("/internal/v1/identity/provider-test") else { return unavailable(); };
            match app.identity_client.post(url).bearer_auth(proof).send().await {
                Ok(recorded) if recorded.status()==StatusCode::NO_CONTENT => {}
                other => return undone(other.map(|reply| reply.status()).map_err(Into::into)),
            }
        }
        return (StatusCode::NO_CONTENT,
            [(header::HeaderName::from_static("x-fp-provider-test"),
                HeaderValue::from_static("passed"))]).into_response();
    }
    if let (Some(command),Some(hash)) = (step_up.as_deref(),link.as_deref()) {
        let refused = || with_result(failure(StatusCode::FORBIDDEN,"STEP_UP_REQUIRED"),"x-fp-step-up-result","refused");
        let Ok(command) = serde_json::from_str::<StepUp>(command) else { return unavailable() };
        if !app.provider.step_up_satisfied(&verified,Utc::now().timestamp()) { return refused(); }
        return match app.step_up(&verified,hash,&command).await {
            Ok(StatusCode::OK) => with_result(with_result(StatusCode::NO_CONTENT.into_response(),
                "x-fp-step-up-result","saved"),"x-fp-mfa",if verified.mfa {"reported"} else {"unreported"}),
            Ok(StatusCode::CONFLICT) => with_result(failure(StatusCode::CONFLICT,"ADMINISTRATOR_CONFLICT"),
                "x-fp-step-up-result","conflict"),
            Ok(StatusCode::FORBIDDEN) => refused(),
            other => undone(other),
        };
    }
    if let Some(hash) = link {
        let change = if migrate { Binding::Migrate } else if unlink { Binding::Unlink } else { Binding::Link };
        let outcome = change.outcome();
        match app.change_binding(subject,&hash,change).await {
            Ok(StatusCode::NO_CONTENT) => return (StatusCode::NO_CONTENT,
                [(header::HeaderName::from_static("x-fp-binding-result"),
                    HeaderValue::from_static(outcome))]).into_response(),
            Ok(StatusCode::CONFLICT) => {
                let mut res = failure(StatusCode::CONFLICT,"BINDING_UNAVAILABLE");
                res.headers_mut().insert("x-fp-binding-result",HeaderValue::from_static(outcome));
                return res;
            }
            Ok(StatusCode::FORBIDDEN) => return failure(StatusCode::FORBIDDEN,"ACCESS_DENIED"),
            other => return undone(other),
        }
    }
    if let Some(invitation) = invitation_digest {
        match app.accept_invitation(subject,&invitation).await {
            Ok(StatusCode::OK) => {}
            Ok(StatusCode::FORBIDDEN) => return with_result(failure(StatusCode::FORBIDDEN,"INVITATION_UNAVAILABLE"),
                "x-fp-invitation-result","refused"),
            other => return undone(other),
        }
    }
    let session = match app.exchange(subject).await {
        Ok(Some(session)) => session,
        Ok(None) => return unavailable(),
        Err(failure) => return undone(Err(failure)),
    };
    let mut res = response(StatusCode::OK,json!({"actorId":session.actor_id,"expiresAt":session.expires_at}));
    let cookie = format!("__Host-fp_session={}; Path=/; Secure; HttpOnly; SameSite=Lax",session.handle);
    let Ok(cookie) = HeaderValue::from_str(&cookie) else { return unavailable() };
    res.headers_mut().append(header::SET_COOKIE,cookie);
    res
}

async fn ready(State(app): State<Arc<App>>) -> Response {
    match sqlx::query("SELECT state_digest FROM authentication_flow LIMIT 1").execute(&app.db).await {
        Ok(_) => response(StatusCode::OK,json!({"status":"ready"})),
        Err(_) => unavailable(),
    }
}

async fn administration_profile(State(app): State<Arc<App>>) -> Response {
    if !app.provider_administration { return failure(StatusCode::NOT_FOUND,"UNSUPPORTED_CAPABILITY"); }
    response(StatusCode::OK,json!({"providerId":app.provider_id,"issuer":app.provider.issuer,
        "workload":app.workload,"profile":app.profile,
        "endpointReference":app.provider.endpoint_reference,"credentialReference":app.provider.credential_reference}))
}

async fn validate_configuration(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    if headers.get_all(header::ORIGIN).iter().count() != 1
        || headers.get(header::ORIGIN).and_then(|value| value.to_str().ok()) != Some(app.browser.as_str()) {
        return failure(StatusCode::FORBIDDEN,"ACCESS_DENIED");
    }
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    match app.provider.validate().await {
        Ok(()) => response(StatusCode::OK,json!({"discovery":"passed"})),
        Err(_) => unavailable(),
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    rustls::crypto::ring::default_provider().install_default()
        .map_err(|_| anyhow::anyhow!("TLS provider already initialized"))?;
    let args: Vec<String> = env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    if args == ["validate-config"] {
        let browser = fixed_origin(&env::var("FP_BROWSER_ORIGIN")?)?;
        return Provider::load(&browser)?.validate().await.map_err(|_| anyhow::anyhow!("provider validation failed"));
    }
    let dbfile = env::var("FP_DATABASE_URL_FILE").context("FP_DATABASE_URL_FILE required")?;
    let url = fs::read_to_string(dbfile).context("cannot read database configuration")?;
    let options = PgConnectOptions::from_str(url.trim()).map_err(|_| anyhow::anyhow!("invalid database configuration"))?
        .ssl_mode(PgSslMode::VerifyFull).options([("statement_timeout","2300"),("lock_timeout","1500")]);
    let db = PgPoolOptions::new().max_connections(8).acquire_timeout(Duration::from_secs(2))
        .after_release(|connection, _| Box::pin(pool::tidy(connection)))
        .connect_with(options).await.map_err(|_| anyhow::anyhow!("database connection failed"))?;
    match args.as_slice() {
        ["migrate"] => sqlx::migrate!().run(&db).await?,
        ["prune-expired"] => {
            sqlx::query("DELETE FROM authentication_flow WHERE expires_at<clock_timestamp()").execute(&db).await?;
        }
        [] | ["serve"] => {
            let browser = fixed_origin(&env::var("FP_BROWSER_ORIGIN")?)?;
            let provider = Provider::load(&browser)?;
            let provider_id = env::var("FP_PROVIDER_ID")?;
            let profile = provider.profile_id(&provider_id);
            let app = App {
                db,provider,browser:browser.origin().ascii_serialization(),
                identity:fixed_origin(&env::var("FP_IDENTITY_ORIGIN")?)?,
                identity_client:Client::builder().tls_built_in_root_certs(false).https_only(true).no_proxy()
                    .add_root_certificate(reqwest::Certificate::from_pem(&fs::read(env::var("FP_IDENTITY_CA_FILE")?)?)?)
                    .redirect(reqwest::redirect::Policy::none()).timeout(Duration::from_secs(3)).build()?,
                proof_key_id:env::var("FP_PROOF_KEY_ID").ok(),
                proof_key:EncodingKey::from_ed_pem(&fs::read(env::var("FP_PROOF_PRIVATE_KEY_FILE")?)?)?,
                workload:env::var("FP_PROOF_ISSUER")?,provider_id,
                account_linking:env::var("FP_OIDC_ACCOUNT_LINKING").as_deref()==Ok("1"),
                provider_administration:env::var("FP_OIDC_PROVIDER_ADMINISTRATION").as_deref()==Ok("1"),
                profile,
                capacity:tokio::sync::Semaphore::new(16),used:Used::default(),
            };
            let router = Router::new()
                .route("/health/live",get(|| async { response(StatusCode::OK,json!({"status":"live"})) }))
                .route("/health/ready",get(ready))
                .route("/internal/v1/oidc/administration-profile",get(administration_profile))
                .route("/internal/v1/oidc/validate-configuration",post(validate_configuration))
                .route("/internal/v1/oidc/test-sign-in/begin",post(begin_sign_in_test))
                .route("/api/v1/auth/oidc/begin",post(begin))
                .route("/internal/v1/oidc/link/begin",post(begin_link))
                .route("/internal/v1/oidc/unlink/begin",post(begin_link))
                .route("/internal/v1/oidc/migrate/begin",post(begin_link))
                .route("/internal/v1/oidc/invitation/begin",post(begin_invitation))
                .route("/internal/v1/oidc/step-up/begin",post(begin_step_up))
                .route("/api/v1/auth/oidc/callback",get(complete))
                .with_state(Arc::new(app));
            let addr: SocketAddr = env::var("FP_OIDC_LISTEN").unwrap_or_else(|_|"0.0.0.0:8443".into()).parse()?;
            let tls = RustlsConfig::from_pem_file("/run/fp/tls.crt","/run/fp/tls.key").await?;
            connections::bind(addr, tls).serve(router.into_make_service()).await?;
        }
        _ => bail!("usage: fp-oidc-wrapper [serve|migrate|validate-config|prune-expired]"),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_consumed_flow_is_remembered_and_their_number_is_limited() {
        let used = Used::default();
        let state = |number: usize| digest(&number.to_string());
        assert!(!used.recently(&state(0)));
        for number in 0..=Used::LIMIT { used.note(state(number)); }
        assert!(!used.recently(&state(0)));
        assert!(used.recently(&state(1)) && used.recently(&state(Used::LIMIT)));
        assert_eq!(used.0.lock().unwrap().len(),Used::LIMIT);
    }
}
