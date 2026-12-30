//! Workload enrollment by the deployment controller (PRD 0031 increment 3, owner decision Q1).
//!
//! For a connected workload whose credential bundle nobody has written, the controller:
//! - generates a TLS key and an Ed25519 readiness key, and an Ed25519 Audit writer key when the signed service
//!   declares `audit: true`;
//! - issues the TLS certificate from the workload intermediate CA, which only the controller holds;
//! - admits the readiness key in Identity and the writer key in Audit through their signed workload-key APIs,
//!   which accept only `fp.workload.<64 hex>` issuers and the readiness or `audit:write` scope, and, when configured,
//!   the readiness key in Authorization under `authorization:sharing-directory`, bound to the workload's plugin, so
//!   the plugin's sharing-directory admission holds for every workload identity an activation gives it;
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
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use x509_parser::{certificate::X509Certificate, prelude::FromDer};

/// Marks a Compose bundle, and labels a Secret, as written by this controller rather than the operator.
pub(super) const MARKER: &str = "controller-enrollment";
pub(super) const ENROLLED_LABEL: &str = "fuzzypeanut.io/enrolled-by";
/// Annotations on controller-enrolled Kubernetes objects: who wrote the credentials, and for which workload.
pub(super) const CREDENTIALS_ANNOTATION: &str = "fuzzypeanut.io/workload-credentials";
pub(super) const IDENTITY_ANNOTATION: &str = "fuzzypeanut.io/workload-identity";
const VALIDITY_DAYS: i64 = 90;
const APPLICATION: &str = "application.json";
const MAX_APPLICATION_BYTES: u64 = 256 * 1024;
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
    services_origin: Option<String>,
    identity: Admission,
    audit: Option<Admission>,
    authorization: Option<Admission>,
    cluster_domain: String,
}

/// Generated credentials for one workload. `files` are the bundle entries; the public keys are what is admitted.
pub(crate) struct Bundle {
    pub(crate) files: Vec<(&'static str, Vec<u8>)>,
    readiness_public: String,
    audit_public: Option<String>,
}

impl Bundle {
    /// Adds one setting to the bundle's `application.json`.
    pub(crate) fn set_setting(&mut self, key: &str, value: Value) -> Result<()> {
        let (_, bytes) = self.files.iter_mut().find(|(file, _)| *file == APPLICATION).ok_or("ENROLLMENT_FAILED")?;
        let mut application: serde_json::Map<String, Value> =
            serde_json::from_slice(bytes).map_err(|_| "ENROLLMENT_FAILED")?;
        application.insert(key.to_owned(), value);
        *bytes = serde_json::to_vec(&application).map_err(|_| "ENROLLMENT_FAILED")?;
        Ok(())
    }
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

    /// The body of one key admission. Authorization also binds the key to the plugin whose signed release the workload
    /// runs.
    fn admission(&self, identity: &str, public_key: &str, plugin: Option<&str>) -> Value {
        let mut body = json!({"action":"admit","issuer":identity,"scope":self.key_scope,"publicKey":public_key});
        if let Some(plugin) = plugin {
            body["pluginId"] = json!(plugin);
        }
        body
    }

