use crate::catalog::{connect_serving, id};
use axum::{Json, Router, extract::{DefaultBodyLimit, Path, State, rejection::JsonRejection},
    http::{HeaderMap, StatusCode, header}, response::{IntoResponse, Response}, routing::post};
use axum_server::tls_rustls::RustlsConfig;
use jsonwebtoken::{Algorithm, DecodingKey, Validation, decode, decode_header, dangerous::insecure_decode};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use ring::digest::{SHA256, digest};
use sqlx::PgPool;
use std::{env, fs, net::SocketAddr, time::{Duration, SystemTime, UNIX_EPOCH}};

const AUDIENCE: &str = "fp.registry";
const SCOPE: &str = "registry:inspect-execution";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Claims {
    iss: String,
    sub: String,
    aud: String,
    scope: String,
    org: String,
    request: String,
    fence: String,
    iat: u64,
    exp: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Request {
    pub(crate) organization: String,
    pub(crate) request: String,
    pub(crate) fence: String,
}

pub(crate) fn reply(status: StatusCode, body: Value) -> Response {
    (status, [(header::CACHE_CONTROL, "no-store")], Json(body)).into_response()
}

fn now() -> Option<u64> {
    Some(SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs())
}

fn bounded_identity(claims: &Claims, request: &Request, scope: &str) -> bool {
    id(&claims.iss).is_ok() && claims.sub == claims.iss && claims.aud == AUDIENCE && claims.scope == scope
        && claims.org == request.organization && claims.request == request.request && claims.fence == request.fence
        && [claims.org.as_str(), claims.request.as_str(), claims.fence.as_str()].into_iter().all(|v| id(v).is_ok())
        && now().is_some_and(|t| claims.iat <= t && claims.exp > t)
        && claims.exp.checked_sub(claims.iat).is_some_and(|ttl| (1..=5).contains(&ttl))
}

pub(crate) struct Signer {
    pub(crate) issuer: String,
    pub(crate) key_id: String,
    pub(crate) public_key: String,
    pub(crate) expires: u64,
}

pub(crate) async fn authenticate(db: &PgPool, headers: &HeaderMap, request: &Request, scope: &str)
    -> Result<Option<Signer>, sqlx::Error>
{
    let Some(token) = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer ")).filter(|token| token.len() <= 4096)
    else { return Ok(None) };
    if headers.get_all(header::AUTHORIZATION).iter().count() != 1 {
        return Ok(None);
    }
    let Ok(header) = decode_header(token) else { return Ok(None) };
    let Some(kid) = header.kid.filter(|kid| id(kid).is_ok()) else { return Ok(None) };
    if header.alg != Algorithm::EdDSA {
        return Ok(None);
    }
    let Ok(hint) = insecure_decode::<Claims>(token) else { return Ok(None) };
    if !bounded_identity(&hint.claims, request, scope) {
        return Ok(None);
    }
    let issuer = &hint.claims.iss;
    let key: Option<String> = sqlx::query_scalar(
        "SELECT public_key FROM registry_controller_key
         WHERE issuer=$1 AND organization=$2 AND key_id=$3 AND allow_activation=$4
           AND allow_route_lookup=$5 AND allow_catalog_admin=$6 AND NOT withdrawn AND NOT pg_is_in_recovery()")
        .bind(issuer).bind(&request.organization).bind(&kid).bind(scope.starts_with("registry:activate-execution:"))
        .bind(matches!(scope, "registry:resolve-route" | "registry:list-applications" | "registry:resolve-capability"
            | "registry:resolve-service"))
        .bind(scope=="registry:catalog-admin").fetch_optional(db).await?;
    let Some(pem) = key else { return Ok(None) };
    let Ok(key) = DecodingKey::from_ed_pem(pem.as_bytes()) else { return Ok(None) };
    let mut rules = Validation::new(Algorithm::EdDSA);
    rules.set_audience(&[AUDIENCE]);
    rules.set_issuer(&[issuer]);
    rules.set_required_spec_claims(&["exp", "iat", "iss", "sub", "aud"]);
    rules.leeway = 0;
    let Ok(verified) = decode::<Claims>(token, &key, &rules) else { return Ok(None) };
    if !bounded_identity(&verified.claims, request, scope) {
        return Ok(None);
    }
    Ok(Some(Signer {
        issuer: verified.claims.iss,
        key_id: kid,
        public_key: pem,
        expires: verified.claims.exp,
    }))
}

async fn native_controller_queue(State(db): State<PgPool>, Path((target,phase)): Path<(String,String)>, headers: HeaderMap,
    body: Result<Json<Request>, JsonRejection>) -> Response
{
    let denied = || reply(StatusCode::FORBIDDEN,json!({"code":"HANDOFF_DENIED"}));
    let unavailable = || reply(StatusCode::SERVICE_UNAVAILABLE,json!({"code":"HANDOFF_UNAVAILABLE"}));
    let Ok(Json(request)) = body else { return denied(); };
    if !matches!(target.as_str(),"compose" | "kubernetes") || request.request!="native-install" || request.fence!="queue" {
        return denied();
    }
    let (activation,listing) = match phase.as_str() {
        "reconcile" => (false,None),
        "activate" => (true,None),
        "provision" => (false,Some("SELECT registry_native_provisioning_queue($1,$2,$3,$4,$5,to_timestamp($6::bigint))")),
        "active" => (false,Some("SELECT registry_native_active_installs($1,$2,$3,$4,$5,to_timestamp($6::bigint))")),
        _ => return denied(),
    };
    let scope = if activation { format!("registry:activate-execution:{target}") }
        else { format!("registry:list-native-installs:{target}") };
    let signer = match authenticate(&db,&headers,&request,&scope).await {
        Ok(Some(signer)) => signer,
        Ok(None) => return denied(),
        Err(_) => return unavailable(),
    };
    let Ok(expiry) = i64::try_from(signer.expires) else { return denied(); };
    let result: Result<Option<Value>,_> = if let Some(listing) = listing {
        sqlx::query_scalar(listing)
            .bind(request.organization).bind(target).bind(signer.issuer).bind(signer.key_id)
            .bind(signer.public_key).bind(expiry).fetch_one(&db).await
    } else {
        sqlx::query_scalar("SELECT registry_native_controller_queue($1,$2,$3,$4,$5,$6,to_timestamp($7::bigint))")
            .bind(request.organization).bind(target).bind(activation).bind(signer.issuer).bind(signer.key_id)
            .bind(signer.public_key).bind(expiry).fetch_one(&db).await
    };
    match result {
        Ok(Some(queue)) => reply(StatusCode::OK,queue),
        Ok(None) => denied(),
        Err(_) => unavailable(),
    }
}

async fn lookup(db: &PgPool, headers: &HeaderMap, request: &Request, target: Option<&str>)
    -> Result<Option<Value>, sqlx::Error>
{
    let scope = target.map(|target| format!("{SCOPE}:{target}"));
    let Some(signer) = authenticate(db, headers, request, scope.as_deref().unwrap_or(SCOPE)).await?
    else { return Ok(None) };
    // Observe key admission and both catalog generations in one primary snapshot.
    let snapshot = sqlx::query_scalar(
        "SELECT i.snapshot FROM registry_execution_fence f
         JOIN registry_intent i USING (organization,request_id)
         JOIN registry_organization o USING (organization)
         JOIN registry_controller_key k ON k.issuer=$4 AND k.organization=f.organization
             AND k.key_id=$5 AND k.public_key=$6 AND NOT k.withdrawn
         CROSS JOIN registry_authority a
         WHERE f.organization=$1 AND f.request_id=$2 AND f.nonce::text=$3
           AND i.organization_generation=o.generation AND i.trust_generation=a.generation
           AND NOT pg_is_in_recovery()
           AND NOT EXISTS (SELECT 1 FROM registry_execution_observation z
               WHERE z.organization=f.organization AND z.request_id=f.request_id
                 AND z.target=$7 AND z.state IN ('quarantined','cleaned'))")
        .bind(&request.organization).bind(&request.request).bind(&request.fence)
        .bind(signer.issuer).bind(signer.key_id).bind(signer.public_key).bind(target)
        .fetch_optional(db).await?;
    let snapshot = snapshot.filter(|_| now().is_some_and(|t| signer.expires > t));
    Ok(match target {
        Some(target) => snapshot.and_then(|snapshot| workload_identities(snapshot, request, target)),
        None => snapshot,
    })
}

pub(crate) fn workload_identities(mut snapshot: Value, request: &Request, target: &str) -> Option<Value> {
    let candidate = snapshot["candidate"].as_str()?;
    let mut identities = Map::new();
    for (service, artifact) in snapshot["workloads"].as_object()? {
        let artifact = artifact.as_str()?;
        let parts = [
            "fp.workload.v1", &request.organization, &request.request, &request.fence,
            target, service, candidate, artifact,
        ];
        if parts.iter().any(|part| part.contains('\0')) {
            return None;
        }
        let bytes = digest(&SHA256, parts.join("\0").as_bytes());
        let hash: String = bytes.as_ref().iter().map(|byte| format!("{byte:02x}")).collect();
        identities.insert(service.clone(), json!(format!("fp.workload.{hash}")));
    }
    snapshot["workloadIdentities"] = Value::Object(identities);
    Some(snapshot)
}

async fn inspect(State(db): State<PgPool>, headers: HeaderMap, request: Result<Json<Request>, JsonRejection>) -> Response {
    let Ok(Json(request)) = request else {
        return reply(StatusCode::BAD_REQUEST, json!({"code":"INVALID_REQUEST"}));
    };
    inspect_response(&db, &headers, &request, None).await
}

async fn inspect_target(State(db): State<PgPool>, Path(target): Path<String>, headers: HeaderMap,
    request: Result<Json<Request>, JsonRejection>) -> Response
{
    let Ok(Json(request)) = request else {
        return reply(StatusCode::BAD_REQUEST, json!({"code":"INVALID_REQUEST"}));
    };
    if !matches!(target.as_str(), "compose" | "kubernetes") {
        return reply(StatusCode::BAD_REQUEST, json!({"code":"INVALID_TARGET"}));
    }
    inspect_response(&db, &headers, &request, Some(&target)).await
}

async fn inspect_response(db: &PgPool, headers: &HeaderMap, request: &Request, target: Option<&str>) -> Response {
    match tokio::time::timeout(Duration::from_millis(1250), lookup(db, headers, request, target)).await {
        Ok(Ok(Some(snapshot))) => reply(StatusCode::OK, snapshot),
        Ok(Ok(None)) => reply(StatusCode::FORBIDDEN, json!({"code":"HANDOFF_DENIED"})),
        _ => reply(StatusCode::SERVICE_UNAVAILABLE, json!({"code":"CATALOG_UNAVAILABLE"})),
    }
}

#[derive(Clone, Copy)]
enum Observation {
    Submitted,
    Running,
    Cleaned,
    Activated,
}

impl Observation {
    fn action(self) -> &'static str {
        match self {
            Self::Submitted => "submit-execution",
            Self::Running => "observe-running",
            Self::Cleaned => "observe-cleaned",
            Self::Activated => "activate-execution",
        }
    }

    fn state(self) -> &'static str {
        match self {
            Self::Submitted => "submitted",
            Self::Running => "running",
            Self::Cleaned => "cleaned",
            Self::Activated => "activated",
        }
    }

    fn statement(self) -> &'static str {
        match self {
            Self::Submitted => "SELECT registry_record_submission($1,$2,$3,$4,$5,$6,$7,$8)",
            Self::Running => "SELECT registry_record_runtime_running($1,$2,$3,$4,$5,$6,$7,$8)",
            Self::Cleaned => "SELECT registry_record_runtime_cleaned($1,$2,$3,$4,$5,$6,$7,$8)",
            Self::Activated => "SELECT registry_activate_runtime($1,$2,$3,$4,$5,$6,$7,$8)",
        }
    }
}

