//! Administrative access to the two managed levels of settings v1.
//! This origin never proxies application paths, modules, cookies or headers.
use super::*;
use crate::{Access, canonical_path, identifier};
use axum::{extract::Path, http::Method};
use futures_util::StreamExt;
use serde_json::Value;

struct Scope {
    app: Arc<App>,
    organization: String,
    handle: String,
    level: String,
}

impl Scope {
    fn new(app: Arc<App>, level: String, request: &Request) -> Result<Self> {
        if !app.administration_only { return Err(StatusCode::NOT_FOUND); }
        let headers = request.headers();
        let host = request.uri().authority().map(|a| a.as_str()).or_else(|| unique_header(headers, "host"));
        if host.and_then(|h| crate::origin_url(&format!("https://{h}")).ok())
            .is_none_or(|url| url.origin().ascii_serialization() != app.public_origin)
            || (request.method() == Method::PUT || headers.contains_key(header::ORIGIN))
                && unique_header(headers, "origin") != Some(app.public_origin.as_str())
        { return Err(DENIED); }
        if !matches!(level.as_str(), "server" | "organization")
            || !matches!(*request.method(), Method::GET | Method::PUT)
            || request.uri().query().is_some() || request.uri().path().contains('%')
        { return Err(INVALID); }
        let organization = unique_header(headers, "x-fp-organization").filter(|s| identifier(s)).ok_or(INVALID)?;
        let handle = session(headers).ok_or(StatusCode::UNAUTHORIZED)?;
        Ok(Self { app, level, handle, organization: organization.to_owned() })
    }

    async fn routes(&self) -> Result<Vec<CandidateRoute>> {
        let (routes, _) = catalog_routes(&self.app, &self.handle, &self.organization).await?;
        Ok(routes.into_iter().filter(|r| r.has_settings && !r.configuration).collect())
    }

