//! Workload enrollment by the deployment controller (PRD 0031 increment 3, owner decision Q1).
//!
//! For a connected workload whose credential bundle nobody has written, the controller:
//! - generates a TLS key and an Ed25519 readiness key, and an Ed25519 Audit writer key when the signed service
//!   declares `audit: true`;
//! - issues the TLS certificate from the workload intermediate CA, which only the controller holds;
//! - admits the readiness key in Identity and the writer key in Audit through their signed workload-key APIs,
//!   which accept only `fp.workload.<64 hex>` issuers and the readiness or `audit:write` scope;
//! - writes the bundle atomically: a directory renamed into place on Compose, a Secret it creates on Kubernetes.
//!
//! A bundle the installer already wrote is never changed. Private keys are generated here, written only into the
//! bundle and never read back or logged.

use super::{Adapter, ConnectedWorkload, INSTALLATION, OWNER, Result, Target};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use rcgen::{
    CertificateParams, DistinguishedName, DnType, ExtendedKeyUsagePurpose, IsCa, Issuer, KeyPair,
    KeyUsagePurpose, PKCS_ECDSA_P256_SHA256, SerialNumber,
};
use reqwest::{Certificate, Client, Method, StatusCode, Url, redirect::Policy};
use ring::{
    digest::{SHA256, digest},
    rand::{SecureRandom, SystemRandom},
    signature::{Ed25519KeyPair, KeyPair as _},
};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::Write,
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

/// Marks a Compose bundle, and labels a Secret, as written by this controller rather than the operator.
pub(super) const MARKER: &str = "controller-enrollment";
pub(super) const ENROLLED_LABEL: &str = "fuzzypeanut.io/enrolled-by";
/// Annotations on controller-enrolled Kubernetes objects: who wrote the credentials, and for which workload.
pub(super) const CREDENTIALS_ANNOTATION: &str = "fuzzypeanut.io/workload-credentials";
pub(super) const IDENTITY_ANNOTATION: &str = "fuzzypeanut.io/workload-identity";
const VALIDITY_DAYS: i64 = 90;
const BUNDLE_FILES: [&str; 5] = [
    "tls.crt",
    "tls.key",
    "gateway-ca.crt",
    "readiness.pk8",
    "application.json",
];

/// One signed workload-key API: Identity for readiness keys, Audit for writer keys.
struct Admission {
    origin: Url,
    client: Client,
    audience: &'static str,
    scope: &'static str,
    key_scope: &'static str,
}

pub(crate) struct Enrollment {
    ca_certificate: String,
    ca_key: String,
    trust_ca: Vec<u8>,
    authorization_origin: String,
    audit_origin: Option<String>,
    identity: Admission,
    audit: Option<Admission>,
    cluster_domain: String,
}

/// Generated credentials for one workload. `files` are the bundle entries; the public keys are what is admitted.
pub(crate) struct Bundle {
    pub(crate) files: Vec<(&'static str, Vec<u8>)>,
    readiness_public: String,
    audit_public: Option<String>,
}

fn setting(key: &str) -> Result<String> {
    env::var(key).map_err(|_| "ENROLLMENT_CONFIGURATION")
}

fn https_origin(key: &str) -> Result<Url> {
    let url = Url::parse(&setting(key)?).map_err(|_| "ENROLLMENT_CONFIGURATION")?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("ENROLLMENT_CONFIGURATION");
    }
    Ok(url)
}

impl Admission {
    fn new(
        origin: &str,
        ca: &str,
        audience: &'static str,
        scope: &'static str,
        key_scope: &'static str,
    ) -> Result<Self> {
        let origin = https_origin(origin)?;
        let ca = fs::read(setting(ca)?).map_err(|_| "ENROLLMENT_CONFIGURATION")?;
        let ca = Certificate::from_pem(&ca).map_err(|_| "ENROLLMENT_CONFIGURATION")?;
        let client = Client::builder()
            .https_only(true)
            .tls_built_in_root_certs(false)
            .add_root_certificate(ca)
            .no_proxy()
            .redirect(Policy::none())
            .timeout(Duration::from_secs(3))
            .build()
            .map_err(|_| "ENROLLMENT_CONFIGURATION")?;
        Ok(Self {
            origin,
            client,
            audience,
            scope,
            key_scope,
        })
    }

