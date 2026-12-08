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
