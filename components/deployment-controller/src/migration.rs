//! Controller-owned migration invocation (contracts/plugin-manifest.md, "Migration invocation").
//!
//! The service's approved image runs once with argument `migrate` and `FP_DATABASE_URL_FILE` naming a URL for the
//! plugin's migration role, under the workload's hardened profile, reaching only PostgreSQL. Compose runs it as a
//! container on the PostgreSQL network; Kubernetes as a Pod in the workload namespace whose only egress is the
//! operator's `migration-database` profile. Its name is derived from the fence and service, so a controller that
//! restarts finds and awaits the run it started. A migration may take at most 15 minutes.

use crate::Workload;
use crate::executor::{Adapter, Target, docker_id, fingerprint};
use crate::provision::{MIGRATION_FAILED, Plan, Provisioner, Result};
use reqwest::{Method, StatusCode};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::Write,
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::PathBuf,
    time::{Duration, Instant},
};

pub(crate) const CA_PATH: &str = "/run/fp/migration/ca.crt";
const URL_PATH: &str = "/run/fp/migration/url";
const MOUNT: &str = "/run/fp/migration";
const LABEL: &str = "fuzzypeanut.io/migration";
/// The operator NetworkPolicy profile that admits a migration Pod's connection to PostgreSQL and nothing else.
const EGRESS_PROFILE: &str = "egress.fuzzypeanut.io/migration-database";
const LIMIT: Duration = Duration::from_secs(15 * 60);

pub(crate) struct Job {
    name: String,
    owner: String,
    workload: Workload,
}

#[derive(Debug, PartialEq)]
pub(crate) enum State {
    Absent,
    Running,
    Succeeded,
    Failed,
}

impl Job {
    pub(crate) fn new(adapter: &Adapter, plan: &Plan, service: &str, name: &str) -> Result<Self> {
        let image = plan.images.get(service).ok_or("HANDOFF_RESPONSE_INVALID")?;
        let (cpu_millis, memory_mib) =
            *plan.limits.get(service).ok_or("HANDOFF_RESPONSE_INVALID")?;
        let namespace = match &adapter.target {
            Target::Compose => "fuzzypeanut".to_owned(),
            Target::Kubernetes { namespace, .. } => namespace.clone(),
        };
        let workload = Workload {
            namespace,
            name: name.to_owned(),
            image: image.clone(),
            cpu_millis,
            memory_mib,
            connected: None,
            index: plan.indexes.get(service).cloned(),
        };
        if !workload.valid() {
            return Err("INVALID_WORKLOAD");
        }
        Ok(Self {
            name: name.to_owned(),
            owner: fingerprint(&[&plan.organization, &plan.request, &plan.fence]),
            workload,
        })
    }

    fn secret(&self) -> String {
        self.name.replacen("fp-migrate-", "fp-migration-", 1)
    }

    /// The Compose directory holding the run's URL and CA, bind-mounted read-only at the same host path.
    fn directory(&self) -> Result<PathBuf> {
        let root = env::var("FP_APPLICATION_INPUT_ROOT")
            .unwrap_or_else(|_| "/run/fp/application-inputs".into());
        let root = PathBuf::from(root);
        if !root.is_absolute() {
            return Err(MIGRATION_FAILED);
        }
        Ok(root.join(&self.name))
    }

    /// The Compose container definition: the workload's hardened profile on the PostgreSQL network only.
    pub(crate) fn container(&self, reference: &str, network: &str, directory: &str) -> Value {
        json!({
            "Image":reference,"User":"999:999","Cmd":["migrate"],"Env":[format!("FP_DATABASE_URL_FILE={URL_PATH}")],
            "Labels":{(LABEL):self.owner},
            "HostConfig":{
                "ReadonlyRootfs":true,"CapDrop":["ALL"],"SecurityOpt":["no-new-privileges:true"],
                "NanoCpus":u64::from(self.workload.cpu_millis)*1_000_000,
                "Memory":u64::from(self.workload.memory_mib)*1_048_576,"PidsLimit":128,
                "LogConfig":crate::executor::log_limits(),"NetworkMode":network,"RestartPolicy":{"Name":"no"},
                "Mounts":[{"Type":"bind","Source":directory,"Target":MOUNT,"ReadOnly":true,
                    "BindOptions":{"Propagation":"rprivate"}}]
            }
        })
    }

