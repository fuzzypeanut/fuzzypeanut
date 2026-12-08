mod application;
mod runtime_observation;

pub use application::scope as application_scope;

use crate::{Workload, dns_label, handoff};
use reqwest::{Certificate, Client, Method, StatusCode, Url, redirect::Policy};
use ring::digest::{SHA256, digest};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::BTreeMap, env, fs, net::{IpAddr, SocketAddr}, time::Duration};

type Result<T> = std::result::Result<T, &'static str>;
const OWNER: &str = "fuzzypeanut.io/execution";

#[derive(Deserialize)]
struct Snapshot {
    workloads: BTreeMap<String, String>,
    #[serde(rename = "executionPlans")]
    plans: BTreeMap<String, Limits>,
    #[serde(default, rename = "workloadPorts")]
    ports: BTreeMap<String, u16>,
    #[serde(default, rename = "workloadIdentities")]
    identities: BTreeMap<String, String>,
    #[serde(default)]
    plugin: String,
    #[serde(default, rename = "workloadSecrets")]
    secrets: BTreeMap<String, Vec<String>>,
    #[serde(default, rename = "workloadEgress")]
    egress: BTreeMap<String, Vec<String>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Limits {
    cpu_millis: u32,
    #[serde(rename = "memoryMiB")]
    memory_mib: u32,
}

pub(crate) struct ConnectedWorkload {
    identity: String,
    port: u16,
    network: String,
    credential_dir: Option<String>,
    application_config: bool,
    inputs: Option<application::Inputs>,
}

impl ConnectedWorkload {
    fn new(target: &Target, identity: &str, port: u16, inputs: Option<application::Inputs>) -> Result<Self> {
        let hash = identity.strip_prefix("fp.workload.").ok_or("INVALID_WORKLOAD_IDENTITY")?;
        if !docker_id(hash) || hash.bytes().any(|b| b.is_ascii_uppercase()) || port < 1024 {
            return Err("INVALID_WORKLOAD_IDENTITY");
        }
        let setting = match target {
            Target::Compose => "FP_CONNECTED_DOCKER_NETWORK",
            Target::Kubernetes { .. } => "FP_CONNECTED_GATEWAY_NAMESPACE",
        };
        let network = env::var(setting).map_err(|_| "ADAPTER_CONFIGURATION")?;
        if !(match target {
            Target::Compose => docker_id(&network),
            Target::Kubernetes { .. } => network == "fuzzypeanut-system",
        }) {
            return Err("ADAPTER_CONFIGURATION");
        }
        let credential_dir = if matches!(target, Target::Compose) {
            let root = env::var("FP_CONNECTED_CREDENTIAL_ROOT").unwrap_or_else(|_| "/run/fp/workload-credentials".into());
            let root = std::path::Path::new(&root);
            let dir = root.join(identity);
            if !root.is_absolute() || fs::canonicalize(&dir).ok().as_ref() != Some(&dir) {
                return Err("INVALID_WORKLOAD_CREDENTIALS");
            }
            for name in CREDENTIAL_FILES {
                let file = dir.join(name);
                if !fs::symlink_metadata(file).is_ok_and(|entry| entry.is_file()) {
                    return Err("INVALID_WORKLOAD_CREDENTIALS");
                }
            }
            Some(dir.to_str().ok_or("INVALID_WORKLOAD_CREDENTIALS")?.to_owned())
        } else {
            None
        };
        let application_config = if let Some(dir) = &credential_dir {
            match fs::symlink_metadata(format!("{dir}/{APPLICATION_CONFIG}")) {
                Ok(metadata) if metadata.is_file() => true,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
                _ => return Err("INVALID_WORKLOAD_CREDENTIALS"),
            }
        } else {
            // Kubernetes operators opt in to the extra file for exact fence identities.
            // The controller can project the key without reading the Secret.
            env::var("FP_KUBERNETES_APPLICATION_CONFIG").is_ok_and(|identities| {
                identities.split_ascii_whitespace().any(|approved| approved == identity)
            })
        };
        Ok(Self { identity: identity.into(), port, network, credential_dir, application_config, inputs })
    }

