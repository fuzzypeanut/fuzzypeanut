//! FuzzyPeanut v1 client transport. Callers supply a scoped workload proof.
use reqwest::{Certificate, Method, Url};
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::time::Duration;

pub mod application_access;
pub mod authorization;
pub mod office_resources;
pub mod recipient_discovery;
pub mod services;
pub mod settings;
pub use application_access::{Access, ApplicationAccess};
pub use authorization::{AccessHold, AccessHoldAnswer, AccessHoldCheck, AccessHolds, CheckedAccessHold, DataMark, DataMarkQuestion, HoldState, ApplicationAccessCheck, ApplicationAccessDecision, AuthorizationCheck, AuthorizationDecision, CapabilityAvailability, CapabilityStatus, Decision, DiagnosisGroupAccessCheck, EventEnvelope, GroupMembershipCheck, GroupMembershipDecision, ResourceReference, SettingsPermission, SettingsPermissionCheck};
pub use office_resources::OfficeResources;

/// Error code of a mutation whose outcome the client could not confirm.
pub const OUTCOME_UNKNOWN: &str = "OPERATION_OUTCOME_UNKNOWN";
/// Inclusive bounds of a list page limit.
pub const PAGE_LIMIT: (u64, u64) = (1, 100);

#[derive(Debug)]
pub enum Error {
    Origin,
    Path,
    InvalidDecision,
    Transport(reqwest::Error),
    Api { status: u16, code: Option<String>, request_id: Option<String> },
    /// A caller argument violated the contract before any request was sent.
    Argument(&'static str),
    /// A successful response did not match the contract.
    InvalidResponse,
}

/// The request body of one operation.
pub(crate) enum Body<'a> {
    None,
    Json(&'a Value),
    Bytes(&'a [u8]),
}

/// Map a non-success response to the published error envelope fields.
pub fn api_error(status: u16, body: &[u8], mutation: bool) -> Error {
    let envelope: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
    let mut code = envelope["code"].as_str().map(str::to_owned);
    if code.is_none() && mutation && status >= 500 { code = Some(OUTCOME_UNKNOWN.to_owned()); }
    Error::Api { status, code, request_id: envelope["requestId"].as_str().map(str::to_owned) }
}

fn outcome_unknown(status: u16) -> Error {
    Error::Api { status, code: Some(OUTCOME_UNKNOWN.to_owned()), request_id: None }
}

/// Reject an operation that requires an Idempotency-Key before it is sent.
pub fn check_idempotency_key(key: &str) -> Result<(), Error> {
    if key.is_empty() { Err(Error::Argument("Idempotency-Key")) } else { Ok(()) }
}

/// Validate an optional list page limit; absence lets the provider apply its default.
pub fn page_limit(limit: Option<u64>) -> Result<Option<u64>, Error> {
    match limit {
        Some(value) if !(PAGE_LIMIT.0..=PAGE_LIMIT.1).contains(&value) => Err(Error::Argument("limit")),
        other => Ok(other),
    }
}

/// Validate a discovered page cursor: absent or null ends iteration, empty is invalid.
pub fn next_cursor(cursor: Option<String>) -> Result<Option<String>, Error> {
    match cursor {
        Some(value) if value.is_empty() => Err(Error::InvalidResponse),
        other => Ok(other),
    }
}

/// Collect every item of a cursor-paged list, passing each opaque cursor back unchanged.
pub async fn collect_pages<T, F, Fut>(mut fetch: F) -> Result<Vec<T>, Error>
where
    F: FnMut(Option<String>) -> Fut,
    Fut: std::future::Future<Output = Result<(Vec<T>, Option<String>), Error>>,
{
    let mut items = Vec::new();
    let mut cursor = None;
    loop {
        let (page, next) = fetch(cursor).await?;
        items.extend(page);
        cursor = next_cursor(next)?;
        if cursor.is_none() { return Ok(items); }
    }
}

/// A discovered capability route: a canonical /api/v1/ path without query or trailing slash.
pub fn is_route_prefix(prefix: &str) -> bool {
    is_canonical_api_path(prefix) && !prefix.contains('?') && !prefix.ends_with('/')
}

/// Form-encode the present query parameters.
pub(crate) fn query_string(pairs: &[(&str, Option<String>)]) -> String {
    let mut url = Url::parse("https://query.invalid/").expect("static URL");
    {
        let mut query = url.query_pairs_mut();
        for (key, value) in pairs {
            if let Some(value) = value { query.append_pair(key, value); }
        }
    }
    match url.query() { Some(query) if !query.is_empty() => format!("?{query}"), _ => String::new() }
}

/// Validate a path before joining it to the configured platform origin.
pub fn is_canonical_api_path(path: &str) -> bool {
    let raw = path.split_once('?').map_or(path, |(raw, _)| raw);
    raw.starts_with("/api/v1/") && !path.contains(['\\', '#'])
        && !path.bytes().any(|byte| byte <= b' ' || byte == 0x7f)
        && !raw.contains('%') && !raw[1..].split('/').any(|part| matches!(part, "" | "." | ".."))
}

/// The address of a capability's current provider, which the platform resolves on every request.
pub fn capability_path(capability: &str, major: u32, suffix: &str) -> Result<String, Error> {
    let words = |word: &str| !word.is_empty() && word.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit());
    let path = format!("/api/v1/capabilities/{capability}/v{major}{suffix}");
    if capability.len() > 128 || !capability.contains(['.', '-']) || !capability.split(['.', '-']).all(words)
        || major == 0 || !(suffix.is_empty() || suffix.starts_with('/')) || !is_canonical_api_path(&path)
    { return Err(Error::Path); }
    Ok(path)
}

pub struct Client {
    origin: Url,
    transport: reqwest::Client,
}

impl Client {
    pub fn new(origin: &str, ca_pem: &[u8]) -> Result<Self, Error> {
        let origin = Url::parse(origin).map_err(|_| Error::Origin)?;
        if origin.scheme() != "https" || origin.host().is_none() || !origin.username().is_empty()
            || origin.password().is_some() || origin.path() != "/" || origin.query().is_some()
            || origin.fragment().is_some()
        { return Err(Error::Origin); }
        let transport = reqwest::Client::builder().https_only(true).tls_built_in_root_certs(false)
            .add_root_certificate(Certificate::from_pem(ca_pem).map_err(Error::Transport)?)
            .no_proxy().redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(4)).build().map_err(Error::Transport)?;
        Ok(Self { origin, transport })
    }

