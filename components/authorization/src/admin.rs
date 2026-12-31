use super::*;
use serde::Deserialize;

const REMOVE: &str = "platform.groups.remove";
const CREATE: &str = "platform.groups.create";
const REVIEW_RULES: &str = "platform.groups.permissions.read";
const MANAGE_ACCESS: &str = "platform.application-access.manage";
/// Admitting an installed plugin's route actions belongs to whoever may install plugins (PRD 0031 increment 6).
const INSTALL_PLUGINS: &str = "platform.plugins.install";

#[derive(Deserialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
pub struct AccessMutation {
    organization_id: String,
    revision: i64,
    request_id: Uuid,
    change: policy::AccessChange,
}

pub async fn application_access(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    match authorized(&app,&headers,MANAGE_ACCESS).await {
        Ok((claims,revision,policy)) if Utc::now().timestamp()<claims.exp => {
            let Ok(actor) = Uuid::parse_str(&claims.sub) else { return unavailable() };
            let ids = policy.member_ids();
            let named = &ids[..ids.len().min(LISTED_MEMBERS)];
            // Names are a help. Without Identity the page still shows and withdraws access.
            let names = match &app.sharing_broker { Some(broker) => broker.member_names(named).await, None => Default::default() };
            let members: Vec<_> = named.iter().map(|id| {
                let mut member = json!({"memberId":id,"access":listed(policy.member_access(*id))});
                if let Some(name) = names.get(id) { member["displayName"] = json!(name); }
                member
            }).collect();
            let groups: Vec<_> = policy.application_groups().into_iter()
                .map(|id| json!({"groupId":id,"access":listed(policy.group_access(id)),
                    "own":policy.holds_group(actor,id)})).collect();
            response(StatusCode::OK,json!({"revision":revision,"roles":policy.application_roles(),
                "editableRoles":policy.editable_roles(actor),"assignedRoles":policy.assigned_roles(actor),
                "memberCount":ids.len(),"members":members,"groups":groups}))
        }
        Ok(_) => unavailable(),
        Err(error) => error,
    }
}

/// Most members one answer lists.
const LISTED_MEMBERS: usize = 500;

fn listed(access: Vec<(&str, &str, &str)>) -> Vec<Value> {
    access.into_iter().map(|(action,owner,id)| json!({"action":action,"owner":owner,"resourceId":id})).collect()
}

pub async fn change_access(State(app): State<Arc<App>>, headers: HeaderMap,
    supplied: Result<Json<AccessMutation>,JsonRejection>) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let Ok(Json(body)) = supplied else { return failure(StatusCode::BAD_REQUEST,"INVALID_REQUEST"); };
    if !(1..=9_007_199_254_740_991).contains(&body.revision) {
        return failure(StatusCode::BAD_REQUEST,"INVALID_REQUEST");
    }
    let (claims,checked,mut policy) = match authorized(&app,&headers,MANAGE_ACCESS).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    let Ok(actor) = Uuid::parse_str(&claims.sub) else { return unavailable() };
    if body.organization_id!=claims.organization_id ||
        !policy.allows_access_change(actor,&body.organization_id,&body.change,&app.ceiling) {
        return failure(StatusCode::FORBIDDEN,"ACCESS_DENIED");
    }
    let statement = if matches!(body.change, policy::AccessChange::Access {..}) {
        "SELECT change_permission_access($1,$2,$3,$4,$5,$6,$7)"
    } else { "SELECT change_application_access($1,$2,$3,$4,$5,$6,$7)" };
    let saved = sqlx::query_scalar::<_,Option<i64>>(statement)
        .bind(&body.organization_id).bind(actor).bind(body.request_id).bind(DbJson(&body.change))
        .bind(body.revision).bind(claims.exp).bind(checked).fetch_one(&app.db).await;
    match saved {
        Ok(Some(revision)) => response(StatusCode::OK,json!({"revision":revision})),
        Ok(None) => failure(StatusCode::CONFLICT,"POLICY_CONFLICT"),
        Err(_) => unavailable(),
    }
}

