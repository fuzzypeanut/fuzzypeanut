//! FuzzyPeanut v1 client transport. Callers supply a scoped workload proof.
use reqwest::{Certificate, Method, Url};
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::time::Duration;

mod authorization;
pub use authorization::{AuthorizationCheck, AuthorizationDecision, CapabilityAvailability, CapabilityStatus, Decision, EventEnvelope, ResourceReference};

#[derive(Debug)]
pub enum Error {
    Origin,
    Path,
    InvalidDecision,
    Transport(reqwest::Error),
    Api { status: u16, code: Option<String>, request_id: Option<String> },
}

/// Validate a path before joining it to the configured platform origin.
pub fn is_canonical_api_path(path: &str) -> bool {
    let raw = path.split_once('?').map_or(path, |(raw, _)| raw);
    raw.starts_with("/api/v1/") && !path.contains(['\\', '#'])
        && !path.bytes().any(|byte| byte <= b' ' || byte == 0x7f)
        && !raw.contains('%') && !raw[1..].split('/').any(|part| matches!(part, "" | "." | ".."))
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
        if !is_canonical_api_path(path) { return Err(Error::Path); }
        let url = self.origin.join(path).map_err(|_| Error::Path)?;
        if url.origin() != self.origin.origin() { return Err(Error::Path); }
        let mut request = self.transport.request(method, url).bearer_auth(proof)
            .header("Accept", "application/json");
        if let Some(body) = body { request = request.json(body); }
        if let Some(key) = idempotency_key { request = request.header("Idempotency-Key", key); }
        let response = request.send().await.map_err(Error::Transport)?;
        if !response.status().is_success() {
            let status = response.status().as_u16();
            let envelope: Value = response.json().await.unwrap_or(Value::Null);
            return Err(Error::Api { status, code: envelope["code"].as_str().map(str::to_owned),
                request_id: envelope["requestId"].as_str().map(str::to_owned) });
        }
        response.json().await.map_err(Error::Transport)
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

/// Optional contributions require a current available decision for each capability.
pub fn allows_optional_contribution(required: &[&str], effective: &[CapabilityStatus]) -> bool {
    required.iter().all(|name| {
        let mut matching = effective.iter().filter(|item| item.capability == *name).peekable();
        matching.peek().is_some() && matching.all(|item| item.availability == CapabilityAvailability::Available)
    })
}