    /// Sends one admission change signed by the controller's key. The proof binds the exact body.
    async fn send(&self, organization: &str, body: &Value) -> Result<()> {
        let body = serde_json::to_vec(body).map_err(|_| "ENROLLMENT_FAILED")?;
        let issuer = env::var("FP_CONTROLLER_ISSUER").map_err(|_| "HANDOFF_CONFIGURATION")?;
        let kid = env::var("FP_CONTROLLER_KEY_ID").map_err(|_| "HANDOFF_CONFIGURATION")?;
        let key = fs::read(
            env::var("FP_CONTROLLER_PRIVATE_KEY_FILE").map_err(|_| "HANDOFF_CONFIGURATION")?,
        )
        .map_err(|_| "HANDOFF_CONFIGURATION")?;
        let key = Ed25519KeyPair::from_pkcs8_maybe_unchecked(&key)
            .map_err(|_| "HANDOFF_CONFIGURATION")?;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| "HANDOFF_CLOCK")?
            .as_secs();
        let claims = json!({"iss":issuer,"sub":issuer,"aud":self.audience,"iat":now,"nbf":now,"exp":now+5,
            "jti":random_id()?,"scope":self.scope,"organization_id":organization,
            "workload_key_digest":hex(digest(&SHA256, &body).as_ref())});
        let header = json!({"alg":"EdDSA","typ":"JWT","kid":kid});
        let mut token = format!(
            "{}.{}",
            URL_SAFE_NO_PAD.encode(header.to_string()),
            URL_SAFE_NO_PAD.encode(claims.to_string())
        );
        let signature = key.sign(token.as_bytes());
        token.push('.');
        token.push_str(&URL_SAFE_NO_PAD.encode(signature.as_ref()));
        let mut url = self.origin.clone();
        url.set_path("/internal/v1/workload-keys");
        let response = self
            .client
            .post(url)
            .bearer_auth(token)
            .header("content-type", "application/json")
            .body(body)
            .send()
            .await
            .map_err(|_| "ENROLLMENT_UNAVAILABLE")?;
        match response.status().as_u16() {
            200 => Ok(()),
            400 | 401 | 403 | 409 => Err("ENROLLMENT_DENIED"),
            _ => Err("ENROLLMENT_UNAVAILABLE"),
        }
    }

    async fn admit(&self, organization: &str, identity: &str, public_key: &str) -> Result<()> {
        self.send(organization, &json!({"action":"admit","issuer":identity,"scope":self.key_scope,"publicKey":public_key})).await
    }

    async fn withdraw(&self, organization: &str, identity: &str) -> Result<()> {
        self.send(
            organization,
            &json!({"action":"withdraw","issuer":identity}),
        )
        .await
    }
}

impl Enrollment {
    /// The controller enrolls workloads only when the operator gave it the workload intermediate CA.
    pub(crate) fn from_env() -> Result<Option<Self>> {
        let Ok(key_file) = env::var("FP_WORKLOAD_CA_KEY_FILE") else {
            return Ok(None);
        };
        let read = |path: &str| fs::read_to_string(path).map_err(|_| "ENROLLMENT_CONFIGURATION");
        let ca_key = read(&key_file)?;
        let ca_certificate = read(&setting("FP_WORKLOAD_CA_CERT_FILE")?)?;
        // Fail closed at configuration time rather than when the first workload needs a certificate.
        Issuer::from_ca_cert_pem(
            &ca_certificate,
            KeyPair::from_pem(&ca_key).map_err(|_| "ENROLLMENT_CONFIGURATION")?,
        )
        .map_err(|_| "ENROLLMENT_CONFIGURATION")?;
        let trust_ca = fs::read(setting("FP_WORKLOAD_TRUST_CA_FILE")?)
            .map_err(|_| "ENROLLMENT_CONFIGURATION")?;
        Certificate::from_pem(&trust_ca).map_err(|_| "ENROLLMENT_CONFIGURATION")?;
        let authorization_origin = https_origin("FP_WORKLOAD_AUTHORIZATION_ORIGIN")?.to_string();
        let identity = Admission::new(
            "FP_IDENTITY_ORIGIN",
            "FP_IDENTITY_CA_FILE",
            "fp.identity",
            "identity:workload-admission",
            "identity:workload-readiness",
        )?;
        let audit = match env::var("FP_AUDIT_ORIGIN") {
            Ok(_) => Some(Admission::new(
                "FP_AUDIT_ORIGIN",
                "FP_AUDIT_CA_FILE",
                "fp.audit",
                "audit:workload-admission",
                "audit:write",
            )?),
            Err(_) => None,
        };
        let audit_origin = match env::var("FP_WORKLOAD_AUDIT_ORIGIN") {
            Ok(_) => Some(https_origin("FP_WORKLOAD_AUDIT_ORIGIN")?.to_string()),
            Err(_) => None,
        };
        if audit.is_some() != audit_origin.is_some() {
            return Err("ENROLLMENT_CONFIGURATION");
        }
        let cluster_domain =
            env::var("FP_KUBERNETES_CLUSTER_DOMAIN").unwrap_or_else(|_| "cluster.local".into());
        if cluster_domain.len() > 180 || !cluster_domain.split('.').all(crate::dns_label) {
            return Err("ENROLLMENT_CONFIGURATION");
        }
        Ok(Some(Self {
            ca_certificate,
            ca_key,
            trust_ca,
            authorization_origin,
            audit_origin,
            identity,
            audit,
            cluster_domain,
        }))
    }