/// Whether the installation lets administrators admit plugin actions, and the groups a plugin's routes may be opened
/// by: every existing group without reserved rules.
pub async fn application_actions(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    match authorized(&app,&headers,INSTALL_PLUGINS).await {
        Ok((claims,revision,policy)) => match tokio::try_join!(set_aside(&app.db,&claims.organization_id),
            set_aside_connections(&app.db,&claims.organization_id), replaceable(&app.db,&claims.organization_id)) {
            Ok((waiting,connections,replaceable)) if Utc::now().timestamp()<claims.exp => response(StatusCode::OK,json!({"revision":revision,
                "administratorApproved":app.ceiling.approves_application_actions(),
                "groups":policy.application_groups(),"setAside":waiting,"setAsideConnections":connections,
                "replaceable":replaceable})),
            _ => unavailable(),
        },
        Err(error) => error,
    }
}

/// What the uninstallation of each plugin set aside, for the review of its next installation: which permissions, for
/// which groups, and for how many members by name.
async fn set_aside(db: &PgPool, org: &str) -> sqlx::Result<Vec<Value>> {
    let rows = sqlx::query_as::<_, (String, String, Vec<String>, i64)>("SELECT plugin_id,action,
            coalesce(array_agg(DISTINCT coalesce(item->>'id',item#>>'{rule,groupId}') ORDER BY coalesce(item->>'id',item#>>'{rule,groupId}'))
                FILTER (WHERE item->>'kind'='group' OR item#>>'{rule,groupId}' IS NOT NULL),'{}'),
            count(DISTINCT coalesce(item->>'id',item#>>'{rule,actorId}'))
                FILTER (WHERE item->>'kind'='member' OR item#>>'{rule,actorId}' IS NOT NULL)
        FROM permission_set_aside WHERE organization_id=$1 AND reason='uninstalled' AND NOT pg_is_in_recovery()
        GROUP BY plugin_id,action ORDER BY plugin_id,action LIMIT 512")
        .bind(org).fetch_all(db).await?;
    Ok(rows.into_iter().map(|(plugin,action,groups,members)| json!({"pluginId":plugin,"action":action,
        "groupCount":groups.len(),"groups":groups.into_iter().take(20).collect::<Vec<_>>(),"memberCount":members})).collect())
}

/// How many confirmed connections to other applications the uninstallation of each plugin set aside. The same answer
/// decides about them.
async fn set_aside_connections(db: &PgPool, org: &str) -> sqlx::Result<Vec<Value>> {
    let rows = sqlx::query_as::<_, (String, i64)>("SELECT plugin_id,connections FROM service_grants_set_aside($1)
        WHERE NOT pg_is_in_recovery()").bind(org).fetch_all(db).await?;
    Ok(rows.into_iter().map(|(plugin,count)| json!({"pluginId":plugin,"count":count})).collect())
}

/// The permissions that a release withdrew from people who had them, and that no replacement was confirmed for.
async fn replaceable(db: &PgPool, org: &str) -> sqlx::Result<Vec<Value>> {
    let rows = sqlx::query_as::<_, (String, String, bool)>("SELECT s.plugin_id,s.action,bool_and(s.declined) FROM permission_set_aside s
        WHERE s.organization_id=$1 AND s.reason='release' AND s.item->>'kind' IN ('member','group','entitlement')
            AND NOT pg_is_in_recovery() AND NOT EXISTS (
            SELECT FROM permission_replacement r WHERE r.organization_id=s.organization_id AND r.plugin_id=s.plugin_id
                AND r.from_action=s.action)
        GROUP BY s.plugin_id,s.action ORDER BY s.plugin_id,s.action LIMIT 512")
        .bind(org).fetch_all(db).await?;
    Ok(rows.into_iter().map(|(plugin,action,declined)|
        json!({"pluginId":plugin,"action":action,"declined":declined})).collect())
}

pub async fn admit_actions(State(app): State<Arc<App>>, headers: HeaderMap,
    supplied: Result<Json<AccessMutation>,JsonRejection>) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let Ok(Json(body)) = supplied else { return failure(StatusCode::BAD_REQUEST,"INVALID_REQUEST"); };
    if !(1..=9_007_199_254_740_991).contains(&body.revision) {
        return failure(StatusCode::BAD_REQUEST,"INVALID_REQUEST");
    }
    let (claims,checked,policy) = match authorized(&app,&headers,INSTALL_PLUGINS).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    let Ok(actor) = Uuid::parse_str(&claims.sub) else { return unavailable() };
    let (allowed, statement) = match &body.change {
        policy::AccessChange::DecideSetAside {plugin,actions,..} =>
            (Policy::allows_set_aside_decision(plugin,actions),"SELECT decide_set_aside($1,$2,$3,$4,$5,$6,$7)"),
        policy::AccessChange::ReplaceActions {plugin,replacements,..} =>
            (policy.allows_replacement(&body.organization_id,plugin,replacements,&app.ceiling),
             "SELECT replace_permissions($1,$2,$3,$4,$5,$6,$7)"),
        change => (policy.allows_action_admission(&body.organization_id,change,&app.ceiling),
            "SELECT admit_application_actions($1,$2,$3,$4,$5,$6,$7)"),
    };
    if body.organization_id!=claims.organization_id || !allowed {
        return failure(StatusCode::FORBIDDEN,"ACCESS_DENIED");
    }
    let saved = sqlx::query_scalar::<_,Option<i64>>(statement)
        .bind(&body.organization_id).bind(actor).bind(body.request_id).bind(DbJson(&body.change))
        .bind(body.revision).bind(claims.exp).bind(checked).fetch_one(&app.db).await;
    match saved {
        Ok(Some(revision)) => response(StatusCode::OK,json!({"revision":revision})),
        Ok(None) => failure(StatusCode::CONFLICT,"POLICY_CONFLICT"),
        Err(_) => unavailable(),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct GroupRulesQuery {
    group_id: Option<String>,
}

pub async fn group_rules(State(app): State<Arc<App>>, headers: HeaderMap,
    query: Result<axum::extract::Query<GroupRulesQuery>, axum::extract::rejection::QueryRejection>) -> Response
{
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let Ok(axum::extract::Query(query)) = query else { return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST") };
    let (claims, revision, policy) = match authorized(&app, &headers, REVIEW_RULES).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    if Utc::now().timestamp() >= claims.exp { return unavailable(); }
    match query.group_id.as_deref() {
        None => response(StatusCode::OK, json!({"revision":revision,"groups":policy.group_ids()})),
        Some(group) if !policy::bounded(group, 128) => failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST"),
        Some(group) => match policy.group_rules(group) {
            Some((allow,deny)) => response(StatusCode::OK,
                json!({"revision":revision,"groupId":group,"allow":allow,"deny":deny,
                    "access":listed(policy.group_access(group))})),
            None => failure(StatusCode::NOT_FOUND, "GROUP_NOT_FOUND"),
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct GroupMutation {
    organization_id: String,
    group_id: String,
    revision: i64,
    request_id: Uuid,
}

pub async fn groups(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let (claims, revision, policy) = match authorized(&app, &headers, CREATE).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    if Utc::now().timestamp() >= claims.exp { return unavailable(); }
    let Ok(actor) = Uuid::parse_str(&claims.sub) else { return unavailable() };
    let can_remove = policy.permits(actor, &organization_check(&claims.organization_id, REMOVE), &app.ceiling);
    let can_manage = policy.permits(actor, &organization_check(&claims.organization_id, MANAGE_MEMBERS), &app.ceiling);
    response(StatusCode::OK, json!({"revision":revision,"groups":policy.group_ids(),
        "canRemove":can_remove,"removable":if can_remove { policy.removable_groups() } else { Vec::new() },
        "membershipGroups":if can_manage { policy.neutral_groups() } else { Vec::new() }}))
}

const MANAGE_MEMBERS: &str = "platform.groups.members.manage";

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct MembershipMutation {
    organization_id: String,
    group_id: String,
    member_id: Uuid,
    assigned: bool,
    revision: i64,
    request_id: Uuid,
}

pub async fn set_membership(State(app): State<Arc<App>>, headers: HeaderMap,
    supplied: Result<Json<MembershipMutation>, JsonRejection>) -> Response
{
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let Ok(Json(body)) = supplied else { return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST"); };
    if !valid_mutation(&body.group_id, body.revision) {
        return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST");
    }
    let (claims, checked, _) = match authorized(&app, &headers, MANAGE_MEMBERS).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    if body.organization_id != claims.organization_id {
        return failure(StatusCode::FORBIDDEN, "ACCESS_DENIED");
    }
    let Ok(actor) = Uuid::parse_str(&claims.sub) else { return unavailable() };
    match sqlx::query_scalar::<_, Option<i64>>("SELECT set_neutral_group_membership($1,$2,$3,$4,$5,$6,$7,$8,$9)")
        .bind(&body.organization_id).bind(actor).bind(body.request_id).bind(&body.group_id)
        .bind(body.member_id).bind(body.assigned).bind(body.revision).bind(claims.exp)
        .bind(checked).fetch_one(&app.db).await
    {
        Ok(Some(revision)) => response(StatusCode::OK, json!({"groupId":body.group_id,"revision":revision})),
        Ok(None) => failure(StatusCode::CONFLICT, "POLICY_CONFLICT"),
        Err(_) => unavailable(),
    }
}

fn valid_mutation(group_id: &str, revision: i64) -> bool {
    (1..=9_007_199_254_740_991).contains(&revision)
        && !group_id.is_empty() && group_id.len() <= 64 && !group_id.starts_with('-')
        && group_id.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

pub(super) fn organization_check(org: &str, action: &str) -> Check {
    Check {organization_id:org.into(), action:action.into(), resource:policy::Resource {
        organization_id:org.into(), owner:"fp.authorization".into(), r#type:"platform.organization".into(),
        id:org.into(), capability_version:"1.0.0".into(),
    }}
}

pub(super) async fn authorized(app: &App, headers: &HeaderMap, action: &str)
    -> std::result::Result<(trust::Claims, i64, Policy), Response>
{
    let denied = || failure(StatusCode::FORBIDDEN, "ACCESS_DENIED");
    let claims = app.trust.verify(&app.db, headers, "authorization:check").await
        .map_err(|_| unavailable())?.ok_or_else(denied)?;
    let actor = Uuid::parse_str(&claims.sub).map_err(|_| denied())?;
    if claims.action != action || claims.resource_owner != "fp.authorization"
        || claims.resource_type != "platform.organization" || claims.resource_id != claims.organization_id
        || claims.capability_version != "1.0.0" || !identifier(&claims.organization_id) {
        return Err(denied());
    }
    let org = claims.organization_id.clone();
    let (revision, DbJson(policy)) = sqlx::query_as::<_, (i64, DbJson<Policy>)>(
        "SELECT revision,snapshot FROM organization_policy WHERE organization_id=$1 AND NOT pg_is_in_recovery()")
        .bind(&org).fetch_optional(&app.db).await.map_err(|_| unavailable())?.ok_or_else(denied)?;
    if !policy.valid(&org) || !policy.permits(actor, &organization_check(&org, action), &app.ceiling) { return Err(denied()); }
    Ok((claims, revision, policy))
}

pub async fn create(State(app): State<Arc<App>>, headers: HeaderMap,
    supplied: Result<Json<GroupMutation>, JsonRejection>) -> Response
{
    mutate(app, headers, supplied, CREATE,
        "SELECT create_empty_group($1,$2,$3,$4,$5,$6,$7)").await
}

pub async fn remove(State(app): State<Arc<App>>, headers: HeaderMap,
    supplied: Result<Json<GroupMutation>, JsonRejection>) -> Response
{
    mutate(app, headers, supplied, REMOVE,
        "SELECT remove_empty_group($1,$2,$3,$4,$5,$6,$7)").await
}

async fn mutate(app: Arc<App>, headers: HeaderMap, supplied: Result<Json<GroupMutation>, JsonRejection>,
    action: &str, statement: &str) -> Response
{
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let Ok(Json(body)) = supplied else { return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST") };
    let (claims, current_revision, _) = match authorized(&app, &headers, action).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    if body.organization_id != claims.organization_id {
        return failure(StatusCode::FORBIDDEN, "ACCESS_DENIED");
    }
    if !valid_mutation(&body.group_id, body.revision) {
        return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST");
    }
    let Ok(actor) = Uuid::parse_str(&claims.sub) else { return unavailable() };
    let saved = sqlx::query_scalar::<_, Option<i64>>(statement)
        .bind(&body.organization_id).bind(actor).bind(body.request_id).bind(&body.group_id)
        .bind(body.revision).bind(claims.exp).bind(current_revision).fetch_one(&app.db).await;
    match saved {
        Ok(Some(revision)) => response(StatusCode::OK, json!({"groupId":body.group_id,"revision":revision})),
        Ok(None) => failure(StatusCode::CONFLICT, "POLICY_CONFLICT"),
        Err(_) => unavailable(),
    }
}

const MANAGE_PROFILE: &str = "platform.organizations.profile.manage";

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ProfileMutation {
    organization_id: String,
    display_name: String,
    revision: i64,
    request_id: Uuid,
}

pub async fn profile(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable(); };
    let (claims, revision, _) = match authorized(&app, &headers, MANAGE_PROFILE).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    let name = sqlx::query_scalar::<_, Option<String>>(
        "SELECT display_name FROM organization_policy WHERE organization_id=$1 AND revision=$2 AND NOT pg_is_in_recovery()")
        .bind(&claims.organization_id).bind(revision).fetch_optional(&app.db).await;
    match name {
        Ok(Some(name)) if Utc::now().timestamp() < claims.exp =>
            response(StatusCode::OK, json!({"revision":revision,"displayName":name})),
        _ => unavailable(),
    }
}

pub async fn set_profile(State(app): State<Arc<App>>, headers: HeaderMap,
    supplied: Result<Json<ProfileMutation>, JsonRejection>) -> Response
{
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable(); };
    let Ok(Json(body)) = supplied else { return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST"); };
    if !(1..=9_007_199_254_740_991).contains(&body.revision)
        || !(1..=120).contains(&body.display_name.chars().count())
        || body.display_name.trim() != body.display_name
        || body.display_name.chars().any(char::is_control)
    {
        return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST");
    }
    let (claims, checked, _) = match authorized(&app, &headers, MANAGE_PROFILE).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    if body.organization_id != claims.organization_id {
        return failure(StatusCode::FORBIDDEN, "ACCESS_DENIED");
    }
    let Ok(actor) = Uuid::parse_str(&claims.sub) else { return unavailable(); };
    match sqlx::query_scalar::<_, Option<i64>>("SELECT update_organization_profile($1,$2,$3,$4,$5,$6,$7)")
        .bind(&body.organization_id).bind(actor).bind(body.request_id).bind(&body.display_name)
        .bind(body.revision).bind(claims.exp).bind(checked).fetch_one(&app.db).await
    {
        Ok(Some(revision)) => response(StatusCode::OK, json!({"revision":revision,"displayName":body.display_name})),
        Ok(None) => failure(StatusCode::CONFLICT, "POLICY_CONFLICT"),
        Err(_) => unavailable(),
    }
}


async fn server_admin(app: &App, headers: &HeaderMap)
    -> std::result::Result<(trust::Claims, Uuid, i64), Response>
{
    let (claims, checked, _) = authorized(app, headers, "platform.settings.server.manage").await?;
    if app.settings_admin_organization.as_deref() != Some(claims.organization_id.as_str())
        || trust::workload_issuer(&claims.iss) {
        return Err(failure(StatusCode::FORBIDDEN, "ACCESS_DENIED"));
    }
    let actor = Uuid::parse_str(&claims.sub).map_err(|_| unavailable())?;
    Ok((claims, actor, checked))
}

/// Authorize the Gateway's server sign-in request before it reaches Identity.
/// An organization grant outside the installation authority cannot approve it.
pub async fn server_sign_in_access(State(app): State<Arc<App>>, headers: HeaderMap,
    bytes: axum::body::Bytes) -> Response {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    use sha2::{Digest, Sha256};
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let (claims, _, _) = match server_admin(&app, &headers).await {
        Ok(value) => value, Err(error) => return error,
    };
    let digest = (!bytes.is_empty()).then(|| URL_SAFE_NO_PAD.encode(Sha256::digest(&bytes)));
    if !settings::administrative_gateway(&app, &claims)
        || claims.command_digest != digest || Utc::now().timestamp() >= claims.exp {
        return failure(StatusCode::FORBIDDEN, "ACCESS_DENIED");
    }
    response(StatusCode::OK,json!({"decision":"allow"}))
}

pub async fn server_appearance(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable(); };
    let (claims, _, checked) = match server_admin(&app, &headers).await {
        Ok(value) => value, Err(error) => return error,
    };
    match sqlx::query_as::<_, (i64, Option<Value>)>("SELECT s.revision, s.appearance
        FROM server_appearance s CROSS JOIN organization_policy p
        WHERE p.organization_id=$1 AND p.revision=$2 AND NOT pg_is_in_recovery()")
        .bind(&claims.organization_id).bind(checked).fetch_optional(&app.db).await {
        Ok(Some((revision, appearance))) if Utc::now().timestamp() < claims.exp =>
            response(StatusCode::OK, json!({"revision":revision,"appearance":appearance})),
        _ => unavailable(),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ServerAppearanceMutation {
    revision: i64,
    request_id: Uuid,
    appearance: Value,
}

pub async fn set_server_appearance(State(app): State<Arc<App>>, headers: HeaderMap,
    bytes: axum::body::Bytes) -> Response {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    use sha2::{Digest, Sha256};
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable(); };
    let (claims, actor, checked) = match server_admin(&app, &headers).await {
        Ok(value) => value, Err(error) => return error,
    };
    if claims.command_digest.as_deref() != Some(URL_SAFE_NO_PAD.encode(Sha256::digest(&bytes)).as_str()) {
        return failure(StatusCode::FORBIDDEN, "ACCESS_DENIED");
    }
    let Ok(body) = serde_json::from_slice::<ServerAppearanceMutation>(&bytes) else {
        return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST");
    };
    let proposed = (!body.appearance.is_null()).then_some(&body.appearance);
    if !(0..9_007_199_254_740_991).contains(&body.revision)
        || proposed.is_some_and(|v| !valid_appearance(v) || v["branding"].is_null()) {
        return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST");
    }
    match sqlx::query_scalar::<_, Option<i64>>("SELECT update_server_appearance($1,$2,$3,$4,$5,$6,$7)")
        .bind(&claims.organization_id).bind(actor).bind(body.request_id).bind(proposed)
        .bind(body.revision).bind(claims.exp).bind(checked).fetch_one(&app.db).await {
        Ok(Some(revision)) => response(StatusCode::OK, json!({"revision":revision,"appearance":body.appearance})),
        Ok(None) => failure(StatusCode::CONFLICT, "POLICY_CONFLICT"),
        Err(_) => unavailable(),
    }
}

pub(crate) fn valid_appearance(appearance: &Value) -> bool {
    appearance.as_object().is_some_and(|value| value.len() == 2
        && value.get("allowOverrides").is_some_and(Value::is_boolean)
        && value.get("branding").is_some_and(|theme| theme.is_null() || super::appearance::valid_theme(theme)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct AppearanceMutation {
    organization_id: String,
    appearance: Value,
    revision: i64,
    request_id: Uuid,
}

pub async fn appearance(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable(); };
    let (claims, revision, _) = match authorized(&app, &headers, MANAGE_PROFILE).await {
        Ok(value) => value, Err(error) => return error,
    };
    match sqlx::query_scalar::<_, Option<Value>>("SELECT appearance FROM organization_policy
        WHERE organization_id=$1 AND revision=$2 AND NOT pg_is_in_recovery()")
        .bind(&claims.organization_id).bind(revision).fetch_optional(&app.db).await {
        Ok(Some(value)) if Utc::now().timestamp() < claims.exp => response(StatusCode::OK,
            json!({"revision":revision,"appearance":value.unwrap_or_else(|| json!({"branding":null,"allowOverrides":true}))})),
        _ => unavailable(),
    }
}

pub async fn set_appearance(State(app): State<Arc<App>>, headers: HeaderMap,
    supplied: Result<Json<AppearanceMutation>, JsonRejection>) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable(); };
    let Ok(Json(body)) = supplied else { return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST"); };
    if !(1..=9_007_199_254_740_991).contains(&body.revision)
        || !valid_appearance(&body.appearance) {
        return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST");
    }
    let (claims, checked, _) = match authorized(&app, &headers, MANAGE_PROFILE).await {
        Ok(value) => value, Err(error) => return error,
    };
    if body.organization_id != claims.organization_id { return failure(StatusCode::FORBIDDEN, "ACCESS_DENIED"); }
    let Ok(actor) = Uuid::parse_str(&claims.sub) else { return unavailable(); };
    match sqlx::query_scalar::<_, Option<i64>>("SELECT update_organization_appearance($1,$2,$3,$4,$5,$6,$7)")
        .bind(&body.organization_id).bind(actor).bind(body.request_id).bind(&body.appearance)
        .bind(body.revision).bind(claims.exp).bind(checked).fetch_one(&app.db).await {
        Ok(Some(revision)) => response(StatusCode::OK, json!({"revision":revision,"appearance":body.appearance})),
        Ok(None) => failure(StatusCode::CONFLICT, "POLICY_CONFLICT"),
        Err(_) => unavailable(),
    }
}

const REMOVE_MEMBER: &str = "platform.organizations.members.remove";

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct MemberMutation {
    organization_id: String,
    member_id: Uuid,
    revision: i64,
    request_id: Uuid,
}

pub async fn members(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable(); };
    let (claims, revision, policy) = match authorized(&app, &headers, REMOVE_MEMBER).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    let Ok(actor) = Uuid::parse_str(&claims.sub) else { return unavailable(); };
    if Utc::now().timestamp() >= claims.exp { return unavailable(); }
    response(StatusCode::OK, json!({"revision":revision,"removableMembers":policy.removable_members(actor)}))
}

const ADD_MEMBER: &str = "platform.organizations.members.add";

pub async fn member_addition(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable(); };
    match authorized(&app, &headers, ADD_MEMBER).await {
        Ok((claims, revision, _)) if Utc::now().timestamp() < claims.exp =>
            response(StatusCode::OK, json!({"revision":revision})),
        Ok(_) => unavailable(),
        Err(error) => error,
    }
}

pub async fn add_member(State(app): State<Arc<App>>, headers: HeaderMap,
    supplied: Result<Json<MemberMutation>, JsonRejection>) -> Response
{
    change_member(app, headers, supplied, ADD_MEMBER,
        "SELECT add_neutral_member($1,$2,$3,$4,$5,$6,$7)").await
}

pub async fn remove_member(State(app): State<Arc<App>>, headers: HeaderMap,
    supplied: Result<Json<MemberMutation>, JsonRejection>) -> Response
{
    change_member(app, headers, supplied, REMOVE_MEMBER,
        "SELECT remove_neutral_member($1,$2,$3,$4,$5,$6,$7)").await
}

async fn change_member(app: Arc<App>, headers: HeaderMap,
    supplied: Result<Json<MemberMutation>, JsonRejection>, action: &str, statement: &str) -> Response
{
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable(); };
    let Ok(Json(body)) = supplied else { return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST"); };
    if !(1..=9_007_199_254_740_991).contains(&body.revision) {
        return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST");
    }
    let (claims, checked, _) = match authorized(&app, &headers, action).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    if body.organization_id != claims.organization_id {
        return failure(StatusCode::FORBIDDEN, "ACCESS_DENIED");
    }
    if action == ADD_MEMBER && !claims.membership.as_ref().is_some_and(|proof| {
        proof.account_id == body.member_id && proof.request_id == body.request_id
            && proof.revision == body.revision && proof.eligible
    }) {
        return failure(StatusCode::CONFLICT, "POLICY_CONFLICT");
    }
    let Ok(actor) = Uuid::parse_str(&claims.sub) else { return unavailable(); };
    match sqlx::query_scalar::<_, Option<i64>>(statement)
        .bind(&body.organization_id).bind(actor).bind(body.request_id).bind(body.member_id)
        .bind(body.revision).bind(claims.exp).bind(checked).fetch_one(&app.db).await
    {
        Ok(Some(revision)) => response(StatusCode::OK, json!({"revision":revision,"memberId":body.member_id})),
        Ok(None) => failure(StatusCode::CONFLICT, "POLICY_CONFLICT"),
        Err(_) => unavailable(),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct InvitedMember {
    organization_id: String,
    member_id: Uuid,
    request_id: Uuid,
}

/// Admits the account that completed an organization invitation (PRD 0008). Identity delivers it with a delegation
/// proof naming the administrator who issued the invitation; that administrator must still hold
/// `platform.organizations.members.add` now. The invitation's request ID makes delivery idempotent.
pub async fn admit_invited_member(State(app): State<Arc<App>>, headers: HeaderMap,
    supplied: Result<Json<InvitedMember>, JsonRejection>) -> Response
{
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable(); };
    let Ok(Json(body)) = supplied else { return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST"); };
    // An untrusted proof is retried by the caller (401); only a policy refusal is final (403).
    match app.trust.verify(&app.db, &headers, "authorization:check").await {
        Ok(Some(_)) => {}
        Ok(None) => return failure(StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED"),
        Err(_) => return unavailable(),
    }
    let (claims, checked, _) = match authorized(&app, &headers, ADD_MEMBER).await {
        Ok(value) => value,
        Err(error) => return error,
    };
    if body.organization_id != claims.organization_id || !claims.membership.as_ref().is_some_and(|proof|
        proof.account_id == body.member_id && proof.request_id == body.request_id && proof.eligible) {
        return failure(StatusCode::FORBIDDEN, "ACCESS_DENIED");
    }
    let Ok(inviter) = Uuid::parse_str(&claims.sub) else { return unavailable(); };
    match sqlx::query_as::<_, (String, Option<i64>)>("SELECT outcome,revision FROM admit_invited_member($1,$2,$3,$4,$5,$6)")
        .bind(&body.organization_id).bind(inviter).bind(body.request_id).bind(body.member_id)
        .bind(claims.exp).bind(checked).fetch_one(&app.db).await
    {
        Ok((outcome, Some(revision))) if outcome == "admitted" =>
            response(StatusCode::OK, json!({"revision":revision,"memberId":body.member_id})),
        Ok((outcome, _)) if outcome == "denied" => failure(StatusCode::CONFLICT, "POLICY_CONFLICT"),
        _ => unavailable(),
    }
}
