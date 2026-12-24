//! Read-only permission checks for an application handling an interactive route delegation.
use super::*;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Permission {
    Server,
    Organization,
    Diagnose,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct SettingsCheck {
    check: Check,
    permission: Permission,
    #[serde(default, deserialize_with = "member_id")]
    member_id: Option<Uuid>,
}

// An absent target is valid for management. An explicit null is never a UUID.
fn member_id<'de, D: serde::Deserializer<'de>>(value: D) -> Result<Option<Uuid>, D::Error> {
    Uuid::deserialize(value).map(Some)
}

// Identity signs the acting Gateway in delegated_by. Administrative routes
// require the configured Gateway even when the workspace has the same actor,
// route and grant. An omitted issuer must never match an omitted claim.
pub(super) fn administrative_gateway(app: &App, claims: &trust::Claims) -> bool {
    app.delegation_issuer.as_deref() == Some(claims.iss.as_str())
        && app.settings_gateway_issuer.as_ref().is_some_and(|id| claims.delegated_by.as_ref() == Some(id))
        && claims.device_protocol.is_none() && claims.device_books.is_none() && claims.delegation_id.is_none()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct DiagnosisGroupAccessCheck {
    check: Check,
    member_id: Uuid,
    group_ids: Vec<String>,
}

// A separate, read-only operation. Only the access decision leaves Authorization.
pub(super) async fn group_access(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    supplied: Result<Json<DiagnosisGroupAccessCheck>, JsonRejection>,
) -> Response {
    decide(&app, &headers, supplied.map(|Json(request)| {
        let diagnosis = SettingsCheck {
            check: request.check, permission: Permission::Diagnose, member_id: Some(request.member_id),
        };
        (diagnosis, Some(request.group_ids))
    })).await
}

pub(super) async fn check(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    supplied: Result<Json<SettingsCheck>, JsonRejection>,
) -> Response {
    decide(&app, &headers, supplied.map(|Json(request)| (request, None))).await
}

async fn decide(
    app: &App,
    headers: &HeaderMap,
    supplied: Result<(SettingsCheck, Option<Vec<String>>), JsonRejection>,
) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let unauthorized = || failure(StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED");
    let denied = || failure(StatusCode::FORBIDDEN, "ACCESS_DENIED");
    let invalid = || failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST");
    let claims = match app.trust.verify(&app.db, headers, "authorization:check").await {
        Ok(Some(claims)) => claims,
        Ok(None) => return unauthorized(),
        Err(_) => return unavailable(),
    };
    let Ok(actor) = Uuid::parse_str(&claims.sub) else { return unauthorized() };
    let Ok((request, group_ids)) = supplied else { return invalid() };
    let route = &request.check;
    if !route.valid() || !identifier(&route.organization_id)
        || matches!(request.permission, Permission::Diagnose) != request.member_id.is_some()
    {
        return invalid();
    }
    if !administrative_gateway(app, &claims)
        || !claims.matches_route(route) || !route.action.starts_with(&format!("{}.", route.resource.owner))
    {
        return denied();
    }
    let org = &claims.organization_id;
    if matches!(request.permission, Permission::Server) && app.settings_admin_organization.as_ref() != Some(org) {
        return denied();
    }
    // One primary snapshot for the route, the independent grant and any diagnostic target.
    let snapshot = sqlx::query_as::<_, (i64, DbJson<Policy>)>(
        "SELECT revision,snapshot FROM organization_policy WHERE organization_id=$1 AND NOT pg_is_in_recovery()",
    ).bind(org).fetch_optional(&app.db).await;
    let (revision, policy) = match snapshot {
        Ok(Some((revision, DbJson(policy)))) if policy.valid(org) => (revision, policy),
        Ok(None) => return denied(),
        _ => return unavailable(),
    };
    let global = |action| policy.permits(actor, &admin::organization_check(org, action), &app.ceiling);
    let authorized = policy.permits(actor, route, &app.ceiling) && match request.permission {
        Permission::Server => global("platform.settings.server.manage"),
        Permission::Organization => policy.permits_organization_settings(actor, route, &app.ceiling),
        Permission::Diagnose => global("platform.settings.diagnose"),
    };
    // The route's private group admission is consulted only for an authorized diagnosis.
    let allowed = if !authorized {
        false
    } else if let Some(ids) = group_ids {
        let Some(member) = request.member_id else { return invalid() };
        let Some(groups) = group_membership::requested(&ids) else { return invalid() };
        let Some(file) = &app.group_check_policy else { return denied() };
        match group_membership::admitted(file, route, &groups, group_membership::Purpose::SettingsDiagnosis) {
            Ok(true) => policy.permits(member, route, &app.ceiling) && !policy.matching_groups(member, &groups).is_empty(),
            Ok(false) => return denied(),
            Err(_) => return unavailable(),
        }
    } else {
        request.member_id.is_none_or(|member| policy.has_member(member))
    };
    let now = Utc::now();
    if now.timestamp() >= claims.exp { return unauthorized() }
    response(StatusCode::OK, json!({"decision":if allowed {"allow"} else {"deny"},
        "policyRevision":revision, "validUntil":now}))
}