    async fn admit(&self, organization: &str, identity: &str, public_key: &str, plugin: Option<&str>) -> Result<()> {
        self.send(organization, &self.admission(identity, public_key, plugin)).await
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
        check_chain(&ca_certificate, &trust_ca).inspect_err(|_| {
            eprintln!(
                "the workload CA must be a path-length-0 CA issued by the installation CA, which must allow one intermediate"
            )
        })?;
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
        // Authorization binds each workload's readiness key to its plugin for the sharing directory (issue #125), so
        // the directory admission follows the plugin to every workload identity an activation gives it.
        let authorization = match env::var("FP_AUTHORIZATION_ORIGIN") {
            Ok(_) => Some(Admission::new(
                "FP_AUTHORIZATION_ORIGIN",
                "FP_AUTHORIZATION_CA_FILE",
                "fp.authorization",
                "authorization:workload-admission",
                "authorization:sharing-directory",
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
        let services_origin = match env::var("FP_WORKLOAD_SERVICES_ORIGIN") {
            Ok(_) => Some(https_origin("FP_WORKLOAD_SERVICES_ORIGIN")?.to_string()),
            Err(_) => None,
        };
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
            services_origin,
            identity,
            audit,
            authorization,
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

    /// Names the Gateway's private listener for calls between applications (PRD 0100).
    pub(crate) fn connect_services(&self, bundle: &mut Bundle) -> Result<()> {
        let origin = self.services_origin.as_deref().ok_or("ENROLLMENT_CONFIGURATION")?;
        bundle.set_setting("services", json!({"origin":origin.trim_end_matches('/')}))
    }

    pub(crate) async fn admit(
        &self,
        organization: &str,
        plugin: &str,
        identity: &str,
        bundle: &Bundle,
    ) -> Result<()> {
        self.identity
            .admit(organization, identity, &bundle.readiness_public, None)
            .await?;
        if let (Some(audit), Some(public)) = (&self.audit, &bundle.audit_public) {
            audit.admit(organization, identity, public, None).await?;
        }
        if let Some(authorization) = &self.authorization {
            authorization
                .admit(organization, identity, &bundle.readiness_public, Some(plugin))
                .await?;
        }
        Ok(())
    }

    /// Withdraws every key this controller admitted for the issuer. Operator-admitted keys are untouched.
    pub(crate) async fn withdraw(&self, organization: &str, identity: &str) -> Result<()> {
        self.identity.withdraw(organization, identity).await?;
        if let Some(audit) = &self.audit {
            audit.withdraw(organization, identity).await?;
        }
        if let Some(authorization) = &self.authorization {
            authorization.withdraw(organization, identity).await?;
        }
        Ok(())
    }

    /// Enrolls a Compose workload unless its bundle exists. A directory that holds nothing but `application.json`
    /// (settings another controller step wrote first) is not a bundle: its settings are kept and merged with the
    /// enrollment's. Admission happens before the bundle is renamed into place, so a present bundle is always
    /// admitted; a crash leaves only a partial directory, and the next attempt withdraws whatever that attempt may
    /// have admitted.
    pub(crate) async fn compose(
        &self,
        root: &Path,
        owner: &str,
        identity: &str,
        name: &str,
        organization: &str,
        plugin: &str,
        audit: bool,
        services: bool,
    ) -> Result<()> {
        let bundle_dir = root.join(identity);
        if compose_bundle_present(&bundle_dir)? {
            return Ok(());
        }
        let _lock = lock_bundle(root, identity)?;
        let previous = put_back(root, identity)?;
        if compose_bundle_present(&bundle_dir)? {
            return Ok(());
        }
        let settings = match fs::symlink_metadata(bundle_dir.join(APPLICATION)) {
            Ok(entry) if entry.is_file() && entry.len() <= MAX_APPLICATION_BYTES => {
                Some(fs::read(bundle_dir.join(APPLICATION)).map_err(|_| "ENROLLMENT_STORAGE")?)
            }
            Ok(_) => return Err("ENROLLMENT_STORAGE"),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(_) => return Err("ENROLLMENT_STORAGE"),
        };
        let partial = root.join(format!(".{identity}.partial"));
        for stale in [&partial, &previous] {
            match fs::remove_dir_all(stale) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return Err("ENROLLMENT_STORAGE"),
            }
        }
        self.withdraw(organization, identity).await?;
        let mut bundle = self.issue(identity, vec![name.to_owned()], organization, audit)?;
        if services {
            self.connect_services(&mut bundle)?;
        }
        if let Some((_, application)) = bundle.files.iter_mut().find(|(n, _)| *n == APPLICATION) {
            *application = merge_application(settings.as_deref(), application)?;
        }
        fs::DirBuilder::new()
            .mode(0o750)
            .create(&partial)
            .map_err(|_| "ENROLLMENT_STORAGE")?;
        for (file, bytes) in bundle
            .files
            .iter()
            .map(|(n, b)| (*n, b.as_slice()))
            .chain([(MARKER, owner.as_bytes())])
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
        self.admit(organization, plugin, identity, &bundle).await?;
        if fs::symlink_metadata(&bundle_dir).is_ok() {
            fs::rename(&bundle_dir, &previous).map_err(|_| "ENROLLMENT_STORAGE")?;
        }
        fs::rename(&partial, &bundle_dir).map_err(|_| "ENROLLMENT_STORAGE")?;
        fs::File::open(root)
            .and_then(|dir| dir.sync_all())
            .map_err(|_| "ENROLLMENT_STORAGE")?;
        match fs::remove_dir_all(&previous) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err("ENROLLMENT_STORAGE"),
        }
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

    /// Retires the bundles of an execution that has ended and whose containers were gone before their removal, so that
    /// no label named them.
    pub(crate) async fn retire_left(&self, root: &Path, owner: &str, organization: &str) -> Result<()> {
        for identity in bundles_of(root, owner)? {
            self.retire_compose(root, &identity, organization).await?;
        }
        Ok(())
    }
}

/// The workload identities whose bundle this controller wrote for the execution `owner`. The marker of an earlier
/// controller is empty and names none.
fn bundles_of(root: &Path, owner: &str) -> Result<Vec<String>> {
    let entries = match fs::read_dir(root) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        entries => entries.map_err(|_| "ENROLLMENT_STORAGE")?,
    };
    let mut found = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|_| "ENROLLMENT_STORAGE")?;
        let Ok(identity) = entry.file_name().into_string() else { continue };
        let marker = entry.path().join(MARKER);
        if crate::executor::workload_identity(&identity)
            && fs::symlink_metadata(&marker).is_ok_and(|marker| marker.is_file() && marker.len() == owner.len() as u64)
            && fs::read(&marker).map_err(|_| "ENROLLMENT_STORAGE")? == owner.as_bytes()
        {
            found.push(identity);
        }
    }
    Ok(found)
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
        let mut bundle = enrollment.issue(
            identity,
            enrollment.names(&self.target, name),
            organization,
            profile.audit,
        )?;
        if profile.services {
            enrollment.connect_services(&mut bundle)?;
        }
        if let Some(url) = &profile.database_url {
            bundle.set_setting("databaseUrl", json!(url))?;
        }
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
            enrollment.admit(organization, &profile.plugin, identity, &bundle).await?;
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
        enrollment.admit(organization, &profile.plugin, identity, &bundle).await?;
        // Key by key, so entries other than the bundle's stay.
        let replace: Vec<Value> = std::iter::once(ours[0].clone())
            .chain(data.iter().map(
                |(file, value)| json!({"op":"add","path":format!("/data/{file}"),"value":value}),
            ))
            .collect();
        let (status, _) = self.patch(&resource, &json!(replace)).await?;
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

/// Runs `step` on a Compose bundle directory, which need not exist, while no enrollment changes it.
pub(crate) fn with_settings(root: &Path, identity: &str, step: impl FnOnce(&Path) -> Result<()>) -> Result<()> {
    let _lock = lock_bundle(root, identity)?;
    put_back(root, identity)?;
    step(&root.join(identity))
}

/// Holds the bundle's lock until the returned file is dropped. The file stays: a process that waits for a removed file
/// and one that creates it again would both hold the lock.
fn lock_bundle(root: &Path, identity: &str) -> Result<fs::File> {
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .mode(0o600)
        .open(root.join(format!(".{identity}.lock")))
        .map_err(|_| "ENROLLMENT_STORAGE")?;
    lock.lock().map_err(|_| "ENROLLMENT_STORAGE")?;
    Ok(lock)
}

/// Settings set aside by an attempt that stopped between its two renames go back first. Returns where they are set aside.
fn put_back(root: &Path, identity: &str) -> Result<PathBuf> {
    let (bundle_dir, previous) = (root.join(identity), root.join(format!(".{identity}.previous")));
    if fs::symlink_metadata(&previous).is_ok() && fs::symlink_metadata(&bundle_dir).is_err() {
        fs::rename(&previous, &bundle_dir).map_err(|_| "ENROLLMENT_STORAGE")?;
    }
    Ok(previous)
}

/// Whether a Compose bundle exists: a directory holding anything besides `application.json`, whoever wrote it.
/// A directory with only settings, or none, is enrolled. Anything else at the path is refused.
fn compose_bundle_present(bundle_dir: &Path) -> Result<bool> {
    match fs::symlink_metadata(bundle_dir) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Ok(entry) if entry.is_dir() => {
            let entries = fs::read_dir(bundle_dir).map_err(|_| "ENROLLMENT_STORAGE")?;
            for entry in entries {
                if entry.map_err(|_| "ENROLLMENT_STORAGE")?.file_name() != APPLICATION {
                    return Ok(true);
                }
            }
            Ok(false)
        }
        _ => Err("ENROLLMENT_STORAGE"),
    }
}

/// Settings already in `application.json` stay; the enrollment's own keys replace theirs.
fn merge_application(existing: Option<&[u8]>, enrolled: &[u8]) -> Result<Vec<u8>> {
    let mut merged = match existing {
        Some(bytes) => serde_json::from_slice::<serde_json::Map<String, Value>>(bytes)
            .map_err(|_| "ENROLLMENT_STORAGE")?,
        None => serde_json::Map::new(),
    };
    let enrolled: serde_json::Map<String, Value> =
        serde_json::from_slice(enrolled).map_err(|_| "ENROLLMENT_FAILED")?;
    merged.extend(enrolled);
    serde_json::to_vec(&merged).map_err(|_| "ENROLLMENT_FAILED")
}

/// The DER of the first PEM certificate in `pem`.
fn certificate_der(pem: &[u8]) -> Result<Vec<u8>> {
    let (_, pem) = x509_parser::pem::parse_x509_pem(pem).map_err(|_| "ENROLLMENT_CONFIGURATION")?;
    if pem.label != "CERTIFICATE" {
        return Err("ENROLLMENT_CONFIGURATION");
    }
    Ok(pem.contents)
}

/// The path-length limit of a certificate that may sign certificates: critical `CA:TRUE` and `keyCertSign`.
fn ca_path_length(certificate: &X509Certificate) -> Result<Option<u32>> {
    let constraints = certificate
        .basic_constraints()
        .ok()
        .flatten()
        .filter(|extension| extension.critical && extension.value.ca)
        .ok_or("ENROLLMENT_CONFIGURATION")?;
    certificate
        .key_usage()
        .ok()
        .flatten()
        .filter(|extension| extension.value.key_cert_sign())
        .ok_or("ENROLLMENT_CONFIGURATION")?;
    Ok(constraints.value.path_len_constraint)
}

/// RFC 5280 section 4.2.1.9 for the chain installation CA, workload CA, workload certificate. The installation CA
/// must allow at least one intermediate (no limit, or `pathlen` 1 or more); the workload CA must be a CA issued and
/// signed by it, currently valid, that allows none (`pathlen:0`). rustls-webpki reduces a trust anchor to its name
/// and key and does not apply the anchor's own limit, so the controller checks it here, before issuing anything,
/// and OpenSSL-based verifiers accept the same chain.
fn check_chain(workload_ca: &str, installation_ca: &[u8]) -> Result<()> {
    let (workload_der, installation_der) = (
        certificate_der(workload_ca.as_bytes())?,
        certificate_der(installation_ca)?,
    );
    let (_, workload) =
        X509Certificate::from_der(&workload_der).map_err(|_| "ENROLLMENT_CONFIGURATION")?;
    let (_, installation) =
        X509Certificate::from_der(&installation_der).map_err(|_| "ENROLLMENT_CONFIGURATION")?;
    if ca_path_length(&workload)? != Some(0)
        || ca_path_length(&installation)?.is_some_and(|limit| limit < 1)
        || workload.issuer().as_raw() != installation.subject().as_raw()
        || !workload.validity().is_valid()
        || !installation.validity().is_valid()
    {
        return Err("ENROLLMENT_CONFIGURATION");
    }
    workload
        .verify_signature(Some(installation.public_key()))
        .map_err(|_| "ENROLLMENT_CONFIGURATION")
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
    use x509_parser::pem::Pem;

    /// Test-only authorities, generated per run so no key is kept in Git: an installation CA with `pathlen:1`, as
    /// the installer creates it, and a `pathlen:0` serverAuth workload CA it signed.
    struct Authorities {
        root: String,
        workload_ca: String,
        workload_key: String,
    }

    fn authorities() -> &'static Authorities {
        static AUTHORITIES: std::sync::OnceLock<Authorities> = std::sync::OnceLock::new();
        AUTHORITIES.get_or_init(|| {
            let (root, params, key) = authority("Test Installation CA", Some(1), None);
            let issuer = Issuer::new(params, key);
            let workload_key = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256).unwrap();
            let mut params = CertificateParams::new(Vec::<String>::new()).unwrap();
            params
                .distinguished_name
                .push(DnType::CommonName, "FuzzyPeanut Workload CA");
            params.is_ca = IsCa::Ca(rcgen::BasicConstraints::Constrained(0));
            params.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
            params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
            let workload_ca = params.signed_by(&workload_key, &issuer).unwrap().pem();
            Authorities {
                root,
                workload_ca,
                workload_key: workload_key.serialize_pem(),
            }
        })
    }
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
            ca_certificate: authorities().workload_ca.clone(),
            ca_key: authorities().workload_key.clone(),
            trust_ca: authorities().root.as_bytes().to_vec(),
            authorization_origin: "https://authorization:8443/".into(),
            audit_origin: audit.then(|| "https://audit:8443/".into()),
            services_origin: audit.then(|| "https://gateway-services:8445/".into()),
            identity: admission(
                "fp.identity",
                "identity:workload-admission",
                "identity:workload-readiness",
            ),
            audit: audit.then(|| admission("fp.audit", "audit:workload-admission", "audit:write")),
            authorization: None,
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
        let root_pem = certificates(authorities().root.as_bytes());
        let (_, root) = X509Certificate::from_der(&root_pem[0].contents).unwrap();
        // Byte-identical names are what path builders such as rustls-webpki compare.
        assert_eq!(
            leaf.tbs_certificate.issuer.as_raw(),
            ca.tbs_certificate.subject.as_raw()
        );
        leaf.verify_signature(Some(ca.public_key())).unwrap();
        ca.verify_signature(Some(root.public_key())).unwrap();
        // RFC 5280 path length along the whole chain: the root allows the workload CA, which allows no CA below.
        check_chain(&authorities().workload_ca, authorities().root.as_bytes()).unwrap();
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
        assert_eq!(
            file(&first, "gateway-ca.crt"),
            authorities().root.as_bytes()
        );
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
    fn an_application_that_takes_part_in_calls_learns_the_gateways_listener() {
        let issue = |enrollment: &Enrollment| enrollment.issue(IDENTITY, vec!["fp-a".into()], "org-a", false).unwrap();
        let configured = enrollment(true);
        let mut bundle = issue(&configured);
        configured.connect_services(&mut bundle).unwrap();
        let application: Value = serde_json::from_slice(file(&bundle, "application.json")).unwrap();
        assert_eq!(application["services"], json!({"origin":"https://gateway-services:8445"}));
        assert_eq!(application["workloadIdentity"], IDENTITY);
        // An installation without the listener refuses the workload instead of starting one that can never call.
        let without = enrollment(false);
        assert_eq!(without.connect_services(&mut issue(&without)), Err("ENROLLMENT_CONFIGURATION"));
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

    /// A CA certificate with the given path-length limit, signed by `issuer` or self-signed.
    fn authority(
        name: &str,
        limit: Option<u8>,
        issuer: Option<&Issuer<'_, KeyPair>>,
    ) -> (String, CertificateParams, KeyPair) {
        let key = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256).unwrap();
        let mut params = CertificateParams::new(Vec::<String>::new()).unwrap();
        params.distinguished_name.push(DnType::CommonName, name);
        params.is_ca = IsCa::Ca(match limit {
            Some(limit) => rcgen::BasicConstraints::Constrained(limit),
            None => rcgen::BasicConstraints::Unconstrained,
        });
        params.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
        let certificate = match issuer {
            Some(issuer) => params.signed_by(&key, issuer),
            None => params.self_signed(&key),
        }
        .unwrap();
        (certificate.pem(), params, key)
    }

    fn chain(installation_limit: Option<u8>, workload_limit: Option<u8>) -> (String, String) {
        let (root, params, key) = authority("Installation CA", installation_limit, None);
        let issuer = Issuer::new(params, key);
        let (workload, _, _) = authority("FuzzyPeanut Workload CA", workload_limit, Some(&issuer));
        (root, workload)
    }

    #[test]
    fn the_installation_ca_must_allow_the_workload_intermediate() {
        // The test installation CA has pathlen:1, as the installer creates it.
        check_chain(&authorities().workload_ca, authorities().root.as_bytes()).unwrap();
        for limit in [Some(1), Some(2), None] {
            let (root, workload) = chain(limit, Some(0));
            check_chain(&workload, root.as_bytes()).unwrap();
        }
        // pathlen:0 forbids any CA below the installation CA (RFC 5280 4.2.1.9), so the chain is refused.
        let (root, workload) = chain(Some(0), Some(0));
        assert_eq!(
            check_chain(&workload, root.as_bytes()),
            Err("ENROLLMENT_CONFIGURATION")
        );
    }

    #[test]
    fn the_workload_ca_must_be_a_path_length_zero_ca_of_the_installation() {
        for limit in [Some(1), None] {
            let (root, workload) = chain(Some(1), limit);
            assert_eq!(
                check_chain(&workload, root.as_bytes()),
                Err("ENROLLMENT_CONFIGURATION")
            );
        }
        // Issued by a different installation CA.
        let (other, _) = chain(Some(1), Some(0));
        let (_, workload) = chain(Some(1), Some(0));
        assert_eq!(
            check_chain(&workload, other.as_bytes()),
            Err("ENROLLMENT_CONFIGURATION")
        );
        // Not a CA at all.
        let bundle = enrollment(false)
            .issue(IDENTITY, vec!["fp-a".into()], "org", false)
            .unwrap();
        let leaf = String::from_utf8(file(&bundle, "tls.crt").to_vec()).unwrap();
        assert_eq!(
            check_chain(&leaf, authorities().root.as_bytes()),
            Err("ENROLLMENT_CONFIGURATION")
        );
    }

    #[test]
    fn a_database_url_is_added_to_the_enrolled_settings() {
        let mut bundle = enrollment(false).issue(IDENTITY, vec!["fp-a".into()], "org", false).unwrap();
        bundle.set_setting("databaseUrl", json!("postgresql://fp_ax_r:secret@postgres:5432/fp_ax")).unwrap();
        let application: Value = serde_json::from_slice(file(&bundle, "application.json")).unwrap();
        assert_eq!(application["databaseUrl"], "postgresql://fp_ax_r:secret@postgres:5432/fp_ax");
        assert_eq!(application["workloadIdentity"], IDENTITY);
    }

    #[test]
    fn existing_settings_survive_enrollment() {
        let merged = merge_application(
            Some(br#"{"databaseUrl":"postgresql://db/app","workloadIdentity":"stale"}"#),
            br#"{"authorizationOrigin":"https://authorization:8443","workloadIdentity":"fp.workload.x"}"#,
        )
        .unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&merged).unwrap(),
            json!({"databaseUrl":"postgresql://db/app","authorizationOrigin":"https://authorization:8443",
                "workloadIdentity":"fp.workload.x"})
        );
        assert!(merge_application(Some(b"[]"), b"{}").is_err());
    }

    #[test]
    fn a_settings_only_directory_is_not_a_bundle() {
        let root = std::env::temp_dir().join(format!("fp-enroll-{}", random_id().unwrap()));
        let bundle = root.join("bundle");
        assert!(!compose_bundle_present(&bundle).unwrap());
        fs::create_dir_all(&bundle).unwrap();
        assert!(!compose_bundle_present(&bundle).unwrap());
        fs::write(bundle.join(APPLICATION), b"{}").unwrap();
        assert!(!compose_bundle_present(&bundle).unwrap());
        fs::write(bundle.join("tls.crt"), b"operator").unwrap();
        assert!(compose_bundle_present(&bundle).unwrap());
        fs::write(root.join("file"), b"").unwrap();
        assert!(compose_bundle_present(&root.join("file")).is_err());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn the_marker_names_the_execution_that_a_bundle_belongs_to() {
        let root = std::env::temp_dir().join(format!("fp-enroll-{}", random_id().unwrap()));
        assert_eq!(bundles_of(&root, "owner"), Ok(vec![]));
        let identity = |digit: &str| format!("fp.workload.{}", digit.repeat(64));
        for (name, marker) in [(identity("a"), Some("owner")), (identity("b"), Some("other")), (identity("c"), Some("")),
            (identity("d"), None), ("operator".into(), Some("owner"))]
        {
            fs::create_dir_all(root.join(&name)).unwrap();
            if let Some(marker) = marker { fs::write(root.join(&name).join(MARKER), marker).unwrap(); }
        }
        assert_eq!(bundles_of(&root, "owner"), Ok(vec![identity("a")]));
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn settings_set_aside_by_an_interrupted_enrollment_are_put_back_first() {
        let root = std::env::temp_dir().join(format!("fp-enroll-{}", random_id().unwrap()));
        let previous = root.join(".identity.previous");
        fs::create_dir_all(&previous).unwrap();
        fs::write(previous.join(APPLICATION), br#"{"extra":1}"#).unwrap();
        let mut seen = Vec::new();
        with_settings(&root, "identity", |bundle| {
            seen = fs::read(bundle.join(APPLICATION)).unwrap();
            Ok(())
        }).unwrap();
        assert_eq!(seen, br#"{"extra":1}"#);
        assert!(!previous.exists() && root.join("identity").is_dir());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn authorization_binds_the_readiness_key_to_the_plugin_and_others_name_none() {
        let admission = |audience, scope, key_scope| Admission {
            origin: Url::parse("https://authorization.invalid/").unwrap(),
            client: Client::new(),
            audience,
            scope,
            key_scope,
        };
        let authorization = admission(
            "fp.authorization",
            "authorization:workload-admission",
            "authorization:sharing-directory",
        );
        assert_eq!(
            authorization.admission(IDENTITY, "KEY", Some("org.fuzzypeanut.calendar")),
            json!({"action":"admit","issuer":IDENTITY,"scope":"authorization:sharing-directory",
                "publicKey":"KEY","pluginId":"org.fuzzypeanut.calendar"})
        );
        let identity = admission(
            "fp.identity",
            "identity:workload-admission",
            "identity:workload-readiness",
        );
        assert_eq!(
            identity.admission(IDENTITY, "KEY", None),
            json!({"action":"admit","issuer":IDENTITY,"scope":"identity:workload-readiness","publicKey":"KEY"})
        );
    }
}
