use crate::handoff;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub struct Check<'a> {
    pub target: &'a str,
    pub organization: &'a str,
    pub request: &'a str,
    pub fence: &'a str,
    pub service: &'a str,
    pub challenge: &'a str,
    pub proof: &'a str,
}

impl Check<'_> {
    async fn current(&self) -> Result<Value, &'static str> {
        handoff::inspect(self.organization, self.request, self.fence, Some(self.target)).await
    }

    async fn verify_identity(&self, workload: &str) -> Result<u64, &'static str> {
        let mut endpoint = handoff::origin("FP_IDENTITY_ORIGIN")?;
        endpoint.set_path("/internal/v1/identity/workloads/readiness-proof");
        let client = handoff::tls_client("FP_IDENTITY_CA_FILE")?;
        let mut response = client.post(endpoint)
            .bearer_auth(self.proof)
            .json(&json!({"workload":workload,"challenge":self.challenge}))
            .send().await.map_err(|_| "READINESS_UNAVAILABLE")?;
        match response.status().as_u16() {
            200 => {}
            400 | 401 | 403 | 409 => return Err("READINESS_DENIED"),
            _ => return Err("READINESS_UNAVAILABLE"),
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| "READINESS_UNAVAILABLE")? {
            if bytes.len() + chunk.len() > 4096 {
                return Err("INVALID_READINESS_RESPONSE");
            }
            bytes.extend_from_slice(&chunk);
        }
        let response: Value = serde_json::from_slice(&bytes).map_err(|_| "INVALID_READINESS_RESPONSE")?;
        if response["workload"] != workload || response["challenge"] != self.challenge
            || !response["expiresAt"].is_string()
        {
            return Err("INVALID_READINESS_RESPONSE");
        }
        response["expiresAtUnix"].as_u64().ok_or("INVALID_READINESS_RESPONSE")
    }

    async fn verify(&self) -> Result<(), &'static str> {
        let snapshot = self.current().await?;
        let workload = snapshot["workloadIdentities"][self.service].as_str().ok_or("UNKNOWN_WORKLOAD")?;
        let expires = self.verify_identity(workload).await?;
        if self.current().await?["workloadIdentities"][self.service] != workload {
            return Err("READINESS_DENIED");
        }
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|_| "READINESS_UNAVAILABLE")?.as_secs();
        if expires <= now {
            return Err("READINESS_DENIED");
        }
        println!("{}", json!({"workload":workload,"challenge":self.challenge}));
        Ok(())
    }
}

