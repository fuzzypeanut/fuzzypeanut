//! Administrative access to the managed levels and read-only diagnosis of settings v1.
//! This origin never proxies application paths, modules, cookies or headers.
use super::*;
use crate::{Access, ForwardFailure, canonical_path, identifier};
use axum::{extract::Path, http::Method};
use futures_util::StreamExt;
use serde_json::Value;

struct Scope {
    app: Arc<App>,
    organization: String,
    handle: String,
    level: String,
    member: Option<Uuid>,
}

impl Scope {
    fn new(app: Arc<App>, level: String, member: Option<Uuid>, request: &Request) -> Result<Self> {
        if !app.administration_only { return Err(StatusCode::NOT_FOUND); }
        let headers = request.headers();
        let host = request.uri().authority().map(|a| a.as_str()).or_else(|| unique_header(headers, "host"));
        if host.and_then(|h| crate::origin_url(&format!("https://{h}")).ok())
            .is_none_or(|url| url.origin().ascii_serialization() != app.public_origin)
            || (request.method() != Method::GET || headers.contains_key(header::ORIGIN))
                && unique_header(headers, "origin") != Some(app.public_origin.as_str())
        { return Err(DENIED); }
        let allowed = match (&*level,member) {
            ("server" | "organization", None) => matches!(*request.method(), Method::GET | Method::PUT),
            ("diagnose", Some(_)) => matches!(*request.method(), Method::GET | Method::POST),
            _ => false,
        };
        if !allowed
            || (member.is_none() && request.uri().query().is_some()) || request.uri().path().contains('%')
        { return Err(INVALID); }
        let organization = unique_header(headers, "x-fp-organization").filter(|s| identifier(s)).ok_or(INVALID)?;
        let handle = session(headers).ok_or(StatusCode::UNAUTHORIZED)?;
        Ok(Self { app, level, member, handle, organization: organization.to_owned() })
    }

    fn diagnosis(app: Arc<App>, member: &str, request: &Request) -> Result<Self> {
        let id = Uuid::parse_str(member).map_err(|_| INVALID)?;
        if member != id.to_string() { return Err(INVALID); }
        Self::new(app, "diagnose".into(), Some(id), request)
    }

    async fn routes(&self) -> Result<Vec<CandidateRoute>> {
        let (mut routes, catalog) = catalog_routes(&self.app, &self.handle, &self.organization).await
            .map_err(crate::plain)?;
        // Infrastructure providers have server and organization settings only. The workspace never lists them, and
        // they have no member whose values could be diagnosed.
        if self.member.is_none() && let Some(providers) = catalog.get("providers") {
            routes.extend(serde_json::from_value::<Vec<CandidateRoute>>(providers.clone()).map_err(|_| UNAVAILABLE)?);
        }
        Ok(routes.into_iter().filter(|r| r.has_settings).collect())
    }

    async fn target(&self, route: &CandidateRoute, method: Method) -> Result<Target> {
        let path = match self.member {
            Some(id) => format!("{}/settings/diagnosis/{id}", route.path),
            None => format!("{}/settings/{}", route.path, self.level),
        };
        self.target_at(route, method, path).await
    }

    async fn target_at(&self, route: &CandidateRoute, method: Method, path: String) -> Result<Target> {
        if !canonical_path(&path) { return Err(DENIED); }
        let access = Access { app: self.app.clone(), org: self.organization.clone(),
            handle: self.handle.clone(), method, path, capability: None };
        let binding = timeout(CHECK_TIMEOUT, access.route()).await.map_err(|_| UNAVAILABLE)??;
        if binding["route"]["pluginId"] != route.plugin_id || binding["destination"]["candidate"] != route.candidate {
            return Err(DENIED);
        }
        // An installed application can declare settings at a different level only.
        let mut settings = declarations(&self.app, &self.organization, route).await?;
        if self.member.is_none() {
            settings.retain(|item| item["levels"].as_array().is_some_and(|levels| levels.iter().any(|v| v == &self.level)));
        }
        if settings.is_empty() { return Err(DENIED); }
        Ok(Target { access, binding, settings })
    }

    // An application can serve its settings below a later sibling route. Use the
    // first one this administrator may read, as the list does. A failed check
    // stops the search instead of moving to another route.
    async fn open(&self, plugin: &str) -> Result<(CandidateRoute, Target, String)> {
        for route in self.routes().await?.into_iter().filter(|r| r.plugin_id == plugin) {
            let checked = async {
                let target = self.target(&route, Method::GET).await?;
                let proof = target.permission(self).await?;
                Ok((target, proof))
            }.await;
            match checked {
                Ok((target, proof)) => return Ok((route, target, proof)),
                Err(DENIED) => {}
                Err(status) => return Err(status),
            }
        }
        Err(DENIED)
    }

    /// Reads the body of a request, and returns the slots it has. One that is large or slow needs an administrator who
    /// may read these settings, and leaves the shared slot for one of the uploads.
    async fn body(&self, plugin: &str, body: Body, limit: usize) -> Result<(Vec<u8>, Vec<tokio::sync::OwnedSemaphorePermit>)> {
        let mut slots = self.app.places.open(&self.handle).await?;
        let mut upload = Upload::new(body, self.app.pace, limit);
        if !upload.small().await? {
            let (_, _, proof) = self.open(plugin).await?;
            slots = self.app.uploads.open(None, crate::account(&proof).ok_or(UNAVAILABLE)?, &self.organization)?;
            upload.rest().await?;
        }
        Ok((upload.into_data(), slots))
    }
}

struct Target {
    access: Access,
    binding: Value,
    settings: Vec<Value>,
}

impl Target {
    // The same Identity delegation is used for the route, the separate management
    // grant and the application. Only an explicit current allow can proceed.
    async fn permission(&self, scope: &Scope) -> Result<String> {
        let (proof, _) = self.access.check(&self.binding).await?;
        let auth = &self.access.app.authorization;
        let mut check = json!({"check":self.access.route_check(&self.binding)?, "permission":scope.level});
        if let Some(id) = scope.member { check["memberId"] = json!(id.to_string()); }
        let decision = timeout(CHECK_TIMEOUT, crate::json_reply(auth.client
            .post(auth.url("/api/v1/authorization/settings/check", None))
            .bearer_auth(&proof).json(&check)))
            .await.map_err(|_| UNAVAILABLE)??;
        if decision["decision"] != "allow" { return Err(DENIED); }
        Ok(proof)
    }
}

// Fetch declarations and check the exact GET permission, without reading any application's values.
pub(crate) async fn list(State(app): State<Arc<App>>, Path(level): Path<String>, request: Request) -> Response {
    let scope = Scope::new(app, level, None, &request);
    coded(match scope { Ok(scope) => available(scope, None).await, Err(status) => Err(status) })
}

pub(crate) async fn diagnostic_apps(State(app): State<Arc<App>>, Path(member): Path<String>, request: Request) -> Response {
    coded(diagnostic_list(app, member, request).await)
}