async fn record_observation(db: &PgPool, headers: &HeaderMap, request: &Request, target: &str,
    observation: Observation) -> Result<bool, sqlx::Error>
{
    let scope = format!("registry:{}:{target}", observation.action());
    let Some(signer) = authenticate(db, headers, request, &scope).await? else { return Ok(false) };
    let Ok(expires) = i64::try_from(signer.expires) else { return Ok(false) };
    sqlx::query_scalar(observation.statement())
        .bind(&request.organization).bind(&request.request).bind(&request.fence).bind(target)
        .bind(signer.issuer).bind(signer.key_id).bind(signer.public_key).bind(expires)
        .fetch_one(db).await
}

async fn submit(State(db): State<PgPool>, Path(target): Path<String>, headers: HeaderMap,
    request: Result<Json<Request>, JsonRejection>) -> Response
{
    write_observation(&db, &target, &headers, request, Observation::Submitted).await
}

async fn running(State(db): State<PgPool>, Path(target): Path<String>, headers: HeaderMap,
    request: Result<Json<Request>, JsonRejection>) -> Response
{
    write_observation(&db, &target, &headers, request, Observation::Running).await
}

async fn cleaned(State(db): State<PgPool>, Path(target): Path<String>, headers: HeaderMap,
    request: Result<Json<Request>, JsonRejection>) -> Response
{
    write_observation(&db, &target, &headers, request, Observation::Cleaned).await
}

