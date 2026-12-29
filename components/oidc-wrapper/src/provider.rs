use anyhow::{Result, ensure};
use openidconnect::{
    AccessTokenHash, AuthenticationContextClass, AuthorizationCode, ClientId, ClientSecret, CsrfToken, EndpointMaybeSet,
    EndpointNotSet, EndpointSet, HttpRequest, HttpResponse, IssuerUrl, Nonce, OAuth2TokenResponse,
    PkceCodeChallenge, PkceCodeVerifier, RedirectUrl, TokenResponse,
    core::{CoreAuthPrompt, CoreAuthenticationFlow, CoreClient, CoreProviderMetadata},
};
use reqwest::{Client, Url};
use serde::Deserialize;
use std::{collections::BTreeMap, env, fs, io::Read, net::{IpAddr, SocketAddr}, path::{Path, PathBuf}, time::Duration};

type DiscoveredClient = CoreClient<EndpointSet, EndpointNotSet, EndpointNotSet, EndpointNotSet, EndpointMaybeSet, EndpointMaybeSet>;

pub struct Provider {
    pub issuer: String,
    pub endpoint_reference: Option<String>,
    pub credential_reference: Option<String>,
    pub profile_name: Option<String>,
    client_id: String,
    client_secret: Option<String>,
    redirect_uri: String,
    allowed_origin: String,
    transport: Client,
    /// Authentication context class an administrator step-up requests and requires (FP_OIDC_STEP_UP_ACR).
    step_up_acr: Option<String>,
}

pub struct Flow {
    pub destination: Url,
    pub state: String,
    pub nonce: String,
    pub verifier: String,
}