    /// The service names a workload's certificate carries: its controller name, and on Kubernetes its cluster name.
    pub(crate) fn names(&self, target: &Target, name: &str) -> Vec<String> {
        match target {
            Target::Compose => vec![name.to_owned()],
            Target::Kubernetes { namespace, .. } => vec![
                name.to_owned(),
                format!("{name}.{namespace}.svc.{}", self.cluster_domain),
            ],
        }
    }

    /// Generates a complete bundle. The certificate's common name is the identity's 64-hex digest.
    pub(crate) fn issue(
        &self,
        identity: &str,
        names: Vec<String>,
        organization: &str,
        audit: bool,
    ) -> Result<Bundle> {
        let digest = identity
            .strip_prefix("fp.workload.")
            .filter(|hash| hash.len() == 64)
            .ok_or("INVALID_WORKLOAD_IDENTITY")?;
        if audit && self.audit.is_none() {
            return Err("ENROLLMENT_CONFIGURATION");
        }
        let ca_key = KeyPair::from_pem(&self.ca_key).map_err(|_| "ENROLLMENT_CONFIGURATION")?;
        let issuer = Issuer::from_ca_cert_pem(&self.ca_certificate, ca_key)
            .map_err(|_| "ENROLLMENT_CONFIGURATION")?;
        let tls_key =
            KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256).map_err(|_| "ENROLLMENT_FAILED")?;
        let mut params = CertificateParams::new(names).map_err(|_| "ENROLLMENT_FAILED")?;
        let mut subject = DistinguishedName::new();
        subject.push(DnType::CommonName, digest);
        params.distinguished_name = subject;
        params.is_ca = IsCa::ExplicitNoCa;
        params.key_usages = vec![KeyUsagePurpose::DigitalSignature];
        params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
        params.use_authority_key_identifier_extension = true;
        let mut serial = [0u8; 16];
        SystemRandom::new()
            .fill(&mut serial)
            .map_err(|_| "ENROLLMENT_FAILED")?;
        serial[0] &= 0x7f;
        params.serial_number = Some(SerialNumber::from_slice(&serial));
        let now = time::OffsetDateTime::now_utc();
        params.not_before = now - time::Duration::minutes(5);
        params.not_after = now + time::Duration::days(VALIDITY_DAYS);
        let certificate = params
            .signed_by(&tls_key, &issuer)
            .map_err(|_| "ENROLLMENT_FAILED")?;
        // The chain lets a verifier anchored at the installation CA build the path through the workload CA.
        let chain = format!(
            "{}{}",
            certificate.pem(),
            self.ca_certificate.trim_end().to_owned() + "\n"
        );
        let readiness = ed25519_pkcs8()?;
        let mut application = json!({"authorizationOrigin":self.authorization_origin.trim_end_matches('/'),
            "workloadIdentity":identity});
        let mut audit_public = None;
        if audit {
            let writer = ed25519_pkcs8()?;
            audit_public = Some(public_pem(&writer)?);
            application["organization"] = json!(organization);
            application["audit"] = json!({"origin":self.audit_origin.as_deref().unwrap_or_default().trim_end_matches('/'),
                "issuer":identity,"key":URL_SAFE_NO_PAD.encode(&writer)});
        }
        Ok(Bundle {
            readiness_public: public_pem(&readiness)?,
            audit_public,
            files: vec![
                ("tls.crt", chain.into_bytes()),
                ("tls.key", tls_key.serialize_pem().into_bytes()),
                ("gateway-ca.crt", self.trust_ca.clone()),
                ("readiness.pk8", readiness),
                (
                    "application.json",
                    serde_json::to_vec(&application).map_err(|_| "ENROLLMENT_FAILED")?,
                ),
            ],
        })
    }

    pub(crate) async fn admit(
        &self,
        organization: &str,
        identity: &str,
        bundle: &Bundle,
    ) -> Result<()> {
        self.identity
            .admit(organization, identity, &bundle.readiness_public)
            .await?;
        if let (Some(audit), Some(public)) = (&self.audit, &bundle.audit_public) {
            audit.admit(organization, identity, public).await?;
        }
        Ok(())
    }

    /// Withdraws every key this controller admitted for the issuer. Operator-admitted keys are untouched.
    pub(crate) async fn withdraw(&self, organization: &str, identity: &str) -> Result<()> {
        self.identity.withdraw(organization, identity).await?;
        if let Some(audit) = &self.audit {
            audit.withdraw(organization, identity).await?;
        }
        Ok(())
    }

    /// Enrolls a Compose workload unless its bundle directory exists. Admission happens before the bundle is
    /// renamed into place, so a present bundle is always admitted; a crash leaves only a partial directory, and the
    /// next attempt withdraws whatever that attempt may have admitted.
    pub(crate) async fn compose(
        &self,
        root: &Path,
        identity: &str,
        name: &str,
        organization: &str,
        audit: bool,
    ) -> Result<()> {
        let bundle_dir = root.join(identity);
        if fs::symlink_metadata(&bundle_dir).is_ok() {
            return Ok(());
        }
        let lock_path = root.join(format!(".{identity}.lock"));
        let lock = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .mode(0o600)
            .open(&lock_path)
            .map_err(|_| "ENROLLMENT_STORAGE")?;
        lock.lock().map_err(|_| "ENROLLMENT_STORAGE")?;
        if fs::symlink_metadata(&bundle_dir).is_ok() {
            return Ok(());
        }
        let partial = root.join(format!(".{identity}.partial"));
        match fs::remove_dir_all(&partial) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err("ENROLLMENT_STORAGE"),
        }
        self.withdraw(organization, identity).await?;
        let bundle = self.issue(identity, vec![name.to_owned()], organization, audit)?;
        fs::DirBuilder::new()
            .mode(0o750)
            .create(&partial)
            .map_err(|_| "ENROLLMENT_STORAGE")?;
        for (file, bytes) in bundle
            .files
            .iter()
            .map(|(n, b)| (*n, b.as_slice()))
            .chain([(MARKER, &b""[..])])
        {
            let mut output = fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o640)
                .open(partial.join(file))
                .map_err(|_| "ENROLLMENT_STORAGE")?;
            output
                .write_all(bytes)
                .and_then(|()| output.sync_all())
                .map_err(|_| "ENROLLMENT_STORAGE")?;
        }
        fs::File::open(&partial)
            .and_then(|dir| dir.sync_all())
            .map_err(|_| "ENROLLMENT_STORAGE")?;
        self.admit(organization, identity, &bundle).await?;
        fs::rename(&partial, &bundle_dir).map_err(|_| "ENROLLMENT_STORAGE")?;
        fs::File::open(root)
            .and_then(|dir| dir.sync_all())
            .map_err(|_| "ENROLLMENT_STORAGE")?;
        let _ = fs::remove_file(&lock_path);
        Ok(())
    }

    /// Withdraws and deletes a bundle this controller wrote. An operator-written bundle has no marker and stays.
    pub(crate) async fn retire_compose(
        &self,
        root: &Path,
        identity: &str,
        organization: &str,
    ) -> Result<()> {
        if !crate::executor::workload_identity(identity) {
            return Err("INVALID_WORKLOAD_IDENTITY");
        }
        let bundle_dir = root.join(identity);
        if !fs::symlink_metadata(bundle_dir.join(MARKER)).is_ok_and(|entry| entry.is_file()) {
            return Ok(());
        }
        self.withdraw(organization, identity).await?;
        fs::remove_dir_all(&bundle_dir).map_err(|_| "ENROLLMENT_STORAGE")
    }
}

