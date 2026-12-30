//! Grants for calls between applications: request, confirm, list and withdraw (PRD 0100).
//!
//! The Gateway passes a member's delegation for `platform.connections.manage`, which Identity signed over the exact
//! body, and the installations that the Registry named. Only the administrative Gateway can confirm: Identity signs which
//! Gateway asked, and that one runs no module of an application.
use axum::{body::Bytes, extract::{Query, rejection::QueryRejection}};
use serde::{Deserialize, de::DeserializeOwned};

use super::*;

const MANAGE: &str = "platform.connections.manage";
/// Identity answers for at most so many accounts at once.
const MAX_NAMES: usize = 100;
const NAME_TIME: Duration = Duration::from_secs(1);
const MAX_SAFE: i64 = 9_007_199_254_740_991;

fn decided(result: sqlx::Result<Value>) -> Response {
    match result {
        Ok(value) => match value["code"].as_str() {
            None => response(StatusCode::OK, value),
            // The policy changed while the member was checked. Nothing was decided.
            Some("POLICY_CHANGED") => unavailable(),
            Some(code @ "GRANT_UNKNOWN") => failure(StatusCode::NOT_FOUND, code),
            Some(code) => failure(StatusCode::CONFLICT, code),
        },
        Err(_) => unavailable(),
    }
}

struct Administrator {
    id: Uuid,
    organization: String,
    claims: trust::Claims,
    checked: i64,
}

