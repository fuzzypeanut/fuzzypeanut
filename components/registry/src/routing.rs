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
        Some(json!({"route":self.route,"target":self.target,
            "destination":{"workloadIdentity":identity,"image":image,"candidate":candidate}}))
    }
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

    let routes = sqlx::query_as(
        "SELECT p.route, r.target, i.snapshot, r.request_id, f.nonce::text AS fence
         FROM registry_eligible_activation a
         JOIN registry_runtime_activation r USING (organization,plugin)
         JOIN registry_intent i ON i.organization=r.organization AND i.request_id=r.request_id
         JOIN registry_execution_fence f ON f.organization=r.organization AND f.request_id=r.request_id
         JOIN registry_controller_key k ON k.issuer=$4 AND k.organization=a.organization
             AND k.key_id=$5 AND k.public_key=$6 AND k.allow_route_lookup AND NOT k.withdrawn
         CROSS JOIN LATERAL jsonb_array_elements(i.snapshot->'routingPlans') AS p(route)
         WHERE a.organization=$1 AND p.route->'methods' ? $2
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
                   SELECT 1 FROM registry_eligible_activation e
                   WHERE e.organization=a.organization AND e.architecture=a.architecture
                     AND e.plugin=binding.value->>'plugin' AND e.candidate=binding.value->>'candidate'
               )
           )
         LIMIT 2")
        .bind(&query.organization).bind(&query.method).bind(&query.path)
        .bind(signer.issuer).bind(signer.key_id).bind(signer.public_key)
        .bind(i64::try_from(signer.expires).unwrap_or(0))
        .fetch_all(db).await?;
    Ok(Some(routes))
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
        Ok(Ok(Some(mut routes))) if routes.len() == 1 => {
            match routes.remove(0).response(query.organization) {
                Some(route) => reply(StatusCode::OK, route),
                None => reply(StatusCode::SERVICE_UNAVAILABLE, json!({"code":"ROUTE_AUTHORITY_UNAVAILABLE"})),
            }
        }
        Ok(Ok(Some(routes))) if routes.is_empty() =>
            reply(StatusCode::NOT_FOUND, json!({"code":"ROUTE_UNAVAILABLE"})),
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
    let result = tokio::time::timeout(Duration::from_millis(1250), async {
        let Some(key) = authenticate(&db, &headers, &request, "registry:list-applications").await?
            else { return Ok::<_, sqlx::Error>(None) };
        let routes = sqlx::query_as::<_, (String,String,String,String,Option<Value>,bool,Option<Value>)>(
            "SELECT a.plugin,a.label,a.path,a.candidate,a.frontend,a.configuration,a.navigation FROM registry_browser_applications a
             JOIN registry_controller_key k ON k.organization=a.organization AND k.issuer=$2
                AND k.key_id=$3 AND k.public_key=$4 AND k.allow_route_lookup AND NOT k.withdrawn
             WHERE a.organization=$1 AND extract(epoch FROM clock_timestamp()) < $5
             ORDER BY a.plugin,a.path LIMIT 101")
            .bind(&request.organization).bind(&key.issuer).bind(&key.key_id).bind(&key.public_key)
            .bind(i64::try_from(key.expires).unwrap_or(0)).fetch_all(&db).await?;
        let version = semver::Version::new(1, 0, 0);
        let routes: Vec<_> = routes.into_iter().map(|(plugin,label,path,candidate,frontend,configuration,navigation)| {
            let digest = frontend.as_ref().filter(|_| !configuration).and_then(|bundle| {
                let range = bundle["mountApi"].as_str()?;
                if !crate::version::matches(range, &version).ok()? { return None; }
                let entry = bundle["entrypoint"].as_str()?;
                bundle["assets"].as_array()?.iter()
                    .find(|asset| asset["path"] == entry)?["digest"].as_str()
            });
            json!({"pluginId":plugin,"label":label,"path":path,"candidate":candidate,"entryDigest":digest,"configuration":configuration,"navigation":navigation})
        }).collect();
        let optional = sqlx::query_as::<_, (String,String,String,String,String,String,String)>(
            "SELECT r.plugin,r.candidate,r.capability,r.version,r.provider,r.provider_candidate,r.path
             FROM registry_browser_optional_routes r
             JOIN registry_controller_key k ON k.organization=r.organization AND k.issuer=$2
                 AND k.key_id=$3 AND k.public_key=$4 AND k.allow_route_lookup AND NOT k.withdrawn
             WHERE r.organization=$1 AND extract(epoch FROM clock_timestamp()) < $5
             ORDER BY r.plugin,r.capability,r.path LIMIT 33")
            .bind(&request.organization).bind(&key.issuer).bind(&key.key_id).bind(&key.public_key)
            .bind(i64::try_from(key.expires).unwrap_or(0)).fetch_all(&db).await?;
        let optional: Vec<_> = if optional.len() > 32 { Vec::new() } else {
            optional.into_iter().map(|(consumer,candidate,capability,version,plugin,provider_candidate,path)|
                json!({"consumer":consumer,"consumerCandidate":candidate,"capability":capability,"version":version,
                    "pluginId":plugin,"candidate":provider_candidate,"path":path})).collect()
        };
        Ok(Some((routes,optional)))
    }).await;
    match result {
        Ok(Ok(Some((routes,optional)))) if routes.len() <= 100 =>
            reply(StatusCode::OK, json!({"routes":routes,"optional":optional})),
        Ok(Ok(None)) => reply(StatusCode::FORBIDDEN,json!({"code":"CATALOG_ACCESS_DENIED"})),
        _ => reply(StatusCode::SERVICE_UNAVAILABLE,json!({"code":"CATALOG_UNAVAILABLE"})),
    }
}