/// The controller is about to remove the workload of a current fence (migration 0047). The answer is `submitted`: the
/// running report no longer counts, so nothing activates the installation; or `activated`: an activation came first.
async fn withdrawn(State(db): State<PgPool>, Path(target): Path<String>, headers: HeaderMap,
    request: Result<Json<Request>, JsonRejection>) -> Response
{
    let Ok(Json(request)) = request else {
        return reply(StatusCode::BAD_REQUEST, json!({"code":"INVALID_REQUEST"}));
    };
    if !matches!(target.as_str(), "compose" | "kubernetes") {
        return reply(StatusCode::BAD_REQUEST, json!({"code":"INVALID_TARGET"}));
    }
    let scope = format!("registry:withdraw-running:{target}");
    let state = async {
        let Some(signer) = authenticate(&db, &headers, &request, &scope).await? else { return Ok(None) };
        let Ok(expires) = i64::try_from(signer.expires) else { return Ok(None) };
        sqlx::query_scalar::<_, Option<String>>("SELECT registry_withdraw_runtime($1,$2,$3,$4,$5,$6,$7,$8)")
            .bind(&request.organization).bind(&request.request).bind(&request.fence).bind(&target)
            .bind(signer.issuer).bind(signer.key_id).bind(signer.public_key).bind(expires)
            .fetch_one(&db).await
    };
    match tokio::time::timeout(Duration::from_millis(1250), state).await {
        Ok(Ok(Some(state))) => reply(StatusCode::OK, json!({"target":target,"state":state})),
        Ok(Ok(None)) => reply(StatusCode::FORBIDDEN, json!({"code":"HANDOFF_DENIED"})),
        _ => reply(StatusCode::SERVICE_UNAVAILABLE, json!({"code":"CATALOG_UNAVAILABLE"})),
    }
}

