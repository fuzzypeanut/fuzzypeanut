//! `fp plugin validate`: the Registry's verdict on a manifest, explained. The verdict and its code always come from
//! the shared Registry files; this file only finds the input and words the answer.
use crate::{manifest::{check_settings, items}, strict_json, validation, version};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{self, Read, Seek},
    os::unix::fs::OpenOptionsExt,
    path::Path,
};

const SDK_RELEASES: &str = include_str!(env!("FP_SDK_RELEASES"));
const MAX_ERRORS: usize = 20;
/// Only for the advice on whether a contract is JSON. Its digest is checked at any size.
const MAX_JSON_BYTES: usize = 1024 * 1024;
/// What the templates write where packaging later fills in a digest.
const UNFILLED: &str = "sha256:0000000000000000000000000000000000000000000000000000000000000000";

#[derive(Default)]
pub struct Report {
    pub refusals: Vec<String>,
    pub warnings: Vec<String>,
    pub notes: Vec<String>,
    pub summary: String,
}

/// One sentence for each code that the shared files return.
fn explain(code: &str) -> &'static str {
    match code {
        "MANIFEST_TOO_LARGE" => "the manifest is larger than 256 KiB",
        "INVALID_JSON" => "the manifest is not strict JSON",
        "INVALID_MANIFEST" => "the manifest does not match the plugin manifest 1.0.0 schema",
        "INVALID_NAVIGATION_PARENT" => {
            "registrations.navigation is only for an application with a frontend entrypoint, and its parent must be \
             another plugin"
        }
        "DUPLICATE_ID" => {
            "two entries of the same list have the same ID (or, for frontend assets, the same path), or two capabilities \
             offer the same major version of an interface"
        },
        "NAMESPACE_VIOLATION" => {
            "permission definitions, provided capabilities, resource types, extension points, AI tools, provider \
             declarations, settings, the types that settings refer to and published events must have IDs that begin \
             with the plugin ID and a dot"
        }
        "REFERENCE_UNKNOWN" => {
            "an entry names something that this manifest does not declare. Check that each route, event and provider \
             names a declared service; each route, AI tool and provider permission is in permissions.requests; each \
             contribution's permission is the permission of one of the routes; each provided capability and AI tool \
             names a declared route; each returnRoute is a declared route; generatedSecrets are also in secretRefs; and the frontend entrypoint is one of \
             the assets"
        }
        "INTERFACE_UNKNOWN" => {
            "a capability names an interface that this platform does not publish. See contracts/services/interfaces.json. \
             \"providers\": \"many\" is only for such an interface"
        }
        "REPLACEMENT_LIMIT" => {
            "the package replaces more than 64 permissions in total. Each entry in replaces counts once for each route that \
             the new permission opens"
        }
        "MIGRATION_POLICY" => "a service declares a migration but not storage.database: true",
        "ROUTE_CONFLICT" => {
            "a route prefix must be /api/vN/plugins/<plugin ID> or a path below it, without escapes, and two routes \
             with the same prefix must not share a method (GET includes HEAD)"
        }
        "INVALID_VERSION_RANGE" => {
            "a version is not full SemVer 2.0.0, or a range is not one to eight comparators such as >=1.0.0 <2.0.0"
        }
        "CONTRACT_MISMATCH" => {
            "a provider declaration does not fit the capability it names: contractRange must include the capability's \
             version, and a feature cannot be both supported and unsupported. Or an interface below fp. is offered or used \
             with a version, range or contract file other than the published one, claimed with implements, or given a \
             returnRoute although it has no return operations"
        }
        "SETTINGS_DECLARATION_REQUIRED" => {
            "the manifest has no settings list. Declare every setting there, or \"settings\": [] if the plugin has none"
        }
        "CONFIGURATION_CONTRACT_WITHDRAWN" => {
            "a route uses the withdrawn contract plugin-configuration v1. Declare the settings under settings and serve \
             the settings v1 contract"
        }
        "PROVIDER_PERSONAL_SETTING" => {
            "an infrastructure provider can declare settings only at the server and organization levels, not at personal"
        }
        "SDK_INCOMPATIBLE" => "sdks names an unknown SDK or a range that excludes the current SDK release",
        "ARTIFACT_MISMATCH" => "the same path is listed with two different digests",
        "SCHEMA_UNAVAILABLE" | "SDK_METADATA_UNAVAILABLE" => "this build of fp is broken: its embedded rules are unreadable",
        _ => "the Registry refuses this manifest",
    }
}

fn refusal(code: &str) -> String {
    format!("{code}: {}", explain(code))
}

