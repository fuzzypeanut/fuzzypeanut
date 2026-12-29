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

/// Whether REQUIRED, the package to install and those that it is bound to, can run among MANIFESTS, the installed ones.
/// Another application may lack its required provider, which an administrator disabled: it stays enabled without
/// serving (PRD 0043) and does not stop this installation. A provider that is there in a wrong version is refused for
/// every consumer, because the installation could otherwise break one that serves.
pub fn installable<'a>(manifests: impl IntoIterator<Item = &'a Value>, required: &[&str]) -> Result<(), &'static str> {
    resolve_for(manifests, Some(required)).map(drop)
}

/// The order of a complete set of packages. Each must find everything that it requires.
pub fn resolve(manifests: &[Value]) -> Result<Resolution<'_>, &'static str> {
    resolve_for(manifests, None)
}

fn resolve_for<'a>(manifests: impl IntoIterator<Item = &'a Value>, required: Option<&[&str]>)
    -> Result<Resolution<'a>, &'static str>
{
    let mut packages = BTreeMap::new();
    for manifest in manifests {
        let id = manifest["id"].as_str().ok_or("INVALID_MANIFEST")?;
        let release = Version::parse(manifest["version"].as_str().ok_or("INVALID_MANIFEST")?)
            .map_err(|_| "INVALID_VERSION")?;
        if packages.insert(id, (manifest, release)).is_some() {
            return Err("DUPLICATE_ID");
        }
    }
    // The packages that must find everything they require: REQUIRED with their providers, or all.
    let needed = required.map(|required| {
        let (mut needed, mut pending) = (BTreeSet::new(), required.to_vec());
        while let Some(id) = pending.pop() {
            if !needed.insert(id) { continue; }
            let Some((manifest, _)) = packages.get(id) else { continue };
            pending.extend(items(&manifest["dependencies"]).filter(|dependency| dependency["optional"] == false)
                .filter_map(|dependency| dependency["id"].as_str()));
        }
        needed
    });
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
                (false, false) if !packages.contains_key(target)
                    && needed.as_ref().is_some_and(|needed| !needed.contains(id)) => {}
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
    use super::{installable, resolve, retirement_order};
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

    /// PRD 0095 R-20: Calendar stays enabled, without serving, while the Contacts that it requires is disabled.
    #[test]
    fn an_absent_requirement_of_another_application_does_not_stop_an_installation() {
        let needs = |id, provider| package(id, "1.0.0", json!([{"id":provider,"range":">=1.0.0 <2.0.0","optional":false}]));
        let (calendar, files) = (needs("calendar", "contacts"), package("files", "1.0.0", json!([])));
        let contacts = |version| package("contacts", version, json!([]));
        assert!(installable([&calendar, &files], &["files"]).is_ok());
        assert_eq!(resolve(&[calendar.clone(), files.clone()]).err(), Some("DEPENDENCY_MISSING"), "a whole suite stays complete");
        // Two applications can lack one each; their providers are enabled one after the other.
        let mail = needs("mail", "directory");
        assert!(installable([&calendar, &mail, &contacts("1.0.0")], &["contacts"]).is_ok());
        // The installed package needs its own requirements, also those of the packages that it requires or is bound to.
        assert_eq!(installable([&calendar, &files], &["calendar"]), Err("DEPENDENCY_MISSING"));
        let tasks = needs("tasks", "calendar");
        assert_eq!(installable([&calendar, &tasks], &["tasks"]), Err("DEPENDENCY_MISSING"));
        assert!(installable([&calendar, &tasks, &files], &["files"]).is_ok());
        assert_eq!(installable([&calendar, &files], &["files", "calendar"]), Err("DEPENDENCY_MISSING"));
        assert!(installable([&calendar, &tasks, &contacts("1.0.0")], &["tasks"]).is_ok());
        // A provider that is there in a wrong version is refused for everyone: an update could break a running consumer.
        assert_eq!(installable([&calendar, &contacts("2.0.0")], &["contacts"]), Err("DEPENDENCY_MISSING"));
        assert_eq!(installable([&calendar, &contacts("2.0.0"), &files], &["files"]), Err("DEPENDENCY_MISSING"));
        // A cycle is refused, also beside an application that lacks its requirement.
        let cycle = needs("contacts", "calendar");
        assert_eq!(installable([&calendar, &cycle, &mail], &["contacts"]), Err("DEPENDENCY_CYCLE"));
    }

    /// PRD 0095 A-2: after stable 1.0.0, Calendar's range must name the next development base of Contacts.
    #[test]
    fn a_required_dependency_follows_development_builds_after_a_stable_release() {
        let pair = |range: &str, version: &str| [
            package("org.fuzzypeanut.contacts", version, json!([])),
            package("org.fuzzypeanut.calendar", version, json!([{"id":"org.fuzzypeanut.contacts","range":range,"optional":false}]))];
        for version in ["1.0.0-dev.30", "1.0.0", "1.0.1"] {
            assert!(resolve(&pair(">=1.0.0-dev.1 <2.0.0", version)).is_ok(), "{version}");
        }
        assert_eq!(resolve(&pair(">=1.0.0-dev.1 <2.0.0", "1.0.1-dev.1")).err(), Some("DEPENDENCY_MISSING"));
        for version in ["1.0.1-dev.1", "1.0.1-dev.2", "1.0.1", "1.1.0"] {
            assert!(resolve(&pair(">=1.0.1-dev.1 <2.0.0", version)).is_ok(), "{version}");
        }
    }
}
