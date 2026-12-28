//! Capability-addressed calls and the provider connection test (PRD 0054).
//!
//! `/api/v1/capabilities/{capability}/v{major}/...` reaches whichever provider the organization currently binds, so a
//! consumer needs no provider's plugin ID. The Registry resolves the binding again at every recheck. The caller is
//! authorized for the provider's own route exactly as when calling that route directly.
use super::{Access, App, CHECK_TIMEOUT, DENIED, INVALID, Result, UNAVAILABLE, bounded_json_reply, canonical_path,
    identifier, json_reply};
use axum::http::{Method, StatusCode, header};
use ring::digest::{SHA256, digest};
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::time::timeout;

pub(crate) const PREFIX: &str = "/api/v1/capabilities/";

#[derive(Debug, PartialEq)]
pub(crate) struct Capability {
    name: String,
    major: u32,
}

pub(crate) struct Bound {
    plugin: String,
    candidate: String,
    pub(crate) path: String,
}

impl Capability {
    /// The capability a path names, and what follows it. The suffix is checked with the provider's route.
    pub(crate) fn parse(path: &str) -> Option<(Self, &str)> {
        let (name, rest) = path.strip_prefix(PREFIX)?.split_once('/')?;
        let (major, suffix) = rest.find('/').map_or((rest, ""), |at| rest.split_at(at));
        let digits = major.strip_prefix('v')?;
        let major = digits.parse::<u32>().ok().filter(|value| *value > 0 && value.to_string() == digits)?;
        identifier(name).then(|| (Self { name: name.into(), major }, suffix))
    }

    pub(crate) async fn resolve(&self, app: &App, org: &str) -> Result<Bound> {
        let proof = app.registry_key.proof("fp.registry", "registry:resolve-capability",
            json!({"org":org,"request":self.name,"fence":format!("v{}", self.major)}))?;
        let registry = &app.registry;
        let bound = json_reply(registry.client.post(registry.url("/internal/v1/registry/capabilities/binding", None))
            .bearer_auth(proof).json(&json!({"organization":org,"capability":self.name,"major":self.major}))).await?;
        let field = |name: &str| bound[name].as_str().map(str::to_owned).ok_or(UNAVAILABLE);
        let bound = Bound { plugin: field("pluginId")?, candidate: field("candidate")?, path: field("path")? };
        if canonical_path(&bound.path) { Ok(bound) } else { Err(UNAVAILABLE) }
    }
}