pub fn fixed_origin(raw: &str) -> Result<Url> {
    let url = Url::parse(raw)?;
    ensure!(url.scheme() == "https" && url.host().is_some() && url.username().is_empty()
        && url.password().is_none() && raw == url.origin().ascii_serialization(),
        "an exact HTTPS origin is required");
    Ok(url)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ProfileCatalog {
    endpoints: BTreeMap<String, ApprovedEndpoint>,
    credentials: BTreeMap<String, PathBuf>,
    profiles: BTreeMap<String, ApprovedProfile>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ApprovedEndpoint {
    issuer: String,
    address: IpAddr,
    ca_file: Option<PathBuf>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ApprovedProfile {
    endpoint_ref: String,
    client_id: String,
    credential_ref: Option<String>,
}

fn read_bounded(path: &Path, max: usize) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    fs::File::open(path)?.take((max + 1) as u64).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= max, "provider configuration exceeds size limit");
    Ok(bytes)
}

fn valid_reference(reference: &str) -> bool {
    (1..=128).contains(&reference.len()) &&
        reference.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
}

impl ProfileCatalog {
    fn resolve(&self, profile: &str) -> Result<(&ApprovedEndpoint, &str, Option<&Path>)> {
        let selected = self.profiles.get(profile).ok_or_else(|| anyhow::anyhow!("unknown approved OIDC profile"))?;
        ensure!(valid_reference(&selected.endpoint_ref) &&
            selected.credential_ref.as_deref().is_none_or(valid_reference), "invalid OIDC profile reference");
        let endpoint = self.endpoints.get(&selected.endpoint_ref)
            .ok_or_else(|| anyhow::anyhow!("unknown approved OIDC endpoint"))?;
        let credential = selected.credential_ref.as_ref().map(|reference| {
            let file = self.credentials.get(reference)
                .ok_or_else(|| anyhow::anyhow!("unknown OIDC credential reference"))?;
            ensure!(file.is_absolute(), "OIDC credential reference requires an absolute mounted file path");
            Ok::<_,anyhow::Error>(file.as_path())
        }).transpose()?;
        Ok((endpoint, &selected.client_id, credential))
    }
}

impl Provider {
    pub fn load(browser: &Url) -> Result<Self> {
        if let Ok(path) = env::var("FP_OIDC_PROFILE_CATALOG_FILE") {
            let contents = read_bounded(Path::new(&path), 65536)?;
            let catalog: ProfileCatalog = serde_json::from_slice(&contents)
                .map_err(|_| anyhow::anyhow!("invalid OIDC profile catalog"))?;
            let profile = env::var("FP_OIDC_PROFILE")?;
            let (endpoint, client_id, credential) = catalog.resolve(&profile)?;
            let selected = &catalog.profiles[&profile];
            let mut provider = Self::from_approved(browser, endpoint, client_id, credential)?;
            provider.endpoint_reference = Some(selected.endpoint_ref.clone());
            provider.credential_reference = selected.credential_ref.clone();
            provider.profile_name = Some(profile);
            return Ok(provider);
        }
        let endpoint = ApprovedEndpoint {
            issuer: env::var("FP_OIDC_ISSUER")?,
            address: env::var("FP_OIDC_APPROVED_IP")?.parse()?,
            ca_file: env::var_os("FP_OIDC_CA_FILE").map(PathBuf::from),
        };
        let credential = env::var_os("FP_OIDC_CLIENT_SECRET_FILE").map(PathBuf::from);
        Self::from_approved(browser, &endpoint, &env::var("FP_OIDC_CLIENT_ID")?, credential.as_deref())
    }

    fn from_approved(browser: &Url, endpoint: &ApprovedEndpoint, client_id: &str, credential: Option<&Path>) -> Result<Self> {
        let url = Url::parse(&endpoint.issuer)?;
        ensure!(url.scheme() == "https" && url.host().is_some() && url.username().is_empty()
            && url.password().is_none() && url.query().is_none() && url.fragment().is_none(),
            "invalid provider issuer URL");
        let allowed_origin = url.origin().ascii_serialization();
        let host = url.domain().ok_or_else(|| anyhow::anyhow!("OIDC issuer requires a DNS name"))?;
        let port = url.port_or_known_default().ok_or_else(|| anyhow::anyhow!("missing issuer port"))?;
        let mut transport = Client::builder().https_only(true).no_proxy()
            .redirect(reqwest::redirect::Policy::none()).timeout(COMPLETE_TIME)
            .resolve(host, SocketAddr::new(endpoint.address, port));
        if let Some(path) = &endpoint.ca_file {
            transport = transport.tls_built_in_root_certs(false)
                .add_root_certificate(reqwest::Certificate::from_pem(&fs::read(path)?)?);
        }
        let client_secret = credential.map(|path| {
            let secret = String::from_utf8(read_bounded(path, 16384)?)?;
            ensure!(!secret.trim_end().is_empty(), "empty OIDC client secret");
            Ok::<_,anyhow::Error>(secret.trim_end().to_owned())
        }).transpose()?;
        ensure!(!client_id.is_empty() && client_id.len() <= 512, "invalid client ID");
        let redirect_uri = browser.join("/api/v1/auth/oidc/callback")?.to_string();
        Ok(Self { issuer:endpoint.issuer.clone(), endpoint_reference:None, credential_reference:None, profile_name:None,
            client_id:client_id.to_owned(),client_secret,redirect_uri,allowed_origin,transport:transport.build()?,
            step_up_acr:env::var("FP_OIDC_STEP_UP_ACR").ok().filter(|value| !value.is_empty()) })
    }

    /// Stable identifier of this deployment profile: the same configuration yields the same ID across restarts,
    /// and any change to the provider ID, profile name, issuer, references or client ID yields a new one.
    pub fn profile_id(&self, provider_id: &str) -> uuid::Uuid {
        profile_id(&[provider_id, self.profile_name.as_deref().unwrap_or(""), &self.issuer,
            self.endpoint_reference.as_deref().unwrap_or(""), self.credential_reference.as_deref().unwrap_or(""),
            &self.client_id])
    }

    fn approved(&self, url: &Url) -> bool {
        approved(&self.allowed_origin, url)
    }

    async fn send(transport: Client, allowed_origin: String, request: HttpRequest) -> Result<HttpResponse> {
        let url = Url::parse(&request.uri().to_string())?;
        ensure!(approved(&allowed_origin, &url), "unapproved provider destination");
        let (parts, body) = request.into_parts();
        let mut result = transport.request(parts.method,url).headers(parts.headers)
            .body(body).send().await?;
        ensure!(!result.status().is_redirection(),"provider redirect rejected");
        let mut response = openidconnect::http::Response::builder().status(result.status());
        *response.headers_mut().ok_or_else(|| anyhow::anyhow!("cannot construct response"))? = result.headers().clone();
        let mut buffer = Vec::new();
        while let Some(chunk) = result.chunk().await? {
            ensure!(buffer.len() + chunk.len() <= 262_144,"provider response exceeds limit");
            buffer.extend_from_slice(&chunk);
        }
        Ok(response.body(buffer)?)
    }

    fn http_client(&self) -> impl Fn(HttpRequest) -> std::pin::Pin<Box<dyn std::future::Future<Output = std::io::Result<HttpResponse>> + Send>> + Send + Sync + use<> {
        let transport = self.transport.clone();
        let allowed_origin = self.allowed_origin.clone();
        move |request| {
            let response = Self::send(transport.clone(), allowed_origin.clone(), request);
            Box::pin(async move { response.await.map_err(std::io::Error::other) })
        }
    }

    async fn discover(&self) -> Result<DiscoveredClient> {
        let send = self.http_client();
        let metadata = CoreProviderMetadata::discover_async(IssuerUrl::new(self.issuer.clone())?,&send).await?;
        ensure!(self.approved(metadata.authorization_endpoint().url()),"unapproved authorization destination");
        let token = metadata.token_endpoint().ok_or_else(|| anyhow::anyhow!("provider lacks token endpoint"))?;
        ensure!(self.approved(token.url()),"unapproved token destination");
        let client = CoreClient::from_provider_metadata(metadata,ClientId::new(self.client_id.clone()),
            self.client_secret.clone().map(ClientSecret::new))
            .set_redirect_uri(RedirectUrl::new(self.redirect_uri.clone())?);
        Ok(client)
    }

    pub async fn validate(&self) -> Result<()> {
        self.discover().await?;
        Ok(())
    }

    pub async fn begin(&self, step_up: bool) -> Result<Flow> {
        let client = self.discover().await?;
        let (challenge,verifier) = PkceCodeChallenge::new_random_sha256();
        let mut request = client.authorize_url(CoreAuthenticationFlow::AuthorizationCode,
            CsrfToken::new_random,Nonce::new_random).set_pkce_challenge(challenge);
        if step_up {
            // PRD 0041 administrator step-up: a fresh sign-in whose auth_time the callback verifies.
            request = request.add_prompt(CoreAuthPrompt::Login).set_max_age(Duration::from_secs(STEP_UP_MAX_AGE as u64));
            if let Some(acr) = &self.step_up_acr {
                request = request.add_auth_context_value(AuthenticationContextClass::new(acr.clone()));
            }
        }
        let (destination,state,nonce) = request.url();
        Ok(Flow { destination,state:state.secret().clone(),nonce:nonce.secret().clone(),verifier:verifier.secret().clone() })
    }

    pub async fn complete(&self, code: String, nonce: String, verifier: String) -> Result<Verified> {
        let client = self.discover().await?;
        let send = self.http_client();
        let tokens = client.exchange_code(AuthorizationCode::new(code))?
            .set_pkce_verifier(PkceCodeVerifier::new(verifier)).request_async(&send).await?;
        let token = tokens.id_token().ok_or_else(|| anyhow::anyhow!("ID token required"))?;
        let validator = client.id_token_verifier();
        let claims = token.claims(&validator,&Nonce::new(nonce))?;
        if let Some(hash) = claims.access_token_hash() {
            let actual = AccessTokenHash::from_token(tokens.access_token(),token.signing_alg()?,token.signing_key(&validator)?)?;
            ensure!(actual == *hash,"access token hash mismatch");
        }
        let subject = claims.subject().as_str();
        ensure!(!subject.is_empty() && subject.len() <= 255 && !subject.chars().any(char::is_control),"invalid subject");
        let amr: Vec<String> = claims.auth_method_refs().map(|methods| methods.iter().map(|method| method.to_string()).collect())
            .unwrap_or_default();
        let acr = claims.auth_context_ref().map(|value| value.to_string());
        Ok(Verified { subject:subject.to_owned(), auth_time:claims.auth_time().map(|time| time.timestamp()),
            mfa:mfa_reported(&amr,acr.as_deref(),self.step_up_acr.as_deref()), acr })
    }

    /// Whether a verified sign-in satisfies the administrator step-up: authenticated at most STEP_UP_MAX_AGE seconds
    /// ago and, when the profile names one, at the required authentication context class.
    pub fn step_up_satisfied(&self, verified: &Verified, now: i64) -> bool {
        verified.auth_time.is_some_and(|time| time <= now + 30 && now - time <= STEP_UP_MAX_AGE)
            && self.step_up_acr.as_deref().is_none_or(|required| verified.acr.as_deref() == Some(required))
    }
}

/// How long the provider has in all to confirm a sign-in: its discovery document, its keys and the exchange of the code.
/// Identity has what is left of ANSWER_TIME, at least three seconds. That stays below the ten seconds that the Gateway
/// waits, so the member learns that the provider was too slow.
pub const COMPLETE_TIME: Duration = Duration::from_secs(6);

/// Maximum age, in seconds, of the IdP authentication an administrator step-up accepts (PRD 0041).
pub const STEP_UP_MAX_AGE: i64 = 300;

/// What the adapter learned from a validated ID token.
pub struct Verified {
    pub subject: String,
    pub auth_time: Option<i64>,
    pub acr: Option<String>,
    /// The IdP reported multi-factor authentication: `amr` names `mfa` or two or more methods (RFC 8176), or the
    /// token carries the step-up `acr` the profile requires. Only shown to the administrator; MFA is the IdP's policy.
    pub mfa: bool,
}

fn mfa_reported(amr: &[String], acr: Option<&str>, required_acr: Option<&str>) -> bool {
    let mut methods: Vec<&str> = amr.iter().map(String::as_str).collect();
    methods.sort_unstable();
    methods.dedup();
    methods.contains(&"mfa") || methods.len() >= 2 || required_acr.is_some_and(|required| acr == Some(required))
}

fn approved(origin: &str, url: &Url) -> bool {
    url.origin().ascii_serialization() == origin
        && url.username().is_empty() && url.password().is_none() && url.fragment().is_none()
}

/// A name-based UUID (version 8, RFC 9562) over the length-prefixed fields' SHA-256 digest.
fn profile_id(fields: &[&str]) -> uuid::Uuid {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    hash.update(b"fuzzypeanut.oidc-profile.v1");
    for field in fields {
        hash.update((field.len() as u64).to_be_bytes());
        hash.update(field.as_bytes());
    }
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&hash.finalize()[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x80;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    uuid::Uuid::from_bytes(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn catalog(value: serde_json::Value) -> Result<ProfileCatalog> {
        Ok(serde_json::from_value(value)?)
    }

    fn fixture() -> serde_json::Value {
        serde_json::json!({
            "endpoints": {"primary": {"issuer": "https://idp.example/oidc", "address": "192.0.2.1"}},
            "credentials": {"client": "/run/secrets/client"},
            "profiles": {"configured": {"endpointRef": "primary", "clientId": "fp", "credentialRef": "client"}}
        })
    }

    #[test]
    fn profile_id_is_stable_and_sensitive_to_every_field() {
        let base = ["oidc", "configured", "https://idp.example/oidc", "primary", "client", "fp"];
        let id = profile_id(&base);
        assert_eq!(id, profile_id(&base));
        assert_eq!(id.get_version_num(), 8);
        for index in 0..base.len() {
            let mut changed = base;
            changed[index] = "other";
            assert_ne!(id, profile_id(&changed), "field {index} must change the profile ID");
        }
        // Length prefixes keep field boundaries distinct.
        assert_ne!(profile_id(&["ab", "c"]), profile_id(&["a", "bc"]));
    }

    #[test]
    fn catalog_rejects_unapproved_references_and_inline_secrets() {
        let approved = catalog(fixture()).unwrap();
        assert!(approved.resolve("configured").is_ok());
        assert!(approved.resolve("missing").is_err());
        let mut unknown_endpoint = fixture();
        unknown_endpoint["profiles"]["configured"]["endpointRef"] = "foreign".into();
        assert!(catalog(unknown_endpoint).unwrap().resolve("configured").is_err());
        let mut unknown_credential = fixture();
        unknown_credential["profiles"]["configured"]["credentialRef"] = "missing".into();
        assert!(catalog(unknown_credential).unwrap().resolve("configured").is_err());
        let mut relative = fixture();
        relative["credentials"]["client"] = "secrets/client".into();
        assert!(catalog(relative).unwrap().resolve("configured").is_err());
        let mut inline = fixture();
        inline["profiles"]["configured"]["secret"] = "inline".into();
        assert!(catalog(inline).is_err());
        let mut address = fixture();
        address["profiles"]["configured"]["issuer"] = "https://other.example".into();
        assert!(catalog(address).is_err());
    }

    #[test]
    fn plain_http_and_credentialed_issuers_are_rejected() {
        let browser = Url::parse("https://fp.example").unwrap();
        for issuer in ["http://idp.example/oidc", "https://user:pass@idp.example/oidc", "https://192.0.2.1/oidc"] {
            let endpoint = ApprovedEndpoint { issuer: issuer.into(), address: "192.0.2.1".parse().unwrap(), ca_file: None };
            assert!(Provider::from_approved(&browser, &endpoint, "fp", None).is_err(), "{issuer}");
        }
    }

    #[test]
    fn mfa_is_reported_by_amr_or_the_required_acr() {
        let amr = |values: &[&str]| values.iter().map(|value| value.to_string()).collect::<Vec<_>>();
        assert!(mfa_reported(&amr(&["mfa"]), None, None));
        assert!(mfa_reported(&amr(&["pwd", "otp"]), None, None));
        assert!(!mfa_reported(&amr(&["pwd"]), None, None));
        assert!(!mfa_reported(&amr(&["pwd", "pwd"]), None, None));
        assert!(!mfa_reported(&[], Some("1"), None), "an acr without a configured requirement says nothing");
        assert!(mfa_reported(&[], Some("gold"), Some("gold")));
        assert!(!mfa_reported(&[], Some("silver"), Some("gold")));
    }
}