impl Adapter {
    fn secrets(&self) -> Result<String> {
        match &self.target {
            Target::Kubernetes { namespace, .. } => {
                Ok(format!("/api/v1/namespaces/{namespace}/secrets"))
            }
            Target::Compose => Err("INVALID_TARGET"),
        }
    }

    /// Enrolls a Kubernetes workload whose Deployment does not exist yet. Returns whether the controller owns the
    /// credential Secret. The controller can create, patch and delete Secrets but never read them, so a JSON Patch
    /// `test` of its own label tells its Secret from an operator's without reading either.
    pub(super) async fn enroll_kubernetes(
        &self,
        enrollment: &Enrollment,
        profile: &ConnectedWorkload,
        name: &str,
        owner: &str,
        organization: &str,
    ) -> Result<bool> {
        let (identity, secret) = (profile.identity.as_str(), profile.secret());
        let collection = self.secrets()?;
        let bundle = enrollment.issue(
            identity,
            enrollment.names(&self.target, name),
            organization,
            profile.audit,
        )?;
        let data: serde_json::Map<String, Value> = bundle
            .files
            .iter()
            .map(|(file, bytes)| ((*file).to_owned(), json!(STANDARD.encode(bytes))))
            .collect();
        let mut labels = json!({(OWNER): owner, (ENROLLED_LABEL): "controller"});
        if let Target::Kubernetes {
            installation: Some(id),
            ..
        } = &self.target
        {
            labels[INSTALLATION] = json!(id);
        }
        let object = json!({"apiVersion":"v1","kind":"Secret","type":"Opaque",
            "metadata":{"name":secret,"labels":labels},"data":data});
        let (status, _) = self
            .call(Method::POST, &collection, &[], Some(&object))
            .await?;
        if status == StatusCode::CREATED {
            enrollment.admit(organization, identity, &bundle).await?;
            return Ok(true);
        }
        if status != StatusCode::CONFLICT {
            return Err("ENROLLMENT_FAILED");
        }
        let resource = format!("{collection}/{secret}");
        let ours = json!([{"op":"test","path":"/metadata/labels/fuzzypeanut.io~1enrolled-by","value":"controller"}]);
        let (status, _) = self.patch(&resource, &ours).await?;
        match status {
            StatusCode::OK => {}
            // The operator's Secret: leave it, and its keys, as they are.
            StatusCode::UNPROCESSABLE_ENTITY => return Ok(false),
            _ => return Err("ENROLLMENT_FAILED"),
        }
        // Our Secret from an attempt that did not finish: its keys are unknown, so replace them.
        enrollment.withdraw(organization, identity).await?;
        enrollment.admit(organization, identity, &bundle).await?;
        let replace = json!([ours[0], {"op":"replace","path":"/data","value":data}]);
        let (status, _) = self.patch(&resource, &replace).await?;
        if status != StatusCode::OK {
            return Err("ENROLLMENT_FAILED");
        }
        Ok(true)
    }

