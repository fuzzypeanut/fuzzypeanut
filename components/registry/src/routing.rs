use crate::{catalog::id, handoff::{Request, authenticate, reply, workload_identities}, manifest::canonical_path};
use axum::{Json, extract::{State, rejection::JsonRejection},
    http::{HeaderMap, StatusCode}, response::Response};
use ring::digest::{SHA256, digest};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::PgPool;
use std::time::Duration;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Query {
    organization: String,
    method: String,
    path: String,
}

#[derive(sqlx::FromRow)]
struct ResolvedRoute {
    route: Value,
    target: String,
    snapshot: Value,
    request_id: String,
    fence: String,
}

impl ResolvedRoute {
    fn response(self, organization: String) -> Option<Value> {
        let request = Request { organization, request: self.request_id, fence: self.fence };
        let snapshot = workload_identities(self.snapshot, &request, &self.target)?;
        let service = self.route["destinationId"].as_str()?;
        let identity = snapshot["workloadIdentities"][service].as_str()?;
        let image = snapshot["workloads"][service].as_str()?;
        let candidate = snapshot["candidate"].as_str()?;
        let port = snapshot["workloadPorts"][service].as_u64().filter(|port| (1024..=65535).contains(port))?;
        let host = workload_name(&request.organization, &request.request, &request.fence, service);
        Some(json!({"route":self.route,"target":self.target,
            "destination":{"workloadIdentity":identity,"image":image,"candidate":candidate,"host":host,"port":port}}))
    }
}

fn fingerprint(parts: &[&str]) -> String {
    digest(&SHA256, parts.join("/").as_bytes()).as_ref().iter().take(16).map(|b| format!("{b:02x}")).collect()
}

/// The workload's service name, as the deployment controller derives it from the fence and manifest service:
/// `fp-` and the first 16 bytes, in hex, of SHA-256(`<execution>/<service>`), where `<execution>` is the first 16
/// bytes, in hex, of SHA-256(`<organization>/<request>/<fence>`). See the handoff contract's test vector.
pub(crate) fn workload_name(organization: &str, request: &str, fence: &str, service: &str) -> String {
    let execution = fingerprint(&[organization, request, fence]);
    format!("fp-{}", fingerprint(&[&execution, service]))
}

// The reads that a Shell waits for. `keep_planned` uses the same text, so a request finds the plan on its connection.
const ROUTE: &str = "SELECT p.route, r.target, i.snapshot, r.request_id, f.nonce::text AS fence
     FROM registry_serving_activation a
     JOIN registry_runtime_activation r USING (organization,plugin)
     JOIN registry_intent i ON i.organization=r.organization AND i.request_id=r.request_id
     JOIN registry_execution_fence f ON f.organization=r.organization AND f.request_id=r.request_id
     JOIN registry_controller_key k ON k.issuer=$4 AND k.organization=a.organization
         AND k.key_id=$5 AND k.public_key=$6 AND k.allow_route_lookup AND NOT k.withdrawn
     CROSS JOIN LATERAL jsonb_array_elements(i.snapshot->'routingPlans') AS p(route)
     WHERE a.organization=$1 AND a.plugin=split_part($3,'/',5) AND p.route->'methods' ? $2
       AND ($3=(p.route->>'prefix') OR
            left($3, char_length(p.route->>'prefix')+1)=(p.route->>'prefix') || '/')
       AND extract(epoch FROM clock_timestamp()) < $7
       AND NOT EXISTS (
           SELECT 1 FROM jsonb_each(i.snapshot->'bindings') AS binding
           WHERE NOT EXISTS (
               SELECT 1 FROM registry_runtime_optional_bindings optional
               WHERE optional.organization=i.organization AND optional.request_id=i.request_id
                 AND optional.capability=binding.key
           ) AND NOT EXISTS (
               SELECT 1 FROM registry_serving_activation e
               WHERE e.organization=a.organization AND e.architecture=a.architecture
                 AND e.plugin=binding.value->>'plugin' AND e.candidate=binding.value->>'candidate'
           )
       )
     ORDER BY char_length(p.route->>'prefix') DESC
     LIMIT 2";
