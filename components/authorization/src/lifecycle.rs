//! PRD 0102 PP-03: the Registry reports what happened to a plugin, and its permissions follow.
//!
//! The Registry signs with its own operator-pinned key under `authorization:permission-lifecycle`, names the
//! organization in its proof and binds the exact request body to it. A report may arrive again after an outage; the
//! event ID makes the repetition harmless. It only takes access away, except that a rollback returns what the upgrade
//! that it undoes had set aside (migration 0025).
use crate::{App, failure, identifier, policy, response, trust::LIFECYCLE_SCOPE, unavailable};
use axum::{body::Bytes, extract::State, http::{HeaderMap, StatusCode}, response::Response};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::sync::Arc;
use uuid::Uuid;

/// More than a plugin can define in all of its releases that ran in one organization.
const MAX_PERMISSIONS: usize = 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Event {
    event_id: Uuid,
    organization_id: String,
    plugin_id: String,
    kind: String,
    /// Which installation of the plugin in this organization ended or runs, counted from 1.
    installation: i64,
    /// The permissions that end with this event.
    withdrawn: Vec<String>,
    /// The permissions of the release that runs now. Only for another release and a rollback.
    #[serde(default)]
    defined: Vec<String>,
}

impl Event {
    fn valid(&self) -> bool {
        let own = |action: &String| policy::permission(action) && action.strip_prefix(&self.plugin_id)
            .is_some_and(|rest| rest.starts_with('.'));
        !self.event_id.is_nil() && policy::bounded(&self.organization_id, 128) && policy::permission(&self.plugin_id)
            && !self.plugin_id.starts_with("platform.") && self.installation > 0
            && matches!(self.kind.as_str(), "uninstalled" | "purged" | "released" | "rolledBack")
            && self.withdrawn.len() <= MAX_PERMISSIONS && self.defined.len() <= MAX_PERMISSIONS
            && self.withdrawn.iter().chain(&self.defined).all(own)
            && (self.defined.is_empty() || matches!(self.kind.as_str(), "released" | "rolledBack"))
    }
}

pub async fn report(State(app): State<Arc<App>>, headers: HeaderMap, body: Bytes) -> Response {
    let unauthorized = || failure(StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED");
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let claims = match app.trust.verify(&app.db, &headers, LIFECYCLE_SCOPE).await {
        Ok(Some(claims)) => claims,
        Ok(None) => return unauthorized(),
        Err(_) => return unavailable(),
    };
    let digest = URL_SAFE_NO_PAD.encode(Sha256::digest(&body));
    if claims.sub != claims.iss || claims.command_digest.as_deref() != Some(digest.as_str())
        || !identifier(&claims.organization_id) {
        return unauthorized();
    }
    let Some(event) = serde_json::from_slice::<Event>(&body).ok().filter(Event::valid) else {
        return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST");
    };
    if event.organization_id != claims.organization_id {
        return failure(StatusCode::FORBIDDEN, "ACCESS_DENIED");
    }
    let applied = sqlx::query_scalar::<_, String>("SELECT apply_permission_event($1,$2,$3,$4,$5,$6,$7,$8)")
        .bind(event.event_id).bind(&event.organization_id).bind(&event.plugin_id).bind(&event.kind)
        .bind(event.installation).bind(&event.withdrawn).bind(&event.defined).bind(&claims.iss).fetch_one(&app.db).await;
    match applied.as_deref() {
        Ok("APPLIED") => response(StatusCode::OK, json!({"eventId":event.event_id,"state":"applied"})),
        Ok(_) => failure(StatusCode::CONFLICT, "EVENT_CONFLICT"),
        Err(_) => unavailable(),
    }
}
