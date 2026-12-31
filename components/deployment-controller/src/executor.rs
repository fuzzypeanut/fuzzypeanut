pub(crate) mod application;
pub(crate) mod enroll;
mod image_load;
mod runtime_observation;

pub use application::scope as application_scope;

use crate::{Workload, dns_label, handoff};
use reqwest::{Certificate, Client, ClientBuilder, Method, StatusCode, Url, redirect::Policy};
use ring::digest::{SHA256, digest};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::BTreeMap, env, fs, net::{IpAddr, SocketAddr}, time::Duration};

type Result<T> = std::result::Result<T, &'static str>;
const OWNER: &str = "fuzzypeanut.io/execution";
const LIMIT: Duration = Duration::from_secs(3);
/// How long the Docker Engine may take to create, connect, start or remove a container. It breaks a start off when the
/// request ends, and the next one begins from nothing. The Kubernetes API only records what the kubelet then does.
pub(crate) const CHANGE_LIMIT: Duration = Duration::from_secs(60);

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
    #[serde(default, rename = "workloadIndexes")]
    indexes: BTreeMap<String, String>,
    /// Services whose signed definition declares `audit: true` (PRD 0031 Q2).
    #[serde(default, rename = "workloadAudit")]
    audit: BTreeMap<String, bool>,
    /// Services of an application that takes part in calls between applications (PRD 0100).
    #[serde(default, rename = "workloadServices")]
    services: BTreeMap<String, bool>,
    /// Platform-provisioned installations record their input bindings in the approval (handoff 1.12).
    #[serde(default)]
    inputs: Option<application::Bindings>,
    /// What the controller provisioned for each service (handoff 1.12); only `database` matters here.
    #[serde(default)]
    provisioning: BTreeMap<String, Value>,
}

/// The rotation that the platform services have on Compose (components/deploy/compose.yaml), instead of Docker's default,
/// which keeps every line.
pub(crate) fn log_limits() -> Value {
    json!({"Type":"json-file","Config":{"max-size":"10m","max-file":"3"}})
}

/// The node architecture as OCI platforms name it.
pub(crate) fn node_architecture() -> Result<&'static str> {
    match std::env::consts::ARCH {
        "x86_64" => Ok("amd64"),
        "aarch64" => Ok("arm64"),
        _ => Err("INVALID_ARCHITECTURE"),
    }
}

/// Whether the engine's image record is exactly the approved workload image.
///
/// `image` is the Engine API inspection of `reference`. For a single-manifest image the engine must list
/// `reference` among its repository digests. For an image addressed through its signed index, the engine must also
/// list exactly one locally available image manifest for this node's platform, and that manifest must be the
/// approved one. Images that declare volumes are never approved.
pub(crate) fn engine_image_approved(image: &Value, reference: &str, platform: Option<&str>, architecture: &str) -> bool {
    // Docker reports Docker Hub references without its default registry prefix.
    let short = reference.strip_prefix("docker.io/").unwrap_or(reference);
    let listed = image["RepoDigests"].as_array()
        .is_some_and(|digests| digests.iter().any(|digest| digest == reference || digest == short));
    let no_volumes = image["Config"]["Volumes"].is_null() || image["Config"]["Volumes"] == json!({});
    let platform_matches = platform.is_none_or(|approved| {
        let mut candidates = image["Manifests"].as_array().into_iter().flatten().filter(|manifest| {
            manifest["Kind"] == "image" && manifest["Descriptor"]["platform"]["os"] == "linux"
                && manifest["Descriptor"]["platform"]["architecture"] == architecture
        });
        match (candidates.next(), candidates.next()) {
            (Some(only), None) => only["Descriptor"]["digest"] == approved && only["Available"] == true,
            _ => false,
        }
    });
    listed && no_volumes && platform_matches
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
    audit: bool,
    /// Calls to other applications through the Gateway (PRD 0100): the setting `services` and the network rule for it.
    services: bool,
    /// Compose: the internal network on which only such workloads reach the Gateway's private listener.
    services_network: Option<String>,
    /// The plugin whose signed release the workload runs; enrollment binds its sharing-directory key to it.
    plugin: String,
    /// Kubernetes: the provisioned database's runtime URL, which enrollment writes into `application.json`.
    database_url: Option<String>,
}