const APPLICATIONS: &str = "SELECT a.plugin,a.label,a.path,a.candidate,a.frontend,a.withdrawn,a.navigation,a.provider,
        EXISTS (SELECT FROM registry_browser_settings s
            WHERE s.organization=a.organization AND s.plugin=a.plugin AND s.candidate=a.candidate)
     FROM (SELECT organization,plugin,label,path,candidate,frontend,configuration AS withdrawn,navigation,
               false AS provider FROM registry_browser_applications
           UNION ALL SELECT organization,plugin,label,path,candidate,NULL,false,NULL,true
               FROM registry_provider_settings_routes) a
     JOIN registry_controller_key k ON k.organization=a.organization AND k.issuer=$2
        AND k.key_id=$3 AND k.public_key=$4 AND k.allow_route_lookup AND NOT k.withdrawn
     WHERE a.organization=$1 AND extract(epoch FROM clock_timestamp()) < $5
     ORDER BY a.plugin,a.path LIMIT 101";
const OPTIONAL_ROUTES: &str = "SELECT r.plugin,r.candidate,r.capability,r.version_range,r.version,r.provider,r.provider_candidate,r.path
     FROM registry_live_optional_routes r
     JOIN registry_controller_key k ON k.organization=r.organization AND k.issuer=$2
         AND k.key_id=$3 AND k.public_key=$4 AND k.allow_route_lookup AND NOT k.withdrawn
     WHERE r.organization=$1 AND extract(epoch FROM clock_timestamp()) < $5 LIMIT 257";
const ACTIONS: &str = "SELECT c.provider,c.provider_candidate,c.contribution,c.permission_path,c.host,c.host_candidate,c.point
     FROM registry_live_contributions c
     JOIN registry_controller_key k ON k.organization=c.organization AND k.issuer=$2
         AND k.key_id=$3 AND k.public_key=$4 AND k.allow_route_lookup AND NOT k.withdrawn
     WHERE c.organization=$1 AND extract(epoch FROM clock_timestamp()) < $5
     ORDER BY c.provider,c.contribution->>'id' LIMIT 257";
const SETTINGS: &str = "SELECT s.declarations FROM registry_browser_settings s
     JOIN registry_controller_key k ON k.organization=s.organization AND k.issuer=$4
        AND k.key_id=$5 AND k.public_key=$6 AND k.allow_route_lookup AND NOT k.withdrawn
     WHERE s.organization=$1 AND s.plugin=$2 AND s.candidate=$3
       AND extract(epoch FROM clock_timestamp()) < $7";

/// Longer than the other lookups, because a list can be the first request after every plan was discarded. The Gateway
/// waits two seconds.
const LIST_TIMEOUT: Duration = Duration::from_millis(1800);

/// PostgreSQL plans these reads once for each connection, in about 0.3 s together and much longer on a small busy host.
/// It discards the plans when it has analysed a table again, as it does after installations. A request that met a
/// connection without plans could exceed its limit, and the settings pages then showed no application. This runs the
/// reads on every connection in the background instead. No organization has an empty ID, so they return nothing.
pub(crate) async fn keep_planned(db: PgPool) {
    loop {
        if let Err(error) = plan(&db).await { eprintln!("Registry could not prepare its serving reads: {error}"); }
        tokio::time::sleep(Duration::from_secs(30)).await;
    }
}

/// PostgreSQL ends each of the five reads after 2.5 seconds itself. Only a server that vanished takes longer.
const PLAN_TIMEOUT: Duration = Duration::from_secs(15);

async fn plan(db: &PgPool) -> Result<(), sqlx::Error> {
    use crate::catalog::SERVING_CONNECTIONS;
    if db.size() < SERVING_CONNECTIONS {
        // The pool opens a connection only when every other one is taken.
        let mut opened = Vec::new();
        for _ in 0..SERVING_CONNECTIONS { opened.push(db.acquire().await?); }
    }
    // It hands out the connection that has been idle longest, so this reaches each of them.
    for _ in 0..SERVING_CONNECTIONS {
        let mut connection = db.acquire().await?;
        match tokio::time::timeout(PLAN_TIMEOUT, plan_reads(&mut connection)).await {
            Ok(planned) => planned?,
            Err(_) => {
                // Returned to the pool, it would keep its place until TCP gives up. Detached, it is closed at once.
                drop(connection.detach());
                return Err(sqlx::Error::Io(std::io::Error::new(std::io::ErrorKind::TimedOut, "no answer to a serving read")));
            }
        }
    }
    Ok(())
}

