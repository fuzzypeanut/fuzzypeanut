use crate::{manifest::items, version};
use semver::Version;
use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Serialize)]
pub struct Resolution<'a> {
    order: Vec<&'a str>,
    optional_unavailable: BTreeMap<&'a str, Vec<&'a str>>,
}

type Graph<'a> = BTreeMap<&'a str, BTreeSet<&'a str>>;

fn order<'a>(graph: &Graph<'a>) -> Result<Vec<&'a str>, &'static str> {
    let mut outstanding: BTreeMap<_, _> = graph.iter().map(|(&id, edges)| (id, edges.len())).collect();
    let mut successors: Graph<'_> = BTreeMap::new();
    for (&id, edges) in graph {
        for &dependency in edges {
            successors.entry(dependency).or_default().insert(id);
        }
    }
    let mut ready: BTreeSet<_> = outstanding.iter().filter_map(|(&id, &count)| (count == 0).then_some(id)).collect();
    let mut result = Vec::with_capacity(graph.len());
    while let Some(id) = ready.pop_first() {
        result.push(id);
        if let Some(edges) = successors.get(id) {
            for successor in edges {
                let count = outstanding.get_mut(successor).ok_or("REFERENCE_UNKNOWN")?;
                *count -= 1;
                if *count == 0 {
                    ready.insert(successor);
                }
            }
        }
    }
    if result.len() != graph.len() {
        return Err("DEPENDENCY_CYCLE");
    }
    Ok(result)
}

/// Retire required consumers before their providers. Only follow inbound required
/// edges from a changed package. Unrelated installations stay under their own owners.
pub fn retirement_order<'a>(manifests: impl IntoIterator<Item = &'a Value>, changes: &[&str]) -> Result<Vec<&'a str>, &'static str> {
    let mut consumers = Graph::new();
    let manifests: Vec<_> = manifests.into_iter().collect();
    for manifest in &manifests {
        let id = manifest["id"].as_str().ok_or("INVALID_MANIFEST")?;
        if consumers.insert(id, BTreeSet::new()).is_some() {
            return Err("DUPLICATE_ID");
        }
    }
    for manifest in manifests {
        let id = manifest["id"].as_str().ok_or("INVALID_MANIFEST")?;
        for dependency in items(&manifest["dependencies"]) {
            if dependency["optional"].as_bool().ok_or("INVALID_MANIFEST")? { continue; }
            let provider = dependency["id"].as_str().ok_or("INVALID_MANIFEST")?;
            if let Some(users) = consumers.get_mut(provider) { users.insert(id); }
        }
    }
    let mut affected = Graph::new();
    let mut pending = Vec::new();
    for &change in changes {
        let (&id, _) = consumers.get_key_value(change).ok_or("OPERATION_UNKNOWN")?;
        pending.push(id);
    }
    while let Some(id) = pending.pop() {
        if let Some(users) = consumers.remove(id) {
            pending.extend(users.iter().copied());
            affected.insert(id, users);
        }
    }
    order(&affected)
}

pub fn resolve(manifests: &[Value]) -> Result<Resolution<'_>, &'static str> {
    let mut packages = BTreeMap::new();
    for manifest in manifests {
        let id = manifest["id"].as_str().ok_or("INVALID_MANIFEST")?;
        let release = Version::parse(manifest["version"].as_str().ok_or("INVALID_MANIFEST")?)
            .map_err(|_| "INVALID_VERSION")?;
        if packages.insert(id, (manifest, release)).is_some() {
            return Err("DUPLICATE_ID");
        }
    }
    let mut graph: Graph<'_> = packages.keys().copied().map(|id| (id, BTreeSet::new())).collect();
    let mut candidates = BTreeSet::new();
    let mut unavailable: BTreeMap<_, Vec<_>> = BTreeMap::new();
    for (&id, (manifest, _)) in &packages {
        for dependency in items(&manifest["dependencies"]) {
            let target = dependency["id"].as_str().ok_or("INVALID_MANIFEST")?;
            let range = dependency["range"].as_str().ok_or("INVALID_MANIFEST")?;
            let optional = dependency["optional"].as_bool().ok_or("INVALID_MANIFEST")?;
            let compatible = packages.get(target).map(|(_, version)| version::matches(range, version))
                .transpose()?.unwrap_or(false);
            match (optional, compatible) {
                (false, false) => return Err("DEPENDENCY_MISSING"),
                (false, true) => { graph.get_mut(id).ok_or("REFERENCE_UNKNOWN")?.insert(target); }
                (true, false) => unavailable.entry(id).or_default().push(target),
                (true, true) => { candidates.insert((id, target)); }
            }
        }
    }
    order(&graph)?;
    for (id, target) in candidates {
        graph.get_mut(id).ok_or("REFERENCE_UNKNOWN")?.insert(target);
        if order(&graph).is_err() {
            graph.get_mut(id).ok_or("REFERENCE_UNKNOWN")?.remove(target);
            unavailable.entry(id).or_default().push(target);
        }
    }
    for missing in unavailable.values_mut() {
        missing.sort_unstable();
    }
    Ok(Resolution { order: order(&graph)?, optional_unavailable: unavailable })
}