impl ConnectedWorkload {
    fn new(target: &Target, identity: &str, port: u16, inputs: Option<application::Inputs>, audit: bool,
        services: bool, plugin: &str)
        -> Result<Self>
    {
        if !workload_identity(identity) || port < 1024 {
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
        let services_network = if services && matches!(target, Target::Compose) {
            Some(env::var("FP_SERVICES_DOCKER_NETWORK").ok().filter(|id| docker_id(id) && *id != network)
                .ok_or("ADAPTER_CONFIGURATION")?)
        } else {
            None
        };
        let credential_dir = if matches!(target, Target::Compose) {
            let root = credential_root();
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
        Ok(Self { identity: identity.into(), port, network, credential_dir, application_config, inputs, audit, services, services_network,
            plugin: plugin.into(),
            database_url: None })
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

    /// Every network besides the connected one: the approved egress networks and the one for calls between applications.
    fn further_networks(&self) -> Vec<&String> {
        self.inputs.iter().flat_map(|inputs| inputs.networks()).chain(&self.services_network).collect()
    }

    fn secret(&self) -> String {
        secret_name(&self.identity)
    }
}

/// `fp.workload.` followed by 64 lowercase hexadecimal digits.
fn workload_identity(identity: &str) -> bool {
    identity.strip_prefix("fp.workload.").is_some_and(|hash| {
        hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

fn secret_name(identity: &str) -> String {
    format!("fp-workload-{}", &identity["fp.workload.".len()..][..48])
}

fn credential_root() -> String {
    env::var("FP_CONNECTED_CREDENTIAL_ROOT").unwrap_or_else(|_| "/run/fp/workload-credentials".into())
}

const DOCKER_SOCKET: &str = "/run/fp/docker.sock";

const CREDENTIALS: &str = "/run/fp/workload";
const APPLICATION_CONFIG: &str = "application.json";
const CREDENTIAL_FILES: [&str; 4] = ["tls.crt", "tls.key", "gateway-ca.crt", "readiness.pk8"];
const SERVICE_OWNER: &str = "fuzzypeanut.io/workload";
const INSTALLATION: &str = "fuzzypeanut.io/installation";

/// An installation identifier: a label value of 1 to 63 lowercase letters and digits.
fn installation_id(value: &str) -> bool {
    (1..=63).contains(&value.len()) && value.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

pub(crate) fn workload_name(organization: &str, request: &str, fence: &str, service: &str) -> String {
    let owner = fingerprint(&[organization, request, fence]);
    format!("fp-{}", fingerprint(&[&owner, service]))
}

pub(crate) fn fingerprint(parts: &[&str]) -> String {
    let framed = parts.join("/");
    digest(&SHA256, framed.as_bytes()).as_ref().iter()
        .take(16).map(|b| format!("{b:02x}")).collect()
}

pub(crate) fn identifier(value: &str) -> bool {
    !value.is_empty() && value.len() <= 128
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.:".contains(&b))
}

pub(crate) enum Target {
    Compose,
    /// `installation` labels every object the controller creates, so an operator can remove exactly its own.
    Kubernetes { namespace: String, token: String, installation: Option<String> },
}

pub(crate) struct Adapter {
    pub(crate) target: Target,
    origin: Url,
    client: Client,
}

fn client() -> ClientBuilder {
    Client::builder().no_proxy().redirect(Policy::none()).timeout(LIMIT)
}

impl Adapter {
    pub(crate) fn new(target: &str) -> Result<Self> {
        let builder = client();
        let (target, origin, builder): (_, String, _) = match target {
            "compose" => (Target::Compose, "http://localhost".into(),
                builder.unix_socket(DOCKER_SOCKET)),
            "kubernetes" => {
                let namespace = env::var("FP_WORKLOAD_NAMESPACE").map_err(|_| "ADAPTER_CONFIGURATION")?;
                if !dns_label(&namespace) {
                    return Err("ADAPTER_CONFIGURATION");
                }
                let installation = match env::var("FP_INSTALLATION") {
                    Ok(id) if installation_id(&id) => Some(id),
                    Ok(_) => return Err("ADAPTER_CONFIGURATION"),
                    Err(_) => None,
                };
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
                (Target::Kubernetes { namespace, token, installation }, origin,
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

    pub(crate) async fn call(&self, method: Method, path: &str, query: &[(&str, &str)], body: Option<&Value>)
        -> Result<(StatusCode, Value)>
    {
        self.send(method, path, query, body, "application/json").await
    }

    /// A JSON Patch (RFC 6902) of one Kubernetes object.
    pub(crate) async fn patch(&self, path: &str, operations: &Value) -> Result<(StatusCode, Value)> {
        self.send(Method::PATCH, path, &[], Some(operations), "application/json-patch+json").await
    }

    async fn send(&self, method: Method, path: &str, query: &[(&str, &str)], body: Option<&Value>, content_type: &str)
        -> Result<(StatusCode, Value)>
    {
        let mut url = self.origin.clone();
        url.set_path(path);
        if !query.is_empty() {
            url.query_pairs_mut().extend_pairs(query.iter().copied());
        }
        let change = method != Method::GET;
        let mut request = self.client.request(method, url);
        match &self.target {
            Target::Kubernetes { token, .. } => request = request.bearer_auth(token.trim()),
            Target::Compose if change => request = request.timeout(CHANGE_LIMIT),
            Target::Compose => {}
        }
        if let Some(body) = body {
            let body = serde_json::to_vec(body).map_err(|_| "ADAPTER_REQUEST_INVALID")?;
            request = request.header("content-type", content_type).body(body);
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

    /// The engine's record of the workload's approved image, with the reference to run it by. A missing image is
    /// loaded from the package store first; with a fence, only while that fence is current.
    pub(crate) async fn docker_image(&self, workload: &Workload, fence: Option<&Fence<'_>>) -> Result<(String, Value)> {
        let architecture = node_architecture()?;
        let reference = workload.engine_image();
        let platform = workload.index.as_ref().map(|_| workload.platform_digest());
        // Child manifests are listed only on request (Engine API 1.48 and later); older engines fail closed.
        let manifests: &[(&str, &str)] = if platform.is_some() { &[("manifests", "true")] } else { &[] };
        let inspect = format!("/images/{reference}/json");
        let (mut status, mut image) = self.call(Method::GET, &inspect, manifests, None).await?;
        if !status.is_success() || !engine_image_approved(&image, &reference, platform, architecture) {
            // Q5: load the verified blobs from the package store, then approve the engine's record as usual.
            let store = env::var("FP_PACKAGE_BLOBS").map_err(|_| "ADAPTER_IMAGE_UNAVAILABLE")?;
            let store = std::path::Path::new(&store);
            if !store.is_absolute() {
                return Err("ADAPTER_CONFIGURATION");
            }
            if let Some(fence) = fence {
                fence.current().await?;
            }
            image_load::load(DOCKER_SOCKET, store, workload, architecture).await?;
            (status, image) = self.call(Method::GET, &inspect, manifests, None).await?;
            if !status.is_success() || !engine_image_approved(&image, &reference, platform, architecture) {
                return Err("ADAPTER_IMAGE_UNAVAILABLE");
            }
        }
        Ok((reference, image))
    }

    /// Removes a container that was inspected at `path` as never started, and returns what is there now. Another controller
    /// can have started it since: the engine then refuses the removal, and the container stays as it is.
    async fn discard_never_started(&self, path: &str, container: Value) -> Result<(StatusCode, Value)> {
        let id = container["Id"].as_str().filter(|id| docker_id(id)).ok_or("ADAPTER_RESPONSE_INVALID")?;
        match self.call(Method::DELETE, &format!("/containers/{id}"), &[], None).await?.0 {
            StatusCode::NO_CONTENT => Ok((StatusCode::NOT_FOUND, Value::Null)),
            StatusCode::NOT_FOUND | StatusCode::CONFLICT => self.call(Method::GET, path, &[], None).await,
            _ => Err("ADAPTER_CREATE_FAILED"),
        }
    }

    async fn docker_start(&self, workload: &Workload, owner: &str, fence: &Fence<'_>) -> Result<()> {
        let architecture = node_architecture()?;
        let platform = workload.index.as_ref().map(|_| workload.platform_digest());
        let (reference, image) = self.docker_image(workload, Some(fence)).await?;
        let mode = if let Some(connected) = &workload.connected {
            let (status, network) = self.call(Method::GET, &format!("/networks/{}", connected.network), &[], None).await?;
            if !status.is_success() || network["Id"] != connected.network || network["Internal"] != true
                || network["Driver"] != "bridge" || network["Scope"] != "local"
            {
                return Err("ADAPTER_NETWORK_MISMATCH");
            }
            for egress in connected.further_networks() {
                let (status, network) = self.call(Method::GET, &format!("/networks/{egress}"), &[], None).await?;
                if !status.is_success() || network["Id"] != egress.as_str() || *egress == connected.network
                    || network["Driver"] != "bridge" || network["Scope"] != "local"
                    || connected.services_network.as_ref() == Some(egress) && network["Internal"] != true
                {
                    return Err("ADAPTER_NETWORK_MISMATCH");
                }
            }
            connected.network.as_str()
        } else {
            "none"
        };
        let path = format!("/containers/{}/json", workload.name);
        let (mut status, mut container) = self.call(Method::GET, &path, &[], None).await?;
        if status.is_success() && never_started(&container, owner) {
            // An earlier pass stopped waiting for the engine, which finished creating the container after the cleanup.
            // Its networks or mounts can be incomplete, so it is created again.
            fence.current().await?;
            (status, container) = self.discard_never_started(&path, container).await?;
        }
        if status == StatusCode::NOT_FOUND {
            fence.current().await?;
            let mut labels = json!({(OWNER):owner});
            if let Some(connected) = &workload.connected {
                // Cleanup finds the workload's controller-written credentials through this label.
                labels[enroll::IDENTITY_ANNOTATION] = json!(connected.identity);
            }
            let mut body = json!({
                "Image":reference,"User":"999:999","Labels":labels,
                "HostConfig":{
                    "ReadonlyRootfs":true,"CapDrop":["ALL"],"SecurityOpt":["no-new-privileges:true"],
                    "NanoCpus":u64::from(workload.cpu_millis)*1_000_000,
                    "Memory":u64::from(workload.memory_mib)*1_048_576,"PidsLimit":128,
                    // Not compared below: a container made before this limit is still the approved one.
                    "LogConfig":log_limits(),"NetworkMode":mode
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
            let selected = format!("linux/{architecture}");
            let mut query = vec![("name", workload.name.as_str())];
            if platform.is_some() {
                query.push(("platform", selected.as_str()));
            }
            let (status, _) = self.call(Method::POST, "/containers/create", &query, Some(&body)).await?;
            if !matches!(status, StatusCode::CREATED | StatusCode::CONFLICT) {
                return Err("ADAPTER_CREATE_FAILED");
            }
            // The further networks attach before the first start; observation verifies the exact set.
            for egress in workload.connected.iter().flat_map(|c| c.further_networks()) {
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
        let checks = [
            ("owner", container["Config"]["Labels"][OWNER] == owner),
            ("image reference", container["Config"]["Image"] == reference),
            ("image", container["Image"] == image["Id"]),
            ("platform manifest", platform.is_none_or(|approved| container["ImageManifestDescriptor"]["digest"] == approved)),
            ("user", container["Config"]["User"] == "999:999"),
            ("connection", docker_connection_matches(&container, workload)),
            ("privileged", container["HostConfig"]["Privileged"] == false),
            ("read-only root", container["HostConfig"]["ReadonlyRootfs"] == true),
            ("capabilities", container["HostConfig"]["CapDrop"] == json!(["ALL"])),
            ("security options", container["HostConfig"]["SecurityOpt"] == json!(["no-new-privileges:true"])),
            ("cpu", container["HostConfig"]["NanoCpus"] == u64::from(workload.cpu_millis)*1_000_000),
            ("memory", container["HostConfig"]["Memory"] == u64::from(workload.memory_mib)*1_048_576),
            ("pids", container["HostConfig"]["PidsLimit"] == 128),
            ("ports", container["HostConfig"]["PortBindings"].is_null()
                || container["HostConfig"]["PortBindings"] == json!({})),
        ];
        let mismatched: Vec<_> = checks.iter().filter(|(_, ok)| !ok).map(|(name, _)| *name).collect();
        if !mismatched.is_empty() {
            // Field names only: the observed values can include host paths and identifiers.
            eprintln!("workload container differs from the approved definition: {}", mismatched.join(", "));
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

    async fn kubernetes_start(&self, workload: &Workload, owner: &str, fence: &Fence<'_>,
        enrollment: Option<&enroll::Enrollment>) -> Result<()>
    {
        let mut manifest = workload.kubernetes();
        let mut paths = Self::kube_paths(&workload.namespace).to_vec();
        // Credentials are enrolled before the Deployment exists; afterwards its annotation records who wrote them.
        let mut enrolled = false;
        if let (Some(profile), Some(enrollment)) = (&workload.connected, enrollment) {
            let deployment = format!("{}/{}", paths[1], workload.name);
            let (status, live) = self.call(Method::GET, &deployment, &[], None).await?;
            enrolled = if status == StatusCode::NOT_FOUND {
                fence.current().await?;
                self.enroll_kubernetes(enrollment, profile, &workload.name, owner, fence.organization).await?
            } else if status.is_success() {
                live["metadata"]["annotations"][enroll::CREDENTIALS_ANNOTATION] == "controller"
            } else {
                return Err("ADAPTER_OBSERVATION_FAILED");
            };
        }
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
            let keys: Vec<_> = if enrolled { enroll::bundle_files().to_vec() } else { profile.credential_files().collect() }
                .into_iter().map(|key| json!({"key":key,"path":key})).collect();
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
            if enrolled {
                let marker = json!({(enroll::CREDENTIALS_ANNOTATION):"controller"});
                items[1]["metadata"]["annotations"] = marker.clone();
                items[2]["metadata"]["annotations"] = marker;
                items[2]["metadata"]["annotations"][enroll::IDENTITY_ANNOTATION] = json!(profile.identity);
                // The platform services this workload's bundle names, which the installer's policy grants otherwise.
                items.push(platform_egress(workload, &profile.network, profile.services));
                paths.push(paths[0].clone());
            }
        }
        let items = manifest["items"].as_array().ok_or("INVALID_WORKLOAD")?;
        for (path, item) in paths.iter().zip(items) {
            let mut item = item.clone();
            item["metadata"]["labels"][OWNER] = json!(owner);
            if let Target::Kubernetes { installation: Some(id), .. } = &self.target {
                item["metadata"]["labels"][INSTALLATION] = json!(id);
            }
            // Each object by its own name: the platform egress policy is not named after the workload.
            let name = item["metadata"]["name"].as_str().filter(|name| dns_label(name)).ok_or("INVALID_WORKLOAD")?;
            let resource = format!("{path}/{name}");
            let (mut status, mut live) = self.call(Method::GET, &resource, &[], None).await?;
            if status == StatusCode::NOT_FOUND {
                fence.current().await?;
                let (created, _) = self.call(Method::POST, path, &[], Some(&item)).await?;
                if !matches!(created, StatusCode::CREATED | StatusCode::CONFLICT) {
                    return Err("ADAPTER_CREATE_FAILED");
                }
                (status, live) = self.call(Method::GET, &resource, &[], None).await?;
            }
            if being_deleted(&live) {
                // An earlier pass removed it. It still looks complete until its Pods are gone.
                return Err("ADAPTER_WORKLOAD_DELETING");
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
                // Names the object and the first differing field, never a value.
                eprintln!("{} {name} differs from the requested object at {}", item["kind"].as_str().unwrap_or("object"),
                    first_difference(&live, &item, String::new()).unwrap_or_else(|| "its runtime shape".into()));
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

    /// Removes every object of the execution. Controller-written credentials go with their workload: the keys are
    /// withdrawn and the bundle deleted whenever the workload is, so none outlive it.
    async fn cleanup(&self, owner: &str, connected: bool, organization: &str, enrollment: Option<&enroll::Enrollment>)
        -> Result<bool>
    {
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
                    if let (Some(enrollment), Some(identity)) =
                        (enrollment, object["Labels"][enroll::IDENTITY_ANNOTATION].as_str())
                    {
                        enrollment.retire_compose(std::path::Path::new(&credential_root()), identity, organization).await?;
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
                        let annotations = &service["metadata"]["annotations"];
                        if annotations[enroll::CREDENTIALS_ANNOTATION] == "controller" {
                            let identity = annotations[enroll::IDENTITY_ANNOTATION].as_str()
                                .filter(|identity| workload_identity(identity)).ok_or("ADAPTER_RESPONSE_INVALID")?;
                            let enrollment = enrollment.ok_or("ENROLLMENT_CONFIGURATION")?;
                            self.retire_kubernetes(enrollment, &secret_name(identity), identity, organization).await?;
                        }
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

/// Egress from one controller-enrolled workload to DNS and the platform services its bundle names: PostgreSQL,
/// Authorization and Audit in the platform namespace, and the Gateway's private listener for a workload with `services`.
/// The admission policy accepts exactly this shape.
fn platform_egress(workload: &Workload, platform: &str, services: bool) -> Value {
    let service = |name: &str| json!({"namespaceSelector":{"matchLabels":{"kubernetes.io/metadata.name":platform}},
        "podSelector":{"matchLabels":{"app.kubernetes.io/name":name}}});
    let mut policy = json!({"apiVersion":"networking.k8s.io/v1","kind":"NetworkPolicy",
        "metadata":{"namespace":workload.namespace,"name":workload.name.replacen("fp-", "fp-platform-", 1)},
        "spec":{"podSelector":{"matchLabels":{(SERVICE_OWNER):workload.name}},"policyTypes":["Egress"],"egress":[
            {"to":[{"namespaceSelector":{"matchLabels":{"kubernetes.io/metadata.name":"kube-system"}},
                    "podSelector":{"matchLabels":{"k8s-app":"kube-dns"}}}],
             "ports":[{"protocol":"UDP","port":53},{"protocol":"TCP","port":53}]},
            {"to":[service("postgres")],"ports":[{"protocol":"TCP","port":5432}]},
            {"to":[service("authorization"),service("audit")],"ports":[{"protocol":"TCP","port":8443}]}
        ]}});
    if services && let Some(rules) = policy["spec"]["egress"].as_array_mut() {
        rules.push(json!({"to":[service("app")],"ports":[{"protocol":"TCP","port":8445}]}));
    }
    policy
}

/// Whether the API server is only waiting for a Kubernetes object's dependents before it removes the object.
fn being_deleted(object: &Value) -> bool {
    !object["metadata"]["deletionTimestamp"].is_null()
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

/// Whether a pass that ended with `error` leaves what it finds in place, and the next pass goes on from there.
///
/// A Registry that does not answer has denied nothing. It denies a withdrawn or replaced fence as soon as it answers again,
/// and that pass removes the workload. On Compose two more errors only follow the Registry's confirmation in the same
/// pass: the Docker Engine did not answer in time, or the settings lack a database URL that can be restored or cannot be
/// parsed. Cleanup would delete those settings with everything an operator added.
fn keeps_workload(target: &Target, error: &str) -> bool {
    error == "HANDOFF_UNAVAILABLE"
        || matches!(target, Target::Compose) && matches!(error, "ADAPTER_UNAVAILABLE" | crate::provision::DATABASE_FAILED)
}

/// Whether `container` belongs to this execution and was created but never started.
fn never_started(container: &Value, owner: &str) -> bool {
    container["Config"]["Labels"][OWNER] == owner && container["State"]["Status"] == "created"
}

fn docker_connection_matches(container: &Value, workload: &Workload) -> bool {
    let Some(mounts) = container["Mounts"].as_array() else { return false };
    let Some(connected) = &workload.connected else {
        return container["HostConfig"]["NetworkMode"] == "none" && mounts.is_empty();
    };
    let Some(networks) = container["NetworkSettings"]["Networks"].as_object() else { return false };
    let expected = connected.mounts();
    let further = connected.further_networks();
    mounts.len() == expected.len() && expected.iter().all(|(source, target)| {
        mounts.iter().any(|mount| mount["Type"] == "bind" && mount["Source"].as_str() == source.as_deref()
            && mount["Destination"] == target.as_str() && mount["RW"] == false)
    }) && container["HostConfig"]["NetworkMode"] == connected.network
        && networks.len() == 1 + further.len() && networks.values().all(|network| {
            network["NetworkID"] == connected.network
                || further.iter().any(|id| network["NetworkID"] == id.as_str())
                || (container["State"]["Running"] == false && network["NetworkID"] == "")
        })
}

pub(crate) fn docker_id(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

/// The JSON pointer of the first requested field `observed` does not contain, as `contains` judges it.
fn first_difference(observed: &Value, requested: &Value, at: String) -> Option<String> {
    match requested {
        Value::Object(fields) => fields.iter()
            .find_map(|(key, value)| first_difference(&observed[key], value, format!("{at}/{key}"))),
        Value::Array(items) => match observed.as_array() {
            Some(values) if values.len() == items.len() => values.iter().zip(items).enumerate()
                .find_map(|(index, (a, b))| first_difference(a, b, format!("{at}/{index}"))),
            _ => Some(at),
        },
        _ => (observed != requested).then_some(at),
    }
}

fn contains(observed: &Value, requested: &Value) -> bool {
    match requested {
        Value::Object(fields) => fields.iter().all(|(key, value)| contains(&observed[key], value)),
        Value::Array(items) => observed.as_array().is_some_and(|values|
            items.len() == values.len() && values.iter().zip(items).all(|(a, b)| contains(a, b))),
        _ => observed == requested,
    }
}

pub(crate) struct Fence<'a> {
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
        // Read each pass too, so the workload CA and admission settings can rotate without restart.
        let enrollment = if connected { enroll::Enrollment::from_env()? } else { None };
        let result = execute(&adapter, &fence, &owner, connected, enrollment.as_ref()).await;
        let result = match result {
            Err(error) if keeps_workload(&adapter.target, error) => Err(error),
            Err(error) => {
                // Before the workload goes, so that the Registry does not activate an installation that has none.
                let standing = if error == "HANDOFF_DENIED" { Err(error) } else { withdraw(&fence).await };
                match adapter.cleanup(&owner, connected, organization, enrollment.as_ref()).await {
                    Ok(true) if standing == Err("HANDOFF_DENIED") => {
                        let retired = match (&enrollment, &adapter.target) {
                            (Some(enrollment), Target::Compose) => enrollment
                                .retire_left(std::path::Path::new(&credential_root()), &owner, organization).await,
                            _ => Ok(()),
                        };
                        if let Err(cleanup) = retired {
                            eprintln!("{cleanup} during cleanup after {error}");
                        } else if let Err(report) = handoff::observe(organization, request, nonce, target, "cleaned").await {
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

/// How long a removal waits for a silent Registry. Longer than a signed report stays valid (five seconds), so none that
/// was sent before is recorded after the removal.
const SILENCE: Duration = Duration::from_secs(10);

/// Withdraws the running report before a removal. A Registry that stays silent cannot confirm the fence either, so the
/// removal then goes on without it.
async fn withdraw(fence: &Fence<'_>) -> Result<()> {
    let started = std::time::Instant::now();
    loop {
        match handoff::withdraw(fence.organization, fence.request, fence.nonce, fence.target).await {
            Err("HANDOFF_UNAVAILABLE") if started.elapsed() < SILENCE => tokio::time::sleep(Duration::from_secs(1)).await,
            answer => return answer,
        }
    }
}

/// Whether an active installation lacks one of its workloads: it is gone, being removed or, on Compose, stopped.
pub(crate) async fn missing(target: &str, organization: &str, request: &str, nonce: &str, services: &[String]) -> Result<bool> {
    let adapter = Adapter::new(target)?;
    for service in services {
        if !adapter.present(&workload_name(organization, request, nonce, service)).await? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Starts what an active installation lacks. Unlike `reconcile` a failure removes nothing: the installation is in use, and
/// what is there may work. Only a denied fence ends as in every other pass, with the removal of what belongs to it.
pub(crate) async fn restart(target: &str, organization: &str, request: &str, nonce: &str) -> Result<()> {
    if ![organization, request, nonce].into_iter().all(identifier) {
        return Err("INVALID_REQUEST");
    }
    let fence = Fence { organization, request, nonce, target };
    let owner = fingerprint(&[organization, request, nonce]);
    let adapter = Adapter::new(target)?;
    let enrollment = enroll::Enrollment::from_env()?;
    match execute(&adapter, &fence, &owner, true, enrollment.as_ref()).await {
        Err("HANDOFF_DENIED") => reconcile(target, organization, request, nonce, false, true).await,
        result => result,
    }
}

async fn execute(adapter: &Adapter, fence: &Fence<'_>, owner: &str, connected: bool,
    enrollment: Option<&enroll::Enrollment>) -> Result<()>
{
    let snapshot = fence.current().await?;
    if snapshot["architecture"] != node_architecture()? {
        return Err("INVALID_ARCHITECTURE");
    }
    let snapshot: Snapshot = serde_json::from_value(snapshot).map_err(|_| "HANDOFF_RESPONSE_INVALID")?;
    if snapshot.workloads.keys().ne(snapshot.plans.keys())
        || !snapshot.indexes.keys().all(|service| snapshot.workloads.contains_key(service))
        || !snapshot.audit.keys().chain(snapshot.services.keys()).all(|service| snapshot.workloads.contains_key(service))
    {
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
        let name = workload_name(fence.organization, fence.request, fence.nonce, &service);
        let audit = snapshot.audit.get(&service).copied().unwrap_or(false);
        let services = snapshot.services.get(&service).copied().unwrap_or(false);
        let workload = Workload {
            namespace: namespace.into(),
            name: name.clone(),
            index: snapshot.indexes.get(&service).cloned(),
            image,
            cpu_millis: limits.cpu_millis,
            memory_mib: limits.memory_mib,
            connected: {
                let none = Vec::new();
                let secrets = snapshot.secrets.get(&service).unwrap_or(&none);
                let egress = snapshot.egress.get(&service).unwrap_or(&none);
                let inputs = application::Inputs::resolve(&adapter.target, fence.organization, &snapshot.plugin, secrets, egress,
                    snapshot.inputs.as_ref())?;
                if connected {
                    let identity = snapshot.identities.get(&service).ok_or("HANDOFF_RESPONSE_INVALID")?;
                    let port = *snapshot.ports.get(&service).ok_or("HANDOFF_RESPONSE_INVALID")?;
                    if let (Some(enrollment), Target::Compose) = (enrollment, &adapter.target) {
                        if !workload_identity(identity) {
                            return Err("INVALID_WORKLOAD_IDENTITY");
                        }
                        let root = credential_root();
                        let root = std::path::Path::new(&root);
                        if snapshot.provisioning.get(&service).is_some_and(|plan| plan["database"] == true) {
                            crate::provision::restore_database_url(root, identity, &snapshot.plugin)?;
                        }
                        // A bundle that exists, whoever wrote it, is used as it is.
                        enrollment.compose(root, owner, identity, &name,
                            fence.organization, &snapshot.plugin, audit, services).await?;
                    }
                    let mut profile = ConnectedWorkload::new(&adapter.target, identity, port, inputs, audit, services,
                        &snapshot.plugin)?;
                    // On Kubernetes the workload's database URL reaches it only through enrollment, which writes
                    // the complete application.json without reading the Secret.
                    if matches!(adapter.target, Target::Kubernetes { .. })
                        && snapshot.provisioning.get(&service).is_some_and(|plan| plan["database"] == true)
                    {
                        profile.database_url = Some(crate::provision::kubernetes_database_url(&snapshot.plugin)?);
                    }
                    Some(profile)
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
            Target::Kubernetes { .. } => adapter.kubernetes_start(&workload, owner, fence, enrollment).await?,
        }
        running &= adapter.runtime_running(&workload, owner).await?;
    }
    let state = if running { "running" } else { "submitted" };
    handoff::observe(fence.organization, fence.request, fence.nonce, fence.target, state).await?;
    println!("{}", json!({"state":state,"execution":owner}));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{Adapter, OWNER, ConnectedWorkload, Target, Workload, client, docker_connection_matches, platform_egress, engine_image_approved, keeps_workload, installation_id, never_started};
    use reqwest::{Method, StatusCode, Url};
    use serde_json::{Value, json};
    use std::{io::{Read, Write}, net::TcpListener, thread, time::Duration};

    const INDEX: &str = "sha256:2d1c3a92d1f9b66221343557138347611dc9ab51e9c94c0f2f7fb42e0f9aad91";
    const AMD64: &str = "sha256:81db34b9582d1915398680a246fbe6c9f9c6dcb6ddc362cefe43f9f1ccafb5e2";
    const ARM64: &str = "sha256:0358cdf23d2e91b6e83347ca07b8e181633b10b17fc8ba04f9f2d6b355b82bb8";
    const ATTESTATION: &str = "sha256:696b9235754daf555955dbe60689b07a492794bfe1856a865800c0853962df00";

    fn manifest(kind: &str, digest: &str, architecture: &str, available: bool) -> Value {
        json!({"Kind":kind,"Available":available,
            "Descriptor":{"digest":digest,"platform":{"os":"linux","architecture":architecture}}})
    }

    // Shape of Engine API 1.48 `GET /images/{index reference}/json?manifests=true` with the containerd image store.
    fn indexed(manifests: Vec<Value>) -> Value {
        json!({"RepoDigests":[format!("probe@{INDEX}")],"Config":{"Volumes":null},"Manifests":manifests})
    }

    fn reference() -> String { format!("docker.io/probe@{INDEX}") }

    /// An engine that gives `answers` one after another, each after `delay`, and then returns the requests it received.
    fn engine(answers: Vec<(u16, Value)>, delay: Duration) -> (Adapter, thread::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let engine = thread::spawn(move || answers.into_iter().map(|(status, body)| {
            let (mut stream, _) = listener.accept().unwrap();
            let (mut request, mut buffer) = (Vec::new(), [0; 1024]);
            while !request.windows(4).any(|end| end == b"\r\n\r\n") {
                let read = stream.read(&mut buffer).unwrap();
                assert!(read > 0);
                request.extend_from_slice(&buffer[..read]);
            }
            thread::sleep(delay);
            let body = if status == 204 { String::new() } else { body.to_string() };
            // A caller that stopped waiting has closed the connection.
            let _ = write!(stream, "HTTP/1.1 {status} Fixture\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
            String::from_utf8(request).unwrap().lines().next().unwrap().to_owned()
        }).collect::<Vec<_>>());
        (Adapter { target: Target::Compose, origin, client: client().build().unwrap() }, engine)
    }

    fn block_on<T>(work: impl Future<Output = T>) -> T {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(work)
    }

    /// Discards a container that was inspected as created. Returns the result and the requests that the engine received.
    fn discard(answers: Vec<(u16, Value)>) -> (super::Result<(StatusCode, Value)>, Vec<String>) {
        let (adapter, engine) = engine(answers, Duration::ZERO);
        let result = block_on(adapter.discard_never_started("/containers/fp-a/json", json!({"Id":"c".repeat(64)})));
        (result, engine.join().unwrap())
    }

    #[test]
    fn only_a_workload_that_takes_part_in_calls_reaches_the_gateways_private_listener() {
        let workload = Workload { namespace: "fp-workloads".into(), name: format!("fp-{}", "a".repeat(32)), index: None,
            image: String::new(), cpu_millis: 100, memory_mib: 64, connected: None };
        let rules = |services| platform_egress(&workload, "fuzzypeanut-system", services)["spec"]["egress"].as_array().unwrap().clone();
        let (plain, calling) = (rules(false), rules(true));
        assert_eq!(plain.len(), 3);
        assert!(!json!(plain).to_string().contains("8445"));
        assert_eq!(calling[..3], plain[..]);
        assert_eq!(calling[3..], [json!({"to":[{"namespaceSelector":{"matchLabels":{"kubernetes.io/metadata.name":"fuzzypeanut-system"}},
            "podSelector":{"matchLabels":{"app.kubernetes.io/name":"app"}}}],"ports":[{"protocol":"TCP","port":8445}]})]);
    }

    #[test]
    fn a_container_is_on_the_services_network_only_if_its_workload_takes_part_in_calls() {
        let [connected, services] = ["a", "b"].map(|digit| digit.repeat(64));
        let workload = |part: bool| Workload { namespace: "default".into(), name: format!("fp-{}", "a".repeat(32)), index: None,
            image: String::new(), cpu_millis: 100, memory_mib: 64, connected: Some(ConnectedWorkload {
                identity: format!("fp.workload.{}", "c".repeat(64)), port: 8443, network: connected.clone(), credential_dir: Some("/credentials".into()),
                application_config: true, inputs: None, audit: false, services: part, services_network: part.then(|| services.clone()),
                plugin: "org.example.desk".into(), database_url: None }) };
        let container = |networks: &[&String]| {
            let mounts: Vec<_> = ["tls.crt", "tls.key", "gateway-ca.crt", "readiness.pk8", "application.json"].iter().map(|name|
                json!({"Type":"bind","Source":format!("/credentials/{name}"),"Destination":format!("/run/fp/workload/{name}"),"RW":false})).collect();
            let networks: serde_json::Map<_, _> = networks.iter().enumerate().map(|(index, id)| (index.to_string(), json!({"NetworkID":id}))).collect();
            json!({"HostConfig":{"NetworkMode":connected},"Mounts":mounts,"State":{"Running":true},"NetworkSettings":{"Networks":networks}})
        };
        let (one, both) = (container(&[&connected]), container(&[&connected, &services]));
        assert!(docker_connection_matches(&one, &workload(false)) && docker_connection_matches(&both, &workload(true)));
        assert!(!docker_connection_matches(&both, &workload(false)) && !docker_connection_matches(&one, &workload(true)));
    }

    #[test]
    fn a_slow_engine_may_finish_a_change_but_not_a_look() {
        let slow = Duration::from_secs(5);
        for (method, path) in [(Method::POST, "/containers/fp-a/start"), (Method::DELETE, "/containers/fp-a")] {
            let (adapter, engine) = engine(vec![(204, Value::Null)], slow);
            assert_eq!(block_on(adapter.call(method, path, &[], None)), Ok((StatusCode::NO_CONTENT, Value::Null)), "{path}");
            engine.join().unwrap();
        }
        let (adapter, engine) = engine(vec![(200, json!({}))], slow);
        assert_eq!(block_on(adapter.call(Method::GET, "/containers/fp-a/json", &[], None)), Err("ADAPTER_UNAVAILABLE"));
        engine.join().unwrap();
    }

    #[test]
    fn a_container_that_another_controller_started_is_never_removed() {
        let delete = format!("DELETE /containers/{} HTTP/1.1", "c".repeat(64));
        let inspect = "GET /containers/fp-a/json HTTP/1.1".to_owned();
        // Removed by its ID and without force.
        let (result, requests) = discard(vec![(204, Value::Null)]);
        assert_eq!(result, Ok((StatusCode::NOT_FOUND, Value::Null)));
        assert_eq!(requests, [delete.clone()]);
        // The engine refuses to remove a running container: the pass goes on with it as it is now.
        let running = json!({"Id":"c".repeat(64),"State":{"Status":"running","Running":true}});
        let (result, requests) = discard(vec![(409, json!({"message":"container is running"})), (200, running.clone())]);
        assert_eq!(result, Ok((StatusCode::OK, running)));
        assert_eq!(requests, [delete.clone(), inspect.clone()]);
        // Another controller already replaced it.
        let other = json!({"Id":"d".repeat(64),"State":{"Status":"running","Running":true}});
        let (result, requests) = discard(vec![(404, json!({"message":"no such container"})), (200, other.clone())]);
        assert_eq!(result, Ok((StatusCode::OK, other)));
        assert_eq!(requests, [delete.clone(), inspect]);
        let (result, requests) = discard(vec![(500, json!({"message":"driver"}))]);
        assert_eq!(result, Err("ADAPTER_CREATE_FAILED"));
        assert_eq!(requests, [delete]);
    }

    #[test]
    fn silence_does_not_cost_a_running_application_its_workload_and_a_denial_does() {
        let kubernetes = Target::Kubernetes { namespace: "a".into(), token: "b".into(), installation: None };
        for error in ["HANDOFF_UNAVAILABLE", "ADAPTER_UNAVAILABLE", crate::provision::DATABASE_FAILED] {
            assert!(keeps_workload(&Target::Compose, error), "{error}");
            assert_eq!(keeps_workload(&kubernetes, error), error == "HANDOFF_UNAVAILABLE", "{error}");
        }
        for error in ["HANDOFF_DENIED", "HANDOFF_RESPONSE_INVALID", "INVALID_ARCHITECTURE", "ADAPTER_WORKLOAD_MISMATCH",
            "ADAPTER_WORKLOAD_DELETING", "ADAPTER_CREATE_FAILED"]
        {
            assert!(!keeps_workload(&Target::Compose, error) && !keeps_workload(&kubernetes, error), "{error}");
        }
    }

    #[test]
    fn only_this_executions_container_that_never_started_is_created_again() {
        let container = |owner: &str, status: &str| json!({"Config":{"Labels":{(OWNER):owner}},"State":{"Status":status}});
        assert!(never_started(&container("ours", "created"), "ours"));
        for status in ["running", "exited", "restarting", "paused", "dead"] {
            assert!(!never_started(&container("ours", status), "ours"), "{status}");
        }
        assert!(!never_started(&container("another", "created"), "ours"));
        assert!(!never_started(&json!({"State":{"Status":"created"}}), "ours"));
    }

    #[test]
    fn an_object_that_is_being_deleted_is_not_taken_for_the_workload() {
        assert!(!super::being_deleted(&json!({"metadata":{"name":"fp-a"}})));
        assert!(super::being_deleted(&json!({"metadata":{"name":"fp-a","deletionTimestamp":"2026-01-01T00:00:00Z",
            "finalizers":["foregroundDeletion"]},"status":{"readyReplicas":1}})));
    }

    #[test]
    fn installation_identifiers_are_short_lowercase_label_values() {
        assert!(installation_id("0a1b2c3d4e5f6789"));
        for invalid in ["", "UPPER", "with-dash", "a/b", &"a".repeat(64)] {
            assert!(!installation_id(invalid), "{invalid}");
        }
    }

    #[test]
    fn single_manifest_image_is_approved_by_its_repository_digest() {
        let image = json!({"RepoDigests":[format!("probe@{AMD64}")],"Config":{"Volumes":{}}});
        assert!(engine_image_approved(&image, &format!("docker.io/probe@{AMD64}"), None, "amd64"));
        assert!(!engine_image_approved(&image, &format!("docker.io/other@{AMD64}"), None, "amd64"));
    }

    #[test]
    fn index_image_is_approved_when_its_platform_child_is_the_approved_manifest() {
        let image = indexed(vec![manifest("image", AMD64, "amd64", true), manifest("attestation", ATTESTATION, "unknown", true)]);
        assert!(engine_image_approved(&image, &reference(), Some(AMD64), "amd64"));
    }

    #[test]
    fn index_image_is_refused_when_the_child_differs_or_is_absent() {
        let image = indexed(vec![manifest("image", AMD64, "amd64", true)]);
        assert!(!engine_image_approved(&image, &reference(), Some(ARM64), "amd64"));
        // The approved manifest exists in the index, but not for this node's platform.
        assert!(!engine_image_approved(&image, &reference(), Some(AMD64), "arm64"));
        // Engines older than API 1.48 omit the child list.
        let mut legacy = image.clone();
        legacy.as_object_mut().unwrap().remove("Manifests");
        assert!(!engine_image_approved(&legacy, &reference(), Some(AMD64), "amd64"));
    }

    #[test]
    fn index_image_is_refused_when_the_child_is_not_local_or_ambiguous() {
        let missing = indexed(vec![manifest("image", AMD64, "amd64", false)]);
        assert!(!engine_image_approved(&missing, &reference(), Some(AMD64), "amd64"));
        let ambiguous = indexed(vec![manifest("image", AMD64, "amd64", true), manifest("image", ARM64, "amd64", true)]);
        assert!(!engine_image_approved(&ambiguous, &reference(), Some(AMD64), "amd64"));
    }

    #[test]
    fn index_image_is_refused_when_the_index_is_not_listed_or_declares_volumes() {
        let image = indexed(vec![manifest("image", AMD64, "amd64", true)]);
        assert!(!engine_image_approved(&image, &format!("docker.io/probe@{ARM64}"), Some(AMD64), "amd64"));
        let mut volumes = image.clone();
        volumes["Config"]["Volumes"] = json!({"/data":{}});
        assert!(!engine_image_approved(&volumes, &reference(), Some(AMD64), "amd64"));
    }
}