    /// The Kubernetes Pod definition, which `connected-admission.yaml` admits only in exactly this shape.
    pub(crate) fn pod(&self, host: &str, address: &str, installation: Option<&str>) -> Value {
        let limits = json!({"cpu":format!("{}m",self.workload.cpu_millis),"memory":format!("{}Mi",self.workload.memory_mib)});
        let mut labels = json!({(LABEL):self.owner,(EGRESS_PROFILE):"approved"});
        if let Some(id) = installation {
            labels["fuzzypeanut.io/installation"] = json!(id);
        }
        json!({"apiVersion":"v1","kind":"Pod",
        "metadata":{"name":self.name,"namespace":self.workload.namespace,"labels":labels},
        "spec":{
            "restartPolicy":"Never","activeDeadlineSeconds":LIMIT.as_secs(),
            "automountServiceAccountToken":false,"enableServiceLinks":false,
            "hostAliases":[{"ip":address,"hostnames":[host]}],
            "securityContext":{"runAsNonRoot":true,"runAsUser":999,"runAsGroup":999,"fsGroup":999,
                "seccompProfile":{"type":"RuntimeDefault"}},
            "containers":[{"name":"migrate","image":self.workload.image,"args":["migrate"],
                "env":[{"name":"FP_DATABASE_URL_FILE","value":URL_PATH}],
                "resources":{"limits":limits,"requests":limits},
                "securityContext":{"allowPrivilegeEscalation":false,"readOnlyRootFilesystem":true,
                    "capabilities":{"drop":["ALL"]}},
                "volumeMounts":[{"name":"migration","mountPath":MOUNT,"readOnly":true}]}],
            "volumes":[{"name":"migration","secret":{"secretName":self.secret(),"defaultMode":288}}]
        }})
    }
}

fn namespace(adapter: &Adapter) -> Result<&str> {
    match &adapter.target {
        Target::Kubernetes { namespace, .. } => Ok(namespace),
        Target::Compose => Err("INVALID_TARGET"),
    }
}

pub(crate) async fn state(adapter: &Adapter, job: &Job) -> Result<State> {
    match &adapter.target {
        Target::Compose => {
            let (status, container) = adapter
                .call(
                    Method::GET,
                    &format!("/containers/{}/json", job.name),
                    &[],
                    None,
                )
                .await?;
            if status == StatusCode::NOT_FOUND {
                return Ok(State::Absent);
            }
            if !status.is_success() || container["Config"]["Labels"][LABEL] != job.owner.as_str() {
                return Err("ADAPTER_WORKLOAD_MISMATCH");
            }
            Ok(match container["State"]["Status"].as_str() {
                Some("exited" | "dead") if container["State"]["ExitCode"] == 0 => State::Succeeded,
                Some("exited" | "dead") => State::Failed,
                _ => State::Running,
            })
        }
        Target::Kubernetes { .. } => {
            let path = format!(
                "/api/v1/namespaces/{}/pods/{}",
                namespace(adapter)?,
                job.name
            );
            let (status, pod) = adapter.call(Method::GET, &path, &[], None).await?;
            if status == StatusCode::NOT_FOUND {
                return Ok(State::Absent);
            }
            if !status.is_success() || pod["metadata"]["labels"][LABEL] != job.owner.as_str() {
                return Err("ADAPTER_WORKLOAD_MISMATCH");
            }
            Ok(match pod["status"]["phase"].as_str() {
                Some("Succeeded") => State::Succeeded,
                Some("Failed") => State::Failed,
                _ => State::Running,
            })
        }
    }
}

fn write_private(path: &PathBuf, bytes: &[u8]) -> Result<()> {
    let _ = fs::remove_file(path);
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o440)
        .open(path)
        .map_err(|_| MIGRATION_FAILED)?;
    file.write_all(bytes)
        .and_then(|()| file.sync_all())
        .map_err(|_| MIGRATION_FAILED)
}