async fn diagnostic_list(app: Arc<App>, member: String, request: Request) -> Result<Response> {
    let scope = Scope::diagnosis(app, &member, &request)?;
    // An open report rechecks just its own permission. Reject duplicate or
    // unrelated filters instead of silently widening the check.
    let plugin = request.uri().query().map(|q|
        q.strip_prefix("plugin=").filter(|id| identifier(id)).ok_or(INVALID)).transpose()?;
    available(scope, plugin).await
}

async fn available(scope: Scope, plugin: Option<&str>) -> Result<Response> {
    let _place = scope.app.places.open(&scope.handle).await?;
    let routes = scope.routes().await?.into_iter().filter(|r| plugin.is_none_or(|id| id == r.plugin_id));
    let checks = futures_util::stream::iter(routes).map(|route| {
        let scope = &scope;
        // One budget covers every check on a route, as in the workspace catalog.
        async move {
            timeout(CHECK_TIMEOUT, async {
                let target = scope.target(&route, Method::GET).await?;
                target.permission(scope).await?;
                Ok::<_,StatusCode>((route.plugin_id, route.label))
            }).await.map_err(|_| UNAVAILABLE)?
        }
    });
    let mut applications = std::collections::BTreeMap::new();
    let mut unavailable = false;
    for result in checks.buffered(8).collect::<Vec<_>>().await {
        match result {
            Ok((plugin, label)) => { applications.entry(plugin).or_insert(label); }
            Err(DENIED) => {}
            Err(_) => unavailable = true,
        }
    }
    let applications: Vec<_> = applications.into_iter().map(|(id,label)|json!({"id":id,"label":label})).collect();
    Ok(reply(StatusCode::OK, json!({"applications":applications,"unavailable":unavailable})))
}

/// A read that could not be completed says so in its body too. The log names the service that failed.
fn coded(result: Result<Response>) -> Response {
    match result {
        Ok(response) => response,
        Err(UNAVAILABLE) => reply(UNAVAILABLE, json!({"code":"SETTINGS_UNAVAILABLE"})),
        Err(status) => status.into_response(),
    }
}

fn reply(status: StatusCode, body: Value) -> Response {
    (status, [(header::CACHE_CONTROL, "no-store"), (header::X_CONTENT_TYPE_OPTIONS, "nosniff")],
        axum::Json(body)).into_response()
}

// Check the signed kind and level on both sides. Applications still own validation,
// storage, revision checks, idempotency and enforcement of inherited policies.
fn scalar(setting: &Value, value: &Value) -> bool {
    match setting["type"].as_str() {
        Some("boolean") => value.is_boolean(),
        Some("text") => value.is_string(),
        Some("number") => value.is_number(),
        Some("choice") => value.is_string() && setting["choices"].as_array().is_some_and(|c| c.contains(value)),
        Some("list") => value.as_array().is_some_and(|a| a.len() <= 10_000 && a.iter().all(Value::is_string)),
        _ => false,
    }
}

fn layer(setting: &Value, value: &Value) -> bool {
    match setting["rule"].as_str() {
        None | Some("merge") => scalar(setting, value),
        Some("override") => value.as_object().is_some_and(|map| {
            map.keys().all(|k| matches!(k.as_str(), "value" | "locked"))
                && map.get("locked").is_none_or(Value::is_boolean) && scalar(setting, &value["value"])
        }),
        Some("limit") => value.as_object().is_some_and(|map| {
            !map.is_empty() && map.iter().all(|(k,v)| matches!(k.as_str(),"min"|"max") && v.is_number())
                && value["min"].as_f64().zip(value["max"].as_f64()).is_none_or(|(min,max)| min <= max)
        }),
        _ => false,
    }
}

// Never trust declaration order. The final declared level has no lower
// scope to lock, including a two-level server and organization policy.
fn can_lock(field:&Value, source:&str) -> bool {
    field["rule"] == "override" && field["levels"].as_array().is_some_and(|levels|
        levels.iter().any(|v| v == source) && match source {
            "server" => levels.iter().any(|v| v == "organization" || v == "personal"),
            "organization" => levels.iter().any(|v| v == "personal"),
            _ => false,
        })
}

fn valid_document(body: &Value, settings: &[Value], write: bool, level: &str) -> bool {
    let (Some(map), Some(values)) = (body.as_object(), body["values"].as_object()) else { return false };
    if !body["revision"].as_u64().is_some_and(|r| r <= 9_007_199_254_740_991) { return false; }
    if write {
        let Some(id) = body["requestId"].as_str() else { return false };
        if values.is_empty() || !Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == id)
            || !map.keys().all(|k| matches!(k.as_str(),"requestId"|"revision"|"values"|"confirmation"))
            || map.get("confirmation").is_some_and(|v| v.as_str().is_none_or(str::is_empty)
                || !matches!(level, "server" | "organization") || !includes_limit(body, settings))
        { return false; }
    } else if map.len() != 2 { return false; }
    // Application editors own entire records, including their permissions.
    // No IDs, values or clears cross the generic settings boundary.
    values.iter().all(|(id, value)| settings.iter().any(|s| s["id"] == id.as_str()
        && s.get("editor").is_none() && (write && value.is_null() || layer(s, value)
            && (value.get("locked") != Some(&Value::Bool(true)) || can_lock(s,level)))))
}

// This aggregate belongs only to the signed Contacts organization-sharing policy.
fn shared_books_policy(settings: &[Value]) -> bool {
    settings.iter().any(|field| field["id"] == "org.fuzzypeanut.contacts.organization-sharing"
        && field["type"] == "boolean" && field["rule"] == "override"
        && field["levels"].as_array().is_some_and(|levels| levels.iter().any(|v| v == "organization"))
        && field["private"] != true && field.get("editor").is_none() && field.get("referenceType").is_none())
}

// Only an organization read may carry the server layers that apply here.
// A missing projection is distinct from an explicitly empty server policy.
fn managed_reply(mut body: Value, settings: &[Value], level: &str, write: bool) -> Result<Value> {
    let inherited = if !write && level == "organization" {
        body.as_object_mut().and_then(|map| map.remove("inherited"))
    } else { None };
    let shared = if !write && level == "organization" && shared_books_policy(settings) {
        body.as_object_mut().and_then(|map| map.remove("existingSharedBooks"))
    } else { None };
    if !valid_document(&body, settings, false, level) { return Err(UNAVAILABLE); }
    let mut response = json!({"settings":settings, "snapshot":body});
    if let Some(count) = shared {
        if !count.as_u64().is_some_and(|n| n <= 9_007_199_254_740_991) { return Err(UNAVAILABLE); }
        response["existingSharedBooks"] = count;
    }
    if let Some(values) = inherited {
        let allowed = values.as_object().is_some_and(|map| map.iter().all(|(id,value)| {
            settings.iter().any(|field| field["id"] == id.as_str()
                && field["levels"].as_array().is_some_and(|levels|
                    levels.iter().any(|v| v == "organization") && levels.iter().any(|v| v == "server"))
                && field["private"] != true && field.get("referenceType").is_none()
                && layer(field, value))
        }));
        if !allowed { return Err(UNAVAILABLE); }
        response["inherited"] = values;
    }
    Ok(response)
}