    async fn target(&self, route: &CandidateRoute, method: Method) -> Result<Target> {
        let path = format!("{}/settings/{}", route.path, self.level);
        if !canonical_path(&path) { return Err(DENIED); }
        let access = Access { app: self.app.clone(), org: self.organization.clone(),
            handle: self.handle.clone(), method, path };
        let binding = timeout(CHECK_TIMEOUT, access.route()).await.map_err(|_| UNAVAILABLE)??;
        if binding["route"]["pluginId"] != route.plugin_id || binding["destination"]["candidate"] != route.candidate {
            return Err(DENIED);
        }
        // An installed application can declare settings at a different level only.
        let mut settings = declarations(&self.app, &self.organization, route).await?;
        settings.retain(|item| item["levels"].as_array().is_some_and(|levels| levels.iter().any(|v| v == &self.level)));
        if settings.is_empty() { return Err(DENIED); }
        Ok(Target { access, binding, settings })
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
    async fn permission(&self, level: &str) -> Result<String> {
        let (proof, _) = self.access.check(&self.binding).await?;
        let auth = &self.access.app.authorization;
        let decision = timeout(CHECK_TIMEOUT, crate::json_reply(auth.client
            .post(auth.url("/api/v1/authorization/settings/check", None))
            .bearer_auth(&proof).json(&json!({"check":self.access.route_check(&self.binding)?, "permission":level}))))
            .await.map_err(|_| UNAVAILABLE)??;
        if decision["decision"] != "allow" { return Err(DENIED); }
        Ok(proof)
    }
}

// Fetch declarations and check the exact GET permission, without reading any application's values.
pub(crate) async fn list(State(app): State<Arc<App>>, Path(level): Path<String>, request: Request) -> Result<Response> {
    let scope = Scope::new(app, level, &request)?;
    let _slot = scope.app.slots.try_acquire().map_err(|_| UNAVAILABLE)?;
    let routes = scope.routes().await?;
    let checks = futures_util::stream::iter(routes).map(|route| {
        let scope = &scope;
        async move {
            let target = scope.target(&route, Method::GET).await?;
            target.permission(&scope.level).await?;
            Ok::<_,StatusCode>((route.plugin_id, route.label))
        }
    });
    let mut applications = std::collections::BTreeMap::new();
    let mut unavailable = false;
    for result in checks.buffered(4).collect::<Vec<_>>().await {
        match result {
            Ok((plugin, label)) => { applications.entry(plugin).or_insert(label); }
            Err(DENIED) => {}
            Err(_) => unavailable = true,
        }
    }
    let applications: Vec<_> = applications.into_iter().map(|(id,label)|json!({"id":id,"label":label})).collect();
    Ok(reply(StatusCode::OK, json!({"applications":applications,"unavailable":unavailable})))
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

fn valid_document(body: &Value, settings: &[Value], write: bool, level: &str) -> bool {
    let (Some(map), Some(values)) = (body.as_object(), body["values"].as_object()) else { return false };
    if !body["revision"].as_u64().is_some_and(|r| r <= 9_007_199_254_740_991) { return false; }
    if write {
        let Some(id) = body["requestId"].as_str() else { return false };
        if values.is_empty() || !Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == id)
            || !map.keys().all(|k| matches!(k.as_str(),"requestId"|"revision"|"values"|"confirmation"))
            || map.get("confirmation").is_some_and(|v| level != "server" || v.as_str().is_none_or(str::is_empty))
        { return false; }
    } else if map.len() != 2 { return false; }
    values.iter().all(|(id, value)| settings.iter().any(|s| s["id"] == id.as_str()
        && (write && value.is_null() || layer(s, value))))
}

// Only an organization read may carry the server layers that apply here.
// A missing projection is distinct from an explicitly empty server policy.
fn managed_reply(mut body: Value, settings: &[Value], level: &str, write: bool) -> Result<Value> {
    let inherited = if !write && level == "organization" {
        body.as_object_mut().and_then(|map| map.remove("inherited"))
    } else { None };
    if !valid_document(&body, settings, false, level) { return Err(UNAVAILABLE); }
    let mut response = json!({"settings":settings, "snapshot":body});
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

fn valid_conflict(body: &Value, level: &str) -> bool {
    let Some(map) = body.as_object() else { return false };
    match body["code"].as_str() {
        Some("STALE_REVISION" | "REQUEST_ID_REUSED") => map.len() == 1,
        Some("LIMIT_CONFLICT") => map.len() == 3 && ["min","max"].iter()
            .all(|k| map.get(*k).is_some_and(|v| v.is_null() || v.is_number())),
        Some("LIMIT_CONFIRMATION_REQUIRED") if level == "server" => map.len() == 3
            && body["confirmation"].as_str().is_some_and(|s| !s.is_empty())
            && body["organizations"].as_array().is_some_and(|a| {
                let mut seen = std::collections::HashSet::new();
                !a.is_empty() && a.iter().all(|v| v.as_str().is_some_and(|id| !id.is_empty() && seen.insert(id)))
            }),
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

pub(crate) async fn manage(State(app): State<Arc<App>>, Path((level,plugin)): Path<(String,String)>,
    request: Request) -> Result<Response>
{
    let scope = Scope::new(app, level, &request)?;
    if !identifier(&plugin) { return Err(INVALID); }
    let _slot = scope.app.slots.try_acquire().map_err(|_| UNAVAILABLE)?;
    let write = request.method() == Method::PUT;
    let input = if write {
        if unique_header(request.headers(),"content-type")
            .is_none_or(|t| !t.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("application/json"))
        { return Err(StatusCode::UNSUPPORTED_MEDIA_TYPE); }
        let bytes = timeout(std::time::Duration::from_secs(30), to_bytes(request.into_body(), REQUEST_LIMIT))
            .await.map_err(|_| StatusCode::REQUEST_TIMEOUT)?.map_err(|_| StatusCode::PAYLOAD_TOO_LARGE)?;
        Some(serde_json::from_slice::<Value>(&bytes).map_err(|_| INVALID)?)
    } else { None };
    let routes = scope.routes().await?;
    let route = routes.iter().find(|r| r.plugin_id == plugin).ok_or(DENIED)?;
    // Both operations return a full snapshot. A write needs the separate
    // read route permission too, even when the plugin splits GET and PUT.
    let read = scope.target(route, Method::GET).await?;
    let read_proof = read.permission(&scope.level).await?;
    let change = if write { Some(scope.target(route, Method::PUT).await?) } else { None };
    let (target, proof) = match &change {
        Some(target) => (target, target.permission(&scope.level).await?),
        None => (&read, read_proof),
    };
    let (workload, _) = target.access.peer(&target.binding)?;
    let peer = &workload.peer;
    let mut upstream = peer.client.request(target.access.method.clone(), peer.url(&target.access.path, None))
        .bearer_auth(proof);
    if let Some(body) = input {
        if !valid_document(&body, &target.settings, true, &scope.level) { return Err(INVALID); }
        upstream = upstream.json(&body);
    } else if scope.level == "organization" {
        upstream = upstream.header("X-FP-Include-Inherited", "server");
    }
    let result = timeout(CHECK_TIMEOUT, exchange(upstream)).await.map_err(|_| UNAVAILABLE)?;
    // Do not disclose a snapshot or conflict after a grant, session or candidate changed.
    if let Some(target) = &change { target.permission(&scope.level).await?; }
    read.permission(&scope.level).await?;
    let (status, body) = result?;
    match status {
        StatusCode::OK => Ok(reply(status, managed_reply(body, &read.settings, &scope.level, write)?)),
        StatusCode::CONFLICT if write && valid_conflict(&body, &scope.level) => Ok(reply(status, body)),
        _ => Err(UNAVAILABLE),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn conflict_responses_cannot_disclose_other_organizations_to_a_local_administrator() {
        let mut conflict = json!({"code":"LIMIT_CONFIRMATION_REQUIRED","organizations":["org"],"confirmation":"opaque"});
        assert!(valid_conflict(&conflict,"server"));
        assert!(!valid_conflict(&conflict,"organization"));
        conflict["organizations"] = json!(["org","org"]);
        assert!(!valid_conflict(&conflict,"server"));
        assert!(valid_conflict(&json!({"code":"LIMIT_CONFLICT","min":null,"max":0}),"organization"));
        assert!(valid_conflict(&json!({"code":"STALE_REVISION"}),"server"));
        assert!(!valid_conflict(&json!({"code":"STALE_REVISION","private":"secret"}),"server"));
    }
}