/// Starts the migration with `url`, which names the migration role's fresh password and [`CA_PATH`].
pub(crate) async fn start(
    adapter: &Adapter,
    job: &Job,
    url: &str,
    ca: &[u8],
    provisioner: &Provisioner,
) -> Result<()> {
    match &adapter.target {
        Target::Compose => {
            let network =
                env::var("FP_POSTGRES_DOCKER_NETWORK").map_err(|_| "ADAPTER_CONFIGURATION")?;
            if !docker_id(&network) {
                return Err("ADAPTER_CONFIGURATION");
            }
            let (status, observed) = adapter
                .call(Method::GET, &format!("/networks/{network}"), &[], None)
                .await?;
            if !status.is_success()
                || observed["Id"] != network.as_str()
                || observed["Driver"] != "bridge"
                || observed["Scope"] != "local"
            {
                return Err("ADAPTER_NETWORK_MISMATCH");
            }
            let (reference, _) = adapter.docker_image(&job.workload, None).await?;
            let directory = job.directory()?;
            match fs::DirBuilder::new().mode(0o750).create(&directory) {
                Ok(()) => {}
                Err(error)
                    if error.kind() == std::io::ErrorKind::AlreadyExists
                        && fs::symlink_metadata(&directory).is_ok_and(|m| m.is_dir()) => {}
                Err(_) => return Err(MIGRATION_FAILED),
            }
            write_private(&directory.join("url"), url.as_bytes())?;
            write_private(&directory.join("ca.crt"), ca)?;
            let source = directory.to_str().ok_or(MIGRATION_FAILED)?;
            let body = job.container(&reference, &network, source);
            let architecture = crate::executor::node_architecture()?;
            let platform = format!("linux/{architecture}");
            let mut query = vec![("name", job.name.as_str())];
            if job.workload.index.is_some() {
                query.push(("platform", platform.as_str()));
            }
            let (status, _) = adapter
                .call(Method::POST, "/containers/create", &query, Some(&body))
                .await?;
            if !matches!(status, StatusCode::CREATED | StatusCode::CONFLICT) {
                return Err("ADAPTER_CREATE_FAILED");
            }
            let (status, _) = adapter
                .call(
                    Method::POST,
                    &format!("/containers/{}/start", job.name),
                    &[],
                    None,
                )
                .await?;
            if !matches!(status, StatusCode::NO_CONTENT | StatusCode::NOT_MODIFIED) {
                return Err("ADAPTER_START_FAILED");
            }
            Ok(())
        }
        Target::Kubernetes { installation, .. } => {
            let namespace = namespace(adapter)?;
            let address = tokio::net::lookup_host((provisioner.host.as_str(), provisioner.port))
                .await
                .map_err(|_| "ADAPTER_UNAVAILABLE")?
                .next()
                .ok_or("ADAPTER_UNAVAILABLE")?
                .ip()
                .to_string();
            let secrets = format!("/api/v1/namespaces/{namespace}/secrets");
            let mut labels = json!({(LABEL):job.owner});
            if let Some(id) = installation {
                labels["fuzzypeanut.io/installation"] = json!(id);
            }
            let secret = json!({"apiVersion":"v1","kind":"Secret","type":"Opaque",
                "metadata":{"name":job.secret(),"labels":labels},
                "stringData":{"url":url,"ca.crt":String::from_utf8_lossy(ca)}});
            let (mut status, _) = adapter
                .call(Method::POST, &secrets, &[], Some(&secret))
                .await?;
            if status == StatusCode::CONFLICT {
                // A Secret an interrupted pass left behind holds a password that no longer works.
                let (deleted, _) = adapter
                    .call(
                        Method::DELETE,
                        &format!("{secrets}/{}", job.secret()),
                        &[],
                        None,
                    )
                    .await?;
                if !deleted.is_success() && deleted != StatusCode::NOT_FOUND {
                    return Err("ADAPTER_CREATE_FAILED");
                }
                (status, _) = adapter
                    .call(Method::POST, &secrets, &[], Some(&secret))
                    .await?;
            }
            if status != StatusCode::CREATED {
                return Err("ADAPTER_CREATE_FAILED");
            }
            let pod = job.pod(&provisioner.host, &address, installation.as_deref());
            let (status, _) = adapter
                .call(
                    Method::POST,
                    &format!("/api/v1/namespaces/{namespace}/pods"),
                    &[],
                    Some(&pod),
                )
                .await?;
            if !matches!(status, StatusCode::CREATED | StatusCode::CONFLICT) {
                return Err("ADAPTER_CREATE_FAILED");
            }
            Ok(())
        }
    }
}