    /// Withdraws a controller-enrolled workload's keys and deletes its credential Secret.
    pub(super) async fn retire_kubernetes(
        &self,
        enrollment: &Enrollment,
        secret: &str,
        identity: &str,
        organization: &str,
    ) -> Result<()> {
        enrollment.withdraw(organization, identity).await?;
        let (status, _) = self
            .call(
                Method::DELETE,
                &format!("{}/{secret}", self.secrets()?),
                &[],
                None,
            )
            .await?;
        if !status.is_success() && status != StatusCode::NOT_FOUND {
            return Err("ADAPTER_CLEANUP_FAILED");
        }
        Ok(())
    }
}

fn ed25519_pkcs8() -> Result<Vec<u8>> {
    Ed25519KeyPair::generate_pkcs8(&SystemRandom::new())
        .map(|key| key.as_ref().to_vec())
        .map_err(|_| "ENROLLMENT_FAILED")
}

/// The SubjectPublicKeyInfo PEM of an Ed25519 PKCS#8 key.
fn public_pem(pkcs8: &[u8]) -> Result<String> {
    let key = Ed25519KeyPair::from_pkcs8(pkcs8).map_err(|_| "ENROLLMENT_FAILED")?;
    let mut spki = vec![
        0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
    ];
    spki.extend_from_slice(key.public_key().as_ref());
    Ok(format!(
        "-----BEGIN PUBLIC KEY-----\n{}\n-----END PUBLIC KEY-----\n",
        STANDARD.encode(spki)
    ))
}