    fn credential_files(&self) -> impl Iterator<Item = &'static str> {
        CREDENTIAL_FILES.into_iter().chain(self.application_config.then_some(APPLICATION_CONFIG))
    }

    fn source(&self, name: &str) -> Option<String> {
        Some(format!("{}/{name}", self.credential_dir.as_deref()?))
    }

    /// Every read-only bind mount as (host source, container target).
    fn mounts(&self) -> Vec<(Option<String>, String)> {
        let mut mounts: Vec<_> = self.credential_files()
            .map(|name| (self.source(name), format!("{CREDENTIALS}/{name}"))).collect();
        if let Some(inputs) = &self.inputs {
            mounts.extend(inputs.files().map(|(name, path)| (inputs.source(&name), format!("{}/{path}", application::MOUNT))));
        }
        mounts
    }

    fn egress_networks(&self) -> &[String] {
        self.inputs.as_ref().map_or(&[], |inputs| inputs.networks())
    }

    fn secret(&self) -> String {
        format!("fp-workload-{}", &self.identity["fp.workload.".len()..][..48])
    }
}

const CREDENTIALS: &str = "/run/fp/workload";
const APPLICATION_CONFIG: &str = "application.json";
const CREDENTIAL_FILES: [&str; 4] = ["tls.crt", "tls.key", "gateway-ca.crt", "readiness.pk8"];
const SERVICE_OWNER: &str = "fuzzypeanut.io/workload";

pub fn workload_name(organization: &str, request: &str, fence: &str, service: &str) -> String {
    let owner = fingerprint(&[organization, request, fence]);
    format!("fp-{}", fingerprint(&[&owner, service]))
}

fn fingerprint(parts: &[&str]) -> String {
    let framed = parts.join("/");
    digest(&SHA256, framed.as_bytes()).as_ref().iter()
        .take(16).map(|b| format!("{b:02x}")).collect()
}

fn identifier(value: &str) -> bool {
    !value.is_empty() && value.len() <= 128
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.:".contains(&b))
}

enum Target {
    Compose,
    Kubernetes { namespace: String, token: String },
}

struct Adapter {
    target: Target,
    origin: Url,
    client: Client,
}

impl Adapter {
    fn new(target: &str) -> Result<Self> {
        let builder = Client::builder().no_proxy().redirect(Policy::none())
            .timeout(Duration::from_secs(3));
        let (target, origin, builder): (_, String, _) = match target {
            "compose" => (Target::Compose, "http://localhost".into(),
                builder.unix_socket("/run/fp/docker.sock")),
            "kubernetes" => {
                let namespace = env::var("FP_WORKLOAD_NAMESPACE").map_err(|_| "ADAPTER_CONFIGURATION")?;
                if !dns_label(&namespace) {
                    return Err("ADAPTER_CONFIGURATION");
                }
                let service_account = "/var/run/secrets/kubernetes.io/serviceaccount";
                let token = fs::read_to_string(format!("{service_account}/token"))
                    .map_err(|_| "ADAPTER_CONFIGURATION")?;
                let ca = fs::read(format!("{service_account}/ca.crt")).map_err(|_| "ADAPTER_CONFIGURATION")?;
                let ca = Certificate::from_pem(&ca).map_err(|_| "ADAPTER_CONFIGURATION")?;
                let host: IpAddr = env::var("KUBERNETES_SERVICE_HOST")
                    .map_err(|_| "ADAPTER_CONFIGURATION")?.parse().map_err(|_| "ADAPTER_CONFIGURATION")?;
                let port: u16 = env::var("KUBERNETES_SERVICE_PORT_HTTPS")
                    .unwrap_or_else(|_| "443".into()).parse().map_err(|_| "ADAPTER_CONFIGURATION")?;
                let origin = format!("https://{}", SocketAddr::new(host, port));
                (Target::Kubernetes { namespace, token }, origin,
                    builder.https_only(true).tls_built_in_root_certs(false).add_root_certificate(ca))
            }
            _ => return Err("INVALID_TARGET"),
        };
        Ok(Self {
            target,
            origin: Url::parse(&origin).map_err(|_| "ADAPTER_CONFIGURATION")?,
            client: builder.build().map_err(|_| "ADAPTER_CONFIGURATION")?,
        })
    }

