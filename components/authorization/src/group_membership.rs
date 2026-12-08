use std::{collections::HashSet, io::Read, path::Path};

use super::*;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct GroupCheck {
    check: Check,
    group_ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Admission {
    organization_id: String,
    action: String,
    resource: policy::Resource,
    group_ids: HashSet<String>,
}

fn admitted(path: &Path, request: &GroupCheck) -> Result<bool> {
    let mut bytes = Vec::new();
    fs::File::open(path)?.take(128 * 1024 + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 128 * 1024, "group check policy too large");
    let entries: Vec<Admission> = serde_json::from_slice(&bytes)?;
    ensure!(entries.len() <= 128, "too many group check admissions");
    Ok(entries.iter().any(|entry| {
        entry.organization_id == request.check.organization_id
            && entry.action == request.check.action
            && entry.resource == request.check.resource
            && request.group_ids.iter().all(|id| entry.group_ids.contains(id))
    }))
}

pub(super) async fn check(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    supplied: Result<Json<GroupCheck>, JsonRejection>,
) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let claims = match app.trust.verify(&app.db, &headers, "authorization:check").await {
        Ok(Some(claims)) => claims,
        Ok(None) => return failure(StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED"),
        Err(_) => return unavailable(),
    };
    let Ok(actor) = Uuid::parse_str(&claims.sub) else {
        return failure(StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED");
    };
    let Ok(Json(request)) = supplied else {
        return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST");
    };
    let unique: HashSet<_> = request.group_ids.iter().cloned().collect();
    let check = &request.check;
    if !check.valid() || request.group_ids.is_empty() || request.group_ids.len() > 32
        || unique.len() != request.group_ids.len()
        || !request.group_ids.iter().all(|group| policy::bounded(group, 128))
    {
        return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST");
    }
    if claims.organization_id != check.organization_id || check.resource.organization_id != check.organization_id
        || claims.action != check.action || claims.resource_owner != check.resource.owner
        || claims.resource_type != "platform.route" || claims.resource_type != check.resource.r#type
        || claims.resource_id != check.resource.id || claims.capability_version != check.resource.capability_version
    {
        return failure(StatusCode::FORBIDDEN, "ACCESS_DENIED");
    }
    let Some(path) = &app.group_check_policy else {
        return failure(StatusCode::FORBIDDEN, "ACCESS_DENIED");
    };
    match admitted(path, &request) {
        Ok(true) => {}
        Ok(false) => return failure(StatusCode::FORBIDDEN, "ACCESS_DENIED"),
        Err(_) => return unavailable(),
    }
    let snapshot = sqlx::query_as::<_, (i64, DbJson<Policy>)>(
        "SELECT revision,snapshot FROM organization_policy
         WHERE organization_id=$1 AND NOT pg_is_in_recovery()",
    ).bind(&check.organization_id).fetch_optional(&app.db).await;
    let (revision, policy) = match snapshot {
        Ok(Some((revision, DbJson(policy)))) if policy.valid(&check.organization_id) => (revision, policy),
        Ok(None) => return failure(StatusCode::FORBIDDEN, "ACCESS_DENIED"),
        _ => return unavailable(),
    };
    if Utc::now().timestamp() >= claims.exp {
        return failure(StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED");
    }
    if !policy.permits(actor, check, &app.ceiling) {
        return failure(StatusCode::FORBIDDEN, "ACCESS_DENIED");
    }
    let result = policy.matching_groups(actor, &unique);
    response(StatusCode::OK, json!({"matchedGroupIds":result,"policyRevision":revision}))
}
