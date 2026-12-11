//! Approved application inputs named by signed service declarations.
//!
//! A manifest names secret references and egress profiles but never supplies
//! values or destinations. The operator defines how each egress profile is
//! enforced. A platform-provisioned installation records, in its Registry
//! approval, the operator profile each requested profile is bound to and the
//! source of each secret; the handoff carries those bindings (handoff 1.12).
//! An operator-provisioned installation instead relies on the operator file's
//! legacy `approvals` list for the exact organization and plugin. Values live
//! in an application-scoped directory or Secret. The controller never reads
//! secret contents.

use super::{Result, Target, docker_id};
use ring::digest::{SHA256, digest};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::{collections::BTreeMap, env, fs, io::Read, os::unix::fs::PermissionsExt, path::Path};

pub(super) const MOUNT: &str = "/run/fp/application";
const MAX_INPUT_BYTES: u64 = 1024 * 1024;
const MAX_POLICY_BYTES: u64 = 256 * 1024;
const EGRESS_LABEL: &str = "egress.fuzzypeanut.io";

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Policy {
    #[serde(default)]
    pub(crate) egress_profiles: BTreeMap<String, Profile>,
    /// Operator approvals for installations made before platform provisioning. Fences whose handoff carries
    /// `inputs` ignore them.
    #[serde(default)]
    approvals: Vec<Approval>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Profile {
    /// What the profile reaches, shown to administrators who bind a requested profile to it.
    #[allow(dead_code)]
    description: Option<String>,
    /// Immutable ID of the operator-owned Docker bridge that implements this profile.
    pub(crate) compose_network: Option<String>,
    /// Absolute path of the operator-written destination document delivered as each bound profile's
    /// `egress/<name>.json` on Compose.
    pub(crate) destination_file: Option<String>,
}

/// The input bindings a platform-provisioned approval recorded: requested egress profile to operator profile,
/// and secret reference to its source (`generated`, `administrator` or `operator`).
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Bindings {
    #[serde(default)]
    pub(crate) egress: BTreeMap<String, String>,
    #[serde(default)]
    pub(crate) secrets: BTreeMap<String, String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Approval {
    organization: String,
    plugin: String,
    #[serde(default)]
    secret_refs: Vec<String>,
    #[serde(default)]
    egress_profiles: Vec<String>,
}

pub(crate) struct Inputs {
    scope: String,
    secrets: Vec<String>,
    /// Requested profile and the operator profile that enforces it.
    egress: Vec<(String, String)>,
    networks: Vec<String>,
    directory: Option<String>,
}

/// Manifest key: lowercase words separated by single hyphens, at most 63 bytes.
pub(crate) fn key(value: &str) -> bool {
    (1..=63).contains(&value.len())
        && value.as_bytes()[0].is_ascii_lowercase()
        && !value.ends_with('-')
        && !value.contains("--")
        && value.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// Name of the operator-provisioned directory (Compose) or Secret (Kubernetes)
/// holding one application's inputs within one organization.
pub fn scope(organization: &str, plugin: &str) -> String {
    let framed = ["fp.application.v1", organization, plugin].join("\0");
    let hash: String = digest(&SHA256, framed.as_bytes()).as_ref().iter().map(|b| format!("{b:02x}")).collect();
    format!("fp-application-{}", &hash[..48])
}

pub(crate) fn policy() -> Result<Policy> {
    let path = env::var("FP_APPLICATION_INPUT_POLICY").map_err(|_| "WORKLOAD_POLICY")?;
    let mut bytes = Vec::new();
    fs::File::open(path).map_err(|_| "ADAPTER_CONFIGURATION")?
        .take(MAX_POLICY_BYTES + 1).read_to_end(&mut bytes).map_err(|_| "ADAPTER_CONFIGURATION")?;
    if bytes.len() as u64 > MAX_POLICY_BYTES {
        return Err("ADAPTER_CONFIGURATION");
    }
    let policy: Policy = serde_json::from_slice(&bytes).map_err(|_| "ADAPTER_CONFIGURATION")?;
    if !policy.egress_profiles.keys().all(|name| key(name))
        || !policy.egress_profiles.values().all(|p| p.compose_network.as_deref().is_none_or(docker_id)
            && p.destination_file.as_deref().is_none_or(|file| Path::new(file).is_absolute()))
    {
        return Err("ADAPTER_CONFIGURATION");
    }
    Ok(policy)
}

impl Inputs {
    pub(super) fn resolve(target: &Target, organization: &str, plugin: &str, secrets: &[String], egress: &[String],
        bindings: Option<&Bindings>) -> Result<Option<Self>>
    {
        if secrets.is_empty() && egress.is_empty() {
            return Ok(None);
        }
        if !secrets.iter().chain(egress).all(|name| key(name)) || plugin.is_empty() {
            return Err("HANDOFF_RESPONSE_INVALID");
        }
        let policy = policy()?;
        let bound = match bindings {
            // The Registry checked the approval's bindings against the signed declarations; every name must be bound.
            Some(bindings) => {
                if !secrets.iter().all(|s| bindings.secrets.contains_key(s)) {
                    return Err("WORKLOAD_POLICY");
                }
                egress.iter().map(|p| bindings.egress.get(p).filter(|op| key(op)).map(|op| (p.clone(), op.clone())))
                    .collect::<Option<Vec<_>>>().ok_or("WORKLOAD_POLICY")?
            }
            None => {
                let approval = policy.approvals.iter()
                    .find(|a| a.organization == organization && a.plugin == plugin)
                    .ok_or("WORKLOAD_POLICY")?;
                if !secrets.iter().all(|s| approval.secret_refs.contains(s))
                    || !egress.iter().all(|p| approval.egress_profiles.contains(p))
                {
                    return Err("WORKLOAD_POLICY");
                }
                egress.iter().map(|p| (p.clone(), p.clone())).collect()
            }
        };
        let mut networks = Vec::new();
        for (_, profile) in &bound {
            let definition = policy.egress_profiles.get(profile).ok_or("WORKLOAD_POLICY")?;
            if matches!(target, Target::Compose) {
                networks.push(definition.compose_network.clone().ok_or("WORKLOAD_POLICY")?);
            }
        }
        let scope = scope(organization, plugin);
        let mut inputs = Self { scope, secrets: secrets.to_vec(), egress: bound, networks, directory: None };
        if matches!(target, Target::Compose) {
            let root = env::var("FP_APPLICATION_INPUT_ROOT").unwrap_or_else(|_| "/run/fp/application-inputs".into());
            let root = Path::new(&root);
            let directory = root.join(&inputs.scope);
            if !root.is_absolute() || fs::canonicalize(&directory).ok().as_ref() != Some(&directory) {
                return Err("APPLICATION_INPUT_UNAVAILABLE");
            }
            for (name, _) in inputs.files() {
                // Values stay unread. Only a bounded regular file without world access is accepted.
                let metadata = fs::symlink_metadata(directory.join(&name)).map_err(|_| "APPLICATION_INPUT_UNAVAILABLE")?;
                if !metadata.is_file() || metadata.len() > MAX_INPUT_BYTES || metadata.permissions().mode() & 0o007 != 0 {
                    return Err("APPLICATION_INPUT_UNAVAILABLE");
                }
            }
            inputs.directory = Some(directory.to_str().ok_or("APPLICATION_INPUT_UNAVAILABLE")?.to_owned());
        }
        Ok(Some(inputs))
    }

    /// Provisioned key and its read-only path below [`MOUNT`].
    pub(super) fn files(&self) -> impl Iterator<Item = (String, String)> + '_ {
        self.secrets.iter().map(|name| (format!("secret.{name}"), format!("secrets/{name}")))
            .chain(self.egress.iter().map(|(name, _)| (format!("egress.{name}.json"), format!("egress/{name}.json"))))
    }

    pub(super) fn source(&self, name: &str) -> Option<String> {
        Some(format!("{}/{name}", self.directory.as_deref()?))
    }

    pub(super) fn networks(&self) -> &[String] {
        &self.networks
    }

    pub(super) fn kubernetes_volume(&self) -> Value {
        let items: Vec<_> = self.files().map(|(key, path)| json!({"key":key,"path":path})).collect();
        json!({"name":"application-inputs","secret":{"secretName":self.scope,"defaultMode":288,"items":items}})
    }

    /// Pod labels selected by operator-installed egress NetworkPolicies, one per enforcing operator profile.
    pub(super) fn kubernetes_labels(&self, labels: &mut Map<String, Value>) {
        for (_, profile) in &self.egress {
            labels.insert(format!("{EGRESS_LABEL}/{profile}"), json!("approved"));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_follow_the_manifest_pattern() {
        assert!(key("mail-credential-key") && key("a1"));
        for invalid in ["", "Mail", "1a", "a-", "a--b", "a_b", "a.b", &"a".repeat(64)] {
            assert!(!key(invalid), "{invalid}");
        }
    }

    #[test]
    fn scope_is_bound_to_organization_and_plugin() {
        let name = scope("org-a", "org.example.mail");
        assert_eq!(name.len(), "fp-application-".len() + 48);
        assert_ne!(name, scope("org-b", "org.example.mail"));
        assert_ne!(name, scope("org-a", "org.example.other"));
    }
}