    async fn call(&self, method: Method, path: &str, query: &[(&str, &str)], body: Option<&Value>)
        -> Result<(StatusCode, Value)>
    {
        let mut url = self.origin.clone();
        url.set_path(path);
        if !query.is_empty() {
            url.query_pairs_mut().extend_pairs(query.iter().copied());
        }
        let mut request = self.client.request(method, url);
        if let Target::Kubernetes { token, .. } = &self.target {
            request = request.bearer_auth(token.trim());
        }
        if let Some(body) = body {
            request = request.json(body);
        }
        let mut response = request.send().await.map_err(|_| "ADAPTER_UNAVAILABLE")?;
        let status = response.status();
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| "ADAPTER_UNAVAILABLE")? {
            if bytes.len() + chunk.len() > 1024 * 1024 {
                return Err("ADAPTER_RESPONSE_INVALID");
            }
            bytes.extend_from_slice(&chunk);
        }
        let value = if bytes.is_empty() || !status.is_success() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).map_err(|_| "ADAPTER_RESPONSE_INVALID")?
        };
        Ok((status, value))
    }

    async fn docker_start(&self, workload: &Workload, owner: &str, fence: &Fence<'_>) -> Result<()> {
        let (status, image) = self.call(Method::GET, &format!("/images/{}/json", workload.image), &[], None).await?;
        // Docker reports Docker Hub references without its default registry prefix.
        let engine_reference = workload.image.strip_prefix("docker.io/").unwrap_or(&workload.image);
        if !status.is_success() || !image["RepoDigests"].as_array()
            .is_some_and(|digests| digests.iter().any(|digest| digest == &workload.image || digest == engine_reference))
            || !(image["Config"]["Volumes"].is_null() || image["Config"]["Volumes"] == json!({}))
        {
            return Err("ADAPTER_IMAGE_UNAVAILABLE");
        }
        let mode = if let Some(connected) = &workload.connected {
            let (status, network) = self.call(Method::GET, &format!("/networks/{}", connected.network), &[], None).await?;
            if !status.is_success() || network["Id"] != connected.network || network["Internal"] != true
                || network["Driver"] != "bridge" || network["Scope"] != "local"
            {
                return Err("ADAPTER_NETWORK_MISMATCH");
            }
            for egress in connected.egress_networks() {
                let (status, network) = self.call(Method::GET, &format!("/networks/{egress}"), &[], None).await?;
                if !status.is_success() || network["Id"] != egress.as_str() || *egress == connected.network
                    || network["Driver"] != "bridge" || network["Scope"] != "local"
                {
                    return Err("ADAPTER_NETWORK_MISMATCH");
                }
            }
            connected.network.as_str()
        } else {
            "none"
        };
        let path = format!("/containers/{}/json", workload.name);
        let (status, mut container) = self.call(Method::GET, &path, &[], None).await?;
        if status == StatusCode::NOT_FOUND {
            fence.current().await?;
            let mut body = json!({
                "Image":workload.image,"User":"999:999","Labels":{(OWNER):owner},
                "HostConfig":{
                    "ReadonlyRootfs":true,"CapDrop":["ALL"],"SecurityOpt":["no-new-privileges:true"],
                    "NanoCpus":u64::from(workload.cpu_millis)*1_000_000,
                    "Memory":u64::from(workload.memory_mib)*1_048_576,"PidsLimit":128,
                    "NetworkMode":mode
                }
            });
            if let Some(connected) = &workload.connected {
                let mounts: Vec<_> = connected.mounts().into_iter().map(|(source, target)| json!({
                    "Type":"bind","Source":source,"Target":target,
                    "ReadOnly":true,"BindOptions":{"Propagation":"rprivate"}
                })).collect();
                body["HostConfig"]["Mounts"] = json!(mounts);
                body["NetworkingConfig"] = json!({"EndpointsConfig":{
                    (mode):{"Aliases":[workload.name]}
                }});
            }
            let (status, _) = self.call(Method::POST, "/containers/create", &[("name", &workload.name)], Some(&body)).await?;
            if !matches!(status, StatusCode::CREATED | StatusCode::CONFLICT) {
                return Err("ADAPTER_CREATE_FAILED");
            }
            // Approved egress networks attach before the first start; observation verifies the exact set.
            for egress in workload.connected.iter().flat_map(|c| c.egress_networks()) {
                let body = json!({"Container":workload.name});
                let (status, _) = self.call(Method::POST, &format!("/networks/{egress}/connect"), &[], Some(&body)).await?;
                if !status.is_success() {
                    return Err("ADAPTER_CREATE_FAILED");
                }
            }
            let (status, observed) = self.call(Method::GET, &path, &[], None).await?;
            if !status.is_success() {
                return Err("ADAPTER_OBSERVATION_FAILED");
            }
            container = observed;
        } else if !status.is_success() {
            return Err("ADAPTER_OBSERVATION_FAILED");
        }
        if container["Config"]["Labels"][OWNER] != owner || container["Config"]["Image"] != workload.image
            || container["Image"] != image["Id"]
            || container["Config"]["User"] != "999:999" || !docker_connection_matches(&container, workload)
            || container["HostConfig"]["Privileged"] != false || container["HostConfig"]["ReadonlyRootfs"] != true
            || container["HostConfig"]["CapDrop"] != json!(["ALL"])
            || container["HostConfig"]["SecurityOpt"] != json!(["no-new-privileges:true"])
            || container["HostConfig"]["NanoCpus"] != u64::from(workload.cpu_millis)*1_000_000
            || container["HostConfig"]["Memory"] != u64::from(workload.memory_mib)*1_048_576
            || container["HostConfig"]["PidsLimit"] != 128
            || !container["HostConfig"]["PortBindings"].is_null()
                && container["HostConfig"]["PortBindings"] != json!({})
        {
            return Err("ADAPTER_WORKLOAD_MISMATCH");
        }
        let id = container["Id"].as_str().filter(|id| docker_id(id)).ok_or("ADAPTER_RESPONSE_INVALID")?;
        if container["State"]["Running"] != true {
            fence.current().await?;
            let (status, _) = self.call(Method::POST, &format!("/containers/{id}/start"), &[], None).await?;
            if !matches!(status, StatusCode::NO_CONTENT | StatusCode::NOT_MODIFIED) {
                return Err("ADAPTER_START_FAILED");
            }
        }
        Ok(())
    }

    async fn kubernetes_start(&self, workload: &Workload, owner: &str, fence: &Fence<'_>) -> Result<()> {
        let mut manifest = workload.kubernetes();
        let mut paths = Self::kube_paths(&workload.namespace).to_vec();
        if let Some(profile) = &workload.connected {
            let items = manifest["items"].as_array_mut().ok_or("INVALID_WORKLOAD")?;
            items[0]["spec"]["ingress"] = json!([{
                "from":[{"namespaceSelector":{"matchLabels":{"kubernetes.io/metadata.name":profile.network}},
                    "podSelector":{"matchExpressions":[{"key":"fuzzypeanut.io/component","operator":"In",
                        "values":["gateway","activator"]}]}}],
                "ports":[{"protocol":"TCP","port":profile.port}]
            }]);
            let spec = &mut items[1]["spec"]["template"]["spec"];
            spec["securityContext"]["fsGroup"] = json!(999);
            let keys: Vec<_> = profile.credential_files().map(|key| json!({"key":key,"path":key})).collect();
            spec["volumes"] = json!([{"name":"workload-credentials","secret":{
                "secretName":profile.secret(),"defaultMode":288,"items":keys}}]);
            spec["containers"][0]["volumeMounts"] = json!([{"name":"workload-credentials","mountPath":CREDENTIALS,"readOnly":true}]);
            if let Some(inputs) = &profile.inputs {
                // Kubelet refuses to start the Pod until the operator's application Secret holds every key.
                spec["volumes"].as_array_mut().ok_or("INVALID_WORKLOAD")?.push(inputs.kubernetes_volume());
                spec["containers"][0]["volumeMounts"].as_array_mut().ok_or("INVALID_WORKLOAD")?
                    .push(json!({"name":"application-inputs","mountPath":application::MOUNT,"readOnly":true}));
            }
            spec["containers"][0]["ports"] = json!([{"name":"https","containerPort":profile.port,"protocol":"TCP"}]);
            if let Some(inputs) = &profile.inputs {
                let labels = items[1]["spec"]["template"]["metadata"]["labels"].as_object_mut().ok_or("INVALID_WORKLOAD")?;
                inputs.kubernetes_labels(labels);
            }
            items.push(json!({"apiVersion":"v1","kind":"Service",
                "metadata":{"namespace":workload.namespace,"name":workload.name},
                "spec":{"type":"ClusterIP","selector":{(SERVICE_OWNER):workload.name},
                        "ports":[{"name":"https","port":profile.port,"targetPort":profile.port,"protocol":"TCP"}]}
            }));
            paths.push(format!("/api/v1/namespaces/{}/services",workload.namespace));
        }
        let items = manifest["items"].as_array().ok_or("INVALID_WORKLOAD")?;
        for (path, item) in paths.iter().zip(items) {
            let mut item = item.clone();
            item["metadata"]["labels"][OWNER] = json!(owner);
            let resource = format!("{path}/{}", workload.name);
            let (mut status, mut live) = self.call(Method::GET, &resource, &[], None).await?;
            if status == StatusCode::NOT_FOUND {
                fence.current().await?;
                let (created, _) = self.call(Method::POST, path, &[], Some(&item)).await?;
                if !matches!(created, StatusCode::CREATED | StatusCode::CONFLICT) {
                    return Err("ADAPTER_CREATE_FAILED");
                }
                (status, live) = self.call(Method::GET, &resource, &[], None).await?;
            }
            // The API server omits empty deny rule lists on serialization.
            if item["kind"] == "NetworkPolicy" {
                for field in ["ingress", "egress"] {
                    if live["spec"][field].is_null() {
                        live["spec"][field] = json!([]);
                    }
                }
            }
            if !status.is_success() || !contains(&live, &item) || !safe_runtime_shape(&live, workload.connected.is_some()) {
                return Err("ADAPTER_WORKLOAD_MISMATCH");
            }
        }
        Ok(())
    }

    fn kube_paths(namespace: &str) -> [String; 2] {
        [
            format!("/apis/networking.k8s.io/v1/namespaces/{namespace}/networkpolicies"),
            format!("/apis/apps/v1/namespaces/{namespace}/deployments"),
        ]
    }

    async fn cleanup(&self, owner: &str, connected: bool) -> Result<bool> {
        match &self.target {
            Target::Compose => {
                let filters = json!({"label":[format!("{OWNER}={owner}")]}).to_string();
                let (status, objects) = self.call(Method::GET, "/containers/json",
                    &[("all", "true"), ("filters", &filters)], None).await?;
                if !status.is_success() {
                    return Err("ADAPTER_CLEANUP_FAILED");
                }
                for object in objects.as_array().ok_or("ADAPTER_RESPONSE_INVALID")? {
                    if object["Labels"][OWNER] != owner {
                        return Err("ADAPTER_WORKLOAD_MISMATCH");
                    }
                    let id = object["Id"].as_str().filter(|id| docker_id(id)).ok_or("ADAPTER_RESPONSE_INVALID")?;
                    let (status, _) = self.call(Method::DELETE, &format!("/containers/{id}"),
                        &[("force", "true")], None).await?;
                    if !matches!(status, StatusCode::NO_CONTENT | StatusCode::NOT_FOUND) {
                        return Err("ADAPTER_CLEANUP_FAILED");
                    }
                }
            }
            Target::Kubernetes { namespace, .. } => {
                let [policies, deployments] = Self::kube_paths(namespace);
                // Retain deny policies while deleted Deployment pods terminate.
                let selector = format!("{OWNER}={owner}");
                let (status, list) = self.call(Method::GET, &deployments,
                    &[("labelSelector", &selector)], None).await?;
                if !status.is_success() || list["metadata"]["continue"].as_str().is_some_and(|s| !s.is_empty()) {
                    return Err("ADAPTER_CLEANUP_FAILED");
                }
                let workloads = list["items"].as_array().ok_or("ADAPTER_RESPONSE_INVALID")?;
                for item in workloads {
                    if item["metadata"]["labels"][OWNER] != owner {
                        return Err("ADAPTER_WORKLOAD_MISMATCH");
                    }
                    let name = item["metadata"]["name"].as_str().filter(|n| dns_label(n))
                        .ok_or("ADAPTER_RESPONSE_INVALID")?;
                    let uid = item["metadata"]["uid"].as_str().ok_or("ADAPTER_RESPONSE_INVALID")?;
                    let body = json!({"propagationPolicy":"Foreground","preconditions":{"uid":uid}});
                    let (status, _) = self.call(Method::DELETE, &format!("{deployments}/{name}"), &[], Some(&body)).await?;
                    if !status.is_success() && status != StatusCode::NOT_FOUND {
                        return Err("ADAPTER_CLEANUP_FAILED");
                    }
                }
                if !workloads.is_empty() {
                    return Ok(false);
                }
                let (status, known) = self.call(Method::GET, &policies,
                    &[("labelSelector", &selector)], None).await?;
                if !status.is_success() || known["metadata"]["continue"].as_str().is_some_and(|s| !s.is_empty()) {
                    return Err("ADAPTER_CLEANUP_FAILED");
                }
                for policy in known["items"].as_array().ok_or("ADAPTER_RESPONSE_INVALID")? {
                    if policy["metadata"]["labels"][OWNER] != owner {
                        return Err("ADAPTER_WORKLOAD_MISMATCH");
                    }
                    let workload = policy["spec"]["podSelector"]["matchLabels"]["fuzzypeanut.io/workload"]
                        .as_str().filter(|name| dns_label(name)).ok_or("ADAPTER_RESPONSE_INVALID")?;
                    let selector = format!("fuzzypeanut.io/workload={workload}");
                    let (status, pods) = self.call(Method::GET, &format!("/api/v1/namespaces/{namespace}/pods"),
                        &[("labelSelector", &selector)], None).await?;
                    if !status.is_success() || pods["metadata"]["continue"].as_str().is_some_and(|s| !s.is_empty()) {
                        return Err("ADAPTER_CLEANUP_FAILED");
                    }
                    if !pods["items"].as_array().ok_or("ADAPTER_RESPONSE_INVALID")?.is_empty() {
                        return Ok(false);
                    }
                }
                if connected {
                    let services = format!("/api/v1/namespaces/{namespace}/services");
                    let (status, known) = self.call(Method::GET, &services,
                        &[("labelSelector", &selector)], None).await?;
                    if !status.is_success() || known["metadata"]["continue"].as_str().is_some_and(|s| !s.is_empty()) {
                        return Err("ADAPTER_CLEANUP_FAILED");
                    }
                    for service in known["items"].as_array().ok_or("ADAPTER_RESPONSE_INVALID")? {
                        if service["metadata"]["labels"][OWNER] != owner {
                            return Err("ADAPTER_WORKLOAD_MISMATCH");
                        }
                        let name = service["metadata"]["name"].as_str().filter(|name| dns_label(name))
                            .ok_or("ADAPTER_RESPONSE_INVALID")?;
                        let uid = service["metadata"]["uid"].as_str().ok_or("ADAPTER_RESPONSE_INVALID")?;
                        let options = json!({"preconditions":{"uid":uid}});
                        let resource = format!("{services}/{name}");
                        let (status, _) = self.call(Method::DELETE, &resource, &[], Some(&options)).await?;
                        if !status.is_success() && status != StatusCode::NOT_FOUND {
                            return Err("ADAPTER_CLEANUP_FAILED");
                        }
                        let (status, _) = self.call(Method::GET, &resource, &[], None).await?;
                        if status != StatusCode::NOT_FOUND {
                            return if status.is_success() { Ok(false) } else { Err("ADAPTER_CLEANUP_FAILED") };
                        }
                    }
                }
            }
        }
        Ok(true)
    }
}