fn random_id() -> Result<String> {
    let mut bytes = [0u8; 16];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| "ENROLLMENT_FAILED")?;
    Ok(hex(&bytes))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Every file a complete bundle holds, for checks and tests.
pub(crate) fn bundle_files() -> [&'static str; 5] {
    BUNDLE_FILES
}

#[cfg(test)]
mod tests {
    use super::*;
    use x509_parser::{certificate::X509Certificate, pem::Pem, prelude::FromDer};

    const ROOT: &str = include_str!("../../tests/fixtures/workload-ca/root.crt");
    const WORKLOAD_CA: &str = include_str!("../../tests/fixtures/workload-ca/workload.crt");
    const WORKLOAD_KEY: &str = include_str!("../../tests/fixtures/workload-ca/workload.key");
    const IDENTITY: &str =
        "fp.workload.5f7a4d3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a3928170";

    fn enrollment(audit: bool) -> Enrollment {
        let admission = |audience, scope, key_scope| Admission {
            origin: Url::parse("https://identity.invalid/").unwrap(),
            client: Client::new(),
            audience,
            scope,
            key_scope,
        };
        Enrollment {
            ca_certificate: WORKLOAD_CA.into(),
            ca_key: WORKLOAD_KEY.into(),
            trust_ca: ROOT.as_bytes().to_vec(),
            authorization_origin: "https://authorization:8443/".into(),
            audit_origin: audit.then(|| "https://audit:8443/".into()),
            identity: admission(
                "fp.identity",
                "identity:workload-admission",
                "identity:workload-readiness",
            ),
            audit: audit.then(|| admission("fp.audit", "audit:workload-admission", "audit:write")),
            cluster_domain: "cluster.local".into(),
        }
    }

