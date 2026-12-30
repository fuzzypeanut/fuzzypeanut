//! Calls between applications, contracts/services/v1.md.
//!
//! The workload signs every request with its own key, which stays with the application. Nothing is repeated here:
//! [`Kind`] says what the caller may do next, and [`retry_pause`] how long to wait.
use std::{fmt, time::{Duration, Instant, SystemTime, UNIX_EPOCH}};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::{Certificate, Method, Url, header::HeaderMap};
use ring::{digest, rand::{SecureRandom, SystemRandom}};
use serde_json::{Value, json};

use super::{Error, application_access::canonical, is_canonical_api_path};

/// The header with the one-time token that a called application gives to [`Services::verify`].
pub const TOKEN_HEADER: &str = "X-FP-Service-Call";
/// The largest body of a request and of an answer.
pub const MAX_BODY: usize = 4 * 1024 * 1024;
/// How long a verification or a state answer may be relied on, counted from the moment the question was sent.
pub const VALID: Duration = Duration::from_secs(4);
// A little more than the platform's own limits, so that its answer arrives and not a timeout here.
const GRANT_LIMIT: Duration = Duration::from_secs(22);
const MEMBER_LIMIT: Duration = Duration::from_secs(7);
const QUESTION_LIMIT: Duration = Duration::from_secs(4);

/// What the caller may do after an error.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// The provider did not get the request. Try again later, and wait longer each time.
    Retry,
    /// The provider cannot take calls now and did not get the request.
    Unavailable,
    /// A decision. Repeating the same request does not help.
    Refused,
    /// The provider may have acted. Repeat only what the interface allows, with the same operation ID.
    Unknown,
}

/// An answer of the platform instead of the provider's.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ServiceError {
    pub kind: Kind,
    /// The platform's code. `INVALID_ARGUMENT` comes from this library: the request was not sent.
    pub code: String,
    pub retry_after: Option<Duration>,
}

impl fmt::Display for ServiceError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { f.write_str(&self.code) }
}

impl std::error::Error for ServiceError {}

fn error(kind: Kind, code: &str) -> ServiceError {
    ServiceError { kind, code: code.to_owned(), retry_after: None }
}

fn invalid() -> ServiceError { error(Kind::Refused, "INVALID_ARGUMENT") }
fn denied() -> ServiceError { error(Kind::Refused, "CALL_DENIED") }
fn no_answer() -> ServiceError { error(Kind::Retry, "PLATFORM_UNAVAILABLE") }
fn unknown() -> ServiceError { error(Kind::Unknown, "OUTCOME_UNKNOWN") }

#[derive(Clone, Debug, Default)]
pub struct Request<'a> {
    pub method: Method,
    /// The path below the provider's offered route, with its query.
    pub operation: &'a str,
    pub body: Vec<u8>,
    pub content_type: Option<&'a str>,
    /// `application/json` when it is absent.
    pub accept: Option<&'a str>,
    pub idempotency_key: Option<&'a str>,
    /// The [`ServiceCall::call_id`] of the call that is being handled while this one is made.
    pub parent: Option<&'a str>,
}