fn safe_runtime_shape(workload: &Value, connected: bool) -> bool {
    if workload["kind"] == "Service" {
        let spec = &workload["spec"];
        return spec["type"] == "ClusterIP"
            && (spec["externalIPs"].is_null() || spec["externalIPs"] == json!([]))
            && spec["ports"][0]["nodePort"].is_null()
            && spec["clusterIP"].as_str().is_some_and(|ip| ip.parse::<IpAddr>().is_ok());
    }
    if workload["kind"] != "Deployment" {
        return true;
    }
    let spec = &workload["spec"]["template"]["spec"];
    let container = &spec["containers"][0];
    ["initContainers", "ephemeralContainers"].into_iter()
        .all(|field| spec[field].is_null() || spec[field] == json!([]))
        && ["hostNetwork", "hostPID", "hostIPC", "shareProcessNamespace"].into_iter()
            .all(|field| spec[field].is_null() || spec[field] == false)
        && (spec["serviceAccountName"].is_null() || spec["serviceAccountName"] == "default")
        && ["command", "args", "env", "envFrom", "lifecycle"].into_iter()
            .all(|field| container[field].is_null())
        && (connected || ([&container["ports"], &container["volumeMounts"], &spec["volumes"]]
            .into_iter().all(|field| field.is_null() || *field == json!([]))))
}