/// The Registry's checks on the manifest alone.
pub fn manifest(bytes: &[u8]) -> Result<Value, Vec<String>> {
    let value = strict_json::parse(bytes).map_err(|code| {
        let detail = match strict_json::parse_strict(bytes) {
            Err(error) if code == "INVALID_JSON" => format!(": {error}"),
            _ => String::new(),
        };
        vec![refusal(code) + &detail]
    })?;
    let validator = validation::validator().map_err(|code| vec![refusal(code)])?;
    let value = validation::validate_manifest(&validator, value.clone()).map_err(|code| {
        let mut refusals = vec![refusal(code)];
        if code == "INVALID_MANIFEST" {
            let mut errors = validator.iter_errors(&value);
            refusals.extend(errors.by_ref().take(MAX_ERRORS).map(|error| {
                let path = error.instance_path().to_string();
                // The message quotes the refused value. The path is enough for a large one.
                let reason = if error.instance().to_string().len() > 80 {
                    error.masked_with("this value").to_string()
                } else {
                    error.to_string()
                };
                let reason: String = reason.chars().take(300).collect();
                format!("  {}: {reason}", if path.is_empty() { "/" } else { &path })
            }));
            if errors.next().is_some() {
                refusals.push(format!("  and more; the first {MAX_ERRORS} are shown"));
            }
        }
        refusals
    })?;
    check_settings(&value).map_err(|code| vec![refusal(code)])?;
    version::check_sdks(&value)
        .map_err(|code| vec![format!("{} (SDK releases: {})", refusal(code), SDK_RELEASES.trim())])?;
    Ok(value)
}

/// Opens a regular file. `None` means that the path is a symbolic link or not a regular file. The caller checks and
/// reads this one open file, so what the path means later does not matter. Opening a FIFO does not wait.
pub fn open(path: &Path) -> io::Result<Option<File>> {
    match fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK).open(path) {
        Ok(file) => Ok(file.metadata()?.is_file().then_some(file)),
        // A link, or a socket.
        Err(error) if matches!(error.raw_os_error(), Some(libc::ELOOP | libc::ENXIO)) => Ok(None),
        Err(error) => Err(error),
    }
}

/// Opens a bound file below the plugin directory. `None` means that it does not exist. Every part of the path must be
/// real: a linked file or parent directory could lead outside the plugin.
fn locate(root: &Path, path: &str) -> Result<Option<File>, String> {
    let mut file = root.to_owned();
    let mut parts = path.trim_start_matches('/').split('/').peekable();
    while let Some(part) = parts.next() {
        file.push(part);
        if parts.peek().is_none() {
            break;
        }
        match fs::symlink_metadata(&file) {
            Ok(metadata) if metadata.is_dir() => {}
            Ok(metadata) if metadata.is_symlink() => return Err(format!("{} is a symbolic link", file.display())),
            Ok(_) => return Err(format!("{} is not a directory", file.display())),
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(format!("{} cannot be read: {error}", file.display())),
        }
    }
    match open(&file) {
        Ok(Some(file)) => Ok(Some(file)),
        Ok(None) => Err(format!("{} is a symbolic link or not a regular file", file.display())),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("{} cannot be read: {error}", file.display())),
    }
}

fn digest(mut file: &File) -> io::Result<String> {
    let mut hash = Sha256::new();
    file.rewind()?;
    io::copy(&mut file, &mut hash)?;
    Ok(format!("sha256:{:x}", hash.finalize()))
}

/// At most one byte more than `limit`, so that the caller sees when a file is larger.
pub fn read(mut file: &File, limit: usize) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    file.rewind()?;
    file.take(limit as u64 + 1).read_to_end(&mut bytes)?;
    Ok(bytes)
}