async fn plan_reads(connection: &mut sqlx::PgConnection) -> Result<(), sqlx::Error> {
    for read in [APPLICATIONS, OPTIONAL_ROUTES, ACTIONS] {
        sqlx::query(read).bind("").bind("").bind("").bind("").bind(0_i64).execute(&mut *connection).await?;
    }
    for read in [ROUTE, SETTINGS] {
        sqlx::query(read).bind("").bind("").bind("").bind("").bind("").bind("").bind(0_i64)
            .execute(&mut *connection).await?;
    }
    // For operators and tests: pg_stat_activity shows which connections have had their plans prepared at least once. Their
    // latest statement does not tell, because the pool sends one of its own when a connection comes back.
    sqlx::query("SELECT set_config('application_name','serving reads planned',false)").execute(connection).await?;
    Ok(())
}

async fn lookup(db: &PgPool, headers: &HeaderMap, query: &Query) -> Result<Option<Vec<ResolvedRoute>>, sqlx::Error> {
    let hash = digest(&SHA256, query.path.as_bytes());
    let request = Request {
        organization: query.organization.clone(),
        request: query.method.clone(),
        fence: hash.as_ref().iter().map(|byte| format!("{byte:02x}")).collect(),
    };
    let Some(signer) = authenticate(db, headers, &request, "registry:resolve-route").await?
    else { return Ok(None) };

    // Manifest validation keeps every prefix beneath /api/v<major>/plugins/<plugin>, so the path names the only plugin
    // that can serve it. The Gateway resolves each request and catalog entry twice; checking one plugin instead of
    // all of them takes a quarter of the time.
    let routes = sqlx::query_as(ROUTE)
        .bind(&query.organization).bind(&query.method).bind(&query.path)
        .bind(signer.issuer).bind(signer.key_id).bind(signer.public_key)
        .bind(i64::try_from(signer.expires).unwrap_or(0))
        .fetch_all(db).await?;
    Ok(Some(routes))
}

/// The matching route with the longest prefix: a route nested beneath another of the same plugin (manifest
/// validation) takes the requests below it. `routes` holds at most the two longest matches, longest first; two of
/// the same length are ambiguous and resolve to nothing.
fn longest<T: HasPrefix>(mut routes: Vec<T>) -> Option<T> {
    match routes.as_slice() {
        [_] => routes.pop(),
        [first, second] if first.prefix().len() > second.prefix().len() => Some(routes.swap_remove(0)),
        _ => None,
    }
}

/// Whether `path` lies strictly beneath `base`, segment-aware.
fn beneath(path: &str, base: &str) -> bool {
    path.strip_prefix(base).is_some_and(|suffix| suffix.starts_with('/'))
}

trait HasPrefix { fn prefix(&self) -> &str; }
impl HasPrefix for ResolvedRoute {
    fn prefix(&self) -> &str { self.route["prefix"].as_str().unwrap_or_default() }
}