fn docker_connection_matches(container: &Value, workload: &Workload) -> bool {
    let Some(mounts) = container["Mounts"].as_array() else { return false };
    let Some(connected) = &workload.connected else {
        return container["HostConfig"]["NetworkMode"] == "none" && mounts.is_empty();
    };
    let Some(networks) = container["NetworkSettings"]["Networks"].as_object() else { return false };
    let expected = connected.mounts();
    let egress = connected.egress_networks();
    mounts.len() == expected.len() && expected.iter().all(|(source, target)| {
        mounts.iter().any(|mount| mount["Type"] == "bind" && mount["Source"].as_str() == source.as_deref()
            && mount["Destination"] == target.as_str() && mount["RW"] == false)
    }) && container["HostConfig"]["NetworkMode"] == connected.network
        && networks.len() == 1 + egress.len() && networks.values().all(|network| {
            network["NetworkID"] == connected.network
                || egress.iter().any(|id| network["NetworkID"] == id.as_str())
                || (container["State"]["Running"] == false && network["NetworkID"] == "")
        })
}

fn docker_id(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

fn contains(observed: &Value, requested: &Value) -> bool {
    match requested {
        Value::Object(fields) => fields.iter().all(|(key, value)| contains(&observed[key], value)),
        Value::Array(items) => observed.as_array().is_some_and(|values|
            items.len() == values.len() && values.iter().zip(items).all(|(a, b)| contains(a, b))),
        _ => observed == requested,
    }
}

struct Fence<'a> {
    organization: &'a str,
    request: &'a str,
    nonce: &'a str,
    target: &'a str,
}