    fn file<'a>(bundle: &'a Bundle, name: &str) -> &'a [u8] {
        &bundle
            .files
            .iter()
            .find(|(file, _)| *file == name)
            .unwrap()
            .1
    }

    fn certificates(pem: &[u8]) -> Vec<Pem> {
        Pem::iter_from_buffer(pem).map(|pem| pem.unwrap()).collect()
    }

    #[test]
    fn issued_certificate_chains_to_the_workload_ca_and_names_the_workload() {
        let bundle = enrollment(false)
            .issue(
                IDENTITY,
                vec!["fp-b0a1bd99dbc7ffcf725647386decdb00".into()],
                "org",
                false,
            )
            .unwrap();
        let chain = certificates(file(&bundle, "tls.crt"));
        assert_eq!(chain.len(), 2, "leaf and workload CA");
        let (_, leaf) = X509Certificate::from_der(&chain[0].contents).unwrap();
        let (_, ca) = X509Certificate::from_der(&chain[1].contents).unwrap();
        let root_pem = certificates(ROOT.as_bytes());
        let (_, root) = X509Certificate::from_der(&root_pem[0].contents).unwrap();
        // Byte-identical names are what path builders such as rustls-webpki compare.
        assert_eq!(
            leaf.tbs_certificate.issuer.as_raw(),
            ca.tbs_certificate.subject.as_raw()
        );
        leaf.verify_signature(Some(ca.public_key())).unwrap();
        ca.verify_signature(Some(root.public_key())).unwrap();
        assert_eq!(
            leaf.subject()
                .iter_common_name()
                .next()
                .unwrap()
                .as_str()
                .unwrap(),
            &IDENTITY["fp.workload.".len()..]
        );
        let names: Vec<_> = leaf
            .subject_alternative_name()
            .unwrap()
            .unwrap()
            .value
            .general_names
            .iter()
            .map(|name| format!("{name}"))
            .collect();
        assert_eq!(names, ["DNSName(fp-b0a1bd99dbc7ffcf725647386decdb00)"]);
        assert!(!leaf.is_ca());
        let usage = leaf.extended_key_usage().unwrap().unwrap().value;
        assert!(usage.server_auth && !usage.client_auth);
        let validity = leaf.validity().time_to_expiration().unwrap();
        assert!(
            validity.whole_days() <= VALIDITY_DAYS && validity.whole_days() >= VALIDITY_DAYS - 1
        );
    }

    #[test]
    fn bundle_holds_the_fixed_files_and_fresh_keys() {
        let enrollment = enrollment(false);
        let first = enrollment
            .issue(IDENTITY, vec!["fp-a".into()], "org", false)
            .unwrap();
        let second = enrollment
            .issue(IDENTITY, vec!["fp-a".into()], "org", false)
            .unwrap();
        let names: Vec<_> = first.files.iter().map(|(name, _)| *name).collect();
        assert_eq!(names, bundle_files());
        assert_eq!(file(&first, "gateway-ca.crt"), ROOT.as_bytes());
        assert!(Ed25519KeyPair::from_pkcs8(file(&first, "readiness.pk8")).is_ok());
        assert_ne!(first.readiness_public, second.readiness_public);
        assert_ne!(file(&first, "tls.key"), file(&second, "tls.key"));
        let application: Value = serde_json::from_slice(file(&first, "application.json")).unwrap();
        assert_eq!(
            application,
            json!({"authorizationOrigin":"https://authorization:8443","workloadIdentity":IDENTITY})
        );
        assert!(first.audit_public.is_none());
        // The admitted public key is the readiness key's own.
        let key = Ed25519KeyPair::from_pkcs8(file(&first, "readiness.pk8")).unwrap();
        let der = STANDARD
            .decode(first.readiness_public.lines().nth(1).unwrap())
            .unwrap();
        assert_eq!(&der[12..], key.public_key().as_ref());
    }

    #[test]
    fn audit_declaring_services_get_a_writer_key_bound_to_their_organization() {
        let bundle = enrollment(true)
            .issue(IDENTITY, vec!["fp-a".into()], "org-a", true)
            .unwrap();
        let application: Value = serde_json::from_slice(file(&bundle, "application.json")).unwrap();
        assert_eq!(application["organization"], "org-a");
        assert_eq!(application["audit"]["origin"], "https://audit:8443");
        assert_eq!(application["audit"]["issuer"], IDENTITY);
        let writer = URL_SAFE_NO_PAD
            .decode(application["audit"]["key"].as_str().unwrap())
            .unwrap();
        assert_eq!(
            public_pem(&writer).unwrap(),
            *bundle.audit_public.as_ref().unwrap()
        );
        assert_ne!(bundle.audit_public.as_ref(), Some(&bundle.readiness_public));
        // Without an Audit admission API an audit declaration cannot be enrolled.
        assert_eq!(
            enrollment(false)
                .issue(IDENTITY, vec!["fp-a".into()], "org-a", true)
                .err(),
            Some("ENROLLMENT_CONFIGURATION")
        );
    }

    #[test]
    fn kubernetes_certificates_also_carry_the_cluster_service_name() {
        let target = Target::Kubernetes {
            namespace: "fp-workloads".into(),
            token: String::new(),
            installation: None,
        };
        assert_eq!(
            enrollment(false).names(&target, "fp-a"),
            ["fp-a", "fp-a.fp-workloads.svc.cluster.local"]
        );
        assert_eq!(enrollment(false).names(&Target::Compose, "fp-a"), ["fp-a"]);
    }

    #[test]
    fn only_workload_identities_are_issued() {
        for invalid in ["fp.gateway", "fp.workload.abc", "workload"] {
            assert!(
                enrollment(false)
                    .issue(invalid, vec!["fp-a".into()], "org", false)
                    .is_err(),
                "{invalid}"
            );
        }
    }
}
