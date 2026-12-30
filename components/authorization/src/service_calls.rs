//! Calls between applications (PRD 0100, contracts/services/v1.md): who calls, whether it may, and the provider's check.
//!
//! The Gateway asks with a scope of its own, which no workload can hold, and binds each question's exact body. It passes
//! on the caller's proof. The caller's plugin and organization come only from the admission of the key that signed it.
//! Every decision is one transaction in migration 0020. A decision that says no has the status 409 and a code; an
//! unanswered question has 503 and says nothing about the call.
use std::sync::Arc;

use axum::{body::Bytes, http::HeaderValue};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};

use super::*;
use crate::trust::{Claims, Enrolled, SERVICE_CALL_SCOPE, SERVICE_CHECK_SCOPE, SERVICE_GATEWAY_SCOPE};

/// Questions of the Gateway at once, apart from what members' requests use.
pub(super) const GATEWAY: usize = 32;
/// Verifications and state questions at once: of all workloads, and of one.
pub(super) const QUESTIONS: usize = 16;
const QUESTIONS_PER_WORKLOAD: usize = 8;

pub(super) fn digest(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(bytes))
}

fn is_digest(value: &str) -> bool {
    value.len() == 43 && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn is_method(value: &str) -> bool {
    matches!(value, "GET" | "POST" | "PUT" | "PATCH" | "DELETE")
}

/// The text that a caller's proof covers.
fn command(method: &str, target: &str, content: &str, delegation: Option<&str>, parent: Option<&str>) -> String {
    digest(["fp.service-call.v1", method, target, content, delegation.unwrap_or(""), parent.unwrap_or("")].join("\n").as_bytes())
}

/// A decision of the database: its code, or what was asked for.
pub(super) fn decided(result: sqlx::Result<Value>) -> Response {
    match result {
        Ok(value) => match value["code"].as_str() {
            Some(code) => failure(StatusCode::CONFLICT, code),
            None => response(StatusCode::OK, value),
        },
        Err(_) => unavailable(),
    }
}

async fn from_gateway<T: DeserializeOwned>(app: &App, headers: &HeaderMap, bytes: &Bytes) -> std::result::Result<T, Response> {
    let claims = app.trust.verify(&app.db, headers, SERVICE_GATEWAY_SCOPE).await.map_err(|_| unavailable())?;
    if !claims.is_some_and(|claims| claims.iss == claims.sub && claims.command_digest == Some(digest(bytes))) {
        return Err(failure(StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED"));
    }
    serde_json::from_slice(bytes).map_err(|_| failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST"))
}

/// A proof that an enrolled workload made for itself. A key that an operator pinned has no plugin and is none.
async fn workload(app: &App, headers: &HeaderMap, scope: &str) -> anyhow::Result<Option<(Claims, Enrolled)>> {
    Ok(app.trust.verify_enrolled(&app.db, headers, scope).await?
        .and_then(|(claims, enrolled)| enrolled.map(|enrolled| (claims, enrolled)))
        .filter(|(claims, _)| claims.iss == claims.sub))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Admission {
    proof: String,
    method: String,
    target: String,
    content_digest: String,
    delegation_digest: Option<String>,
    parent_call: Option<String>,
    grant_id: Option<Uuid>,
}

pub(super) async fn admit(State(app): State<Arc<App>>, headers: HeaderMap, bytes: Bytes) -> Response {
    let Ok(_permit) = app.service_gateway.try_acquire() else { return unavailable() };
    let request: Admission = match from_gateway(&app, &headers, &bytes).await { Ok(request) => request, Err(error) => return error };
    let parent = match request.parent_call.as_deref().map(Uuid::parse_str).transpose() {
        Ok(parent) => parent,
        Err(_) => return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST"),
    };
    if !is_method(&request.method) || !is_digest(&request.content_digest)
        || request.delegation_digest.as_deref().is_some_and(|value| !is_digest(value))
        || request.delegation_digest.is_some() && request.grant_id.is_some()
    {
        return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST");
    }
    let refused = || failure(StatusCode::CONFLICT, "PROOF_INVALID");
    let Ok(bearer) = HeaderValue::from_str(&format!("Bearer {}", request.proof)) else { return refused() };
    let proof = HeaderMap::from_iter([(header::AUTHORIZATION, bearer)]);
    let (claims, caller) = match workload(&app, &proof, SERVICE_CALL_SCOPE).await {
        Ok(Some(caller)) => caller,
        Ok(None) => return refused(),
        Err(_) => return unavailable(),
    };
    let Ok(jti) = Uuid::parse_str(&claims.jti) else { return refused() };
    if claims.command_digest != Some(command(&request.method, &request.target, &request.content_digest,
        request.delegation_digest.as_deref(), request.parent_call.as_deref())) {
        return refused();
    }
    decided(sqlx::query_scalar("SELECT service_call_admit($1,$2,$3,$4,$5,$6,$7,$8,$9)")
        .bind(&claims.iss).bind(&caller.public_key).bind(&caller.organization_id).bind(&caller.plugin_id).bind(jti)
        .bind(&request.method).bind(&request.content_digest).bind(parent).bind(request.grant_id)
        .fetch_one(&app.db).await)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Issue {
    call_id: Uuid,
    provider: String,
    interface: String,
    major: i32,
    operation: String,
    member_id: Option<Uuid>,
    /// The depth that Identity signed into the member's delegation.
    depth: Option<i32>,
    consumer_installation: i64,
    provider_installation: i64,
}

pub(super) async fn issue(State(app): State<Arc<App>>, headers: HeaderMap, bytes: Bytes) -> Response {
    let Ok(_permit) = app.service_gateway.try_acquire() else { return unavailable() };
    let request: Issue = match from_gateway(&app, &headers, &bytes).await { Ok(request) => request, Err(error) => return error };
    if !identifier(&request.provider) || !identifier(&request.interface) || !(1..=9999).contains(&request.major)
        || !request.operation.starts_with('/') || request.operation.len() > 2048
        || request.depth.is_some_and(|depth| depth < 1) || request.consumer_installation < 1 || request.provider_installation < 1
    {
        return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST");
    }
    let mut secret = [0; 32];
    if SystemRandom::new().fill(&mut secret).is_err() { return unavailable(); }
    let token = URL_SAFE_NO_PAD.encode(secret);
    let result: sqlx::Result<Value> = sqlx::query_scalar("SELECT service_call_issue($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)")
        .bind(request.call_id).bind(&request.provider).bind(&request.interface).bind(request.major).bind(&request.operation)
        .bind(request.member_id).bind(request.depth.unwrap_or(1)).bind(request.consumer_installation)
        .bind(request.provider_installation).bind(Sha256::digest(token.as_bytes()).to_vec())
        .fetch_one(&app.db).await;
    decided(result.map(|mut value| {
        if value["code"].is_null() { value["token"] = json!(token); }
        value
    }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Running {
    call_id: Uuid,
}

pub(super) async fn check(State(app): State<Arc<App>>, headers: HeaderMap, bytes: Bytes) -> Response {
    let Ok(_permit) = app.service_gateway.try_acquire() else { return unavailable() };
    let request: Running = match from_gateway(&app, &headers, &bytes).await { Ok(request) => request, Err(error) => return error };
    decided(sqlx::query_scalar("SELECT service_call_check($1)").bind(request.call_id).fetch_one(&app.db).await)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Finished {
    call_id: Uuid,
    code: Option<String>,
}

pub(super) async fn finish(State(app): State<Arc<App>>, headers: HeaderMap, bytes: Bytes) -> Response {
    let Ok(_permit) = app.service_gateway.try_acquire() else { return unavailable() };
    let request: Finished = match from_gateway(&app, &headers, &bytes).await { Ok(request) => request, Err(error) => return error };
    if request.code.as_deref().is_some_and(|code| code.is_empty() || code.len() > 64
        || !code.bytes().all(|b| b.is_ascii_uppercase() || b == b'_')) {
        return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST");
    }
    match sqlx::query("SELECT service_call_finish($1,$2)").bind(request.call_id).bind(&request.code).execute(&app.db).await {
        Ok(_) => response(StatusCode::OK, json!({})),
        Err(_) => unavailable(),
    }
}

fn own_share(app: &App, issuer: &str) -> Option<tokio::sync::OwnedSemaphorePermit> {
    // Only a verified workload gets an entry, so the admitted keys bound the size.
    let mut workloads = app.service_workloads.lock().ok()?;
    workloads.entry(issuer.to_owned()).or_insert_with(|| Arc::new(tokio::sync::Semaphore::new(QUESTIONS_PER_WORKLOAD)))
        .clone().try_acquire_owned().ok()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct States {
    /// The workload that asks, from the admission of this very question.
    call_id: Uuid,
    grant_ids: Vec<Uuid>,
}

pub(super) async fn states(State(app): State<Arc<App>>, headers: HeaderMap, bytes: Bytes) -> Response {
    let Ok(_permit) = app.service_questions.try_acquire() else { return unavailable() };
    let request: States = match from_gateway(&app, &headers, &bytes).await { Ok(request) => request, Err(error) => return error };
    if request.grant_ids.len() > 100 { return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST"); }
    let asked = sqlx::query_as::<_, (String, Value)>(
        "SELECT issuer, grants FROM service_question($1,$2)").bind(request.call_id).bind(&request.grant_ids)
        .fetch_optional(&app.db).await;
    match asked {
        Ok(Some((issuer, grants))) => match own_share(&app, &issuer) {
            Some(_own) => response(StatusCode::OK, json!({"grants":grants})),
            None => unavailable(),
        },
        Ok(None) => failure(StatusCode::CONFLICT, "CALL_DENIED"),
        Err(_) => unavailable(),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Verification {
    token: String,
    method: String,
    operation: String,
    content_digest: String,
}

/// The provider asks who calls. The answer does not say why there is none.
pub(super) async fn verify(State(app): State<Arc<App>>, headers: HeaderMap, bytes: Bytes) -> Response {
    let Ok(_permit) = app.service_questions.try_acquire() else { return unavailable() };
    let unauthenticated = || failure(StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED");
    let (claims, provider) = match workload(&app, &headers, SERVICE_CHECK_SCOPE).await {
        Ok(Some(provider)) => provider,
        Ok(None) => return unauthenticated(),
        Err(_) => return unavailable(),
    };
    let Some(_own) = own_share(&app, &claims.iss) else { return unavailable() };
    if claims.command_digest != Some(digest(&bytes)) { return unauthenticated(); }
    let Some(request) = serde_json::from_slice::<Verification>(&bytes).ok()
        .filter(|request| is_digest(&request.token) && is_method(&request.method) && is_digest(&request.content_digest)
            && request.operation.starts_with('/') && request.operation.len() <= 2048)
    else { return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST") };
    let call: sqlx::Result<Option<Value>> = sqlx::query_scalar("SELECT service_call_verify($1,$2,$3,$4,$5,$6,$7,$8)")
        .bind(&claims.iss).bind(&provider.public_key).bind(&provider.organization_id).bind(&provider.plugin_id)
        .bind(Sha256::digest(request.token.as_bytes()).to_vec()).bind(&request.method).bind(&request.operation)
        .bind(&request.content_digest).fetch_one(&app.db).await;
    match call {
        Ok(Some(call)) => response(StatusCode::OK, call),
        Ok(None) => failure(StatusCode::FORBIDDEN, "CALL_DENIED"),
        Err(_) => unavailable(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_proof_covers_the_text_of_the_contract() {
        let vectors: Value = serde_json::from_str(include_str!("../../../contracts/fixtures/service-call-vectors.json")).unwrap();
        let cases = vectors["cases"].as_array().unwrap();
        assert_eq!(cases.len(), 3);
        for case in cases {
            let delegation = case["delegation"].as_str().map(|value| digest(value.as_bytes()));
            assert_eq!(command(case["method"].as_str().unwrap(), case["target"].as_str().unwrap(),
                &digest(case["body"].as_str().unwrap().as_bytes()), delegation.as_deref(), case["parentCall"].as_str()),
                case["commandDigest"].as_str().unwrap(), "{}", case["id"]);
        }
    }
}