/// An answer of the provider, with whatever status it chose.
#[derive(Clone, Debug)]
pub struct Answer {
    pub status: u16,
    pub body: Vec<u8>,
    pub content_type: Option<String>,
    pub content_range: Option<String>,
    pub retry_after: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Provider {
    pub plugin_id: String,
    pub name: String,
    pub version: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Direction { Call, Return }

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State { Requested, Valid, Paused, Withdrawn, Unknown }

/// What a grant is for. Compare it with your own record.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Target {
    pub consumer: String,
    pub provider: String,
    pub interface: String,
    pub major: u32,
    pub destination_id: String,
    pub directions: Vec<Direction>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GrantState {
    pub grant_id: String,
    pub state: State,
    pub reason: Option<String>,
    /// Absent for an unknown grant, like `target`.
    pub revision: Option<u64>,
    pub target: Option<Target>,
}

#[derive(Clone, Debug)]
pub struct GrantStates {
    pub application_active: bool,
    pub grants: Vec<GrantState>,
    pub valid_until: Instant,
}

impl GrantStates {
    pub fn current(&self) -> bool { Instant::now() < self.valid_until }

    /// Whether this application may act for the grant at this moment.
    pub fn allows(&self, grant_id: &str) -> bool {
        self.current() && self.application_active
            && self.grants.iter().any(|grant| grant.state == State::Valid && grant.grant_id.eq_ignore_ascii_case(grant_id))
    }
}

/// For whom a call acts: a member or a grant, never both.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Caller {
    Member(String),
    Grant { grant_id: String, revision: u64, destination_id: String, direction: Direction },
}

/// Who calls, as Authorization answered.
#[derive(Clone, Debug)]
pub struct ServiceCall {
    pub call_id: String,
    pub depth: u8,
    pub organization_id: String,
    pub caller_plugin_id: String,
    pub interface: String,
    pub major: u32,
    pub caller: Caller,
    pub valid_until: Instant,
}

impl ServiceCall {
    /// False once a lasting effect needs [`Services::grant_states`] first.
    pub fn current(&self) -> bool { Instant::now() < self.valid_until }
}

/// How long to wait after the given number of failures in a row, from about 1 second to 5 minutes.
pub fn retry_pause(attempt: u32, last: Option<&ServiceError>) -> Duration {
    let mut byte = [128];
    let _ = SystemRandom::new().fill(&mut byte);
    let longest = Duration::from_secs(1 << attempt.saturating_sub(1).min(9)).min(Duration::from_secs(300));
    // From 75 to 125 percent, so that many callers do not return together.
    let pause = longest * 3 / 4 + longest / 2 * u32::from(byte[0]) / 255;
    pause.max(last.and_then(|error| error.retry_after).unwrap_or_default())
}

/// The URL-safe SHA-256 of a body, as it stands in `X-FP-Content-Digest`.
pub fn content_digest(data: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(digest::digest(&digest::SHA256, data))
}

/// The digest that a proof covers, as in contracts/fixtures/service-call-vectors.json.
pub fn command_digest(method: &str, target: &str, body_digest: &str, delegation: Option<&str>, parent: Option<&str>) -> String {
    let member = delegation.map(|value| content_digest(value.as_bytes())).unwrap_or_default();
    content_digest(["fp.service-call.v1", method, target, body_digest, &member, parent.unwrap_or("")].join("\n").as_bytes())
}

type Sign = Box<dyn Fn(&[u8]) -> Vec<u8> + Send + Sync>;

pub struct Services {
    identity: String,
    sign: Sign,
    random: SystemRandom,
    authorization: Url,
    services: Option<Url>,
    transport: reqwest::Client,
}

/// Why there is no complete answer.
enum Lost {
    Argument,
    NotSent,
    MaybeSent,
}

type Received = (u16, HeaderMap, Vec<u8>);

impl Services {
    /// From the parsed application.json. Without its `services` entry every call ends with [`Kind::Unavailable`].
    /// `ca_pem` has the platform's certificate authorities, and `sign` returns the Ed25519 signature over the bytes.
    pub fn from_application(application: &Value, ca_pem: &[u8], sign: impl Fn(&[u8]) -> Vec<u8> + Send + Sync + 'static)
        -> Result<Self, Error>
    {
        let identity = application["workloadIdentity"].as_str().ok_or(Error::Argument("workloadIdentity"))?;
        let services = match &application["services"] {
            Value::Null => None,
            entry => Some(origin(&entry["origin"])?),
        };
        let mut transport = reqwest::Client::builder().https_only(true).http1_only().tls_built_in_root_certs(false)
            .no_proxy().redirect(reqwest::redirect::Policy::none()).connect_timeout(QUESTION_LIMIT)
            // A connection of its own for each request, so that none is repeated because an old connection has closed.
            .pool_max_idle_per_host(0);
        let authorities = Certificate::from_pem_bundle(ca_pem).map_err(Error::Transport)?;
        if authorities.is_empty() { return Err(Error::Argument("ca_pem")); }
        for authority in authorities { transport = transport.add_root_certificate(authority); }
        Ok(Self {
            identity: identity.to_owned(), sign: Box::new(sign), random: SystemRandom::new(),
            authorization: origin(&application["authorizationOrigin"])?, services,
            transport: transport.build().map_err(Error::Transport)?,
        })
    }

    /// The providers of an interface that this application's manifest consumes.
    pub async fn providers(&self, interface: &str, major: u32) -> Result<Vec<Provider>, ServiceError> {
        if !identifier(interface) || !(1..=9999).contains(&major) { return Err(invalid()); }
        let (value, _) = self.question("providers", &json!({"interface": interface, "major": major})).await?;
        value["providers"].as_array().and_then(|list| list.iter().map(|item| Some(Provider {
            plugin_id: text(&item["pluginId"])?, name: text(&item["name"])?, version: text(&item["version"])?,
        })).collect()).ok_or_else(no_answer)
    }

    /// The state of up to 100 grants. An error says nothing about any grant.
    pub async fn grant_states(&self, grant_ids: &[&str]) -> Result<GrantStates, ServiceError> {
        let ids: Vec<String> = grant_ids.iter().map(|id| canonical(id)).collect::<Option<_>>().ok_or_else(invalid)?;
        if ids.len() > 100 || ids.iter().enumerate().any(|(at, id)| ids[..at].contains(id)) { return Err(invalid()); }
        let (value, asked) = self.question("grants/state", &json!({"grantIds": ids})).await?;
        let grants: Option<Vec<GrantState>> = value["grants"].as_array().and_then(|list| list.iter().map(grant_state).collect());
        match (value["applicationActive"].as_bool(), grants) {
            (Some(application_active), Some(grants)) if grants.iter().map(|grant| &grant.grant_id).eq(&ids) =>
                Ok(GrantStates { application_active, grants, valid_until: asked + VALID }),
            _ => Err(no_answer()),
        }
    }

    /// A call without a member. The provider uses the same function for the interface's return operations.
    /// Whoever drops the future before it ends must treat the call like [`Kind::Unknown`]: the provider may have acted.
    pub async fn call(&self, grant_id: &str, request: Request<'_>) -> Result<Answer, ServiceError> {
        let grant = canonical(grant_id).ok_or_else(invalid)?;
        self.provider(&format!("/internal/v1/services/grants/{grant}"), request, None, GRANT_LIMIT).await
    }

    /// A call for the member whose request is being handled. `delegation` is the proof that came with it, without `Bearer`.
    /// Dropping the future leaves the outcome unknown, as in [`call`](Self::call).
    pub async fn call_for_member(&self, delegation: &str, provider: &str, interface: &str, major: u32, request: Request<'_>)
        -> Result<Answer, ServiceError>
    {
        if delegation.is_empty() || !identifier(provider) || !identifier(interface) || !(1..=9999).contains(&major) {
            return Err(invalid());
        }
        let base = format!("/internal/v1/services/member/{provider}/{interface}/v{major}");
        self.provider(&base, request, Some(delegation), MEMBER_LIMIT).await
    }

    /// Ask who calls, before anything is read or written.
    ///
    /// `token` is the [`TOKEN_HEADER`] header, `operation` the path below the offered route with its query, `body` the
    /// bytes that arrived and `authorization` the Authorization header. [`Kind::Refused`] means no. [`Kind::Retry`] means
    /// that nothing was decided: answer 503. For a member, check the delegation as in every other request as well.
    pub async fn verify(&self, token: &str, method: &Method, operation: &str, body: &[u8], authorization: Option<&str>)
        -> Result<ServiceCall, ServiceError>
    {
        if token.len() != 43 || !token.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')) || !allowed(method) {
            return Err(denied());
        }
        let question = json!({"token": token, "method": method.as_str(), "operation": operation, "contentDigest": content_digest(body)}).to_string();
        let proof = self.proof("authorization:service-check", &content_digest(question.as_bytes())).ok_or_else(no_answer)?;
        let asked = Instant::now();
        let request = self.transport.post(join(&self.authorization, "/api/v1/authorization/service-calls/verify").ok_or_else(no_answer)?)
            .bearer_auth(proof).header("Content-Type", "application/json").header("Accept", "application/json").body(question);
        let (status, _, answer) = exchange(request, QUESTION_LIMIT).await.map_err(|_| no_answer())?;
        if matches!(status, 400 | 403) { return Err(denied()); }
        let call = (status == 200).then(|| serde_json::from_slice(&answer).ok()).flatten()
            .and_then(|value| service_call(&value, asked + VALID)).ok_or_else(no_answer)?;
        // A member's call has that member's delegation, and a call by grant has none.
        let fits = match (&call.caller, authorization) {
            (Caller::Grant { .. }, None) => true,
            (Caller::Member(member), Some(proof)) => subject(proof).as_ref() == Some(member),
            _ => false,
        };
        if fits { Ok(call) } else { Err(denied()) }
    }

    async fn provider(&self, base: &str, request: Request<'_>, delegation: Option<&str>, limit: Duration) -> Result<Answer, ServiceError> {
        if !allowed(&request.method) || request.body.len() > MAX_BODY || !request.operation.starts_with('/')
            || !is_canonical_api_path(&format!("/api/v1{}", request.operation))
            || ![request.accept, request.content_type, request.idempotency_key].into_iter().flatten().all(header_value)
            || request.parent.is_some_and(|parent| canonical(parent).as_deref() != Some(parent))
        { return Err(invalid()); }
        let target = format!("{base}{}", request.operation);
        let (status, headers, body) = self.send(&target, request, delegation, limit).await?;
        let header = |name: &str| headers.get(name).and_then(|value| value.to_str().ok()).map(str::to_owned);
        if header("x-fp-service-result").as_deref() != Some("provider") { return Err(failure(&body)); }
        Ok(Answer { status, body, content_type: header("content-type"), content_range: header("content-range"), retry_after: header("retry-after") })
    }

    /// The answer and when the question was sent. A question changes nothing, so its outcome is never unknown.
    async fn question(&self, path: &str, value: &Value) -> Result<(Value, Instant), ServiceError> {
        let request = Request { method: Method::POST, body: value.to_string().into_bytes(), content_type: Some("application/json"), ..Request::default() };
        let asked = Instant::now();
        let certain = |error: ServiceError| if error.kind == Kind::Unknown { no_answer() } else { error };
        let (status, _, answer) = self.send(&format!("/internal/v1/services/{path}"), request, None, QUESTION_LIMIT).await.map_err(certain)?;
        if status != 200 { return Err(certain(failure(&answer))); }
        Ok((serde_json::from_slice(&answer).map_err(|_| no_answer())?, asked))
    }

    async fn send(&self, target: &str, request: Request<'_>, delegation: Option<&str>, limit: Duration) -> Result<Received, ServiceError> {
        let services = self.services.as_ref().ok_or_else(|| error(Kind::Unavailable, "PROVIDER_UNAVAILABLE"))?;
        // The address must be sent exactly as it is signed.
        let url = join(services, target).ok_or_else(invalid)?;
        let digest = content_digest(&request.body);
        let proof = self.proof("authorization:service-call",
            &command_digest(request.method.as_str(), target, &digest, delegation, request.parent)).ok_or_else(no_answer)?;
        let mut sent = self.transport.request(request.method, url).bearer_auth(proof)
            .header("Accept", request.accept.unwrap_or("application/json")).header("X-FP-Content-Digest", digest);
        for (name, value) in [("Content-Type", request.content_type), ("Idempotency-Key", request.idempotency_key),
            ("X-FP-Delegation", delegation), ("X-FP-Parent-Call", request.parent)]
        {
            if let Some(value) = value { sent = sent.header(name, value); }
        }
        if !request.body.is_empty() { sent = sent.body(request.body); }
        exchange(sent, limit).await.map_err(|lost| match lost {
            Lost::Argument => invalid(),
            Lost::NotSent => no_answer(),
            Lost::MaybeSent => unknown(),
        })
    }

    fn proof(&self, scope: &str, digest: &str) -> Option<String> {
        let mut id = [0; 16];
        self.random.fill(&mut id).ok()?;
        let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs();
        let claims = json!({"iss": self.identity, "sub": self.identity, "aud": "fp.authorization", "scope": scope, "iat": now,
            "nbf": now, "exp": now + 5, "jti": uuid(id), "command_digest": digest});
        let message = format!("{}.{}", URL_SAFE_NO_PAD.encode(br#"{"alg":"EdDSA","typ":"JWT"}"#), URL_SAFE_NO_PAD.encode(claims.to_string()));
        let signature = URL_SAFE_NO_PAD.encode((self.sign)(message.as_bytes()));
        Some(format!("{message}.{signature}"))
    }
}

/// One request with one limit for all of it, and an answer that is complete and not too large.
async fn exchange(request: reqwest::RequestBuilder, limit: Duration) -> Result<Received, Lost> {
    let mut response = request.timeout(limit).send().await.map_err(|error| {
        if error.is_builder() { Lost::Argument } else if error.is_connect() { Lost::NotSent } else { Lost::MaybeSent }
    })?;
    let mut body = Vec::new();
    while let Some(part) = response.chunk().await.map_err(|_| Lost::MaybeSent)? {
        if body.len() + part.len() > MAX_BODY { return Err(Lost::MaybeSent); }
        body.extend_from_slice(&part);
    }
    Ok((response.status().as_u16(), response.headers().clone(), body))
}

/// An answer that is not clearly the platform's own says nothing about what happened.
fn failure(body: &[u8]) -> ServiceError {
    let read = || {
        let value: Value = serde_json::from_slice(body).ok()?;
        let kind = match value["class"].as_str()? {
            "retry" => Kind::Retry,
            "unavailable" => Kind::Unavailable,
            "refused" => Kind::Refused,
            "unknown" => Kind::Unknown,
            _ => return None,
        };
        let code = value["code"].as_str().filter(|code| code.len() <= 64 && code.starts_with(|first: char| first.is_ascii_uppercase())
            && code.bytes().all(|b| b.is_ascii_uppercase() || b == b'_'))?;
        let retry_after = match &value["retryAfterSeconds"] {
            Value::Null => None,
            after => Some(Duration::from_secs(after.as_u64().filter(|after| (1..=3600).contains(after))?)),
        };
        Some(ServiceError { kind, code: code.to_owned(), retry_after })
    };
    read().unwrap_or_else(unknown)
}

fn service_call(value: &Value, valid_until: Instant) -> Option<ServiceCall> {
    let caller = match (&value["memberId"], &value["grant"]) {
        (member, Value::Null) => Caller::Member(canonical(member.as_str()?)?),
        (Value::Null, grant) => Caller::Grant {
            grant_id: canonical(grant["grantId"].as_str()?)?, revision: grant["revision"].as_u64()?,
            destination_id: name(&grant["destinationId"])?, direction: direction(&grant["direction"])?,
        },
        _ => return None,
    };
    Some(ServiceCall {
        call_id: canonical(value["callId"].as_str()?)?, depth: value["depth"].as_u64().filter(|depth| (1..=3).contains(depth))? as u8,
        organization_id: name(&value["organizationId"])?, caller_plugin_id: name(&value["callerPluginId"])?,
        interface: name(&value["interface"])?, major: major(&value["major"])?, caller, valid_until,
    })
}

fn grant_state(value: &Value) -> Option<GrantState> {
    let state = match value["state"].as_str()? {
        "requested" => State::Requested,
        "valid" => State::Valid,
        "paused" => State::Paused,
        "withdrawn" => State::Withdrawn,
        "unknown" => State::Unknown,
        _ => return None,
    };
    let (mut revision, mut target) = (None, None);
    if state != State::Unknown {
        let directions = value["directions"].as_array()?.iter().map(direction).collect::<Option<Vec<_>>>()?;
        if directions != [Direction::Call] && directions != [Direction::Call, Direction::Return] { return None; }
        revision = Some(value["revision"].as_u64()?);
        target = Some(Target {
            consumer: name(&value["consumer"])?, provider: name(&value["provider"])?, interface: name(&value["interface"])?,
            major: major(&value["major"])?, destination_id: name(&value["destinationId"])?, directions,
        });
    }
    Some(GrantState { grant_id: canonical(value["grantId"].as_str()?)?, state, reason: text(&value["reason"]), revision, target })
}

/// The unverified subject of a delegation, only to compare it with the verified member.
fn subject(authorization: &str) -> Option<String> {
    let claims = authorization.strip_prefix("Bearer ")?.split('.').nth(1)?;
    let claims: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(claims).ok()?).ok()?;
    canonical(claims["sub"].as_str()?)
}

fn origin(value: &Value) -> Result<Url, Error> {
    let url = value.as_str().and_then(|text| Url::parse(text).ok()).ok_or(Error::Origin)?;
    if url.scheme() != "https" || url.host().is_none() || !url.username().is_empty() || url.password().is_some()
        || url.path() != "/" || url.query().is_some() || url.fragment().is_some()
    { return Err(Error::Origin); }
    Ok(url)
}

/// None if the address would differ from TARGET, for example because a character in it is written differently.
fn join(origin: &Url, target: &str) -> Option<Url> {
    let url = origin.join(target).ok()?;
    let written = match url.query() { Some(query) => format!("{}?{query}", url.path()), None => url.path().to_owned() };
    (url.origin() == origin.origin() && url.fragment().is_none() && written == target).then_some(url)
}

fn allowed(method: &Method) -> bool {
    [Method::GET, Method::POST, Method::PUT, Method::PATCH, Method::DELETE].contains(method)
}

/// Printable ASCII without a space at either end.
fn header_value(value: &str) -> bool {
    !value.is_empty() && value.trim() == value && value.bytes().all(|b| matches!(b, b' '..=b'~'))
}

fn identifier(value: &str) -> bool {
    (1..=128).contains(&value.len()) && !matches!(value, "." | "..")
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

fn name(value: &Value) -> Option<String> { value.as_str().filter(|text| identifier(text)).map(str::to_owned) }
fn text(value: &Value) -> Option<String> { value.as_str().map(str::to_owned) }
fn major(value: &Value) -> Option<u32> { value.as_u64().filter(|major| (1..=9999).contains(major)).map(|major| major as u32) }

fn direction(value: &Value) -> Option<Direction> {
    match value.as_str()? { "call" => Some(Direction::Call), "return" => Some(Direction::Return), _ => None }
}

fn uuid(mut bytes: [u8; 16]) -> String {
    bytes[6] = bytes[6] & 0x0f | 0x40;
    bytes[8] = bytes[8] & 0x3f | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    [&hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..]].join("-")
}