async fn activate(State(db): State<PgPool>, Path(target): Path<String>, headers: HeaderMap,
    request: Result<Json<Request>, JsonRejection>) -> Response
{
    write_observation(&db, &target, &headers, request, Observation::Activated).await
}

async fn write_observation(db: &PgPool, target: &str, headers: &HeaderMap,
    request: Result<Json<Request>, JsonRejection>, observation: Observation) -> Response
{
    let Ok(Json(request)) = request else {
        return reply(StatusCode::BAD_REQUEST, json!({"code":"INVALID_REQUEST"}));
    };
    if !matches!(target, "compose" | "kubernetes") {
        return reply(StatusCode::BAD_REQUEST, json!({"code":"INVALID_TARGET"}));
    }
    match tokio::time::timeout(Duration::from_millis(1250), record_observation(db, headers, &request, target, observation)).await {
        Ok(Ok(true)) => reply(StatusCode::OK, json!({"target":target,"state":observation.state()})),
        Ok(Ok(false)) => reply(StatusCode::FORBIDDEN, json!({"code":"HANDOFF_DENIED"})),
        _ => reply(StatusCode::SERVICE_UNAVAILABLE, json!({"code":"CATALOG_UNAVAILABLE"})),
    }
}

/// One provisioning step report (handoff 1.12). The proof binds the fence; the step fields are checked here and in
/// `registry_record_provisioning`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ProvisioningReport {
    organization: String,
    request: String,
    fence: String,
    step: String,
    state: String,
    #[serde(default)]
    code: Option<String>,
}