impl Bound {
    /// Only the provider's offered route answers for the capability. A route nested beneath it, such as its
    /// configuration, needs its own address.
    pub(crate) fn serves(&self, binding: &Value) -> bool {
        binding["route"]["pluginId"] == self.plugin.as_str() && binding["route"]["prefix"] == self.path.as_str()
            && binding["destination"]["candidate"] == self.candidate.as_str()
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Input {
    operation: String,
    capability: String,
    plugin_id: Option<String>,
    candidate: Option<String>,
}

/// The administrator's change as the Registry receives it. A browser cannot state a test's outcome.
pub(crate) fn change(input: &[u8], revision: i64, request_id: &str) -> Result<Value> {
    let input: Input = serde_json::from_slice(input).map_err(|_| INVALID)?;
    if !matches!(input.operation.as_str(), "test" | "select" | "reset") || !identifier(&input.capability) {
        return Err(INVALID);
    }
    let mut change = json!({"operation":input.operation,"capability":input.capability,"revision":revision,
        "requestId":request_id});
    for (name, value) in [("pluginId", input.plugin_id), ("candidate", input.candidate)] {
        if let Some(value) = value {
            if !identifier(&value) { return Err(INVALID); }
            change[name] = json!(value);
        }
    }
    Ok(change)
}

/// The route a test connects to, from the Registry's provider list. A release that is not listed fails the test: it may
/// be offered again before the Registry records the outcome, and an unreached provider must never count as passed. The
/// Registry still refuses a release it does not offer and answers a replay from its receipt.
fn target(state: &Value, change: &mut Value) -> Option<String> {
    let path = state["capabilities"].as_array().into_iter().flatten()
        .filter(|item| item["capability"] == change["capability"])
        .flat_map(|item| item["providers"].as_array().into_iter().flatten())
        .find(|provider| provider["pluginId"] == change["pluginId"] && provider["candidate"] == change["candidate"])
        .and_then(|provider| provider["path"].as_str())
        .filter(|path| canonical_path(path)).map(str::to_owned);
    if path.is_none() { change["code"] = json!("ROUTE_UNAVAILABLE"); }
    path
}

/// Runs the connection test a change asks for and adds its failure code. The test resolves the provider's route,
/// connects with the platform's client identity and has Identity verify the workload's answer to a new challenge.
/// It calls no provider operation, so it proves reachability and identity, not the provider's behaviour.
pub(crate) async fn tested(app: &Arc<App>, organization: &str, actor: &str, mut change: Value) -> Result<Value> {
    if change["operation"] != "test" { return Ok(change); }
    let signer = app.registry_catalog_key.as_ref().ok_or(UNAVAILABLE)?;
    let body = serde_json::to_vec(&json!({"organization":organization,"actor":actor,"change":null}))
        .map_err(|_| UNAVAILABLE)?;
    let hash: String = digest(&SHA256, &body).as_ref().iter().map(|byte| format!("{byte:02x}")).collect();
    let proof = signer.proof("fp.registry", "registry:catalog-admin",
        json!({"org":organization,"request":"provider-admin","fence":hash}))?;
    let registry = &app.registry;
    let state = bounded_json_reply(registry.client
        .post(registry.url("/internal/v1/registry/providers/administration", None)).bearer_auth(proof)
        .header(header::CONTENT_TYPE, "application/json").body(body), 200 * 1024).await?;
    let Some(path) = target(&state, &mut change) else { return Ok(change) };
    let access = Access { app: app.clone(), org: organization.into(), method: Method::GET, path,
        handle: String::new(), capability: None };
    let code = match timeout(CHECK_TIMEOUT, access.route()).await {
        Ok(Ok(binding)) if binding["route"]["pluginId"] == change["pluginId"]
            && binding["destination"]["candidate"] == change["candidate"] =>
            match timeout(CHECK_TIMEOUT, access.ready(&binding)).await {
                Ok(Ok(())) => None,
                _ => Some("WORKLOAD_UNAVAILABLE"),
            },
        Ok(Ok(_) | Err(DENIED)) => Some("ROUTE_UNAVAILABLE"),
        // The Registry did not answer, which says nothing about the provider.
        _ => return Err(StatusCode::SERVICE_UNAVAILABLE),
    };
    if let Some(code) = code { change["code"] = json!(code); }
    Ok(change)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_capability_path_names_one_capability_and_major_version() {
        let parsed = |path: &str| Capability::parse(path).map(|(capability, suffix)|
            (capability.name, capability.major, suffix.to_owned()));
        assert_eq!(parsed("/api/v1/capabilities/org.example.files.store/v1/items/3"),
            Some(("org.example.files.store".into(), 1, "/items/3".into())));
        assert_eq!(parsed("/api/v1/capabilities/org.example.files.store/v12"),
            Some(("org.example.files.store".into(), 12, String::new())));
        for refused in ["/api/v1/capabilities/", "/api/v1/capabilities/org.example.store",
            "/api/v1/capabilities/org.example.store/1", "/api/v1/capabilities/org.example.store/v0",
            "/api/v1/capabilities/org.example.store/v01", "/api/v1/capabilities/org.example.store/v1.0/x",
            "/api/v1/capabilities//v1/x", "/api/v1/capabilities/org%2Eexample/v1", "/api/v1/plugins/org.example/v1"] {
            assert_eq!(parsed(refused), None, "{refused}");
        }
    }

    #[test]
    fn only_the_offered_route_of_the_bound_release_serves() {
        let bound = Bound { plugin: "org.example.files".into(), candidate: "sha256:a".into(),
            path: "/api/v1/plugins/org.example.files".into() };
        let binding = json!({"route":{"pluginId":"org.example.files","prefix":"/api/v1/plugins/org.example.files"},
            "destination":{"candidate":"sha256:a"}});
        assert!(bound.serves(&binding));
        for (pointer, value) in [("/route/prefix", "/api/v1/plugins/org.example.files/settings"),
            ("/route/pluginId", "org.other.files"), ("/destination/candidate", "sha256:b")] {
            let mut other = binding.clone();
            *other.pointer_mut(pointer).unwrap() = json!(value);
            assert!(!bound.serves(&other), "{pointer}");
        }
    }

    #[test]
    fn a_test_without_a_route_is_a_failed_test() {
        let state = json!({"capabilities":[{"capability":"org.example.store","providers":[
            {"pluginId":"org.example","candidate":"sha256:a","path":"/api/v1/plugins/org.example"},
            {"pluginId":"org.other","candidate":"sha256:a","path":"/api/v1/../secret"}]}]});
        let test = |plugin: &str, candidate: &str| json!({"operation":"test","capability":"org.example.store",
            "pluginId":plugin,"candidate":candidate});
        let mut listed = test("org.example", "sha256:a");
        assert_eq!(target(&state, &mut listed).as_deref(), Some("/api/v1/plugins/org.example"));
        assert_eq!(listed.get("code"), None);
        for (plugin, candidate) in [("org.example", "sha256:b"), ("org.absent", "sha256:a"), ("org.other", "sha256:a")] {
            let mut missing = test(plugin, candidate);
            assert_eq!(target(&state, &mut missing), None);
            assert_eq!(missing["code"], "ROUTE_UNAVAILABLE", "{plugin} {candidate}");
        }
    }

    #[test]
    fn a_browser_cannot_state_the_outcome_of_a_test() {
        let accepted = change(br#"{"operation":"test","capability":"org.example.store","pluginId":"org.example","candidate":"sha256:a"}"#, 2, "r");
        assert_eq!(accepted.unwrap()["pluginId"], "org.example");
        for refused in [&br#"{"operation":"test","capability":"org.example.store","code":"X"}"#[..],
            br#"{"operation":"remove","capability":"org.example.store"}"#,
            br#"{"operation":"select","capability":"org/example"}"#] {
            assert_eq!(change(refused, 2, "r"), Err(INVALID));
        }
    }
}
