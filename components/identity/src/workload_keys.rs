//! Readiness-key admission for workloads the deployment controller enrolls (PRD 0031 Q1).
//!
//! The controller authenticates with its operator-pinned key under `identity:workload-admission` and binds the
//! exact request body to its proof. Only `fp.workload.<64 hex>` issuers and the readiness scope are accepted; the
//! database functions repeat both checks, so the runtime role cannot admit any other principal.
use crate::{
    App, failure, invalid, response,
    trust::{ADMISSION_SCOPE, key_material, workload_issuer},
    unauthorized, unavailable,
};
use axum::{
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::Response,
};
use chrono::DateTime;
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::sync::Arc;

pub const READINESS_SCOPE: &str = "identity:workload-readiness";

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Change {
    action: String,
    issuer: String,
    scope: Option<String>,
    public_key: Option<String>,
}

pub async fn change(State(app): State<Arc<App>>, headers: HeaderMap, body: Bytes) -> Response {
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
    let digest = hex(&Sha256::digest(&body));
    if claims.sub != claims.iss
        || workload_issuer(&claims.iss)
        || claims.workload_key_digest.as_deref() != Some(digest.as_str())
    {
        return unauthorized();
    }
    let Some(expires) = DateTime::from_timestamp(claims.exp, 0) else {
        return unauthorized();
    };
    match sqlx::query("INSERT INTO consumed_proof (workload,jti,expires_at)
        SELECT $1,$2,$3 WHERE clock_timestamp() < $3 ON CONFLICT DO NOTHING")
        .bind(&claims.iss).bind(&claims.jti).bind(expires).execute(&app.db).await
    {
        Ok(result) if result.rows_affected() == 1 => {}
        Ok(_) => return failure(StatusCode::CONFLICT, "ASSERTION_REPLAY"),
        Err(_) => return unavailable(),
    }
    // Platform principals and other scopes are refused outright, before any database change.
    if !workload_issuer(&change.issuer) {
        return failure(StatusCode::FORBIDDEN, "WORKLOAD_KEY_REFUSED");
    }
    match (
        change.action.as_str(),
        change.scope.as_deref(),
        change.public_key.as_deref(),
    ) {
        ("admit", Some(scope), Some(pem)) => {
            if scope != READINESS_SCOPE {
                return failure(StatusCode::FORBIDDEN, "WORKLOAD_KEY_REFUSED");
            }
            let Some(material) = key_material(pem) else {
                return invalid();
            };
            let outcome: Result<String, _> =
                sqlx::query_scalar("SELECT admit_controller_workload_key($1,$2,$3,$4)")
                    .bind(&change.issuer)
                    .bind(material)
                    .bind(scope)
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
                Ok(_) => failure(StatusCode::FORBIDDEN, "WORKLOAD_KEY_REFUSED"),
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
                Ok(_) => failure(StatusCode::FORBIDDEN, "WORKLOAD_KEY_REFUSED"),
                Err(_) => unavailable(),
            }
        }
        _ => invalid(),
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
