use crate::{manifest::items, strict_json};
use ring::digest::{Context, SHA256};
use serde_json::Value;
use std::{collections::{BTreeMap, BTreeSet}, fs, io::Read, path::Path};

pub(crate) const MAX_CONTENT_BYTES: u64 = 2 * 1024 * 1024 * 1024;
pub(crate) const IMAGE: &str = "application/vnd.oci.image.manifest.v1+json";
pub(crate) const DOCKER_IMAGE: &str = "application/vnd.docker.distribution.manifest.v2+json";
pub(crate) const INDEX: &str = "application/vnd.oci.image.index.v1+json";

fn blob(root: &Path, digest: &str, remaining: &mut u64, metadata: bool, expected: Option<u64>) -> Result<Vec<u8>, &'static str> {
    let hex = digest.strip_prefix("sha256:").ok_or("ARTIFACT_MISMATCH")?;
    if hex.len() != 64 || !hex.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)) {
        return Err("ARTIFACT_MISMATCH");
    }
    let path = root.join(hex);
    if !fs::symlink_metadata(&path).is_ok_and(|value| value.file_type().is_file()) {
        return Err("ARTIFACT_MISMATCH");
    }
    let mut file = fs::File::open(path).map_err(|_| "ARTIFACT_MISMATCH")?;
    let size = file.metadata().map_err(|_| "ARTIFACT_MISMATCH")?.len();
    if expected.is_some_and(|expected| expected != size) {
        return Err("ARTIFACT_MISMATCH");
    }
    if size > *remaining || (metadata && size > strict_json::MAX_BYTES as u64) {
        return Err("WORKLOAD_POLICY");
    }
    let mut collected = Vec::new();
    let mut digest = Context::new(&SHA256);
    let mut buffer = [0u8; 65536];
    let mut seen = 0u64;
    loop {
        let count = file.read(&mut buffer).map_err(|_| "ARTIFACT_MISMATCH")?;
        if count == 0 {
            break;
        }
        seen += count as u64;
        if seen > size {
            return Err("ARTIFACT_MISMATCH");
        }
        digest.update(&buffer[..count]);
        if metadata {
            collected.extend_from_slice(&buffer[..count]);
        }
    }
    let actual = digest.finish().as_ref().iter().map(|byte| format!("{byte:02x}")).collect::<String>();
    if seen != size || actual != hex {
        return Err("ARTIFACT_MISMATCH");
    }
    *remaining -= size;
    Ok(collected)
}

fn document(root: &Path, digest: &str, remaining: &mut u64, expected: Option<u64>) -> Result<Value, &'static str> {
    strict_json::parse(&blob(root, digest, remaining, true, expected)?).map_err(|_| "ARTIFACT_MISMATCH")
}

pub(crate) fn references<'a>(node: &'a Value, references: &mut BTreeMap<&'a str, &'a str>) -> Result<(), &'static str> {
    match node {
        Value::Array(array) => {
            for item in array {
                self::references(item, references)?;
            }
        }
        Value::Object(object) => {
            if let (Some(path), Some(digest)) = (node["path"].as_str(), node["digest"].as_str())
                && references.insert(path, digest).is_some_and(|previous| previous != digest)
            {
                return Err("ARTIFACT_MISMATCH");
            }
            for value in object.values() {
                self::references(value, references)?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn descriptor(value: &Value) -> Result<(&str, u64), &'static str> {
    Ok((value["digest"].as_str().ok_or("ARTIFACT_MISMATCH")?,
        value["size"].as_u64().ok_or("ARTIFACT_MISMATCH")?))
}

pub fn verify(manifest: &Value, root: &Path, architecture: &str) -> Result<BTreeMap<String, String>, &'static str> {
    if !matches!(architecture, "amd64" | "arm64") {
        return Err("WORKLOAD_POLICY");
    }
    let mut remaining = MAX_CONTENT_BYTES;
    let mut referenced = BTreeMap::new();
    references(manifest, &mut referenced)?;
    for digest in referenced.into_values().collect::<BTreeSet<_>>() {
        blob(root, digest, &mut remaining, false, None)?;
    }
    // A host's extension point contracts must keep to the contextual actions version 1 profile.
    for point in items(&manifest["registrations"]["extensionPoints"]) {
        let digest = point["contract"]["digest"].as_str().ok_or("CONTRACT_MISMATCH")?;
        crate::actions::point_profile(&blob(root, digest, &mut remaining, true, None)?)?;
    }
    let mut checked_layers = BTreeSet::new();
    let mut workloads = BTreeMap::new();
    for service in items(&manifest["services"]) {
        let digest = service["image"]["digest"].as_str().ok_or("ARTIFACT_MISMATCH")?;
        let mut image_digest = digest.to_owned();
        let mut image = document(root, digest, &mut remaining, None)?;
        if image["mediaType"].as_str() == Some(INDEX) {
            if image["schemaVersion"].as_u64() != Some(2) {
                return Err("ARTIFACT_MISMATCH");
            }
            let mut matching = items(&image["manifests"]).filter(|child| {
                child["platform"]["os"].as_str() == Some("linux")
                    && child["platform"]["architecture"].as_str() == Some(architecture)
            });
            let child = matching.next().ok_or("WORKLOAD_POLICY")?;
            if matching.next().is_some() || !matches!(child["mediaType"].as_str(), Some(IMAGE | DOCKER_IMAGE)) {
                return Err("WORKLOAD_POLICY");
            }
            let (selected, size) = descriptor(child)?;
            let selected = selected.to_owned();
            drop(matching);
            image = document(root, &selected, &mut remaining, Some(size))?;
            image_digest = selected;
        }
        if !matches!(image["mediaType"].as_str(), Some(IMAGE | DOCKER_IMAGE)) || image["schemaVersion"].as_u64() != Some(2)
            || !image["layers"].is_array()
        {
            return Err("ARTIFACT_MISMATCH");
        }
        let (config, size) = descriptor(&image["config"])?;
        let configuration = document(root, config, &mut remaining, Some(size))?;
        if configuration["os"].as_str() != Some("linux")
            || configuration["architecture"].as_str() != Some(architecture)
        {
            return Err("WORKLOAD_POLICY");
        }
        // Docker creates anonymous volumes from image metadata even when its
        // deployment definition has no mounts. Only platform-managed storage is allowed.
        if !configuration["config"]["Volumes"].is_null()
            && !configuration["config"]["Volumes"].as_object().is_some_and(serde_json::Map::is_empty)
        {
            return Err("WORKLOAD_POLICY");
        }
        for layer in items(&image["layers"]) {
            let (digest, size) = descriptor(layer)?;
            if checked_layers.insert((digest.to_owned(), size)) {
                blob(root, digest, &mut remaining, false, Some(size))?;
            }
        }
        let service_id = service["id"].as_str().ok_or("INVALID_MANIFEST")?;
        let repository = service["image"]["repository"].as_str().ok_or("INVALID_MANIFEST")?;
        workloads.insert(service_id.to_owned(), format!("{repository}@{image_digest}"));
    }
    Ok(workloads)
}