// A diagnostic is an allowlist projection of the signed declarations. The
// settings schema alone cannot tell which fields are private.
fn resolved_item(field: &Value, item: &Value) -> bool {
    if field["readOnly"] == true {
        // A signed measurement is a number for this member. It cannot
        // carry a lock, a built-in default or supplemental metadata.
        return item.as_object().is_some_and(|m| m.len() == 2)
            && item["source"] == "personal" && item["value"].is_number();
    }
    if item.is_null() { return true; }
    let source = |v: &Value| field["levels"].as_array().is_some_and(|levels| levels.contains(v));
    match field["rule"].as_str() {
        Some("merge") => item.as_array().is_some_and(|entries| entries.len() <= 30_000 &&
            entries.iter().all(|entry| entry.as_object().is_some_and(|m| m.len() == 2)
                && entry["value"].is_string() && source(&entry["source"]))),
        Some("limit") => {
            let Some(value) = item["value"].as_f64() else { return false };
            let valid_bound = |key: &str, from: &str, minimum: bool| {
                match (item.get(key),item.get(from)) {
                    (Some(Value::Null),Some(Value::Null)) => true,
                    (Some(n),Some(level)) => source(level) && n.as_f64()
                        .is_some_and(|n| if minimum { n <= value } else { value <= n }),
                    _ => false,
                }
            };
            let origin = item.get("valueSource");
            item.as_object().is_some_and(|m| m.len() == 5 + usize::from(origin.is_some()))
                && origin.is_none_or(|v| v.is_null() || source(v))
                && valid_bound("min","minSource",true) && valid_bound("max","maxSource",false)
        }
        Some("override") | None => item.as_object().is_some_and(|m| {
            m.keys().all(|key| matches!(key.as_str(),"source"|"value"|"locked"))
                && m.get("locked").is_none_or(Value::is_boolean)
                && m.get("source").is_some_and(|v| if v.is_null() { item["locked"] != true } else { source(v) })
                && (item["locked"] != true || item["source"].as_str().is_some_and(|level| can_lock(field,level)))
                && scalar(field,&item["value"])
        }),
        _ => false,
    }
}

fn diagnostic_value(field: &Value, item: &Value) -> bool {
    if field["private"] == true {
        // One marker for the entire setting, including per-resource settings.
        return item.as_object().is_some_and(|m| m.len() == 2)
            && item["private"] == true && item["set"].is_boolean();
    }
    if field.get("perResource").is_some() {
        return item.as_object().is_some_and(|m| m.len() == 1)
            && item["byResource"].as_object().is_some_and(|values| values.len() <= 10_000
                && values.iter().all(|(id,value)| !id.is_empty() && id.chars().count() <= 256
                    && !id.chars().any(|c| c.is_whitespace() || c.is_ascii_control())
                    && resolved_item(field, value)));
    }
    resolved_item(field, item)
}

fn diagnostic_reply(body: Value, settings: &[Value]) -> Result<Value> {
    let values = body["values"].as_object().ok_or(UNAVAILABLE)?;
    if !body.as_object().is_some_and(|m| m.len() == 1) || values.len() != settings.len()
        || !settings.iter().all(|field| field["id"].as_str().and_then(|id| values.get(id))
            .is_some_and(|item| diagnostic_value(field,item)))
    { return Err(UNAVAILABLE); }
    Ok(body)
}

fn includes_limit(body: &Value, settings: &[Value]) -> bool {
    settings.iter().any(|s| s["rule"] == "limit"
        && s["id"].as_str().is_some_and(|id| body["values"].get(id).is_some()))
}

fn affected_organizations(value: &Value) -> bool {
    value.as_array().is_some_and(|orgs| {
        let mut seen = std::collections::HashSet::new();
        !orgs.is_empty() && orgs.iter().all(|v| v.as_str().is_some_and(|id| !id.is_empty() && seen.insert(id)))
    })
}

fn valid_conflict(body: &Value, level: &str) -> bool {
    let Some(map) = body.as_object() else { return false };
    let token = body["confirmation"].as_str().is_some_and(|s| !s.is_empty());
    match body["code"].as_str() {
        Some("STALE_REVISION" | "REQUEST_ID_REUSED") => map.len() == 1,
        Some("STALE_CONFIRMATION") => matches!(level, "organization" | "server") && map.len() == 1,
        Some("LIMIT_CONFLICT") => map.len() == 3 && ["min","max"].iter()
            .all(|k| map.get(*k).is_some_and(|v| v.is_null() || v.is_number())),
        Some("LIMIT_CONFIRMATION_REQUIRED") => level == "server" && map.len() == 3 && token
            && affected_organizations(&body["organizations"]),
        // An organization can review its own counts. Only a server administrator
        // can also receive the list of overridden organizations.
        Some("DELETION_CONFIRMATION_REQUIRED") => matches!(level, "organization" | "server") && token
            && ["members","items","graceDays"].iter()
                .all(|k| body[*k].as_u64().is_some_and(|n| n <= 9_007_199_254_740_991))
            && body["graceDays"] != 0
            && match map.get("organizations") {
                Some(orgs) => level == "server" && map.len() == 6 && affected_organizations(orgs),
                None => map.len() == 5,
            },
        _ => false,
    }
}

async fn exchange(request: reqwest::RequestBuilder) -> Result<(StatusCode, Value)> {
    let mut response = request.send().await.map_err(|_| UNAVAILABLE)?;
    let status = response.status();
    match status {
        StatusCode::OK | StatusCode::CONFLICT => {}
        StatusCode::BAD_REQUEST => return Err(INVALID),
        StatusCode::FORBIDDEN | StatusCode::UNAUTHORIZED | StatusCode::NOT_FOUND => return Err(DENIED),
        _ => return Err(UNAVAILABLE),
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| UNAVAILABLE)? {
        if chunk.len() > REQUEST_LIMIT - bytes.len() { return Err(UNAVAILABLE); }
        bytes.extend_from_slice(&chunk);
    }
    Ok((status, serde_json::from_slice(&bytes).map_err(|_| UNAVAILABLE)?))
}

// Eight inputs of 1,000 characters, escaped.
const TEST_LIMIT: usize = 64 * 1024;
const HISTORY: &str = "/internal/v1/audit/settings-diagnoses";

async fn current_actor(app:&App, handle:&str, org:&str) -> Result<Uuid> {
    let current = lookup(app, handle, Some(org)).await?.ok_or(DENIED)?;
    Uuid::parse_str(current["actorId"].as_str().ok_or(UNAVAILABLE)?).map_err(|_| UNAVAILABLE)
}