pub(crate) async fn resolve(State(db): State<PgPool>, headers: HeaderMap,
    supplied: Result<Json<Query>, JsonRejection>) -> Response
{
    let Ok(Json(query)) = supplied else {
        return reply(StatusCode::BAD_REQUEST, json!({"code":"INVALID_ROUTE_REQUEST"}));
    };
    if id(&query.organization).is_err() || query.path.len() > 2048 || !canonical_path(&query.path)
        || !matches!(query.method.as_str(), "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS")
    {
        return reply(StatusCode::BAD_REQUEST, json!({"code":"INVALID_ROUTE_REQUEST"}));
    }
    match tokio::time::timeout(Duration::from_millis(1250), lookup(&db, &headers, &query)).await {
        Ok(Ok(None)) => reply(StatusCode::FORBIDDEN, json!({"code":"ROUTE_LOOKUP_DENIED"})),
        Ok(Ok(Some(routes))) if routes.is_empty() =>
            reply(StatusCode::NOT_FOUND, json!({"code":"ROUTE_UNAVAILABLE"})),
        Ok(Ok(Some(routes))) => match longest(routes).and_then(|route| route.response(query.organization)) {
            Some(route) => reply(StatusCode::OK, route),
            None => reply(StatusCode::SERVICE_UNAVAILABLE, json!({"code":"ROUTE_AUTHORITY_UNAVAILABLE"})),
        },
        _ => reply(StatusCode::SERVICE_UNAVAILABLE, json!({"code":"ROUTE_AUTHORITY_UNAVAILABLE"})),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ApplicationQuery {
    organization: String,
}

pub(crate) async fn applications(State(db): State<PgPool>, headers: HeaderMap,
    supplied: Result<Json<ApplicationQuery>, JsonRejection>) -> Response
{
    let Ok(Json(query)) = supplied else { return reply(StatusCode::BAD_REQUEST, json!({"code":"INVALID_REQUEST"})); };
    if id(&query.organization).is_err() { return reply(StatusCode::BAD_REQUEST, json!({"code":"INVALID_REQUEST"})); }
    let request = Request { organization:query.organization, request:"applications".into(), fence:"v1".into() };
    let result = tokio::time::timeout(LIST_TIMEOUT, async {
        let Some(key) = authenticate(&db, &headers, &request, "registry:list-applications").await?
            else { return Ok::<_, sqlx::Error>(None) };
        let routes = sqlx::query_as::<_, (String,String,String,String,Option<Value>,bool,Option<Value>,bool,bool)>(APPLICATIONS)
            .bind(&request.organization).bind(&key.issuer).bind(&key.key_id).bind(&key.public_key)
            .bind(i64::try_from(key.expires).unwrap_or(0)).fetch_all(&db).await?;
        let version = semver::Version::new(1, 0, 0);
        // One entry per application: a route nested beneath another of the same plugin (such as an administrative
        // route) is not a second application. Nor is the route of the withdrawn configuration contract, which only a
        // package admitted before its removal can still have.
        let outer: Vec<(String,String)> = routes.iter().map(|row| (row.0.clone(), row.2.clone())).collect();
        let routes: Vec<_> = routes.into_iter().filter(|row| !row.5 && !outer.iter().any(|(plugin, path)|
            *plugin == row.0 && beneath(&row.2, path))).map(|(plugin,label,path,candidate,frontend,_,navigation,provider,has_settings)| {
            let digest = frontend.as_ref().and_then(|bundle| {
                let range = bundle["mountApi"].as_str()?;
                if !crate::version::matches(range, &version).ok()? { return None; }
                let entry = bundle["entrypoint"].as_str()?;
                bundle["assets"].as_array()?.iter()
                    .find(|asset| asset["path"] == entry)?["digest"].as_str()
            });
            let mut summary = json!({"pluginId":plugin,"label":label,"path":path,"candidate":candidate,
                "entryDigest":digest,"navigation":navigation});
            if has_settings { summary["hasSettings"] = json!(true); }
            (provider, summary)
        }).collect();
        let rows = sqlx::query_as::<_, OptionalRoute>(OPTIONAL_ROUTES)
            .bind(&request.organization).bind(&key.issuer).bind(&key.key_id).bind(&key.public_key)
            .bind(i64::try_from(key.expires).unwrap_or(0)).fetch_all(&db).await?;
        let optional = resolve_optional(rows).0;
        let offers = sqlx::query_as::<_, crate::actions::Offer>(ACTIONS)
            .bind(&request.organization).bind(&key.issuer).bind(&key.key_id).bind(&key.public_key)
            .bind(i64::try_from(key.expires).unwrap_or(0)).fetch_all(&db).await?;
        let actions = tokio::task::block_in_place(|| crate::actions::resolve(offers, crate::actions::stored_profile));
        // Apart from the applications, so that only a reader who asks for them can take a provider for one.
        let (providers, routes): (Vec<_>, Vec<_>) = routes.into_iter().partition(|(provider, _)| *provider);
        let summaries = |rows: Vec<(bool, Value)>| rows.into_iter().map(|(_, summary)| summary).collect::<Vec<_>>();
        Ok(Some((summaries(routes),summaries(providers),optional,actions)))
    }).await;
    match result {
        Ok(Ok(Some((routes,providers,optional,actions)))) if routes.len() + providers.len() <= 100 =>
            reply(StatusCode::OK, json!({"routes":routes,"providers":providers,"optional":optional,
                "actions":actions.actions,"points":actions.points})),
        Ok(Ok(None)) => reply(StatusCode::FORBIDDEN,json!({"code":"CATALOG_ACCESS_DENIED"})),
        _ => reply(StatusCode::SERVICE_UNAVAILABLE,json!({"code":"CATALOG_UNAVAILABLE"})),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SettingsQuery {
    organization: String,
    plugin: String,
    candidate: String,
}

/// Fetch one signed declaration on demand. A regular catalog proof ("applications", "v1")
/// cannot be replayed here, nor can a proof for a prior activation select its replacement.
pub(crate) async fn application_settings(State(db): State<PgPool>, headers: HeaderMap,
    supplied: Result<Json<SettingsQuery>, JsonRejection>) -> Response
{
    let Ok(Json(query)) = supplied else { return reply(StatusCode::BAD_REQUEST, json!({"code":"INVALID_REQUEST"})); };
    if id(&query.organization).is_err() || id(&query.plugin).is_err()
        || !query.candidate.strip_prefix("sha256:").is_some_and(|hash|
            hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))) {
        return reply(StatusCode::BAD_REQUEST, json!({"code":"INVALID_REQUEST"}));
    }
    let request = Request { organization:query.organization, request:query.plugin, fence:query.candidate };
    let result = tokio::time::timeout(Duration::from_millis(1250), async {
        let Some(key) = authenticate(&db, &headers, &request, "registry:list-applications").await?
            else { return Ok(None) };
        sqlx::query_scalar::<_,Value>(SETTINGS)
            .bind(&request.organization).bind(&request.request).bind(&request.fence)
            .bind(&key.issuer).bind(&key.key_id).bind(&key.public_key)
            .bind(i64::try_from(key.expires).unwrap_or(0)).fetch_optional(&db).await
    }).await;
    match result {
        Ok(Ok(Some(settings))) => reply(StatusCode::OK, json!({"settings":settings})),
        Ok(Ok(None)) => reply(StatusCode::FORBIDDEN,json!({"code":"CATALOG_ACCESS_DENIED"})),
        _ => reply(StatusCode::SERVICE_UNAVAILABLE,json!({"code":"CATALOG_UNAVAILABLE"})),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ProviderQuery {
    organization: String,
    name: String,
    range: String,
}

#[derive(sqlx::FromRow)]
struct Provider {
    plugin: String,
    candidate: String,
    version: String,
    path: String,
}

/// A platform protocol's provider is the one active application that declares the capability `<its plugin ID>.<name>`
/// at a version in `range`. Several such applications are ambiguous, and the caller must not pick one.
fn select_provider(rows: Vec<Provider>, range: &str) -> Result<Value, &'static str> {
    let mut matching = Vec::new();
    for row in rows {
        let Ok(version) = semver::Version::parse(&row.version) else { continue };
        if crate::version::matches(range, &version)? && canonical_path(&row.path) {
            matching.push(row);
        }
    }
    match matching.as_slice() {
        [row] => Ok(json!({"pluginId":row.plugin,"candidate":row.candidate,"version":row.version,"path":row.path})),
        [] => Err("CAPABILITY_UNAVAILABLE"),
        _ => Err("CAPABILITY_AMBIGUOUS"),
    }
}

/// Handoff 1.14: the route prefix of what provides a platform protocol capability: the application that owns it, or the
/// provider an administrator selected for it. A provider may offer the same route under both IDs, hence DISTINCT.
pub(crate) async fn provider(State(db): State<PgPool>, headers: HeaderMap,
    supplied: Result<Json<ProviderQuery>, JsonRejection>) -> Response
{
    let invalid = || reply(StatusCode::BAD_REQUEST, json!({"code":"INVALID_REQUEST"}));
    let Ok(Json(query)) = supplied else { return invalid() };
    let name_valid = !query.name.is_empty() && query.name.len() <= 63
        && query.name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    if id(&query.organization).is_err() || !name_valid
        || crate::version::matches(&query.range, &semver::Version::new(1, 0, 0)).is_err()
    {
        return invalid();
    }
    let request = Request { organization:query.organization, request:"capability".into(), fence:query.name };
    let result = tokio::time::timeout(Duration::from_millis(1250), async {
        let Some(key) = authenticate(&db, &headers, &request, "registry:resolve-capability").await?
            else { return Ok::<_, sqlx::Error>(None) };
        sqlx::query_as::<_, Provider>(
            "SELECT DISTINCT p.plugin,p.candidate,p.version,p.path FROM registry_capability_providers p
             JOIN registry_controller_key k ON k.organization=p.organization AND k.issuer=$3
                AND k.key_id=$4 AND k.public_key=$5 AND k.allow_route_lookup AND NOT k.withdrawn
             WHERE p.organization=$1 AND p.capability=p.owner || '.' || $2
               AND extract(epoch FROM clock_timestamp()) < $6
             LIMIT 9")
            .bind(&request.organization).bind(&request.fence).bind(&key.issuer).bind(&key.key_id)
            .bind(&key.public_key).bind(i64::try_from(key.expires).unwrap_or(0)).fetch_all(&db).await.map(Some)
    }).await;
    match result {
        Ok(Ok(Some(rows))) => match select_provider(rows, &query.range) {
            Ok(provider) => reply(StatusCode::OK, provider),
            Err(code @ "CAPABILITY_UNAVAILABLE") => reply(StatusCode::NOT_FOUND, json!({"code":code})),
            Err(code @ "CAPABILITY_AMBIGUOUS") => reply(StatusCode::CONFLICT, json!({"code":code})),
            Err(_) => reply(StatusCode::SERVICE_UNAVAILABLE, json!({"code":"CAPABILITY_AUTHORITY_UNAVAILABLE"})),
        },
        Ok(Ok(None)) => reply(StatusCode::FORBIDDEN, json!({"code":"CAPABILITY_LOOKUP_DENIED"})),
        _ => reply(StatusCode::SERVICE_UNAVAILABLE, json!({"code":"CAPABILITY_AUTHORITY_UNAVAILABLE"})),
    }
}

#[derive(sqlx::FromRow)]
struct OptionalRoute {
    plugin: String,
    candidate: String,
    capability: String,
    version_range: String,
    version: Option<String>,
    provider: Option<String>,
    provider_candidate: Option<String>,
    path: Option<String>,
}

fn resolve_optional(rows: Vec<OptionalRoute>) -> (Vec<Value>, Vec<Value>) {
    use std::collections::BTreeMap;
    if rows.len() > 256 {
        return (vec![], vec![json!({"status":"catalog-limit"})]);
    }
    let mut choices = BTreeMap::<_, (bool, Vec<_>)>::new();
    for row in rows {
        let entry = choices.entry((row.plugin, row.candidate, row.capability, row.version_range.clone())).or_default();
        let (Some(version), Some(provider), Some(candidate), Some(path)) =
            (row.version, row.provider, row.provider_candidate, row.path) else { continue };
        entry.0 = true;
        if semver::Version::parse(&version).ok().is_some_and(|v|
            crate::version::matches(&row.version_range, &v).unwrap_or(false))
        {
            entry.1.push((version, provider, candidate, path));
        }
    }
    let mut links = Vec::new();
    let mut diagnostics = Vec::new();
    for ((consumer, consumer_candidate, capability, range), (offered, compatible)) in choices {
        let status = match compatible.as_slice() {
            [(version, plugin, candidate, path)] => {
                links.push(json!({"consumer":consumer,"consumerCandidate":consumer_candidate,
                    "capability":capability,"version":version,"pluginId":plugin,"candidate":candidate,"path":path}));
                "bound"
            }
            [] if offered => "incompatible",
            [] => "unavailable",
            _ => "ambiguous",
        };
        diagnostics.push(json!({"consumer":consumer,"capability":capability,"range":range,"status":status}));
    }
    if links.len() > 32 {
        return (vec![], vec![json!({"status":"binding-limit"})]);
    }
    (links, diagnostics)
}

pub(crate) async fn optional_diagnostics(db: &PgPool, organization: &str) -> Result<Value, sqlx::Error> {
    let rows = sqlx::query_as::<_, OptionalRoute>(
        "SELECT plugin,candidate,capability,version_range,version,provider,provider_candidate,path
         FROM registry_live_optional_routes WHERE organization=$1 LIMIT 257")
        .bind(organization).fetch_all(db).await?;
    let (bindings, diagnostics) = resolve_optional(rows);
    // Contextual actions: why each contribution is served or left out (contracts/contextual-actions-v1.md).
    let offers = sqlx::query_as::<_, crate::actions::Offer>(
        "SELECT provider,provider_candidate,contribution,permission_path,host,host_candidate,point
         FROM registry_live_contributions WHERE organization=$1 ORDER BY provider,contribution->>'id' LIMIT 257")
        .bind(organization).fetch_all(db).await?;
    let actions = crate::actions::resolve(offers, crate::actions::stored_profile).diagnostics;
    Ok(json!({"bindings":bindings,"diagnostics":diagnostics,"actions":actions}))
}

#[cfg(test)]
mod tests {
    use super::{HasPrefix, Provider, beneath, longest, select_provider, workload_name};
    use serde_json::json;

    impl HasPrefix for &str { fn prefix(&self) -> &str { self } }

    #[test]
    fn the_longest_matching_prefix_resolves_and_equal_lengths_are_ambiguous() {
        let workspace = "/api/v1/plugins/org.example.app";
        let admin = "/api/v1/plugins/org.example.app/admin";
        assert_eq!(longest(vec![workspace]), Some(workspace));
        assert_eq!(longest(vec![admin, workspace]), Some(admin));
        assert_eq!(longest(vec![admin, "/api/v1/plugins/org.example.app/other"]), None);
        assert_eq!(longest(Vec::<&str>::new()), None);
        assert!(beneath(admin, workspace) && !beneath(workspace, workspace) && !beneath("/api/v1/plugins/org.example.apps", workspace));
    }

    fn offer(plugin: &str, version: &str) -> Provider {
        Provider { plugin: plugin.into(), candidate: format!("sha256:{}", "a".repeat(64)), version: version.into(),
            path: format!("/api/v1/plugins/{plugin}") }
    }

    #[test]
    fn the_one_compatible_provider_is_selected_whatever_its_plugin_id() {
        for plugin in ["org.example.addresses", "org.fuzzypeanut.contacts", "net.household.addresses"] {
            assert_eq!(select_provider(vec![offer(plugin, "1.0.0")], ">=1.0.0 <2.0.0").unwrap(),
                json!({"pluginId":plugin,"candidate":format!("sha256:{}", "a".repeat(64)),"version":"1.0.0",
                    "path":format!("/api/v1/plugins/{plugin}")}));
        }
        // An incompatible major version does not count, and does not make the compatible one ambiguous.
        assert_eq!(select_provider(vec![offer("org.a.contacts", "2.0.0"), offer("org.b.contacts", "1.2.0")],
            ">=1.0.0 <2.0.0").unwrap()["pluginId"], "org.b.contacts");
    }

    #[test]
    fn no_provider_or_several_providers_are_refused() {
        assert_eq!(select_provider(vec![], ">=1.0.0 <2.0.0"), Err("CAPABILITY_UNAVAILABLE"));
        assert_eq!(select_provider(vec![offer("org.a.contacts", "2.0.0")], ">=1.0.0 <2.0.0"),
            Err("CAPABILITY_UNAVAILABLE"));
        assert_eq!(select_provider(vec![offer("org.a.contacts", "1.0.0"), offer("org.b.contacts", "1.1.0")],
            ">=1.0.0 <2.0.0"), Err("CAPABILITY_AMBIGUOUS"));
        let mut odd = offer("org.a.contacts", "1.0.0");
        odd.path = "/api/v1/plugins/org.a.contacts/../other".into();
        assert_eq!(select_provider(vec![odd], ">=1.0.0 <2.0.0"), Err("CAPABILITY_UNAVAILABLE"));
    }

    #[test]
    fn workload_names_follow_the_shared_handoff_vector() {
        assert_eq!(workload_name("org-vector", "request-vector", "6f1c2b9e-0c55-4e0e-9a5e-2f0b8d6c4a11", "api"),
            "fp-b0a1bd99dbc7ffcf725647386decdb00");
        assert_ne!(workload_name("org-vector", "request-vector", "6f1c2b9e-0c55-4e0e-9a5e-2f0b8d6c4a11", "web"),
            "fp-b0a1bd99dbc7ffcf725647386decdb00");
    }
}