#[cfg(test)]
mod tests {
    use super::{resolve, retirement_order};
    use serde_json::{Value, json};

    fn package(id: &str, version: &str, dependencies: Value) -> Value {
        json!({"id":id,"version":version,"dependencies":dependencies})
    }

    #[test]
    fn retirement_is_transitive_and_excludes_optional_and_unrelated_users() {
        let app = |id, provider, optional| package(id, "1.0.0", json!([{"id":provider,"range":"*","optional":optional}]));
        let graph = [
            package("storage", "1.0.0", json!([])), app("editor", "storage", false),
            app("preview", "editor", false), app("viewer", "storage", false),
            app("optional", "editor", true), app("unrelated", "other", false),
        ];
        assert_eq!(retirement_order(&graph, &["editor", "storage"]).unwrap(),
            ["preview", "editor", "viewer", "storage"]);
        assert_eq!(retirement_order(&graph, &["editor"]).unwrap(), ["preview", "editor"]);
        assert_eq!(retirement_order(&graph, &["missing"]), Err("OPERATION_UNKNOWN"));
        let cycle = [app("left", "right", false), app("right", "left", false)];
        assert_eq!(retirement_order(&cycle, &["left"]), Err("DEPENDENCY_CYCLE"));
    }

    /// Calendar requires Contacts (owner decision 2026-12-12): installing it without Contacts is refused, and with
    /// Contacts installed, Contacts comes first. Mail stays an optional edge in both directions.
    #[test]
    fn a_required_application_dependency_is_installed_first_or_refused() {
        let calendar = package("org.fuzzypeanut.calendar", "1.0.0-dev.15",
            json!([{"id":"org.fuzzypeanut.contacts","range":">=1.0.0-dev.1 <2.0.0","optional":false}]));
        let contacts = package("org.fuzzypeanut.contacts", "1.0.0-dev.24", json!([]));
        let mail = package("org.fuzzypeanut.mail", "1.0.0-dev.7",
            json!([{"id":"org.fuzzypeanut.calendar","range":">=1.0.0-dev.1 <2.0.0","optional":true}]));
        assert_eq!(resolve(std::slice::from_ref(&calendar)).err(), Some("DEPENDENCY_MISSING"));
        assert_eq!(resolve(&[calendar.clone(), mail.clone()]).err(), Some("DEPENDENCY_MISSING"));
        let both = [calendar.clone(), contacts.clone()];
        let resolution = serde_json::to_value(resolve(&both).unwrap()).unwrap();
        assert_eq!(resolution["order"], json!(["org.fuzzypeanut.contacts", "org.fuzzypeanut.calendar"]));
        let all = [mail, calendar, contacts];
        let resolution = serde_json::to_value(resolve(&all).unwrap()).unwrap();
        assert_eq!(resolution["order"], json!(["org.fuzzypeanut.contacts", "org.fuzzypeanut.calendar", "org.fuzzypeanut.mail"]));
        // A Contacts release outside the declared range does not satisfy the requirement.
        let future = package("org.fuzzypeanut.contacts", "2.0.0", json!([]));
        let calendar = package("org.fuzzypeanut.calendar", "1.0.0-dev.15",
            json!([{"id":"org.fuzzypeanut.contacts","range":">=1.0.0-dev.1 <2.0.0","optional":false}]));
        assert_eq!(resolve(&[calendar, future]).err(), Some("DEPENDENCY_MISSING"));
    }

    /// PRD 0095 A-2: after stable 1.0.0, Calendar's published range also accepts the next development base of Contacts.
    #[test]
    fn a_required_dependency_follows_development_builds_after_a_stable_release() {
        let pair = |range: &str, version: &str| [
            package("org.fuzzypeanut.contacts", version, json!([])),
            package("org.fuzzypeanut.calendar", version, json!([{"id":"org.fuzzypeanut.contacts","range":range,"optional":false}]))];
        for version in ["1.0.0-dev.30", "1.0.0", "1.0.1-dev.1", "1.0.1-dev.2", "1.0.1", "1.1.0-dev.1", "1.1.0"] {
            assert!(resolve(&pair(">=1.0.0-dev.1 <2.0.0", version)).is_ok(), "{version}");
        }
        assert_eq!(resolve(&pair(">=1.0.0-dev.1 <2.0.0", "2.0.0-dev.1")).err(), Some("DEPENDENCY_MISSING"));
        // A range that names no prerelease keeps to stable versions.
        assert_eq!(resolve(&pair(">=1.0.0 <2.0.0", "1.0.1-dev.1")).err(), Some("DEPENDENCY_MISSING"));
    }
}
