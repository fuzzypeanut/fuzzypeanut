use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::{Certificate, Client, Url, redirect::Policy};
use ring::signature::Ed25519KeyPair;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{env, fs, time::{Duration, SystemTime, UNIX_EPOCH}};

fn setting(key: &str) -> Result<String, &'static str> {
    env::var(key).map_err(|_| "HANDOFF_CONFIGURATION")
}

pub fn origin(setting_name: &str) -> Result<Url, &'static str> {
    let endpoint = Url::parse(&setting(setting_name)?).map_err(|_| "HANDOFF_CONFIGURATION")?;
    if endpoint.scheme() != "https" || !endpoint.username().is_empty() || endpoint.password().is_some()
        || endpoint.path() != "/" || endpoint.query().is_some() || endpoint.fragment().is_some()
    {
        return Err("HANDOFF_CONFIGURATION");
    }
    Ok(endpoint)
}

pub fn tls_client(ca_setting: &str) -> Result<Client, &'static str> {
    let ca = fs::read(setting(ca_setting)?).map_err(|_| "HANDOFF_CONFIGURATION")?;
    let ca = Certificate::from_pem(&ca).map_err(|_| "HANDOFF_CONFIGURATION")?;
    Client::builder().https_only(true).tls_built_in_root_certs(false)
        .add_root_certificate(ca).no_proxy().redirect(Policy::none())
        .timeout(Duration::from_secs(3)).build().map_err(|_| "HANDOFF_CONFIGURATION")
}

pub(crate) async fn call(organization: &str, request: &str, fence: &str, path: &str, scope: &str,
    deadline: Option<u64>) -> Result<Value, &'static str>
{
    let mut endpoint = origin("FP_REGISTRY_ORIGIN")?;
    endpoint.set_path(path);
    let (issuer_setting, kid_setting, key_setting) = if scope.starts_with("registry:activate-execution:") {
        ("FP_ACTIVATION_ISSUER", "FP_ACTIVATION_KEY_ID", "FP_ACTIVATION_PRIVATE_KEY_FILE")
    } else {
        ("FP_CONTROLLER_ISSUER", "FP_CONTROLLER_KEY_ID", "FP_CONTROLLER_PRIVATE_KEY_FILE")
    };
    let issuer = setting(issuer_setting)?;
    let kid = setting(kid_setting)?;
    let client = tls_client("FP_REGISTRY_CA_FILE")?;
    let key = fs::read(setting(key_setting)?).map_err(|_| "HANDOFF_CONFIGURATION")?;
    let key = Ed25519KeyPair::from_pkcs8_maybe_unchecked(&key).map_err(|_| "HANDOFF_CONFIGURATION")?;
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|_| "HANDOFF_CLOCK")?.as_secs();
    let expires = (now + 5).min(deadline.unwrap_or(u64::MAX));
    if expires <= now {
        return Err("READINESS_DENIED");
    }
    let header = json!({"alg":"EdDSA","typ":"JWT","kid":kid});
    let claims = json!({"iss":issuer,"sub":issuer,"aud":"fp.registry","scope":scope,
        "org":organization,"request":request,"fence":fence,"iat":now,"exp":expires});
    let mut token = format!("{}.{}", URL_SAFE_NO_PAD.encode(header.to_string()), URL_SAFE_NO_PAD.encode(claims.to_string()));
    let signature = key.sign(token.as_bytes());
    token.push('.');
    token.push_str(&URL_SAFE_NO_PAD.encode(signature.as_ref()));
    let mut response = client.post(endpoint).bearer_auth(token)
        .json(&json!({"organization":organization,"request":request,"fence":fence}))
        .send().await.map_err(|_| "HANDOFF_UNAVAILABLE")?;
    match response.status().as_u16() {
        200 => {}
        403 => return Err("HANDOFF_DENIED"),
        _ => return Err("HANDOFF_UNAVAILABLE"),
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "HANDOFF_UNAVAILABLE")? {
        if bytes.len().saturating_add(chunk.len()) > 256 * 1024 {
            return Err("HANDOFF_RESPONSE_INVALID");
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| "HANDOFF_RESPONSE_INVALID")
}

pub async fn inspect(organization: &str, request: &str, fence: &str, target: Option<&str>)
    -> Result<Value, &'static str>
{
    let endpoint = "/internal/v1/registry/execution/inspect";
    let scope = "registry:inspect-execution";
    let snapshot = if let Some(target) = target {
        call(organization, request, fence, &format!("{endpoint}/{target}"), &format!("{scope}:{target}"), None).await?
    } else {
        call(organization, request, fence, endpoint, scope, None).await?
    };
    if snapshot["organization"] != organization || snapshot["requestId"] != request
        || snapshot["state"] != "pending"
    {
        return Err("HANDOFF_RESPONSE_INVALID");
    }
    Ok(snapshot)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
pub struct NativeInstall {
    pub request_id: String,
    pub fence: String,
}

pub async fn native_installations(organization: &str, target: &str, activation: bool) -> Result<Vec<NativeInstall>, &'static str> {
    let (phase,scope) = if activation { ("activate","registry:activate-execution") }
        else { ("reconcile","registry:list-native-installs") };
    let queue = call(organization,"native-install","queue",
        &format!("/internal/v1/registry/execution/native-queue/{target}/{phase}"),
        &format!("{scope}:{target}"),None).await?;
    if queue["organization"]!=organization || queue["target"]!=target { return Err("HANDOFF_RESPONSE_INVALID"); }
    serde_json::from_value(queue["installations"].clone()).map_err(|_| "HANDOFF_RESPONSE_INVALID")
}

pub async fn observe(organization: &str, request: &str, fence: &str, target: &str, state: &str)
    -> Result<(), &'static str>
{
    let action = match state {
        "running" => "observe-running",
        "cleaned" => "observe-cleaned",
        "submitted" => "submit-execution",
        _ => return Err("INVALID_EXECUTION_STATE"),
    };
    let snapshot = call(organization, request, fence,
        &format!("/internal/v1/registry/execution/{state}/{target}"),
        &format!("registry:{action}:{target}"), None).await?;
    if snapshot["state"] != state || snapshot["target"] != target {
        return Err("HANDOFF_RESPONSE_INVALID");
    }
    Ok(())
}

pub async fn activate(organization: &str, request: &str, fence: &str, target: &str, deadline: u64)
    -> Result<(), &'static str>
{
    let snapshot = call(organization, request, fence,
        &format!("/internal/v1/registry/execution/activated/{target}"),
        &format!("registry:activate-execution:{target}"), Some(deadline)).await?;
    if snapshot["state"] != "activated" || snapshot["target"] != target {
        return Err("HANDOFF_RESPONSE_INVALID");
    }
    Ok(())
}
