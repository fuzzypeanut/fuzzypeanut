//! Audit writer-key admission for workloads the deployment controller enrolls (PRD 0031 Q1, Q2).
//!
//! The controller authenticates with its operator-pinned key under `audit:workload-admission`, names the
//! organization of the workload's fence in its proof, and binds the exact request body to the proof. Only
//! `fp.workload.<64 hex>` issuers and `audit:write` are accepted; the database functions repeat both checks.
use crate::{
    App, failure, response,
    trust::{ADMISSION_SCOPE, key_material, workload_issuer},
    unavailable,
};
use axum::{
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::Response,
};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::sync::Arc;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Change {
    action: String,
    issuer: String,
    scope: Option<String>,
    public_key: Option<String>,
}

pub async fn change(State(app): State<Arc<App>>, headers: HeaderMap, body: Bytes) -> Response {
    let invalid = || failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST");
    let unauthorized = || failure(StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED");
    let refused = || failure(StatusCode::FORBIDDEN, "WORKLOAD_KEY_REFUSED");
    let Ok(_permit) = app.capacity.try_acquire() else {
        return unavailable();
    };
    let Ok(change) = serde_json::from_slice::<Change>(&body) else {
        return invalid();
    };
    let claims = match app.trust.verify(&app.db, &headers, ADMISSION_SCOPE).await {
        Ok(Some(claims)) => claims,
        Ok(None) => return unauthorized(),
        Err(_) => return unavailable(),
    };
    let digest: String = Sha256::digest(&body)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    if claims.sub != claims.iss
        || workload_issuer(&claims.iss)
        || claims.workload_key_digest.as_deref() != Some(digest.as_str())
    {
        return unauthorized();
    }
    if !workload_issuer(&change.issuer) {
        return refused();
    }
    match (
        change.action.as_str(),
        change.scope.as_deref(),
        change.public_key.as_deref(),
    ) {
        ("admit", Some(scope), Some(pem)) => {
            if scope != "audit:write" {
                return refused();
            }
            let Some(material) = key_material(pem) else {
                return invalid();
            };
            let outcome: Result<String, _> =
                sqlx::query_scalar("SELECT admit_controller_workload_key($1,$2,$3,$4,$5)")
                    .bind(&change.issuer)
                    .bind(material)
                    .bind(scope)
                    .bind(&claims.organization_id)
                    .bind(&claims.iss)
                    .fetch_one(&app.db)
                    .await;
            match outcome.as_deref() {
                Ok("ADMITTED") => response(
                    StatusCode::OK,
                    json!({"issuer":change.issuer,"state":"admitted"}),
                ),
                Ok("WITHDRAWN") => failure(StatusCode::CONFLICT, "WORKLOAD_KEY_WITHDRAWN"),
                Ok("OPERATOR_OWNED") => {
                    failure(StatusCode::CONFLICT, "WORKLOAD_KEY_OPERATOR_OWNED")
                }
                Ok(_) => refused(),
                Err(_) => unavailable(),
            }
        }
        ("withdraw", None, None) => {
            let outcome: Result<i32, _> =
                sqlx::query_scalar("SELECT withdraw_controller_workload_keys($1,$2)")
                    .bind(&change.issuer)
                    .bind(&claims.iss)
                    .fetch_one(&app.db)
                    .await;
            match outcome {
                Ok(count) if count >= 0 => response(
                    StatusCode::OK,
                    json!({"issuer":change.issuer,"state":"withdrawn","withdrawn":count}),
                ),
                Ok(_) => refused(),
                Err(_) => unavailable(),
            }
        }
        _ => invalid(),
    }
}
