use super::*;
use axum::body::Bytes;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Request {
    handle: String,
    account_id: Uuid,
    change: Option<Change>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Change {
    enabled: bool,
    revision: i64,
    request_id: Uuid,
}

async fn command_expiry(app: &App, headers: &HeaderMap, bytes: &[u8])
    -> std::result::Result<DateTime<Utc>, Response>
{
    scoped_command_expiry(app,headers,bytes,"identity:administer-accounts").await
}

async fn scoped_command_expiry(app: &App, headers: &HeaderMap, bytes: &[u8], scope: &str)
    -> std::result::Result<DateTime<Utc>, Response>
{
    let claims = match app.trust.verify(&app.db, headers, scope).await {
        Ok(Some(claims)) if claims.sub == claims.iss && claims.exp - claims.iat <= 5 => claims,
        Ok(_) => return Err(unauthorized()),
        Err(_) => return Err(unavailable()),
    };
    let body_digest = URL_SAFE_NO_PAD.encode(Sha256::digest(bytes));
    if claims.account_command_digest.as_deref() != Some(&body_digest) { return Err(unauthorized()); }
    DateTime::from_timestamp(claims.exp, 0).ok_or_else(unauthorized)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
struct Authentication {
    handle: String,
    organization_id: String,
    change: Option<ProviderPolicyChange>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
struct ProviderPolicyChange {
    restricted: bool,
    allowed_providers: Vec<String>,
    revision: i64,
    request_id: Uuid,
    confirmation: Option<String>,
}

pub async fn organization_authentication(State(app): State<Arc<App>>, headers: HeaderMap, bytes: Bytes) -> Response {
    authentication(&app,headers,bytes,false).await
}

pub async fn server_authentication(State(app): State<Arc<App>>, headers: HeaderMap, bytes: Bytes) -> Response {
    authentication(&app,headers,bytes,true).await
}

// The endpoint, never a JSON field, selects the required administrative signer scope.
async fn authentication(app: &App, headers: HeaderMap, bytes: Bytes, server: bool) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let scope = if server { "identity:administer-server-provider-policy" } else { "identity:administer-provider-policy" };
    let expires = match scoped_command_expiry(app,&headers,&bytes,scope).await {
        Ok(expires) => expires,
        Err(response) => return response,
    };
    let Ok(body) = serde_json::from_slice::<Authentication>(&bytes) else { return invalid(); };
    let Some(handle) = session_digest(&body.handle) else { return invalid(); };
    if !identifier(&body.organization_id) { return invalid(); }
    let org = body.organization_id;
    let denied = || failure(StatusCode::FORBIDDEN,"ACCESS_DENIED");
    if let Some(mut change) = body.change {
        if !(0..=9_007_199_254_740_991).contains(&change.revision) || change.allowed_providers.len()>128
            || change.allowed_providers.iter().any(|id| !identifier(id)) { return invalid(); }
        change.allowed_providers.sort_unstable();
        if change.allowed_providers.windows(2).any(|ids| ids[0]==ids[1]) { return invalid(); }
        if server {
            if change.restricted == change.allowed_providers.is_empty()
                || change.confirmation.as_ref().is_some_and(|key| key.len()!=64 || !key.bytes().all(|b| b.is_ascii_hexdigit())) {
                return invalid();
            }
            let result: Result<Value,_> = sqlx::query_scalar("SELECT update_server_auth_policy($1,$2,$3,$4,$5,$6,$7)")
                .bind(handle.as_slice()).bind(&org).bind(&change.allowed_providers).bind(change.request_id)
                .bind(change.revision).bind(change.confirmation).bind(expires).fetch_one(&app.db).await;
            return match result {
                Ok(value) if value["revision"].is_u64() => response(StatusCode::OK,value),
                Ok(value) if value["code"]=="ACCESS_DENIED" => denied(),
                Ok(value) if value["code"].is_string() => response(StatusCode::CONFLICT,value),
                _ => unavailable(),
            };
        }
        if change.confirmation.is_some() { return invalid(); }
        let result = sqlx::query_as::<_,(String,Option<i64>)>(
            "SELECT outcome,revision FROM update_organization_auth_policy($1,$2,$3,$4,$5,$6,$7)")
            .bind(handle.as_slice()).bind(&org).bind(change.restricted).bind(&change.allowed_providers)
            .bind(change.request_id).bind(change.revision).bind(expires).fetch_one(&app.db).await;
        return match result {
            Ok((outcome,Some(revision))) if outcome=="saved" => response(StatusCode::OK,json!({"revision":revision})),
            Ok((outcome,_)) if outcome=="conflict" => failure(StatusCode::CONFLICT,"AUTHENTICATION_POLICY_CONFLICT"),
            Ok((outcome,_)) if outcome=="limit" => failure(StatusCode::CONFLICT,"LIMIT_CONFLICT"),
            Ok(_) => denied(),
            Err(_) => unavailable(),
        };
    }
    let result = sqlx::query_as::<_,(String,Value)>("
        SELECT s.provider_id,jsonb_build_object(
            'revision',CASE WHEN $4 THEN ceiling.revision ELSE coalesce(p.revision,0) END,
            'restricted',CASE WHEN $4 THEN cardinality(ceiling.providers)>0 ELSE coalesce(p.restricted,false) END,
            'serverRestricted',cardinality(ceiling.providers)>0,
            'providers',coalesce((
                SELECT jsonb_agg(jsonb_build_object('id',candidate.id,'enabled',candidate.enabled,
                    'allowed',CASE WHEN $4 THEN candidate.id=ANY(ceiling.providers) ELSE selected.provider_id IS NOT NULL END,
                    'serverAllowed',cardinality(ceiling.providers)=0 OR candidate.id=ANY(ceiling.providers))
                    ORDER BY candidate.id)
                FROM provider candidate LEFT JOIN organization_provider selected
                    ON selected.provider_id=candidate.id AND selected.organization_id=$2
            ),'[]'::jsonb))
        FROM current_platform_session s JOIN account_administrator a ON a.account_id=s.user_id
        CROSS JOIN server_auth_policy ceiling
        LEFT JOIN organization_auth_policy p ON p.organization_id=$2
        WHERE s.digest=$1 AND clock_timestamp()<$3 AND NOT pg_is_in_recovery() AND ceiling.singleton
            AND (NOT coalesce(p.restricted,false) OR EXISTS (SELECT FROM organization_provider
                WHERE organization_id=$2 AND provider_id=s.provider_id))")
        .bind(handle.as_slice()).bind(&org).bind(expires).bind(server).fetch_optional(&app.db).await;
    match result {
        Ok(Some((provider,mut policy))) => {
            policy["currentProvider"] = json!(provider);
            response(StatusCode::OK,policy)
        }
        Ok(None) => denied(),
        Err(_) => unavailable(),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct CreateAccount {
    handle: String,
    display_name: String,
    request_id: Uuid,
}

pub async fn create(State(app): State<Arc<App>>, headers: HeaderMap, bytes: Bytes) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let expires = match command_expiry(&app, &headers, &bytes).await {
        Ok(expires) => expires,
        Err(response) => return response,
    };
    let Ok(body) = serde_json::from_slice::<CreateAccount>(&bytes) else { return invalid() };
    let Some(digest) = session_digest(&body.handle) else { return invalid() };
    if !bounded(&body.display_name, 160) || body.display_name.trim() != body.display_name { return invalid(); }
    let result = sqlx::query_as::<_, (String, Option<Uuid>)>(
        "SELECT outcome,account_id FROM provision_canonical_account($1,$2,$3,$4)")
        .bind(digest.as_slice()).bind(&body.display_name).bind(body.request_id).bind(expires)
        .fetch_one(&app.db).await;
    match result {
        Ok((outcome, Some(account_id))) if outcome == "saved" =>
            response(StatusCode::OK, json!({"accountId":account_id})),
        Ok((outcome, _)) if outcome == "conflict" => failure(StatusCode::CONFLICT, "ACCOUNT_CONFLICT"),
        Ok(_) => failure(StatusCode::FORBIDDEN, "ACCESS_DENIED"),
        Err(_) => unavailable(),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Invitation {
    handle: String,
    account_id: Uuid,
    token: String,
    request_id: Uuid,
    organization_id: Option<String>,
}

pub async fn invite(State(app): State<Arc<App>>, headers: HeaderMap, bytes: Bytes) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let expires = match command_expiry(&app, &headers, &bytes).await {
        Ok(expires) => expires,
        Err(response) => return response,
    };
    let Some(provider) = app.enrollment_provider.as_deref() else {
        return failure(StatusCode::NOT_FOUND, "ENROLLMENT_UNAVAILABLE");
    };
    let Ok(body) = serde_json::from_slice::<Invitation>(&bytes) else { return invalid() };
    let (Some(handle), Some(token)) = (session_digest(&body.handle),session_digest(&body.token))
        else { return invalid() };
    if let Some(organization) = body.organization_id.as_deref() {
        if !identifier(organization) { return invalid(); }
        // An organization invitation is only accepted when its membership can be delivered to Authorization.
        if !app.membership_delivery { return failure(StatusCode::NOT_FOUND, "ORGANIZATION_INVITATION_UNAVAILABLE"); }
    }
    let result = sqlx::query_as::<_, (String, Option<DateTime<Utc>>)>(
        "SELECT outcome,expiration FROM issue_account_invitation($1,$2,$3,$4,$5,$6,$7)")
        .bind(handle.as_slice()).bind(body.account_id).bind(provider).bind(token.as_slice())
        .bind(body.request_id).bind(expires).bind(body.organization_id.as_deref()).fetch_one(&app.db).await;
    match result {
        Ok((outcome, Some(expiration))) if outcome == "saved" =>
            response(StatusCode::OK, json!({"expiresAt":expiration})),
        Ok((outcome, _)) if outcome == "conflict" => failure(StatusCode::CONFLICT, "INVITATION_CONFLICT"),
        Ok(_) => failure(StatusCode::FORBIDDEN, "ACCESS_DENIED"),
        Err(_) => unavailable(),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Enrollment {
    token: String,
    subject: Option<Uuid>,
}

pub async fn enroll(State(app): State<Arc<App>>, headers: HeaderMap,
    supplied: Result<Json<Enrollment>, JsonRejection>) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let claims = match app.trust.verify(&app.db, &headers, "identity:enroll-local").await {
        Ok(Some(claims)) => claims,
        Ok(None) => return unauthorized(),
        Err(_) => return unavailable(),
    };
    let Ok(Json(body)) = supplied else { return invalid() };
    let Some(token) = session_digest(&body.token) else { return invalid() };
    let (Some(provider), Some(issuer), Some(expires)) = (
        claims.provider_id.as_deref(),claims.upstream_issuer.as_deref(),DateTime::from_timestamp(claims.exp,0))
        else { return unauthorized() };
    let expected = body.subject.map(|subject| subject.to_string());
    if app.enrollment_provider.as_deref() != Some(provider) ||
        claims.sub != expected.as_deref().unwrap_or(&claims.iss) { return unauthorized(); }
    let result = sqlx::query_scalar::<_, Option<Uuid>>("SELECT accept_account_invitation($1,$2,$3,$4,$5,$6)")
        .bind(token.as_slice()).bind(provider).bind(issuer).bind(&claims.iss)
        .bind(body.subject).bind(expires).fetch_one(&app.db).await;
    match result {
        Ok(Some(subject)) => response(StatusCode::OK,json!({"subject":subject})),
        Ok(None) => unauthorized(),
        Err(_) => unavailable(),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
struct AdministratorChange {
    handle: String,
    account_id: Uuid,
    assigned: bool,
    revision: i64,
    request_id: Uuid,
}

pub async fn manage_administrator(State(app): State<Arc<App>>, headers: HeaderMap, bytes: Bytes) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let digest = URL_SAFE_NO_PAD.encode(Sha256::digest(&bytes));
    let claims = match app.trust.verify(&app.db,&headers,"identity:manage-account-administrators").await {
        Ok(Some(claims)) if claims.exp-claims.iat<=5 &&
            claims.account_command_digest.as_deref()==Some(digest.as_str()) => claims,
        Ok(_) => return unauthorized(),
        Err(_) => return unavailable(),
    };
    let Ok(body) = serde_json::from_slice::<AdministratorChange>(&bytes) else { return invalid(); };
    let Some(handle) = session_digest(&body.handle) else { return invalid(); };
    let (Some(provider),Some(issuer),Some(deadline)) = (claims.provider_id,claims.upstream_issuer,
        DateTime::from_timestamp(claims.exp,0)) else { return unauthorized(); };
    if !(1..=9_007_199_254_740_991).contains(&body.revision) { return invalid(); }
    let result = sqlx::query_as::<_,(String,Option<i64>)>(
        "SELECT outcome,revision FROM manage_account_administrator($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)")
        .bind(handle.as_slice()).bind(body.account_id).bind(body.assigned).bind(body.request_id).bind(body.revision)
        .bind(claims.sub).bind(provider).bind(issuer).bind(claims.iss).bind(deadline).fetch_one(&app.db).await;
    match result {
        Ok((outcome,Some(revision))) if outcome=="saved" =>
            response(StatusCode::OK,json!({"administratorRevision":revision,"protected":body.assigned})),
        Ok((outcome,_)) if outcome=="conflict" => failure(StatusCode::CONFLICT,"ADMINISTRATOR_CONFLICT"),
        Ok(_) => failure(StatusCode::FORBIDDEN,"ACCESS_DENIED"),
        Err(_) => unavailable(),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
struct AuthenticatorReset {
    handle: String,
    account_id: Uuid,
    token: String,
    request_id: Uuid,
}

/// Administrator-authorized authenticator reset of another account. Only the configured native provider calls this,
/// after fresh password and authenticator verification of the administrator, with a five-second proof bound to the
/// exact command. Identity answers with the retired native subjects so the provider can retire their credentials;
/// the browser receives only the invitation expiry.
pub async fn reset_authenticator(State(app): State<Arc<App>>, headers: HeaderMap, bytes: Bytes) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let digest = URL_SAFE_NO_PAD.encode(Sha256::digest(&bytes));
    let claims = match app.trust.verify(&app.db,&headers,"identity:reset-account-authenticator").await {
        Ok(Some(claims)) if claims.exp-claims.iat<=5 &&
            claims.account_command_digest.as_deref()==Some(digest.as_str()) => claims,
        Ok(_) => return unauthorized(),
        Err(_) => return unavailable(),
    };
    let Some(selected) = app.enrollment_provider.as_deref() else {
        return failure(StatusCode::NOT_FOUND, "ENROLLMENT_UNAVAILABLE");
    };
    let Ok(body) = serde_json::from_slice::<AuthenticatorReset>(&bytes) else { return invalid(); };
    let (Some(handle),Some(token)) = (session_digest(&body.handle),session_digest(&body.token)) else { return invalid(); };
    let (Some(provider),Some(issuer),Some(deadline)) = (claims.provider_id,claims.upstream_issuer,
        DateTime::from_timestamp(claims.exp,0)) else { return unauthorized(); };
    // The provider retires the returned subjects in its own store, so it must be the enrollment provider.
    if provider != selected { return unauthorized(); }
    let result = sqlx::query_as::<_,(String,Option<Uuid>,Option<DateTime<Utc>>,Option<Vec<String>>)>(
        "SELECT outcome,actor,expiration,retired FROM reset_account_authenticator($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)")
        .bind(handle.as_slice()).bind(body.account_id).bind(selected).bind(token.as_slice()).bind(body.request_id)
        .bind(claims.sub).bind(&provider).bind(issuer).bind(claims.iss).bind(deadline).fetch_one(&app.db).await;
    match result {
        Ok((outcome,Some(actor),Some(expiration),Some(retired))) if outcome=="saved" =>
            response(StatusCode::OK,json!({"actorId":actor,"expiresAt":expiration,"retiredSubjects":retired})),
        Ok((outcome,..)) if outcome=="conflict" => failure(StatusCode::CONFLICT,"RESET_CONFLICT"),
        Ok(_) => failure(StatusCode::FORBIDDEN,"ACCESS_DENIED"),
        Err(_) => unavailable(),
    }
}

#[derive(sqlx::FromRow)]
struct AccountDetails {
    allowed: bool,
    enabled: Option<bool>,
    revision: Option<i64>,
    protected: Option<bool>,
    native_bound: bool,
    native_enrolled: bool,
    is_self: bool,
    administrator_revision: Option<i64>,
    operator_managed: Option<bool>,
    can_manage_administrators: bool,
    administrator_eligible: bool,
}

pub async fn administration(State(app): State<Arc<App>>, headers: HeaderMap, bytes: Bytes) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let expires = match command_expiry(&app, &headers, &bytes).await {
        Ok(expires) => expires,
        Err(response) => return response,
    };
    let Ok(body) = serde_json::from_slice::<Request>(&bytes) else { return invalid() };
    let Some(digest) = session_digest(&body.handle) else { return invalid() };
    let denied = || failure(StatusCode::FORBIDDEN, "ACCESS_DENIED");

    if let Some(change) = body.change {
        if !(1..=9_007_199_254_740_991).contains(&change.revision) { return invalid(); }
        let result = sqlx::query_as::<_, (String, Option<i64>)>(
            "SELECT outcome,revision FROM administer_account($1,$2,$3,$4,$5,$6)")
            .bind(digest.as_slice()).bind(body.account_id).bind(change.enabled)
            .bind(change.revision).bind(change.request_id).bind(expires).fetch_one(&app.db).await;
        return match result {
            Ok((outcome, Some(revision))) if outcome == "saved" => response(StatusCode::OK,
                json!({"accountId":body.account_id,"enabled":change.enabled,"revision":revision})),
            Ok((outcome, _)) if outcome == "conflict" => failure(StatusCode::CONFLICT, "ACCOUNT_CONFLICT"),
            Ok(_) => denied(),
            Err(_) => unavailable(),
        };
    }
    let current = sqlx::query_as::<_, AccountDetails>("
        WITH administrator AS (
            SELECT a.account_id,a.operator_managed FROM current_platform_session s JOIN account_administrator a
                ON a.account_id=s.user_id WHERE s.digest=$1 AND clock_timestamp() < $3
        )
        SELECT EXISTS (SELECT 1 FROM administrator) AS allowed,
            u.enabled,u.session_generation*2 + u.enabled::integer AS revision,
            (target_role.account_id IS NOT NULL) AS protected,
            EXISTS (SELECT 1 FROM identity_binding WHERE user_id=u.id AND provider_id=$4 AND enabled) AS native_bound,
            EXISTS (SELECT 1 FROM identity_binding WHERE user_id=u.id AND provider_id=$4) AS native_enrolled,
            EXISTS (SELECT 1 FROM administrator WHERE account_id=u.id) AS is_self,
            u.administrator_revision,target_role.operator_managed,
            EXISTS (SELECT 1 FROM administrator WHERE operator_managed) AS can_manage_administrators,
            EXISTS (SELECT 1 FROM identity_binding b JOIN provider p ON p.id=b.provider_id
                WHERE b.user_id=u.id AND b.enabled AND p.enabled) AS administrator_eligible
        FROM (SELECT $2::uuid AS target) wanted LEFT JOIN canonical_user u ON u.id=wanted.target
        LEFT JOIN account_administrator target_role ON target_role.account_id=u.id")
        .bind(digest.as_slice()).bind(body.account_id).bind(expires).bind(app.enrollment_provider.as_deref())
        .fetch_one(&app.db).await;
    let enrollment = app.enrollment_provider.is_some();
    match current {
        Ok(AccountDetails {allowed:false,..}) => denied(),
        Ok(AccountDetails {enabled:Some(enabled),revision:Some(revision),protected:Some(protected),
            administrator_revision:Some(admin_revision),operator_managed,can_manage_administrators,
            administrator_eligible,native_bound,native_enrolled,is_self,..}) =>
            response(StatusCode::OK,json!({"accountId":body.account_id,"enabled":enabled,"revision":revision,
                "protected":protected,"administratorRevision":admin_revision,"operatorManaged":operator_managed.unwrap_or(false),
                "canManageAdministrators":can_manage_administrators,
                "administratorEligible":enabled && administrator_eligible,
                // Federated bindings never block native enrollment; an enabled native binding does.
                "enrollmentEligible":enabled && !protected && !native_bound && enrollment,
                // The anchor administrator and the acting administrator are never reset targets.
                "resetEligible":enabled && native_enrolled && enrollment && !is_self && !operator_managed.unwrap_or(false)})),
        Ok(_) => failure(StatusCode::NOT_FOUND, "ACCOUNT_NOT_FOUND"),
        Err(_) => unavailable(),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
struct ProviderAdministration {
    handle: String,
    organization_id: String,
    profiles: Vec<ProviderProfile>,
    change: Option<ProviderAdministrationChange>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
struct ProviderProfile {
    provider_id: String,
    issuer: String,
    workload: String,
    profile: Uuid,
    endpoint_reference: Option<String>,
    credential_reference: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
struct ProviderAdministrationChange {
    operation: String,
    generation: i64,
    request_id: Uuid,
}

pub async fn provider_administration(State(app): State<Arc<App>>, headers: HeaderMap, bytes: Bytes) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let expires = match scoped_command_expiry(&app,&headers,&bytes,"identity:activate-provider").await {
        Ok(expires) => expires,
        Err(response) => return response,
    };
    let Ok(body) = serde_json::from_slice::<ProviderAdministration>(&bytes) else { return invalid(); };
    let Some(handle) = session_digest(&body.handle) else { return invalid(); };
    if !identifier(&body.organization_id) || body.profiles.is_empty() || body.profiles.len()>16
        || body.profiles.iter().any(|profile| !identifier(&profile.provider_id) || !identifier(&profile.workload)
            || !bounded(&profile.issuer,512) || !profile.issuer.starts_with("https://")
            || profile.endpoint_reference.as_deref().is_some_and(|value| !identifier(value))
            || profile.credential_reference.as_deref().is_some_and(|value| !identifier(value)))
        || body.profiles.iter().enumerate().any(|(index,profile)|
            body.profiles[..index].iter().any(|other| other.provider_id==profile.provider_id)) { return invalid(); }
    let denied = || failure(StatusCode::FORBIDDEN,"ACCESS_DENIED");
    if let Some(change) = body.change {
        let [profile] = body.profiles.as_slice() else { return invalid(); };
        if !matches!(change.operation.as_str(),"stage-oidc-provider"|"activate-oidc-provider")
            || !(0..=9_007_199_254_740_991).contains(&change.generation) { return invalid(); }
        let result: Result<String,_> = sqlx::query_scalar(
            "SELECT administer_oidc_provider($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)")
            .bind(handle.as_slice()).bind(&body.organization_id).bind(&profile.provider_id)
            .bind(&profile.issuer).bind(&profile.workload).bind(profile.profile)
            .bind(&profile.endpoint_reference).bind(&profile.credential_reference).bind(&change.operation)
            .bind(change.request_id).bind(change.generation).bind(expires).fetch_one(&app.db).await;
        return match result.as_deref() {
            Ok("saved") => response(StatusCode::OK,json!({"status":"saved"})),
            Ok("conflict") => failure(StatusCode::CONFLICT,"PROVIDER_CONFIGURATION_CONFLICT"),
            Ok(_) => denied(),
            Err(_) => unavailable(),
        };
    }
    // An active registration whose deployment profile changed is a conflict; a disabled one may be staged again.
    let mut providers = Vec::with_capacity(body.profiles.len());
    for profile in &body.profiles {
        let result: Result<Option<Value>,_> = sqlx::query_scalar("SELECT jsonb_build_object(
            'id',$2::text,'issuer',$3::text,'profileId',$6::uuid,'generation',coalesce(p.revision,0),
            'state',CASE WHEN p.id IS NULL THEN 'available'
              WHEN (p.issuer,p.asserting_workload) IS DISTINCT FROM ($3,$4) THEN 'conflict'
              WHEN p.enabled AND p.profile IS NOT NULL AND p.profile<>$6 THEN 'conflict'
              WHEN p.enabled THEN 'active'
              WHEN p.profile IS DISTINCT FROM $6 THEN 'changed' ELSE 'staged' END)
            FROM current_platform_session s JOIN account_administrator a ON a.account_id=s.user_id
            LEFT JOIN provider p ON p.id=$2
            WHERE s.digest=$1 AND $5>clock_timestamp() AND NOT pg_is_in_recovery()")
            .bind(handle.as_slice()).bind(&profile.provider_id).bind(&profile.issuer).bind(&profile.workload)
            .bind(expires).bind(profile.profile).fetch_optional(&app.db).await;
        match result {
            Ok(Some(mut value)) => {
                value["endpointReference"] = json!(profile.endpoint_reference);
                value["credentialReference"] = json!(profile.credential_reference);
                providers.push(value);
            }
            Ok(None) => return denied(),
            Err(_) => return unavailable(),
        }
    }
    response(StatusCode::OK,json!({"providers":providers}))
}