pub(crate) fn provisioning_step(step: &str) -> bool {
    matches!(step, "roles" | "database" | "grants" | "runtime-credential" | "generated-secrets" | "egress" | "done")
        || step.strip_prefix("migration:").is_some_and(|service| {
            (1..=63).contains(&service.len()) && service.as_bytes()[0].is_ascii_lowercase()
                && service.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
}

pub(crate) fn provisioning_code(code: &str) -> bool {
    matches!(code, "DATABASE_PROVISIONING_FAILED" | "MIGRATION_FAILED" | "INPUT_REQUIRED" | "EGRESS_BINDING_REQUIRED")
}

async fn provisioned(State(db): State<PgPool>, Path(target): Path<String>, headers: HeaderMap,
    report: Result<Json<ProvisioningReport>, JsonRejection>) -> Response
{
    let Ok(Json(report)) = report else {
        return reply(StatusCode::BAD_REQUEST, json!({"code":"INVALID_REQUEST"}));
    };
    if !matches!(target.as_str(), "compose" | "kubernetes") {
        return reply(StatusCode::BAD_REQUEST, json!({"code":"INVALID_TARGET"}));
    }
    let failed = report.state == "failed";
    if !provisioning_step(&report.step) || !matches!(report.state.as_str(), "running" | "done" | "failed")
        || failed != report.code.is_some() || report.code.as_deref().is_some_and(|code| !provisioning_code(code))
    {
        return reply(StatusCode::BAD_REQUEST, json!({"code":"INVALID_REQUEST"}));
    }
    let request = Request { organization: report.organization, request: report.request, fence: report.fence };
    let scope = format!("registry:record-provisioning:{target}");
    let recorded = async {
        let Some(signer) = authenticate(&db, &headers, &request, &scope).await? else { return Ok(None) };
        let Ok(expiry) = i64::try_from(signer.expires) else { return Ok(None) };
        sqlx::query_scalar::<_, Option<Value>>(
            "SELECT registry_record_provisioning($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,to_timestamp($11::bigint))")
            .bind(&request.organization).bind(&request.request).bind(&request.fence).bind(&target)
            .bind(&report.step).bind(&report.state).bind(&report.code).bind(signer.issuer).bind(signer.key_id)
            .bind(signer.public_key).bind(expiry).fetch_one(&db).await
    };
    match tokio::time::timeout(Duration::from_millis(1250), recorded).await {
        Ok(Ok(Some(result))) => reply(StatusCode::OK, result),
        Ok(Ok(None)) => reply(StatusCode::FORBIDDEN, json!({"code":"HANDOFF_DENIED"})),
        _ => reply(StatusCode::SERVICE_UNAVAILABLE, json!({"code":"CATALOG_UNAVAILABLE"})),
    }
}

/// `POST /internal/v1/registry/execution/database-drop/{target}`: the controller's drop of provisioned databases
/// (migration 0031). The signed request names the operation (`list`, `claim` or `dropped`) and, as its fence, the
/// plugin (`queue` for `list`).
async fn database_drop(State(db): State<PgPool>, Path(target): Path<String>, headers: HeaderMap,
    body: Result<Json<Request>, JsonRejection>) -> Response
{
    let denied = || reply(StatusCode::FORBIDDEN, json!({"code":"HANDOFF_DENIED"}));
    let Ok(Json(request)) = body else { return denied() };
    let listing = request.request == "list";
    if !matches!(target.as_str(), "compose" | "kubernetes")
        || !matches!(request.request.as_str(), "list" | "claim" | "dropped")
        || listing != (request.fence == "queue")
    {
        return denied();
    }
    let scope = format!("registry:drop-databases:{target}");
    let result = async {
        let Some(signer) = authenticate(&db, &headers, &request, &scope).await? else { return Ok(None) };
        let Ok(expiry) = i64::try_from(signer.expires) else { return Ok(None) };
        sqlx::query_scalar::<_, Option<Value>>(
            "SELECT registry_database_drop($1,$2,$3,$4,$5,$6,$7,to_timestamp($8::bigint))")
            .bind(&request.organization).bind(&target).bind(&request.request)
            .bind((!listing).then_some(&request.fence)).bind(signer.issuer).bind(signer.key_id)
            .bind(signer.public_key).bind(expiry).fetch_one(&db).await
    };
    match tokio::time::timeout(Duration::from_millis(1250), result).await {
        Ok(Ok(Some(result))) => reply(StatusCode::OK, result),
        Ok(Ok(None)) => denied(),
        _ => reply(StatusCode::SERVICE_UNAVAILABLE, json!({"code":"CATALOG_UNAVAILABLE"})),
    }
}

pub async fn serve() -> Result<(), &'static str> {
    rustls::crypto::ring::default_provider().install_default().map_err(|_| "TLS_UNAVAILABLE")?;
    let db = connect_serving().await?;
    tokio::spawn(crate::routing::keep_planned(db.clone()));
    if let Some(delivery) = crate::audit::Delivery::from_env()? {
        tokio::spawn(delivery.run(db.clone()));
    }
    if let Some(delivery) = crate::permission_events::Delivery::from_env()? {
        tokio::spawn(delivery.run(db.clone()));
    } else {
        eprintln!("Registry reports no permission events: FP_AUTHORIZATION_ORIGIN is not set. A plugin that was uninstalled cannot be installed again.");
    }
    let tls = RustlsConfig::from_pem_file("/run/fp/tls.crt", "/run/fp/tls.key").await
        .map_err(|_| "TLS_UNAVAILABLE")?;
    let listen: SocketAddr = env::var("FP_REGISTRY_LISTEN").unwrap_or_else(|_| "0.0.0.0:8443".into())
        .parse().map_err(|_| "INVALID_LISTENER")?;
    let app = Router::new().route("/internal/v1/registry/execution/inspect", post(inspect))
        .route("/internal/v1/registry/execution/native-queue/{target}/{phase}",post(native_controller_queue))
        .route("/internal/v1/registry/execution/inspect/{target}", post(inspect_target))
        .route("/internal/v1/registry/execution/submitted/{target}", post(submit))
        .route("/internal/v1/registry/execution/running/{target}", post(running))
        .route("/internal/v1/registry/execution/cleaned/{target}", post(cleaned))
        .route("/internal/v1/registry/execution/withdrawn/{target}", post(withdrawn))
        .route("/internal/v1/registry/execution/activated/{target}", post(activate))
        .route("/internal/v1/registry/execution/provisioned/{target}", post(provisioned))
        .route("/internal/v1/registry/execution/database-drop/{target}", post(database_drop))
        .route("/internal/v1/registry/routes/resolve", post(crate::routing::resolve))
        .route("/internal/v1/registry/applications", post(crate::routing::applications))
        .route("/internal/v1/registry/application-settings", post(crate::routing::application_settings))
        .route("/internal/v1/registry/capabilities/provider", post(crate::routing::provider))
        .route("/internal/v1/registry/capabilities/binding", post(crate::provider_admin::binding))
        .route("/internal/v1/registry/services/resolve", post(crate::services::resolve))
        .route("/internal/v1/registry/providers/administration", post(crate::provider_admin::administration))
        .route("/internal/v1/registry/catalog/administration", post(crate::catalog_admin::administration))
        .route("/internal/v1/registry/catalog/permissions", post(crate::catalog_admin::permissions))
        .route("/internal/v1/registry/sources/administration", post(crate::source_admin::sources))
        .route("/internal/v1/registry/sources/install", post(crate::source_install::available)
            .layer(DefaultBodyLimit::max(96 * 1024)))
        .route("/internal/v1/registry/execution/inputs/{target}", post(crate::source_install::take_inputs))
        .route("/internal/v1/registry/execution/inputs-delivered/{target}", post(crate::source_install::delivered_inputs))
        .route("/internal/v1/registry/publishers/administration", post(crate::source_admin::publishers_admin))
        .route("/internal/v1/registry/catalog/purge", post(crate::purge::browser).layer(axum::extract::DefaultBodyLimit::max(4096)))
        .route("/internal/v1/registry/catalog/admission", post(crate::catalog_admin::admit_package)
            .layer(DefaultBodyLimit::max(6 * crate::strict_json::MAX_BYTES + 4096)))
        .route("/internal/v1/registry/catalog/install", post(crate::catalog_admin::install_package)
            .layer(DefaultBodyLimit::max(80 * 1024)))
        .layer(DefaultBodyLimit::max(4096)).with_state(db);
    crate::connections::bind(listen, tls).serve(app.into_make_service()).await.map_err(|_| "LISTENER_UNAVAILABLE")
}

pub async fn manage(db: &PgPool, args: &[&str]) -> Result<Value, &'static str> {
    match args {
        [action @ ("admit" | "admit-activator" | "admit-gateway" | "admit-admin"), issuer, org, kid, path, options @ ..]
            if matches!(options, [] | ["--resume"]) => {
            id(issuer)?;
            id(org)?;
            id(kid)?;
            let pem = fs::read_to_string(path).map_err(|_| "INVALID_CONTROLLER_KEY")?;
            if pem.len() > 1024 || DecodingKey::from_ed_pem(pem.as_bytes()).is_err() {
                return Err("INVALID_CONTROLLER_KEY");
            }
            let stripped: String = pem.chars().filter(|c| !c.is_ascii_whitespace()).collect();
            let body = stripped.strip_prefix("-----BEGINPUBLICKEY-----")
                .and_then(|s| s.strip_suffix("-----ENDPUBLICKEY-----"))
                .filter(|s| s.len() == 60).ok_or("INVALID_CONTROLLER_KEY")?;
            let pem = format!("-----BEGIN PUBLIC KEY-----\n{body}\n-----END PUBLIC KEY-----\n");
            let activate = *action == "admit-activator";
            let lookup = *action == "admit-gateway";
            let admin = *action == "admit-admin";
            let inserted = sqlx::query("INSERT INTO registry_controller_key (issuer,organization,key_id,public_key,allow_activation,allow_route_lookup,allow_catalog_admin)
                VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (issuer,organization,key_id) DO NOTHING")
                .bind(issuer).bind(org).bind(kid).bind(&pem).bind(activate).bind(lookup).bind(admin)
                .execute(db).await.map_err(|_| "CONTROLLER_KEY_CONFLICT")?;
            if inserted.rows_affected() == 0 {
                // An interrupted bootstrap may have already admitted this exact active key.
                // Never update the existing row, change its role or undo a withdrawal.
                if options.is_empty() {
                    return Err("CONTROLLER_KEY_CONFLICT");
                }
                let same: bool = sqlx::query_scalar("SELECT EXISTS(SELECT FROM registry_controller_key
                    WHERE issuer=$1 AND organization=$2 AND key_id=$3 AND public_key=$4 AND NOT withdrawn
                    AND allow_activation=$5 AND allow_route_lookup=$6 AND allow_catalog_admin=$7)")
                    .bind(issuer).bind(org).bind(kid).bind(&pem).bind(activate).bind(lookup).bind(admin)
                    .fetch_one(db).await.map_err(|_| "CATALOG_UNAVAILABLE")?;
                if !same {
                    return Err("CONTROLLER_KEY_CONFLICT");
                }
            }
        }
        ["withdraw", issuer, org, kid] => {
            id(issuer)?;
            id(org)?;
            id(kid)?;
            let result = sqlx::query("UPDATE registry_controller_key SET withdrawn=true WHERE issuer=$1 AND organization=$2 AND key_id=$3")
                .bind(issuer).bind(org).bind(kid).execute(db).await.map_err(|_| "CATALOG_UNAVAILABLE")?;
            if result.rows_affected() != 1 {
                return Err("CONTROLLER_KEY_UNKNOWN");
            }
        }
        _ => return Err("INVALID_REQUEST"),
    }
    Ok(json!({}))
}

#[cfg(test)]
mod tests {
    use super::{provisioning_code, provisioning_step};

    #[test]
    fn provisioning_reports_name_known_steps_and_codes() {
        for step in ["roles", "database", "grants", "migration:api", "runtime-credential", "generated-secrets", "egress", "done"] {
            assert!(provisioning_step(step), "{step}");
        }
        for step in ["", "migration:", "migration:Api", "migration:a_b", "drop", "migration:api/x"] {
            assert!(!provisioning_step(step), "{step}");
        }
        assert!(provisioning_code("MIGRATION_FAILED") && !provisioning_code("CATALOG_UNAVAILABLE"));
    }
}
