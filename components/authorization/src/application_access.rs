//! Whether members may still use the calling application, for work it does without a member's request (PRD 0098).
//!
//! The caller proves itself with its own workload key and binds the exact body. Its plugin and organization come from
//! the admission of that key, so it cannot name another application or organization. A member who is unknown, removed,
//! not entitled or disabled is only absent from the answer. If the policy or Identity cannot be read, there is no
//! answer at all: an incomplete one would look like a withdrawal.
use std::collections::HashSet;

use axum::body::Bytes;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::Deserialize;
use sha2::{Digest, Sha256};

use super::*;
use crate::trust::APPLICATION_ACCESS_SCOPE;

const MAX_MEMBERS: usize = 100;
/// Questions at once: of all workloads, and of one, so that a busy application leaves room for the others.
pub(super) const QUESTIONS: usize = 16;
const QUESTIONS_PER_WORKLOAD: usize = 8;

/// By workload. Only a verified workload gets an entry, so the admitted keys bound its size.
pub(super) type Workloads = std::sync::Mutex<std::collections::HashMap<String, Arc<tokio::sync::Semaphore>>>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Request {
    organization_id: String,
    action: String,
    route_id: String,
    capability_version: String,
    member_ids: Vec<Uuid>,
}

pub(super) async fn check(State(app): State<Arc<App>>, headers: HeaderMap, bytes: Bytes) -> Response {
    let unauthenticated = || failure(StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED");
    let invalid = || failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST");
    let denied = || failure(StatusCode::FORBIDDEN, "ACCESS_DENIED");
    // Its own small share: these calls wait for Identity and must not use up what members' requests need.
    let Ok(_share) = app.application_access.try_acquire() else { return unavailable() };
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let Some(broker) = &app.sharing_broker else { return unavailable() };
    let (claims, enrolled) = match app.trust.verify_enrolled(&app.db, &headers, APPLICATION_ACCESS_SCOPE).await {
        Ok(Some((claims, enrolled))) if claims.iss == claims.sub => (claims, enrolled),
        Ok(_) => return unauthenticated(),
        Err(_) => return unavailable(),
    };
    let own = {
        let Ok(mut workloads) = app.application_access_workloads.lock() else { return unavailable() };
        workloads.entry(claims.iss.clone()).or_insert_with(|| Arc::new(tokio::sync::Semaphore::new(QUESTIONS_PER_WORKLOAD))).clone()
    };
    let Ok(_own) = own.try_acquire() else { return unavailable() };
    if claims.command_digest.as_deref() != Some(URL_SAFE_NO_PAD.encode(Sha256::digest(&bytes)).as_str()) {
        return unauthenticated();
    }
    let Ok(request) = serde_json::from_slice::<Request>(&bytes) else { return invalid() };
    let distinct: HashSet<Uuid> = request.member_ids.iter().copied().collect();
    // Identity refuses the nil ID, which would then look like an outage.
    if distinct.is_empty() || distinct.len() > MAX_MEMBERS || distinct.len() != request.member_ids.len() || distinct.contains(&Uuid::nil()) {
        return invalid();
    }
    let owner = match enrolled {
        Some(workload) if workload.organization_id == request.organization_id => workload.plugin_id,
        Some(_) => return denied(),
        None => match broker.pinned_owner(&claims.iss, &request.organization_id, &request.route_id, &request.action) {
            Ok(Some(owner)) => owner,
            Ok(None) => return denied(),
            Err(_) => return unavailable(),
        },
    };
    let check = Check {
        organization_id: request.organization_id.clone(),
        action: request.action,
        resource: policy::Resource {
            organization_id: request.organization_id, owner, r#type: "platform.route".into(),
            id: request.route_id, capability_version: request.capability_version,
        },
    };
    if !check.valid() { return invalid(); }
    let snapshot = sqlx::query_as::<_, (i64, DbJson<Policy>, bool)>(
        "SELECT revision,snapshot,pg_is_in_recovery() FROM organization_policy WHERE organization_id=$1",
    ).bind(&check.organization_id).fetch_optional(&app.db).await;
    // An enrolled organization always has a policy, so a missing one is a fault and not a withdrawal.
    let Ok(Some((revision, DbJson(policy), false))) = snapshot else { return unavailable() };
    if !policy.valid(&check.organization_id) { return unavailable(); }
    // Identity is asked about every member, entitled or not. Otherwise the time of the answer, or a 503 during an outage of
    // Identity, would tell a disabled account from an unknown or removed one.
    let Ok(enabled) = broker.enabled(&request.member_ids).await else { return unavailable() };
    if Utc::now().timestamp() >= claims.exp { return unauthenticated(); }
    let allowed: Vec<Uuid> = request.member_ids.into_iter()
        .filter(|member| policy.permits(*member, &check, &app.ceiling) && enabled.contains(member)).collect();
    response(StatusCode::OK, json!({"allowedMemberIds":allowed,"policyRevision":revision}))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Organization { organization_id: String }

pub(super) fn valid_mark(mark: &str) -> bool {
    mark.len() == 64 && mark.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// The mark of the installation's data (PRD 0103). It changes when older data is put back, which that data cannot say.
pub(super) async fn data_mark(State(app): State<Arc<App>>, headers: HeaderMap, bytes: Bytes) -> Response {
    let unauthenticated = || failure(StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED");
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let (claims, enrolled) = match app.trust.verify_enrolled(&app.db, &headers, APPLICATION_ACCESS_SCOPE).await {
        Ok(Some((claims, enrolled))) if claims.iss == claims.sub => (claims, enrolled),
        Ok(_) => return unauthenticated(),
        Err(_) => return unavailable(),
    };
    if claims.command_digest.as_deref() != Some(URL_SAFE_NO_PAD.encode(Sha256::digest(&bytes)).as_str()) {
        return unauthenticated();
    }
    let Ok(request) = serde_json::from_slice::<Organization>(&bytes) else {
        return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST");
    };
    if !enrolled.is_some_and(|workload| workload.organization_id == request.organization_id) {
        return failure(StatusCode::FORBIDDEN, "ACCESS_DENIED");
    }
    match &app.data_mark {
        Some(mark) => response(StatusCode::OK, json!({"dataMark":mark})),
        None => unavailable(),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_mark_is_64_lowercase_hexadecimal_digits() {
        assert!(super::valid_mark(&"0f".repeat(32)));
        for mark in ["", "0f", &"0F".repeat(32), &"0g".repeat(32), &"0f".repeat(33)] { assert!(!super::valid_mark(mark), "{mark}"); }
    }
}