/// Waits for the run to finish: `true` when it exited successfully. A run past the limit is stopped and fails.
pub(crate) async fn wait(adapter: &Adapter, job: &Job) -> Result<bool> {
    let started = Instant::now();
    loop {
        match state(adapter, job).await? {
            State::Succeeded => return Ok(true),
            State::Failed => return Ok(false),
            State::Absent => return Err(MIGRATION_FAILED),
            State::Running if started.elapsed() > LIMIT => {
                if let Target::Compose = adapter.target {
                    adapter
                        .call(
                            Method::POST,
                            &format!("/containers/{}/kill", job.name),
                            &[],
                            None,
                        )
                        .await?;
                } else {
                    // The Pod's activeDeadlineSeconds fails it; deleting it stops it now.
                    let path = format!(
                        "/api/v1/namespaces/{}/pods/{}",
                        namespace(adapter)?,
                        job.name
                    );
                    adapter.call(Method::DELETE, &path, &[], None).await?;
                }
                return Ok(false);
            }
            State::Running => {
                if let Target::Compose = adapter.target {
                    // A container created by a pass that stopped before starting it.
                    let (_, container) = adapter
                        .call(
                            Method::GET,
                            &format!("/containers/{}/json", job.name),
                            &[],
                            None,
                        )
                        .await?;
                    if container["State"]["Status"] == "created" {
                        adapter
                            .call(
                                Method::POST,
                                &format!("/containers/{}/start", job.name),
                                &[],
                                None,
                            )
                            .await?;
                    }
                }
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        }
    }
}

/// Removes the run and its credential, whether it succeeded or failed. The provisioning step record keeps a
/// failure's code; nothing of the run is left behind.
pub(crate) async fn remove(adapter: &Adapter, job: &Job) -> Result<()> {
    match &adapter.target {
        Target::Compose => {
            let (status, _) = adapter
                .call(
                    Method::DELETE,
                    &format!("/containers/{}", job.name),
                    &[("force", "true")],
                    None,
                )
                .await?;
            if !matches!(status, StatusCode::NO_CONTENT | StatusCode::NOT_FOUND) {
                return Err("ADAPTER_CLEANUP_FAILED");
            }
            match fs::remove_dir_all(job.directory()?) {
                Ok(()) => Ok(()),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(_) => Err("ADAPTER_CLEANUP_FAILED"),
            }
        }
        Target::Kubernetes { .. } => {
            let namespace = namespace(adapter)?;
            let paths = [
                format!("/api/v1/namespaces/{namespace}/pods/{}", job.name),
                format!("/api/v1/namespaces/{namespace}/secrets/{}", job.secret()),
            ];
            for path in paths {
                let (status, _) = adapter.call(Method::DELETE, &path, &[], None).await?;
                if !status.is_success() && status != StatusCode::NOT_FOUND {
                    return Err("ADAPTER_CLEANUP_FAILED");
                }
            }
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn job() -> Job {
        Job {
            name: format!("fp-migrate-{}", "c".repeat(32)),
            owner: "d".repeat(32),
            workload: Workload {
                namespace: "fp-workloads".into(),
                name: format!("fp-migrate-{}", "c".repeat(32)),
                image: format!("registry.example/mail@sha256:{}", "a".repeat(64)),
                cpu_millis: 250,
                memory_mib: 128,
                connected: None,
                index: None,
            },
        }
    }

    #[test]
    fn the_migration_container_has_the_hardened_profile_and_only_the_database_network() {
        let network = "e".repeat(64);
        let body = job().container(
            "registry.example/mail@sha256:x",
            &network,
            "/inputs/fp-migrate-c",
        );
        assert_eq!(body["Cmd"], json!(["migrate"]));
        assert_eq!(
            body["Env"],
            json!(["FP_DATABASE_URL_FILE=/run/fp/migration/url"])
        );
        assert_eq!(body["User"], "999:999");
        let host = &body["HostConfig"];
        assert_eq!(host["NetworkMode"], network.as_str());
        assert_eq!(host["ReadonlyRootfs"], true);
        assert_eq!(host["CapDrop"], json!(["ALL"]));
        assert_eq!(host["SecurityOpt"], json!(["no-new-privileges:true"]));
        assert_eq!(
            host["LogConfig"],
            json!({"Type":"json-file","Config":{"max-size":"10m","max-file":"3"}})
        );
        assert_eq!(
            host["Mounts"],
            json!([{"Type":"bind","Source":"/inputs/fp-migrate-c","Target":"/run/fp/migration",
            "ReadOnly":true,"BindOptions":{"Propagation":"rprivate"}}])
        );
        assert!(host["PortBindings"].is_null() && host["Privileged"].is_null());
    }

    #[test]
    fn the_migration_pod_reaches_only_postgres_and_mounts_only_its_secret() {
        let pod = job().pod(
            "postgres.fuzzypeanut-system.svc.cluster.local",
            "10.43.0.10",
            Some("abc"),
        );
        let spec = &pod["spec"];
        assert_eq!(
            pod["metadata"]["labels"],
            json!({"fuzzypeanut.io/migration":"d".repeat(32),
            "egress.fuzzypeanut.io/migration-database":"approved","fuzzypeanut.io/installation":"abc"})
        );
        assert_eq!(spec["restartPolicy"], "Never");
        assert_eq!(spec["activeDeadlineSeconds"], 900);
        assert_eq!(spec["automountServiceAccountToken"], false);
        assert_eq!(
            spec["hostAliases"],
            json!([{"ip":"10.43.0.10","hostnames":["postgres.fuzzypeanut-system.svc.cluster.local"]}])
        );
        let container = &spec["containers"][0];
        assert_eq!(container["args"], json!(["migrate"]));
        assert!(container["command"].is_null() && container["ports"].is_null());
        assert_eq!(container["securityContext"]["readOnlyRootFilesystem"], true);
        assert_eq!(
            spec["volumes"],
            json!([{"name":"migration","secret":{"secretName":format!("fp-migration-{}", "c".repeat(32)),
            "defaultMode":288}}])
        );
    }
}