impl Fence<'_> {
    async fn current(&self) -> Result<Value> {
        handoff::inspect(self.organization, self.request, self.nonce, Some(self.target)).await
    }
}

pub async fn reconcile(target: &str, organization: &str, request: &str, nonce: &str, watch: bool, connected: bool) -> Result<()> {
    if ![organization, request, nonce].into_iter().all(identifier) {
        return Err("INVALID_REQUEST");
    }
    let fence = Fence { organization, request, nonce, target };
    let owner = fingerprint(&[organization, request, nonce]);
    loop {
        // Reopen projected orchestrator credentials each pass so rotation does not require restart.
        let adapter = Adapter::new(target)?;
        let result = execute(&adapter, &fence, &owner, connected).await;
        let result = match result {
            Err(error) => {
                match adapter.cleanup(&owner, connected).await {
                    Ok(true) if error == "HANDOFF_DENIED" => {
                        if let Err(report) = handoff::observe(organization, request, nonce, target, "cleaned").await {
                            eprintln!("{report} while recording completed cleanup");
                        }
                    }
                    Ok(_) => {}
                    Err(cleanup) => eprintln!("{cleanup} during cleanup after {error}"),
                }
                Err(error)
            }
            Ok(()) => Ok(()),
        };
        if !watch {
            return result;
        }
        if let Err(error) = result {
            eprintln!("{error}");
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

async fn execute(adapter: &Adapter, fence: &Fence<'_>, owner: &str, connected: bool) -> Result<()> {
    let snapshot = fence.current().await?;
    let architecture = match std::env::consts::ARCH {
        "x86_64" => "amd64",
        "aarch64" => "arm64",
        _ => return Err("INVALID_ARCHITECTURE"),
    };
    if snapshot["architecture"] != architecture {
        return Err("INVALID_ARCHITECTURE");
    }
    let snapshot: Snapshot = serde_json::from_value(snapshot).map_err(|_| "HANDOFF_RESPONSE_INVALID")?;
    if snapshot.workloads.keys().ne(snapshot.plans.keys()) {
        return Err("HANDOFF_RESPONSE_INVALID");
    }
    let mut running = !snapshot.workloads.is_empty();
    for (service, image) in snapshot.workloads {
        if !identifier(&service) {
            return Err("HANDOFF_RESPONSE_INVALID");
        }
        let limits = &snapshot.plans[&service];
        let namespace = match &adapter.target {
            Target::Compose => "fuzzypeanut",
            Target::Kubernetes { namespace, .. } => namespace,
        };
        let workload = Workload {
            namespace: namespace.into(),
            name: workload_name(fence.organization, fence.request, fence.nonce, &service),
            image,
            cpu_millis: limits.cpu_millis,
            memory_mib: limits.memory_mib,
            connected: {
                let none = Vec::new();
                let secrets = snapshot.secrets.get(&service).unwrap_or(&none);
                let egress = snapshot.egress.get(&service).unwrap_or(&none);
                let inputs = application::Inputs::resolve(&adapter.target, fence.organization, &snapshot.plugin, secrets, egress)?;
                if connected {
                    let identity = snapshot.identities.get(&service).ok_or("HANDOFF_RESPONSE_INVALID")?;
                    let port = *snapshot.ports.get(&service).ok_or("HANDOFF_RESPONSE_INVALID")?;
                    Some(ConnectedWorkload::new(&adapter.target, identity, port, inputs)?)
                } else if inputs.is_some() {
                    // Isolated workloads have no network or mounts to carry approved inputs.
                    return Err("WORKLOAD_POLICY");
                } else {
                    None
                }
            },
        };
        if !workload.valid() {
            return Err("INVALID_WORKLOAD");
        }
        match &adapter.target {
            Target::Compose => adapter.docker_start(&workload, owner, fence).await?,
            Target::Kubernetes { .. } => adapter.kubernetes_start(&workload, owner, fence).await?,
        }
        running &= adapter.runtime_running(&workload, owner).await?;
    }
    let state = if running { "running" } else { "submitted" };
    handoff::observe(fence.organization, fence.request, fence.nonce, fence.target, state).await?;
    println!("{}", json!({"state":state,"execution":owner}));
    Ok(())
}