// A diagnostic result never crosses the administrative boundary until its
// value-free disclosure record is durable. Catalog and permission probes do
// not call this path.
async fn record_access(scope:&Scope, plugin:&str, test:Option<&str>) -> Result<()> {
    let (audit,signer) = scope.app.audit.as_ref().ok_or(UNAVAILABLE)?;
    let actor = current_actor(&scope.app,&scope.handle,&scope.organization).await?;
    let id = Uuid::new_v4().to_string();
    let mut claims = json!({
        "jti":id,"organization_id":scope.organization,"sub":actor.to_string(),
        "target":scope.member.ok_or(INVALID)?.to_string(),"application_id":plugin
    });
    if let Some(test) = test { claims["test_id"] = json!(test); }
    let proof = signer.proof("fp.audit","audit:diagnosis",claims)?;
    let receipt = crate::json_reply(audit.client.post(audit.url(HISTORY,None)).bearer_auth(proof))
        .await.map_err(|_| UNAVAILABLE)?;
    if receipt["id"] != id { return Err(UNAVAILABLE); }
    Ok(())
}

async fn active_member(app:&App, handle:&str, org:&str) -> Result<Uuid> {
    let actor = current_actor(app,handle,org).await?;
    let signer = app.membership_key.as_ref().ok_or(UNAVAILABLE)?;
    let proof = signer.proof("fp.authorization", "authorization:list-organizations",
        json!({"sub":actor.to_string(),"jti":Uuid::new_v4().to_string()}))?;
    let auth = &app.authorization;
    let memberships = crate::json_reply(auth.client.get(auth.url("/internal/v1/authorization/organizations",None))
        .bearer_auth(proof)).await?;
    if !memberships["organizations"].as_array().is_some_and(|list| list.iter().any(|id| id==org)) {
        return Err(DENIED);
    }
    Ok(actor)
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Cursor { before:Option<i64> }

pub(crate) async fn history(State(app):State<Arc<App>>, axum::extract::Query(page):axum::extract::Query<Cursor>,
    request:Request) -> Result<Response> {
    if page.before.is_some_and(|n| !(1..=9_007_199_254_740_991).contains(&n)) { return Err(INVALID); }
    let handle = session(request.headers()).ok_or(StatusCode::UNAUTHORIZED)?;
    let _place = app.places.open(&handle).await?;
    let org = unique_header(request.headers(),"x-fp-organization").filter(|s| identifier(s)).ok_or(INVALID)?;
    let (audit,signer) = app.audit.as_ref().ok_or(UNAVAILABLE)?;
    timeout(CHECK_TIMEOUT, async {
        let actor = active_member(&app,&handle,org).await?;
        let proof = signer.proof("fp.audit","audit:own-diagnoses",json!({"sub":actor.to_string(),
            "jti":Uuid::new_v4().to_string(),"organization_id":org}))?;
        let mut read = audit.client.get(audit.url(HISTORY,None)).bearer_auth(proof);
        if let Some(before) = page.before { read = read.query(&[("before",before)]); }
        let result = crate::json_reply(read).await?;
        if active_member(&app,&handle,org).await? != actor { return Err(DENIED); }
        Ok(reply(StatusCode::OK,result))
    }).await.map_err(|_| UNAVAILABLE)?
}

pub(crate) async fn diagnose(State(app): State<Arc<App>>, Path((member, plugin)): Path<(String,String)>,
    request: Request) -> Response
{
    coded(diagnosis(app, member, plugin, request).await)
}

async fn diagnosis(app: Arc<App>, member: String, plugin: String, request: Request) -> Result<Response> {
    let scope = Scope::diagnosis(app, &member, &request)?;
    if request.uri().query().is_some() { return Err(INVALID); }
    let _place = scope.app.places.open(&scope.handle).await?;
    let (_, target, proof) = scope.open(&plugin).await?;
    let (workload, _) = target.access.peer(&target.binding)?;
    let peer = &workload.peer;
    let upstream = peer.client.get(peer.url(&target.access.path, None)).bearer_auth(proof);
    let result = timeout(CHECK_TIMEOUT, exchange(upstream)).await.map_err(|_| UNAVAILABLE)?;
    // A target may have left the organization, or a grant or route changed,
    // while the application was computing the effective settings.
    target.permission(&scope).await?;
    let (StatusCode::OK, body) = result? else { return Err(UNAVAILABLE) };
    let values = diagnostic_reply(body, &target.settings)?;
    timeout(CHECK_TIMEOUT,record_access(&scope,&plugin,None)).await.map_err(|_| UNAVAILABLE)??;
    target.permission(&scope).await?;
    Ok(reply(StatusCode::OK, json!({"settings":target.settings, "diagnosis":values})))
}

// The signed declaration names every input. Send no other key, and no empty value.
fn test_inputs(test: &Value, body: &Value) -> bool {
    let (Some(map), Some(inputs), Some(fields)) = (body.as_object(), body["inputs"].as_object(),
        test["inputs"].as_array()) else { return false };
    map.len() == 1 && !inputs.is_empty()
        && inputs.iter().all(|(id, value)| fields.iter().any(|field| field["id"] == id.as_str()
            && value.as_str().is_some_and(|s| !s.trim().is_empty() && !s.chars().any(char::is_control)
                && s.chars().count() as u64 <= field["maxLength"].as_u64().unwrap_or(0))))
        && fields.iter().all(|field| field["optional"] == true
            || field["id"].as_str().is_some_and(|id| inputs.contains_key(id)))
}

fn utc_instant(value: &str) -> bool {
    let Some(value) = value.strip_suffix('Z').filter(|s| s.is_ascii()) else { return false };
    let (base, fraction) = value.split_once('.').unwrap_or((value, "0"));
    base.len() == 19 && base.bytes().zip(*b"0000-00-00T00:00:00").all(|(byte, shape)|
        if shape == b'0' { byte.is_ascii_digit() } else { byte == shape })
        && (1..=9).contains(&fraction.len()) && fraction.bytes().all(|byte| byte.is_ascii_digit())
}

// Plain text in a fixed shape. Anything else, such as a message or a record,
// refuses the whole answer.
fn test_answer(field: &Value, body: &Value) -> bool {
    let text = |value: &Value, limit: usize| value.as_str().is_some_and(|s| !s.trim().is_empty()
        && s.chars().count() <= limit && !s.chars().any(char::is_control));
    body.as_object().is_some_and(|map| map.len() == 2) && text(&body["result"], 500)
        && body["details"].as_array().is_some_and(|details| details.len() <= 100
            && details.iter().all(|detail| text(&detail["text"], 1000) && detail.as_object().is_some_and(|map|
                map.iter().all(|(key, value)| match key.as_str() {
                    "text" => true,
                    "source" => field["levels"].as_array().is_some_and(|levels| levels.contains(value)),
                    "since" => value.as_str().is_some_and(utc_instant),
                    _ => false,
                }))))
}

// An application's own read-only check for one member (0066, administrator
// diagnosis). It needs everything a diagnosis needs, including the receipt.
pub(crate) async fn test(State(app): State<Arc<App>>, Path((member, plugin, setting)): Path<(String,String,String)>,
    request: Request) -> Response
{
    coded(run_test(app, member, plugin, setting, request).await)
}

async fn run_test(app: Arc<App>, member: String, plugin: String, setting: String, request: Request) -> Result<Response> {
    let scope = Scope::diagnosis(app, &member, &request)?;
    if request.uri().query().is_some() || !identifier(&plugin) || !identifier(&setting) { return Err(INVALID); }
    if unique_header(request.headers(), "content-type")
        .is_none_or(|t| !t.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("application/json"))
    { return Err(StatusCode::UNSUPPORTED_MEDIA_TYPE); }
    let (bytes, _slots) = scope.body(&plugin, request.into_body(), TEST_LIMIT).await?;
    let (route, read, _) = scope.open(&plugin).await?;
    let input: Value = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
    let field = read.settings.iter().find(|s| s["id"] == setting.as_str()
        && s["test"].is_object() && s["private"] != true).ok_or(DENIED)?;
    if !test_inputs(&field["test"], &input) { return Err(INVALID); }
    let path = format!("{}/test/{setting}", read.access.path);
    let target = scope.target_at(&route, Method::POST, path).await?;
    let proof = target.permission(&scope).await?;
    let (workload, _) = target.access.peer(&target.binding)?;
    let peer = &workload.peer;
    let upstream = peer.client.post(peer.url(&target.access.path, None)).bearer_auth(proof).json(&input);
    let result = timeout(CHECK_TIMEOUT, exchange(upstream)).await.map_err(|_| UNAVAILABLE)?;
    read.permission(&scope).await?;
    target.permission(&scope).await?;
    let (StatusCode::OK, answer) = result? else { return Err(UNAVAILABLE) };
    if !test_answer(field, &answer) { return Err(UNAVAILABLE); }
    timeout(CHECK_TIMEOUT, record_access(&scope, &plugin, Some(&setting))).await.map_err(|_| UNAVAILABLE)??;
    read.permission(&scope).await?;
    target.permission(&scope).await?;
    Ok(reply(StatusCode::OK, answer))
}

pub(crate) async fn manage(State(app): State<Arc<App>>, Path((level,plugin)): Path<(String,String)>,
    request: Request) -> Response
{
    let write = request.method() == Method::PUT;
    managed_response(write, manage_request(app, level, plugin, request).await)
}

fn managed_response(write: bool, result: std::result::Result<Response, ForwardFailure>) -> Response {
    match result {
        Ok(response) => response,
        // Preserve the ordinary read failures and the absence of this route on
        // the workspace origin. A PUT elsewhere follows the proxy's mutation
        // outcome contract without returning any upstream error or snapshot.
        Err(failure) if !write || (!failure.dispatched && failure.status == StatusCode::NOT_FOUND) =>
            coded(Err(failure.status)),
        Err(failure) => {
            let mut response = failure.response(true);
            response.headers_mut().insert(header::X_CONTENT_TYPE_OPTIONS, axum::http::HeaderValue::from_static("nosniff"));
            response
        }
    }
}

async fn manage_request(app: Arc<App>, level: String, plugin: String, request: Request)
    -> std::result::Result<Response, ForwardFailure>
{
    let scope = Scope::new(app, level, None, &request)?;
    if !identifier(&plugin) { return Err(INVALID.into()); }
    let write = request.method() == Method::PUT;
    let (bytes, _slots) = if write {
        if unique_header(request.headers(),"content-type")
            .is_none_or(|t| !t.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("application/json"))
        { return Err(StatusCode::UNSUPPORTED_MEDIA_TYPE.into()); }
        scope.body(&plugin, request.into_body(), REQUEST_LIMIT).await?
    } else { (Vec::new(), scope.app.places.open(&scope.handle).await?) };
    // Both operations return a full snapshot. A write needs the separate
    // read route permission too, even when the plugin splits GET and PUT.
    let (route, read, read_proof) = scope.open(&plugin).await?;
    // JSON takes many times its size once it is parsed, so only for an administrator.
    let input = if write { Some(serde_json::from_slice::<Value>(&bytes).map_err(|_| INVALID)?) } else { None };
    drop(bytes);
    let change = if write { Some(scope.target(&route, Method::PUT).await?) } else { None };
    let (target, proof) = match &change {
        Some(target) => (target, target.permission(&scope).await?),
        None => (&read, read_proof),
    };
    let (workload, _) = target.access.peer(&target.binding)?;
    let peer = &workload.peer;
    let mut upstream = peer.client.request(target.access.method.clone(), peer.url(&target.access.path, None))
        .bearer_auth(proof);
    let limit_change = input.as_ref().is_some_and(|body| includes_limit(body, &target.settings));
    let confirming = input.as_ref().is_some_and(|body| body.get("confirmation").is_some());
    if let Some(body) = input {
        if !valid_document(&body, &target.settings, true, &scope.level) { return Err(INVALID.into()); }
        upstream = upstream.json(&body);
    } else if scope.level == "organization" {
        upstream = upstream.header("X-FP-Include-Inherited", "server");
        if shared_books_policy(&read.settings) {
            upstream = upstream.header("X-FP-Include-Shared-Books", "count");
        }
    }
    // Once a request has been dispatched the application may have committed it
    // even if the response is lost. Keep the transport status but never imply
    // that a mutation was refused before dispatch.
    let result = timeout(CHECK_TIMEOUT, exchange(upstream)).await
        .map_err(|_| ForwardFailure::after_dispatch(UNAVAILABLE))?;
    // Do not disclose a snapshot or conflict after a grant, session or candidate changed.
    if let Some(target) = &change {
        target.permission(&scope).await.map_err(ForwardFailure::after_dispatch)?;
    }
    read.permission(&scope).await.map_err(ForwardFailure::after_dispatch)?;
    let (status, body) = result.map_err(ForwardFailure::after_dispatch)?;
    match status {
        StatusCode::OK => {
            let mut result = managed_reply(body, &read.settings, &scope.level, write)
                .map_err(ForwardFailure::after_dispatch)?;
            // Only the deployment can name the other origin. Never take a
            // destination from the application's response or declaration.
            if scope.level == "organization" && read.settings.iter().any(|s| s["editor"] == "application") {
                result["workspaceOrigin"] = json!(scope.app.application_origin.as_deref()
                    .ok_or(ForwardFailure::after_dispatch(UNAVAILABLE))?);
            }
            Ok(reply(status, result))
        },
        StatusCode::CONFLICT if write && valid_conflict(&body, &scope.level)
            && (confirming || body["code"] != "STALE_CONFIRMATION")
            && (limit_change || body.get("confirmation").is_none()) => Ok(reply(status, body)),
        _ => Err(ForwardFailure::after_dispatch(UNAVAILABLE)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn managed_write_failures_distinguish_dispatch_without_disclosing_values() {
        for (status, dispatched, expected) in [
            (UNAVAILABLE, false, "OPERATION_NOT_DISPATCHED"),
            (DENIED, false, "OPERATION_DENIED"),
            (INVALID, false, "OPERATION_NOT_DISPATCHED"),
            (UNAVAILABLE, true, "OPERATION_OUTCOME_UNKNOWN"),
            (DENIED, true, "OPERATION_OUTCOME_UNKNOWN"),
            (INVALID, true, "OPERATION_OUTCOME_UNKNOWN"),
        ] {
            let failure = if dispatched { ForwardFailure::after_dispatch(status) } else { status.into() };
            let response = managed_response(true, Err(failure));
            assert_eq!(response.status(), status);
            assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
            let body = to_bytes(response.into_body(), 1024).await.unwrap();
            assert_eq!(serde_json::from_slice::<Value>(&body).unwrap(), json!({"code":expected}));
        }
        for (write, status, dispatched) in [(false, DENIED, true), (true, StatusCode::NOT_FOUND, false)] {
            let failure = if dispatched { ForwardFailure::after_dispatch(status) } else { status.into() };
            let response = managed_response(write, Err(failure));
            assert_eq!(response.status(), status);
            assert!(to_bytes(response.into_body(), 1024).await.unwrap().is_empty());
        }
        let response = managed_response(false, Err(UNAVAILABLE.into()));
        assert_eq!(response.status(), UNAVAILABLE);
        let body = to_bytes(response.into_body(), 1024).await.unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&body).unwrap(), json!({"code":"SETTINGS_UNAVAILABLE"}));
    }

    #[test]
    fn diagnosis_requires_one_marker_per_private_setting_and_no_untrusted_fields() {
        let fields = [
            json!({"id":"a.account","type":"text","levels":["personal"],"private":true,"perResource":"a.id"}),
            json!({"id":"a.note","type":"text","levels":["personal"],"private":true}),
        ];
        let response = json!({"values":{"a.account":{"private":true,"set":true},"a.note":{"private":true,"set":false}}});
        assert_eq!(diagnostic_reply(response.clone(),&fields).unwrap(),response);
        for bad in [json!(null),json!({"private":false,"set":true}),json!({"private":true,"set":1}),
            json!({"private":true,"set":true,"value":"secret"}),json!({"private":true,"set":true,"source":"personal"}),
            json!({"private":true,"set":true,"count":4}),json!({"byResource":{"secret":{"private":true,"set":true}}}),
            json!({"source":"personal","value":"secret"})] {
            for key in ["a.note","a.account"] {
                let mut invalid = response.clone();
                invalid["values"][key] = bad.clone();
                assert_eq!(diagnostic_reply(invalid,&fields),Err(UNAVAILABLE));
            }
        }
        for invalid in [json!({"values":{}}),json!({"values":response["values"],"debug":"secret"}),
            json!({"values":{"a.note":response["values"]["a.note"],"extra":null}})] {
            assert_eq!(diagnostic_reply(invalid,&fields),Err(UNAVAILABLE));
        }
    }

    #[test]
    fn diagnosis_keeps_defaults_and_measurements_distinct() {
        let plain = json!({"levels":["personal"],"type":"boolean"});
        for field in [plain.clone(),json!({"levels":["personal"],"type":"boolean","rule":"override"})] {
            assert!(diagnostic_value(&field,&json!({"value":false,"source":null})));
            assert!(diagnostic_value(&field,&json!({"value":false,"source":null,"locked":false})));
            for bad in [json!({"value":false}),json!({"value":false,"source":null,"locked":true}),
                json!({"value":"false","source":null}),json!({"value":false,"source":"organization"})] {
                assert!(!diagnostic_value(&field,&bad));
            }
        }
        let used = json!({"levels":["personal"],"type":"number","readOnly":true});
        assert!(diagnostic_value(&used,&json!({"value":0,"source":"personal"})));
        for bad in [json!(null),json!({"value":42,"source":"personal","locked":false}),
            json!({"value":42,"source":null}),json!({"value":42,"source":"server"}),
            json!({"value":"42","source":"personal"}),json!({"value":42,"source":"personal","path":"hidden"})] {
            assert!(!diagnostic_value(&used,&bad));
        }
    }

    #[test]
    fn diagnosis_checks_effective_types_sources_limits_and_resources() {
        let levels = json!(["server","personal"]);
        let choice = json!({"levels":levels,"type":"choice","choices":["yes"],"rule":"override"});
        assert!(diagnostic_value(&choice,&json!({"value":"yes","source":"server","locked":true})));
        assert!(!diagnostic_value(&choice,&json!({"value":"no","source":"server"})));
        assert!(!diagnostic_value(&choice,&json!({"value":"yes","source":"organization"})));
        assert!(!diagnostic_value(&choice,&json!({"value":"yes","source":"personal","debug":true})));
        let list = json!({"levels":levels,"type":"list","rule":"merge"});
        let entry = json!({"value":"tag","source":"personal"});
        assert!(diagnostic_value(&list,&json!([entry])));
        assert!(!diagnostic_value(&list,&json!([{"value":"tag","source":"server","detail":"secret"}])));
        assert!(!diagnostic_value(&list,&Value::Array(vec![entry;30_001])));
        let limit = json!({"levels":levels,"type":"number","rule":"limit","perResource":"a.book"});
        let value = json!({"value":7,"min":null,"minSource":null,"max":7,"maxSource":"server"});
        assert!(diagnostic_value(&limit,&json!({"byResource":{"one":value,"two":null}})));
        assert!(!diagnostic_value(&limit,&value));
        for origin in [json!(null),json!("personal"),json!("server"),json!("organization"),
            json!(true),json!(1),json!({"debug":true})] {
            let mut item = value.clone();
            item["valueSource"] = origin.clone();
            assert_eq!(diagnostic_value(&limit,&json!({"byResource":{"one":item}})),
                origin.is_null() || origin == "personal" || origin == "server");
            item["extra"] = json!(true);
            assert!(!diagnostic_value(&limit,&json!({"byResource":{"one":item}})));
        }
        assert!(!diagnostic_value(&limit,&json!({"byResource":{"bad name":value}})));
        assert!(!diagnostic_value(&limit,&json!({"byResource":{"one":value},"ids":[] })));
        for (key,bad) in [("minSource",json!("server")),("maxSource",json!(null)),("value",json!(8)),("extra",json!(true))] {
            let mut item = value.clone();
            item[key] = bad;
            assert!(!diagnostic_value(&limit,&json!({"byResource":{"one":item}})));
        }
    }

    #[test]
    fn existing_shared_books_are_scoped_to_organization_policy_reads() {
        let field = json!({"id":"org.fuzzypeanut.contacts.organization-sharing","type":"boolean",
            "rule":"override","levels":["server","organization"]});
        let fields = std::slice::from_ref(&field);
        let snapshot = json!({"revision":0,"values":{}});
        let read = |count: Value| {
            let mut result = snapshot.clone();
            result["existingSharedBooks"] = count;
            result
        };
        for count in [0,1,9_007_199_254_740_991u64] {
            let result = managed_reply(read(json!(count)), fields, "organization", false).unwrap();
            assert_eq!(result["existingSharedBooks"],count);
            assert_eq!(result["snapshot"],snapshot);
        }
        for value in [json!(-1),json!(0.5),json!(9_007_199_254_740_992u64),json!(null),json!(true),
            json!("1"),json!({"id":"private-book"}),json!(["name"])] {
            assert!(managed_reply(read(value), fields, "organization", false).is_err());
        }
        assert!(managed_reply(read(json!(2)), fields, "server", false).is_err());
        assert!(managed_reply(read(json!(2)), fields, "organization", true).is_err());
        assert!(managed_reply(snapshot.clone(),fields,"organization",false).unwrap().get("existingSharedBooks").is_none());
        for (key, value) in [("id",json!("org.example.book")),("levels",json!(["server"])),
            ("type",json!("text")),("private",json!(true)),("editor",json!("application"))] {
            let mut other = field.clone();
            other[key] = value;
            assert!(managed_reply(read(json!(2)), &[other], "organization", false).is_err());
        }
    }

    #[test]
    fn inherited_server_values_are_bounded_to_shared_public_organization_reads() {
        let levels = json!(["server","organization"]);
        let fields = [
            json!({"id":"a.limit","type":"number","rule":"limit","levels":levels,"perResource":"a.file"}),
            json!({"id":"a.digest","type":"boolean","rule":"override","levels":levels}),
            json!({"id":"a.tags","type":"list","rule":"merge","levels":levels}),
            json!({"id":"a.private","type":"text","rule":"override","levels":levels,"private":true}),
            json!({"id":"a.reference","type":"text","rule":"override","levels":levels,"referenceType":"a.id"}),
            json!({"id":"a.server","type":"text","levels":["server"]}),
            json!({"id":"a.organization","type":"text","levels":["organization"]}),
        ];
        let snapshot = json!({"revision":5,"values":{"a.limit":{"min":30}}});
        let read = |values:Value| {
            let mut body = snapshot.clone();
            body["inherited"] = values;
            body
        };
        let values = json!({"a.limit":{"max":0},"a.digest":{"value":false,"locked":true},"a.tags":["general"]});
        let result = managed_reply(read(values.clone()),&fields,"organization",false).unwrap();
        assert_eq!(result["snapshot"],snapshot);
        assert_eq!(result["inherited"],values);
        assert!(managed_reply(read(values.clone()),&fields,"organization",true).is_err());
        assert!(managed_reply(read(values),&fields,"server",false).is_err());
        assert!(managed_reply(snapshot.clone(),&fields,"organization",false).unwrap().get("inherited").is_none());
        assert_eq!(managed_reply(read(json!({})),&fields,"organization",false).unwrap()["inherited"],json!({}));
        for invalid in [
            json!(null), json!([]), json!({"another.key":true}), json!({"a.server":"server only"}),
            json!({"a.private":{"value":"secret"}}), json!({"a.organization":"another tenant"}),
            json!({"a.reference":{"value":"foreign record"}}), json!({"a.digest":{"value":0}}),
            json!({"a.limit":{"byResource":{"file":7}}}), json!({"a.tags":["one",null]}),
            json!({"a.limit":{"max":7,"organizations":["another"]}}), json!({"a.tags":[],"revision":1})
        ] {
            assert_eq!(managed_reply(read(invalid),&fields,"organization",false),Err(UNAVAILABLE));
        }
    }

    #[test]
    fn a_diagnostic_test_takes_declared_inputs_and_returns_only_bounded_text() {
        let field = json!({"id":"a.blocked","levels":["server","personal"],"type":"list","rule":"merge",
            "test":{"title":"Check","description":"Check a sender.","inputs":[
                {"id":"sender","title":"Sender","maxLength":5},{"id":"name","title":"Name","maxLength":4,"optional":true}]}});
        let accepts = |inputs: Value| test_inputs(&field["test"], &json!({"inputs":inputs}));
        assert!(accepts(json!({"sender":"a@b.c"})) && accepts(json!({"sender":"äöüßé","name":"Al"})));
        for bad in [json!({}),json!({"name":"Al"}),json!({"sender":""}),json!({"sender":" "}),json!({"sender":"a@b.cd"}),
            json!({"sender":1}),json!({"sender":"a\nb"}),json!({"sender":"a","other":"b"}),json!(["a"]),json!(null)] {
            assert!(!accepts(bad.clone()), "{bad}");
        }
        assert!(!test_inputs(&field["test"], &json!({"inputs":{"sender":"a"},"member":"other"})));
        let detail = json!({"text":"example.test","source":"personal","since":"2026-12-24T10:00:00.123Z"});
        let answer = |details: Value| json!({"result":"Blocked by Personal settings.","details":details});
        for details in [json!([]),json!([{"text":"Rules were not checked."}]),json!([detail]),Value::Array(vec![detail.clone();100])] {
            assert!(test_answer(&field, &answer(details)));
        }
        assert!(!test_answer(&field, &answer(Value::Array(vec![detail.clone();101]))));
        for (key, bad) in [("text",json!("")),("text",json!("a\nb")),("text",json!("a".repeat(1001))),("text",json!(null)),
            ("source",json!("organization")),("source",json!(null)),("since",json!("yesterday")),
            ("since",json!("2026-12-24T10:00:00+01:00")),("since",json!("2026-12-24T10:00:00.Z")),("subject",json!("hidden"))] {
            let mut invalid = detail.clone();
            invalid[key] = bad;
            assert!(!test_answer(&field, &answer(json!([invalid]))), "{key}");
        }
        for bad in [json!({"result":"Blocked."}),json!({"result":" ","details":[]}),json!({"result":"a".repeat(501),"details":[]}),
            json!({"result":"Blocked.","details":[],"message":"hidden"}),json!({"result":"Blocked.","details":{}}),json!([])] {
            assert!(!test_answer(&field, &bad), "{bad}");
        }
    }

    #[test]
    fn locks_apply_only_above_a_declared_lower_level() {
        let mut field = json!({"id":"a.option","type":"boolean","rule":"override","levels":["organization","server"]});
        let stored = json!({"revision":1,"values":{"a.option":{"value":false,"locked":true}}});
        let mut write = stored.clone();
        write["requestId"] = json!(Uuid::new_v4().to_string());
        for personal in [false,true] {
            if personal { field["levels"] = json!(["personal","organization","server"]); }
            let fields = std::slice::from_ref(&field);
            for (level, allowed) in [("server",true),("organization",personal),("personal",false)] {
                assert_eq!(valid_document(&stored,fields,false,level), allowed);
                assert_eq!(valid_document(&write,fields,true,level), allowed);
                assert_eq!(diagnostic_value(&field,&json!({"value":false,"source":level,"locked":true})),allowed);
            }
            let view = json!({"revision":1,"values":{},"inherited":stored["values"]});
            assert!(managed_reply(view,fields,"organization",false).is_ok());
        }
        let single = json!({"type":"boolean","levels":["personal"]});
        assert!(!diagnostic_value(&single,&json!({"value":true,"source":"personal","locked":true})));
    }

    #[test]
    fn managed_layers_match_the_signed_types() {
        let cases = [
            (json!({"type":"boolean"}), json!(false), json!(0)),
            (json!({"type":"text"}), json!(""), json!({"value":"note"})),
            (json!({"type":"choice","choices":["one","two"]}), json!("one"), json!("other")),
            (json!({"type":"number","rule":"limit","perResource":"org.example.file"}), json!({"min":0,"max":8}), json!({"min":9,"max":8})),
            (json!({"type":"list","rule":"merge"}), json!(["one","two"]), json!(["one",2])),
            (json!({"type":"boolean","rule":"override"}), json!({"value":false,"locked":true}), json!({"value":false,"locked":1})),
        ];
        for (declaration, valid, invalid) in cases {
            assert!(layer(&declaration, &valid));
            assert!(!layer(&declaration, &invalid));
        }
        let resource = json!({"type":"number","rule":"limit","perResource":"org.example.file"});
        assert!(!layer(&resource, &json!({"byResource":{"file-1":5}})));
        assert!(!layer(&resource, &json!({"max":8,"byResource":{"file-1":5}})));
        let limit = json!({"type":"number","rule":"limit"});
        for invalid in [json!({}), json!(4), json!({"max":null}), json!({"max":1,"memberId":"other"})] {
            assert!(!layer(&limit, &invalid));
        }
        let list = json!({"type":"list","rule":"merge"});
        assert!(layer(&list, &json!(vec!["a"; 10_000])));
        assert!(!layer(&list, &json!(vec!["a"; 10_001])));
    }

    #[test]
    fn organization_records_use_only_the_application_editor() {
        let fields = [
            json!({"id":"a.limits","levels":["organization"],"editor":"application",
                "type":"number","perResource":"a.member","private":true}),
            json!({"id":"a.collections","levels":["organization"],"editor":"application",
                "type":"list","referenceType":"a.collection","private":true}),
            json!({"id":"a.enabled","levels":["organization"],"type":"boolean"}),
        ];
        let read = |v: Value| json!({"revision":0,"values":v});
        let write = |v: Value| json!({"requestId":"c84f3f99-2447-4849-b4fb-bec917d2cc6d","revision":0,"values":v});
        assert!(managed_reply(read(json!({"a.enabled":true})), &fields, "organization", false).is_ok());
        assert!(valid_document(&write(json!({"a.enabled":false})), &fields, true, "organization"));
        for (field, raw) in [(&fields[0],json!(42)), (&fields[1],json!(["item"]))] {
            let id = field["id"].as_str().unwrap();
            for value in [raw, json!(null), json!({"byResource":{"member":42}})] {
                let values = json!({id:value, "a.enabled":true});
                assert!(!valid_document(&write(values.clone()), &fields, true, "organization"));
                assert!(managed_reply(read(values), &fields, "organization", false).is_err());
            }
            assert!(diagnostic_value(field,&json!({"private":true,"set":false})));
            assert!(!diagnostic_value(field,&json!({"private":true,"set":true,"id":"item"})));
        }
    }

    #[test]
    fn only_managed_values_and_the_exact_wire_envelope_cross_the_origin() {
        let settings = [json!({"id":"example.flag","type":"boolean"})];
        let valid = |doc: &Value, write| valid_document(doc, &settings, write, "organization");
        let mut doc = json!({"revision":0,"values":{"example.flag":false}});
        assert!(valid(&doc, false));
        assert!(!valid(&doc, true));
        doc["values"]["example.flag"] = Value::Null;
        assert!(!valid(&doc, false));
        doc["requestId"] = json!(Uuid::new_v4().to_string());
        assert!(valid(&doc, true));
        assert!(!valid(&doc, false));
        for (field, value) in [
            ("values",json!({})), ("values",json!({"example.other":true})),
            ("revision",json!(9_007_199_254_740_992_u64)), ("requestId",json!("bad")),
            ("actor",json!("other")), ("organization",json!("other")), ("confirmation",json!("secret")),
        ] {
            let mut changed = doc.clone();
            changed[field] = value;
            assert!(!valid(&changed, true));
        }
    }

    #[test]
    fn deletion_reviews_accept_counts_only_and_never_name_other_tenants_at_the_organization_level() {
        let impact = json!({"code":"DELETION_CONFIRMATION_REQUIRED","confirmation":"opaque",
            "members":1,"items":0,"graceDays":7});
        assert!(valid_conflict(&impact,"organization"));
        assert!(valid_conflict(&impact,"server"));
        assert!(!valid_conflict(&impact,"personal"));
        let mut combined = impact.clone();
        combined["organizations"] = json!(["elsewhere"]);
        assert!(valid_conflict(&combined,"server"));
        assert!(!valid_conflict(&combined,"organization"));
        for (key, value) in [("confirmation",json!("")), ("members",json!(-1)), ("items",json!(true)),
            ("items",json!(9_007_199_254_740_992_u64)), ("items",json!(1.5)), ("graceDays",json!(0)),
            ("filename",json!("sensitive")), ("organizations",json!([])), ("organizations",json!(["same","same"]))] {
            let mut invalid = impact.clone();
            invalid[key] = value;
            assert!(!valid_conflict(&invalid,"server"));
            assert!(!valid_conflict(&invalid,"organization"));
        }
        let settings = [json!({"id":"org.example.days","rule":"limit","type":"number"})];
        let mut write = json!({"requestId":Uuid::new_v4().to_string(),"revision":2,
            "confirmation":"opaque","values":{"org.example.days":{"max":7}}});
        assert!(valid_document(&write,&settings,true,"organization"));
        write["values"]["org.example.days"] = Value::Null;
        assert!(valid_document(&write,&settings,true,"organization"));
        assert!(!valid_document(&write,&settings,true,"personal"));
    }

    #[test]
    fn conflict_responses_cannot_disclose_other_organizations_to_a_local_administrator() {
        let mut conflict = json!({"code":"LIMIT_CONFIRMATION_REQUIRED","organizations":["org"],"confirmation":"opaque"});
        assert!(valid_conflict(&conflict,"server"));
        assert!(!valid_conflict(&conflict,"organization"));
        conflict["organizations"] = json!(["org","org"]);
        assert!(!valid_conflict(&conflict,"server"));
        assert!(valid_conflict(&json!({"code":"LIMIT_CONFLICT","min":null,"max":0}),"organization"));
        let expired = json!({"code":"STALE_CONFIRMATION"});
        assert!(valid_conflict(&expired,"server"));
        assert!(valid_conflict(&expired,"organization"));
        assert!(!valid_conflict(&expired,"personal"));
        assert!(!valid_conflict(&json!({"code":"STALE_CONFIRMATION","items":5}),"organization"));
        assert!(valid_conflict(&json!({"code":"STALE_REVISION"}),"server"));
        assert!(!valid_conflict(&json!({"code":"STALE_REVISION","private":"secret"}),"server"));
    }
}