async fn administrator<T: DeserializeOwned>(app: &App, headers: &HeaderMap, bytes: &Bytes)
    -> std::result::Result<(Administrator, T), Response>
{
    let (claims, checked, _) = admin::authorized(app, headers, MANAGE).await?;
    if claims.command_digest != Some(service_calls::digest(bytes)) {
        return Err(failure(StatusCode::FORBIDDEN, "ACCESS_DENIED"));
    }
    let id = Uuid::parse_str(&claims.sub).map_err(|_| unavailable())?;
    let body = serde_json::from_slice(bytes).map_err(|_| failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST"))?;
    Ok((Administrator { id, organization: claims.organization_id.clone(), claims, checked }, body))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Filter {
    consumer: Option<String>,
    /// Only for the administrative Gateway, and only for the list that people read.
    #[serde(default)]
    names: bool,
}

pub(super) async fn list(State(app): State<Arc<App>>, headers: HeaderMap, query: std::result::Result<Query<Filter>, QueryRejection>) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let Some(Query(query)) = query.ok().filter(|query| query.consumer.as_deref().is_none_or(identifier)) else {
        return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST");
    };
    let (claims, _, policy) = match admin::authorized(&app, &headers, MANAGE).await { Ok(value) => value, Err(error) => return error };
    let grants: sqlx::Result<Value> = sqlx::query_scalar("SELECT service_grant_list($1,$2)")
        .bind(&claims.organization_id).bind(&query.consumer).fetch_one(&app.db).await;
    let Ok(grants) = grants else { return unavailable() };
    let mut answer = json!({"grants":grants});
    if query.names && settings::administrative_gateway(&app, &claims) { answer["names"] = names(&app, &policy, &answer["grants"]).await; }
    if Utc::now().timestamp() < claims.exp { response(StatusCode::OK, answer) } else { unavailable() }
}

/// The accounts that asked for these grants, as the administrator sees them who decides: members of the organization now,
/// requests first. Without an answer of Identity the list has only their IDs.
fn requesters(policy: &Policy, grants: &Value) -> Vec<Uuid> {
    let grants = grants.as_array().map_or(&[][..], Vec::as_slice);
    let (open, others): (Vec<_>, Vec<_>) = grants.iter().partition(|grant| grant["state"] == "requested");
    let mut seen = std::collections::HashSet::new();
    open.into_iter().chain(others).filter_map(|grant| Uuid::parse_str(grant["createdBy"].as_str()?).ok())
        .filter(|id| policy.has_member(*id) && seen.insert(*id)).take(MAX_NAMES).collect()
}

async fn names(app: &App, policy: &Policy, grants: &Value) -> Value {
    let Some(broker) = &app.sharing_broker else { return json!({}) };
    let wanted = requesters(policy, grants);
    match tokio::time::timeout(NAME_TIME, broker.display_names(&wanted)).await {
        Ok(Ok(names)) => json!(names),
        _ => json!({}),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Creation {
    request_id: Uuid,
    consumer: String,
    provider: String,
    interface: String,
    major: i32,
    destination_id: String,
    directions: Vec<String>,
    consumer_installation: i64,
    provider_installation: i64,
}

impl Creation {
    fn valid(&self) -> bool {
        [&self.consumer, &self.provider, &self.interface, &self.destination_id].into_iter().all(|id| identifier(id))
            && self.consumer != self.provider && (1..=9999).contains(&self.major)
            && matches!(self.directions.iter().map(String::as_str).collect::<Vec<_>>().as_slice(),
                ["call"] | ["call", "return"] | ["return", "call"])
            && (1..=MAX_SAFE).contains(&self.consumer_installation) && (1..=MAX_SAFE).contains(&self.provider_installation)
    }
}

pub(super) async fn request(State(app): State<Arc<App>>, headers: HeaderMap, bytes: Bytes) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let (who, body) = match administrator::<Creation>(&app, &headers, &bytes).await { Ok(value) => value, Err(error) => return error };
    if !body.valid() { return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST"); }
    let command = json!({"consumer":body.consumer,"provider":body.provider,"interface":body.interface,"major":body.major,
        "destinationId":body.destination_id,"directions":body.directions,"consumerInstallation":body.consumer_installation,
        "providerInstallation":body.provider_installation});
    decided(sqlx::query_scalar("SELECT service_grant_request($1,$2,$3,$4,$5,$6)")
        .bind(&who.organization).bind(who.id).bind(body.request_id).bind(command).bind(who.claims.exp).bind(who.checked)
        .fetch_one(&app.db).await)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Confirmation {
    grant_id: Uuid,
    revision: i64,
    consumer_installation: i64,
    provider_installation: i64,
}

pub(super) async fn confirm(State(app): State<Arc<App>>, headers: HeaderMap, bytes: Bytes) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let (who, body) = match administrator::<Confirmation>(&app, &headers, &bytes).await { Ok(value) => value, Err(error) => return error };
    if !settings::administrative_gateway(&app, &who.claims) { return failure(StatusCode::FORBIDDEN, "ACCESS_DENIED"); }
    if !(1..=MAX_SAFE).contains(&body.revision) { return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST"); }
    decided(sqlx::query_scalar("SELECT service_grant_confirm($1,$2,$3,$4,$5,$6,$7,$8)")
        .bind(&who.organization).bind(who.id).bind(body.grant_id).bind(body.revision).bind(body.consumer_installation)
        .bind(body.provider_installation).bind(who.claims.exp).bind(who.checked).fetch_one(&app.db).await)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Withdrawal {
    grant_id: Uuid,
    revision: i64,
}

pub(super) async fn withdraw(State(app): State<Arc<App>>, headers: HeaderMap, bytes: Bytes) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let (who, body) = match administrator::<Withdrawal>(&app, &headers, &bytes).await { Ok(value) => value, Err(error) => return error };
    decided(sqlx::query_scalar("SELECT service_grant_withdraw($1,$2,$3,$4,$5,$6)")
        .bind(&who.organization).bind(who.id).bind(body.grant_id).bind(body.revision).bind(who.claims.exp).bind(who.checked)
        .fetch_one(&app.db).await)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_asked_once_for_members_with_requests_first() {
        let id = |number: u128| Uuid::from_u128(number);
        let policy: Policy = serde_json::from_value(json!({"organization":{},"groups":{},"entitlements":[],
            "members":(1..=200).map(|number| (id(number).to_string(), json!({"groupIds":[],"scopes":{}})))
                .collect::<serde_json::Map<_, _>>()})).unwrap();
        let grant = |state: &str, number: u128| json!({"state":state,"createdBy":id(number).to_string()});
        assert_eq!(requesters(&policy, &json!([grant("active", 1), grant("requested", 2), grant("requested", 999), grant("active", 2)])),
            [id(2), id(1)]);
        assert_eq!(requesters(&policy, &(1..=200).map(|number| grant("active", number)).collect()).len(), MAX_NAMES);
        assert!(requesters(&policy, &json!([{"state":"requested","createdBy":"someone"}])).is_empty());
    }
}