fn validate(check: &Check<'_>) -> Result<(), &'static str> {
    if !matches!(check.target, "compose" | "kubernetes") || check.service.len() > 128
        || check.challenge.len() != 36 || check.proof.is_empty() || check.proof.len() > 8192
        || !check.proof.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
    {
        return Err("INVALID_READINESS_PROOF");
    }
    Ok(())
}

pub async fn verify(check: Check<'_>) -> Result<(), &'static str> {
    validate(&check)?;
    tokio::time::timeout(Duration::from_secs(4), check.verify()).await
        .map_err(|_| "READINESS_UNAVAILABLE")?
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkloadProof {
    service: String,
    challenge: String,
    proof: String,
}

pub async fn activate(target: &str, organization: &str, request: &str, fence: &str,
    proofs: Vec<WorkloadProof>) -> Result<(), &'static str>
{
    if !matches!(target, "compose" | "kubernetes") || !(1..=16).contains(&proofs.len()) {
        return Err("INVALID_READINESS_PROOF");
    }
    let mut by_service = BTreeMap::new();
    for proof in &proofs {
        if by_service.insert(proof.service.as_str(), proof).is_some() {
            return Err("INVALID_READINESS_PROOF");
        }
    }
    tokio::time::timeout(Duration::from_secs(4), async {
        let snapshot = handoff::inspect(organization, request, fence, Some(target)).await?;
        let identities = snapshot["workloadIdentities"].as_object().ok_or("UNKNOWN_WORKLOAD")?;
        if identities.len() != by_service.len() {
            return Err("INCOMPLETE_READINESS");
        }
        let mut deadline = u64::MAX;
        for (service, proof) in by_service {
            let expected = identities.get(service).and_then(Value::as_str).ok_or("UNKNOWN_WORKLOAD")?;
            let check = Check { target, organization, request, fence, service,
                challenge: &proof.challenge, proof: &proof.proof };
            validate(&check)?;
            deadline = deadline.min(check.verify_identity(expected).await?);
        }
        handoff::activate(organization, request, fence, target, deadline).await?;
        println!("{}", json!({"state":"activated","target":target}));
        Ok(())
    }).await.map_err(|_| "READINESS_UNAVAILABLE")?
}

pub async fn activate_connected(target: &str, organization: &str, request: &str, fence: &str)
    -> Result<(), &'static str>
{
    // Service endpoints can appear after the orchestrator reports the workload running.
    // Every retry obtains a fresh fence and uses fresh challenges.
    for _ in 0..7 {
        match attempt_connected_activation(target, organization, request, fence).await {
            Err("WORKLOAD_ENDPOINT_UNAVAILABLE") => tokio::time::sleep(Duration::from_millis(500)).await,
            result => return result,
        }
    }
    attempt_connected_activation(target, organization, request, fence).await
}

async fn attempt_connected_activation(target: &str, organization: &str, request: &str, fence: &str)
    -> Result<(), &'static str>
{
    use reqwest::{Certificate, Client, Identity, redirect::Policy};
    use ring::rand::{SecureRandom, SystemRandom};
    use std::{env, fs};

    let namespace = match target {
        "compose" => None,
        "kubernetes" => {
            let namespace = env::var("FP_WORKLOAD_NAMESPACE").map_err(|_| "HANDOFF_CONFIGURATION")?;
            if namespace.is_empty() || namespace.len() > 63
                || !namespace.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
            {
                return Err("HANDOFF_CONFIGURATION");
            }
            Some(namespace)
        }
        _ => return Err("INVALID_TARGET"),
    };
    let cluster_domain = env::var("FP_KUBERNETES_CLUSTER_DOMAIN").unwrap_or_else(|_| "cluster.local".into());
    if target == "kubernetes" && (cluster_domain.len() > 180
        || !cluster_domain.split('.').all(crate::dns_label))
    {
        return Err("HANDOFF_CONFIGURATION");
    }
    let file = |key| env::var(key).ok().and_then(|path| fs::read(path).ok())
        .ok_or("HANDOFF_CONFIGURATION");
    let ca = Certificate::from_pem(&file("FP_CONNECTED_PROBE_CA_FILE")?).map_err(|_| "HANDOFF_CONFIGURATION")?;
    let identity = Identity::from_pem(&file("FP_CONNECTED_PROBE_IDENTITY_FILE")?).map_err(|_| "HANDOFF_CONFIGURATION")?;
    let client = Client::builder().https_only(true).tls_built_in_root_certs(false)
        .add_root_certificate(ca).identity(identity).no_proxy().redirect(Policy::none())
        .timeout(Duration::from_secs(2)).build().map_err(|_| "HANDOFF_CONFIGURATION")?;
    let snapshot = handoff::inspect(organization, request, fence, Some(target)).await?;
    let services = snapshot["workloadIdentities"].as_object().ok_or("UNKNOWN_WORKLOAD")?;
    if !(1..=16).contains(&services.len()) {
        return Err("INCOMPLETE_READINESS");
    }
    let mut probes = tokio::task::JoinSet::new();
    for service in services.keys() {
        let port = snapshot["workloadPorts"][service].as_u64().and_then(|port| u16::try_from(port).ok())
            .filter(|port| *port >= 1024).ok_or("UNKNOWN_WORKLOAD")?;
        let name = crate::executor::workload_name(organization, request, fence, service);
        let host = namespace.as_ref().map_or(name.clone(), |ns| format!("{name}.{ns}.svc.{cluster_domain}"));
        let url = format!("https://{host}:{port}/.well-known/fp/readiness");
        let mut random = [0u8; 16];
        SystemRandom::new().fill(&mut random).map_err(|_| "READINESS_UNAVAILABLE")?;
        random[6] = (random[6] & 0x0f) | 0x40;
        random[8] = (random[8] & 0x3f) | 0x80;
        let hex: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
        let challenge = format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..]);
        let service = service.clone();
        let client = client.clone();
        probes.spawn(async move {
            let mut response = client.post(url).json(&json!({"challenge":challenge}))
                .send().await.map_err(|_| "WORKLOAD_ENDPOINT_UNAVAILABLE")?;
            if !response.status().is_success() {
                return Err("READINESS_DENIED");
            }
            let mut bytes = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(|_| "READINESS_UNAVAILABLE")? {
                if bytes.len() + chunk.len() > 8192 {
                    return Err("INVALID_READINESS_RESPONSE");
                }
                bytes.extend_from_slice(&chunk);
            }
            let response: Value = serde_json::from_slice(&bytes).map_err(|_| "INVALID_READINESS_RESPONSE")?;
            let proof = response["proof"].as_str().ok_or("INVALID_READINESS_RESPONSE")?.into();
            Ok(WorkloadProof { service, challenge, proof })
        });
    }
    let mut proofs = Vec::with_capacity(services.len());
    while let Some(result) = probes.join_next().await {
        proofs.push(result.map_err(|_| "READINESS_UNAVAILABLE")??);
    }
    activate(target, organization, request, fence, proofs).await
}