/// The files the manifest binds by digest, found beside it.
fn contracts(value: &Value, root: &Path, report: &mut Report) {
    let mut bound = BTreeMap::new();
    if let Err(code) = validation::references(value, &mut bound) {
        report.refusals.push(refusal(code));
        return;
    }
    let assets: Vec<&str> = items(&value["frontend"]["assets"]).filter_map(|asset| asset["path"].as_str()).collect();
    let points: Vec<&str> = items(&value["registrations"]["extensionPoints"])
        .filter_map(|point| point["contract"]["path"].as_str())
        .collect();
    let mut unfilled = 0;
    for (path, expected) in bound {
        if expected == UNFILLED {
            unfilled += 1;
        }
        let file = match locate(root, path) {
            Ok(Some(file)) => file,
            Ok(None) if assets.contains(&path) => {
                report.notes.push(format!("{path} is a build output and is not here yet, so it was not checked"));
                continue;
            }
            Ok(None) => {
                report.refusals.push(format!("ARTIFACT_MISMATCH: {path} is named in the manifest, but does not exist"));
                continue;
            }
            Err(reason) => {
                report.refusals.push(format!("ARTIFACT_MISMATCH: {path} is named in the manifest, but {reason}"));
                continue;
            }
        };
        match digest(&file) {
            Ok(actual) if expected == UNFILLED || actual == expected => {}
            Ok(actual) => report
                .refusals
                .push(format!("ARTIFACT_MISMATCH: {path} has digest {actual}, but the manifest binds {expected}")),
            Err(error) => report.refusals.push(format!("ARTIFACT_MISMATCH: {path} cannot be read: {error}")),
        }
        if points.contains(&path) {
            if !read(&file, strict_json::MAX_BYTES).is_ok_and(|bytes| validation::point_profile(&bytes).is_ok()) {
                report.refusals.push(format!(
                    "CONTRACT_MISMATCH: {path} is outside the version 1 extension point profile: a JSON Schema for a \
                     flat object with additionalProperties false and 1 to 16 string properties, each with maxLength \
                     1 to 1024 and optionally format uuid or email"
                ));
            }
        } else if path.ends_with(".json")
            && let Ok(bytes) = read(&file, MAX_JSON_BYTES)
        {
            if bytes.len() > MAX_JSON_BYTES {
                report.warnings.push(format!("{path} is larger than 1 MiB, so its JSON was not checked"));
            } else if let Err(error) = strict_json::parse_strict(&bytes) {
                report.warnings.push(format!("{path} is not valid JSON: {error}"));
            }
        }
    }
    let images = items(&value["services"]).filter(|service| service["image"]["digest"] == UNFILLED).count();
    if unfilled + images > 0 {
        report.notes.push(format!(
            "not packaged yet: {} still all zeros. Packaging fills them in",
            if unfilled + images == 1 { "1 digest is".into() } else { format!("{} digests are", unfilled + images) }
        ));
    }
}

/// Checks a plugin directory or a manifest file.
pub fn plugin(path: &Path) -> Report {
    let mut report = Report::default();
    let file = if path.is_dir() { path.join("plugin.json") } else { path.to_owned() };
    let bytes = match open(&file).and_then(|open| open.map(|open| read(&open, strict_json::MAX_BYTES)).transpose()) {
        Ok(Some(bytes)) => bytes,
        Ok(None) => {
            report.refusals.push(format!(
                "MANIFEST_UNAVAILABLE: {} is a symbolic link or not a regular file",
                file.display()
            ));
            return report;
        }
        Err(error) => {
            report.refusals.push(format!("MANIFEST_UNAVAILABLE: {} cannot be read: {error}", file.display()));
            return report;
        }
    };
    let value = match manifest(&bytes) {
        Ok(value) => value,
        Err(refusals) => {
            report.refusals = refusals;
            return report;
        }
    };
    contracts(&value, file.parent().unwrap_or(Path::new(".")), &mut report);
    report.summary = crate::printable(&format!(
        "accepted: {} {} follows the Registry's manifest rules. Signature, trust and images were not checked",
        value["id"].as_str().unwrap_or_default(),
        value["version"].as_str().unwrap_or_default()
    ));
    report
}

#[cfg(test)]
mod tests {
    use super::{explain, manifest};
    use serde_json::{Value, json};

    /// A code added to the shared files without an explanation fails here.
    #[test]
    fn every_registry_code_is_explained() {
        let generic = explain("");
        let mut found = 0;
        for source in [
            include_str!("../../registry/src/manifest.rs"),
            include_str!("../../registry/src/strict_json.rs"),
            include_str!("../../registry/src/validation.rs"),
            include_str!("../../registry/src/version.rs"),
        ] {
            for word in source.split('"').filter(|word| {
                word.contains('_') && word.bytes().all(|byte| byte.is_ascii_uppercase() || byte == b'_')
                    && !word.starts_with("FP_")
            }) {
                assert_ne!(explain(word), generic, "{word}");
                found += 1;
            }
        }
        assert!(found > 20, "the sources were not scanned");
    }

    #[test]
    fn schema_errors_name_the_path_and_sdk_errors_the_releases() {
        let mut value: Value =
            serde_json::from_str(include_str!("../../../contracts/fixtures/application.json")).unwrap();
        assert!(manifest(value.to_string().as_bytes()).is_ok());
        value["sdks"]["python"] = json!(">=99.0.0");
        let refusals = manifest(value.to_string().as_bytes()).unwrap_err();
        assert!(refusals[0].starts_with("SDK_INCOMPATIBLE") && refusals[0].contains("\"rust\""), "{refusals:?}");
        value["services"][0]["port"] = json!(80);
        let refusals = manifest(value.to_string().as_bytes()).unwrap_err();
        assert!(refusals[0].starts_with("INVALID_MANIFEST"), "{refusals:?}");
        assert!(refusals[1].contains("/services/0/port"), "{refusals:?}");
    }
}
