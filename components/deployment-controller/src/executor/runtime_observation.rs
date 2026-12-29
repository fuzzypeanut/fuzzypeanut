use super::{Adapter, OWNER, Result, Target, docker_connection_matches};
use crate::{Workload, dns_label};
use reqwest::{Method, StatusCode};
use serde_json::Value;

fn controller_owner(object: &Value, kind: &str) -> Option<(String, String)> {
    let mut references = object["metadata"]["ownerReferences"].as_array()?.iter()
        .filter(|entry| entry["controller"] == true);
    let owner = references.next()?;
    if references.next().is_some() || owner["kind"] != kind || owner["apiVersion"] != "apps/v1" {
        return None;
    }
    let name = owner["name"].as_str().filter(|name| dns_label(name))?;
    let uid = owner["uid"].as_str().filter(|uid| !uid.is_empty())?;
    Some((name.to_owned(), uid.to_owned()))
}

/// Whether a container is there to serve: Docker restarts nothing by itself, so one that ended stays down. A paused one
/// goes on when it is continued (a backup).
fn serving(container: &Value) -> bool {
    container["State"]["Running"] == true || container["State"]["Restarting"] == true
}

impl Adapter {
    /// Whether the workload `name` exists and may serve. On Kubernetes its Deployment looks after its Pods, so one that
    /// is not ready, or that an operator scaled to zero, is present.
    pub(super) async fn present(&self, name: &str) -> Result<bool> {
        let paths = match &self.target {
            Target::Compose => vec![format!("/containers/{name}/json")],
            Target::Kubernetes { namespace, .. } => vec![
                format!("/apis/apps/v1/namespaces/{namespace}/deployments/{name}"),
                format!("/api/v1/namespaces/{namespace}/services/{name}"),
            ],
        };
        for path in paths {
            let (status, live) = self.call(Method::GET, &path, &[], None).await?;
            if status == StatusCode::NOT_FOUND {
                return Ok(false);
            }
            if !status.is_success() {
                return Err("ADAPTER_OBSERVATION_FAILED");
            }
            let there = match &self.target {
                Target::Compose => serving(&live),
                Target::Kubernetes { .. } => !super::being_deleted(&live),
            };
            if !there {
                return Ok(false);
            }
        }
        Ok(true)
    }

    pub(super) async fn runtime_running(&self, workload: &Workload, owner: &str) -> Result<bool> {
        match &self.target {
            Target::Compose => {
                let path = format!("/containers/{}/json", workload.name);
                let (status, live) = self.call(Method::GET, &path, &[], None).await?;
                if status == StatusCode::NOT_FOUND {
                    return Ok(false);
                }
                if !status.is_success() || live["Config"]["Labels"][OWNER] != owner
                    || live["Config"]["Image"] != workload.engine_image()
                    || !docker_connection_matches(&live, workload)
                {
                    return Err("ADAPTER_WORKLOAD_MISMATCH");
                }
                Ok(live["State"]["Running"] == true)
            }
            Target::Kubernetes { namespace, .. } => {
                self.kubernetes_runtime_running(namespace, workload, owner).await
            }
        }
    }

    async fn kubernetes_runtime_running(&self, namespace: &str, workload: &Workload, owner: &str) -> Result<bool> {
        let [_, deployments] = Self::kube_paths(namespace);
        let (status, deployment) = self.call(Method::GET,
            &format!("{deployments}/{}", workload.name), &[], None).await?;
        if status == StatusCode::NOT_FOUND {
            return Ok(false);
        }
        if !status.is_success() || deployment["metadata"]["labels"][OWNER] != owner
            || deployment["spec"]["template"]["spec"]["containers"][0]["image"] != workload.image
        {
            return Err("ADAPTER_WORKLOAD_MISMATCH");
        }
        let generation = deployment["metadata"]["generation"].as_u64().ok_or("ADAPTER_RESPONSE_INVALID")?;
        if super::being_deleted(&deployment)
            || deployment["status"]["observedGeneration"] != generation
            || deployment["status"]["readyReplicas"] != 1
        {
            return Ok(false);
        }
        let deployment_uid = deployment["metadata"]["uid"].as_str().ok_or("ADAPTER_RESPONSE_INVALID")?;
        let selector = format!("fuzzypeanut.io/workload={}", workload.name);
        let (status, pods) = self.call(Method::GET, &format!("/api/v1/namespaces/{namespace}/pods"),
            &[("labelSelector", &selector)], None).await?;
        if !status.is_success() || pods["metadata"]["continue"].as_str().is_some_and(|s| !s.is_empty()) {
            return Err("ADAPTER_OBSERVATION_FAILED");
        }
        let mut live = pods["items"].as_array().ok_or("ADAPTER_RESPONSE_INVALID")?.iter()
            .filter(|pod| pod["metadata"]["deletionTimestamp"].is_null());
        let Some(pod) = live.next() else { return Ok(false) };
        if live.next().is_some() {
            return Ok(false);
        }
        let Some((replica_set, replica_uid)) = controller_owner(pod, "ReplicaSet") else {
            return Err("ADAPTER_WORKLOAD_MISMATCH");
        };
        let path = format!("/apis/apps/v1/namespaces/{namespace}/replicasets/{replica_set}");
        let (status, replica) = self.call(Method::GET, &path, &[], None).await?;
        if !status.is_success() || replica["metadata"]["uid"] != replica_uid
            || controller_owner(&replica, "Deployment").as_ref()
                .is_none_or(|(name, uid)| name != &workload.name || uid != deployment_uid)
        {
            return Err("ADAPTER_WORKLOAD_MISMATCH");
        }
        let status = &pod["status"]["containerStatuses"][0];
        if status["ready"] != true || status["state"]["running"].is_null() {
            return Ok(false);
        }
        let (_, digest) = workload.image.rsplit_once('@').ok_or("INVALID_WORKLOAD")?;
        let observed = status["imageID"].as_str().and_then(|image| image.rsplit_once('@'))
            .map(|(_, digest)| digest);
        if status["name"] != "workload" || observed != Some(digest)
            || pod["spec"]["containers"][0]["image"] != workload.image
        {
            return Err("ADAPTER_WORKLOAD_MISMATCH");
        }
        Ok(true)
    }
}