    pub async fn request<T: DeserializeOwned>(&self, method: Method, path: &str, proof: &str,
        body: Option<&Value>, idempotency_key: Option<&str>) -> Result<T, Error>
    {
        self.send(method, path, proof, body.map_or(Body::None, Body::Json), idempotency_key).await
    }

    pub(crate) async fn send<T: DeserializeOwned>(&self, method: Method, path: &str, proof: &str,
        body: Body<'_>, idempotency_key: Option<&str>) -> Result<T, Error>
    {
        if !is_canonical_api_path(path) { return Err(Error::Path); }
        let url = self.origin.join(path).map_err(|_| Error::Path)?;
        if url.origin() != self.origin.origin() { return Err(Error::Path); }
        let mutation = !matches!(method, Method::GET | Method::HEAD | Method::OPTIONS);
        let mut request = self.transport.request(method, url).bearer_auth(proof)
            .header("Accept", "application/json");
        match body {
            Body::None => {}
            Body::Json(body) => request = request.json(body),
            Body::Bytes(bytes) => request = request.header("Content-Type", "application/octet-stream").body(bytes.to_vec()),
        }
        if let Some(key) = idempotency_key { request = request.header("Idempotency-Key", key); }
        // Once a mutation may have been dispatched, transport failure leaves its outcome unknown.
        let response = match request.send().await {
            Ok(response) => response,
            Err(_) if mutation => return Err(outcome_unknown(0)),
            Err(error) => return Err(Error::Transport(error)),
        };
        let status = response.status().as_u16();
        let success = response.status().is_success();
        let bytes = match response.bytes().await {
            Ok(bytes) => bytes,
            Err(_) if success && mutation => return Err(outcome_unknown(status)),
            Err(error) if success => return Err(Error::Transport(error)),
            Err(_) => Default::default(),
        };
        if !success { return Err(api_error(status, &bytes, mutation)); }
        let value: Value = match serde_json::from_slice(&bytes) {
            Ok(value) => value,
            Err(_) if mutation => return Err(outcome_unknown(status)),
            Err(_) => return Err(Error::InvalidResponse),
        };
        serde_json::from_value(value).map_err(|_| Error::InvalidResponse)
    }

    pub async fn authorization(&self, action: &str, resource: &ResourceReference, proof: &str)
        -> Result<bool, Error>
    {
        let check = AuthorizationCheck {
            action: action.to_owned(),
            organization_id: resource.organization_id.clone(),
            resource: resource.clone(),
        };
        Ok(self.check_authorization(&check, proof).await?.decision == Decision::Allow)
    }
}

/// Return a unique effective status, or None for missing or conflicting reports.
pub fn capability_availability(name: &str, effective: &[CapabilityStatus]) -> Option<CapabilityAvailability> {
    let mut matching = effective.iter().filter(|item| item.capability == name);
    let first = matching.next()?.availability;
    matching.all(|item| item.availability == first).then_some(first)
}

/// Optional contributions require a current available decision for each capability.
pub fn allows_optional_contribution(required: &[&str], effective: &[CapabilityStatus]) -> bool {
    required.iter().all(|name| capability_availability(name, effective) == Some(CapabilityAvailability::Available))
}
