mod executor;
mod handoff;
mod migration;
mod native_install;
mod provision;
mod readiness;
mod repair;
mod sealed_input;

use serde::Deserialize;
use serde_json::{Value, json};
use std::{env, io::{Read, stdin}, process::ExitCode};

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Workload {
    namespace: String,
    name: String,
    image: String,
    cpu_millis: u32,
    #[serde(rename = "memoryMiB")]
    memory_mib: u32,
    #[serde(skip)]
    connected: Option<executor::ConnectedWorkload>,
    /// The signed OCI index digest when `image` names the platform manifest approved from that index.
    #[serde(skip)]
    index: Option<String>,
}

fn dns_label(label: &str) -> bool {
    let bytes = label.as_bytes();
    (1..=63).contains(&bytes.len())
        && bytes.first().is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && bytes.last().is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && bytes.iter().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

fn sha256_digest(value: &str) -> bool {
    value.strip_prefix("sha256:").is_some_and(|hex| {
        hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

fn pinned_image(image: &str) -> bool {
    let Some((repository, digest)) = image.split_once("@sha256:") else { return false };
    let Some((host, path)) = repository.split_once('/') else { return false };
    // Explicit DNS registry, with no alternate transport, port override or tag.
    host.contains('.') && host.split('.').all(dns_label)
        && path.split('/').all(|part| {
            !part.is_empty() && !matches!(part, "." | "..")
                && part.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._-".contains(&b))
        })
        && digest.len() == 64
        && digest.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

impl Workload {
    fn valid(&self) -> bool {
        dns_label(&self.namespace) && dns_label(&self.name) && pinned_image(&self.image)
            && (1..=64000).contains(&self.cpu_millis) && (16..=262144).contains(&self.memory_mib)
            && self.index.as_deref().is_none_or(|index| {
                sha256_digest(index) && !self.image.ends_with(&format!("@{index}"))
            })
    }

    /// The approved platform manifest digest, `sha256:<hex>`.
    fn platform_digest(&self) -> &str {
        self.image.rsplit_once('@').map_or("", |(_, digest)| digest)
    }

    /// The reference an image store addresses: the signed index when there is one, otherwise the image itself.
    fn engine_image(&self) -> String {
        match (&self.index, self.image.rsplit_once('@')) {
            (Some(index), Some((repository, _))) => format!("{repository}@{index}"),
            _ => self.image.clone(),
        }
    }

    fn compose(&self) -> Value {
        json!({
            "name": self.namespace,
            "services": { (self.name.clone()): {
                "image": self.image,
                "user":"999:999",
                "read_only":true,
                "cap_drop":["ALL"],
                "security_opt":["no-new-privileges:true"],
                "cpus":format!("{}.{:03}",self.cpu_millis / 1000,self.cpu_millis % 1000),
                "mem_limit":format!("{}m",self.memory_mib),
                "pids_limit":128,
                "network_mode":"none"
            }}
        })
    }

    fn kubernetes(&self) -> Value {
        let labels = json!({"fuzzypeanut.io/workload": self.name});
        let limits = json!({"cpu":format!("{}m",self.cpu_millis),"memory":format!("{}Mi",self.memory_mib)});
        json!({"apiVersion":"v1","kind":"List","items":[
            {"apiVersion":"networking.k8s.io/v1","kind":"NetworkPolicy",
             "metadata":{"namespace":self.namespace,"name":self.name},
             "spec":{"podSelector":{"matchLabels":labels},"policyTypes":["Ingress","Egress"],
                     "ingress":[],"egress":[]}},
            {"apiVersion":"apps/v1","kind":"Deployment",
             "metadata":{"namespace":self.namespace,"name":self.name},
             "spec":{"replicas":1,"selector":{"matchLabels":labels},
                     "template":{"metadata":{"labels":labels},"spec":{
                        "automountServiceAccountToken":false,
                        "securityContext":{"runAsNonRoot":true,"runAsUser":999,"runAsGroup":999,
                                           "seccompProfile":{"type":"RuntimeDefault"}},
                        // Fully qualified service names (name.namespace.svc.cluster.local, four dots) are tried
                        // before the node's search domains. With the default ndots 5 they are tried after, an
                        // offline upstream fails those candidates, and musl stops at that failure (R-10).
                        "dnsConfig":{"options":[{"name":"ndots","value":"4"}]},
                        "containers":[{"name":"workload","image":self.image,
                            "resources":{"limits":limits,"requests":limits},
                            "securityContext":{"allowPrivilegeEscalation":false,
                                               "readOnlyRootFilesystem":true,"capabilities":{"drop":["ALL"]}}}]
                     }}}}
        ]})
    }
}

async fn run() -> Result<(), &'static str> {
    let args: Vec<_> = env::args().skip(1).collect();
    if let [command,target,organization] = args.as_slice()
        && matches!(command.as_str(),"watch-native-installs" | "watch-native-activation") {
        return native_install::watch(target,organization,command=="watch-native-activation").await;
    }
    if let [command, target, organization, request, fence] = args.as_slice()
        && command == "provision"
    {
        return native_install::provision_fence(target, organization, request, fence).await;
    }
    if let [command] = args.as_slice()
        && command == "hold-repairs"
    {
        return repair::hold();
    }
    if let [command, target] = args.as_slice()
        && command == "provision-snapshot"
    {
        // Operator qualification: provision from an adapter-scoped handoff snapshot read from standard input,
        // reporting each step on standard output instead of to the Registry.
        let mut bytes = Vec::new();
        stdin().take(256 * 1024 + 1).read_to_end(&mut bytes).map_err(|_| "INVALID_REQUEST")?;
        let input: Value = serde_json::from_slice(&bytes).map_err(|_| "INVALID_REQUEST")?;
        let mut plan = provision::Plan::from_snapshot(&input["snapshot"])?;
        plan.fence = input["fence"].as_str().filter(|fence| executor::identifier(fence)).ok_or("INVALID_REQUEST")?.to_owned();
        let adapter = executor::Adapter::new(target)?;
        // Sealed administrator inputs, if any, in the shape the Registry hands them to the controller.
        let sealed = input.get("sealed").cloned();
        return provision::run(&adapter, &plan, &provision::Report::Output { sealed }).await;
    }
    if let [command, plugin, database] = args.as_slice()
        && command == "drop-provisioned"
    {
        return provision::drop_database(plugin, database).await;
    }
    if let [command, organization, plugin] = args.as_slice()
        && command == "application-scope"
    {
        let valid = |value: &str| !value.is_empty() && value.len() <= 128
            && value.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.:".contains(&b));
        if !valid(organization) || !valid(plugin) {
            return Err("INVALID_REQUEST");
        }
        println!("{}", executor::application_scope(organization, plugin));
        return Ok(());
    }
    if let [command, organization, request, fence] = args.as_slice()
        && command == "inspect-handoff"
    {
        println!("{}", handoff::inspect(organization, request, fence, None).await?);
        return Ok(());
    }
    if let [command, target, organization, request, fence] = args.as_slice()
        && command == "inspect-handoff"
        && matches!(target.as_str(), "compose" | "kubernetes")
    {
        println!("{}", handoff::inspect(organization, request, fence, Some(target)).await?);
        return Ok(());
    }
    if let [command, target, organization, request, fence] = args.as_slice()
        && matches!(command.as_str(), "reconcile-isolated" | "watch-isolated" | "reconcile-connected" | "watch-connected")
    {
        return executor::reconcile(target, organization, request, fence, command.starts_with("watch-"), command.ends_with("-connected")).await;
    }
    if let [command, target, organization, request, fence] = args.as_slice()
        && command == "activate-connected"
    {
        return readiness::activate_connected(target, organization, request, fence).await;
    }
    if let [command, target, organization, request, fence, service, challenge] = args.as_slice()
        && command == "verify-workload-readiness"
    {
        let mut bytes = Vec::new();
        stdin().take(8194).read_to_end(&mut bytes).map_err(|_| "INVALID_READINESS_PROOF")?;
        let proof = std::str::from_utf8(&bytes).map_err(|_| "INVALID_READINESS_PROOF")?.trim();
        let request = readiness::Check { target, organization, request, fence, service, challenge, proof };
        return readiness::verify(request).await;
    }
    if let [command, target, organization, request, fence] = args.as_slice()
        && command == "activate-workloads"
    {
        const MAX_PROOF_SET: usize = 140 * 1024;
        let mut bytes = Vec::new();
        stdin().take((MAX_PROOF_SET + 1) as u64).read_to_end(&mut bytes)
            .map_err(|_| "INVALID_READINESS_PROOF")?;
        if bytes.len() > MAX_PROOF_SET {
            return Err("INVALID_READINESS_PROOF");
        }
        let proofs = serde_json::from_slice(&bytes).map_err(|_| "INVALID_READINESS_PROOF")?;
        return readiness::activate(target, organization, request, fence, proofs).await;
    }
    let [command, target] = args.as_slice() else { return Err("INVALID_COMMAND") };
    if command != "render-isolated" {
        return Err("INVALID_COMMAND");
    }
    let mut bytes = Vec::new();
    stdin().take(4097).read_to_end(&mut bytes).map_err(|_| "INVALID_WORKLOAD")?;
    if bytes.len() > 4096 { return Err("INVALID_WORKLOAD"); }
    let workload: Workload = serde_json::from_slice(&bytes).map_err(|_| "INVALID_WORKLOAD")?;
    if !workload.valid() { return Err("INVALID_WORKLOAD"); }
    let rendered = match target.as_str() {
        "compose" => workload.compose(),
        "kubernetes" => workload.kubernetes(),
        _ => return Err("INVALID_TARGET"),
    };
    println!("{rendered}");
    Ok(())
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    match run().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}
