//! Reads a source's index and artifacts (PRD 0031 S-4, S-7): a static HTTPS source, an OCI registry named by
//! the index, or a local directory under the sources root.
//!
//! The egress rules are enforced here, not left to the network: only allowed host names are resolved, every
//! resolved address is checked and the connection uses only the checked addresses, private and reserved ranges
//! are refused unless the source is marked private, redirects are followed at most three times and only to
//! allowed hosts, and there is no proxy and no cookie store. Every request carries only `Host`, a constant
//! `User-Agent`, `Accept`, `Range` and, on registries that ask for one, an anonymous bearer token.

use reqwest::{
    StatusCode, Url,
    dns::{Addrs, Name, Resolve, Resolving},
    header::{self, HeaderMap, HeaderValue},
};
use ring::digest::{Context, SHA256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fmt, fs,
    io::{Read, Seek, SeekFrom, Write},
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

pub const USER_AGENT: &str = "FuzzyPeanut";
const MAX_REDIRECTS: usize = 3;
const MAX_TOKEN_BYTES: usize = 64 * 1024;
const OCI_MANIFESTS: &str = "application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, \
    application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json";

type Result<T> = std::result::Result<T, &'static str>;

/// Where a source is read from, as configured by the operator.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Base {
    /// `https://host[:port]/path/`.
    Https(Url),
    /// `file:///sources/<name>/`, a directory directly under the sources root.
    Local(PathBuf),
}

fn host_name(host: &str) -> bool {
    host.len() <= 253
        && host.contains('.')
        && host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        })
        && !host
            .rsplit('.')
            .next()
            .is_some_and(|tld| tld.bytes().all(|byte| byte.is_ascii_digit()))
}

/// Parses a configured source location. HTTPS sources name a host, never an address; local sources are one
/// directory directly under `root`.
pub fn parse_base(location: &str, root: &Path) -> Result<Base> {
    if location.len() > 256 {
        return Err("INVALID_SOURCE");
    }
    if let Some(path) = location.strip_prefix("file://") {
        let name = path
            .strip_prefix(root.to_str().ok_or("INVALID_SOURCE")?)
            .and_then(|rest| rest.strip_prefix('/'))
            .and_then(|rest| rest.strip_suffix('/'))
            .ok_or("INVALID_SOURCE")?;
        if name.is_empty()
            || name.len() > 63
            || name.starts_with('.')
            || !name.bytes().all(|byte| {
                byte.is_ascii_lowercase() || byte.is_ascii_digit() || b"._-".contains(&byte)
            })
        {
            return Err("INVALID_SOURCE");
        }
        return Ok(Base::Local(root.join(name)));
    }
    let url = Url::parse(location).map_err(|_| "INVALID_SOURCE")?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.path().ends_with('/')
        || url.as_str() != location
        || !domain(&url).is_some_and(host_name)
    {
        return Err("INVALID_SOURCE");
    }
    Ok(Base::Https(url))
}

/// The host of a URL when it is a name rather than an address literal.
fn domain(url: &Url) -> Option<&str> {
    url.host_str()
        .filter(|host| !host.starts_with('[') && host.parse::<Ipv4Addr>().is_err())
}

/// An address the fetcher may connect to. Loopback, link-local (including cloud metadata), multicast,
/// documentation, benchmarking, translation and other reserved ranges are always refused. Private ranges
/// (RFC 1918, shared address space, unique local) are allowed only for a source marked private.
pub fn address_allowed(address: IpAddr, private: bool) -> bool {
    match address {
        IpAddr::V4(v4) => v4_allowed(v4, private),
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => v4_allowed(v4, private),
            None => v6_allowed(v6, private),
        },
    }
}

fn v4_allowed(address: Ipv4Addr, private: bool) -> bool {
    let [a, b, c, _] = address.octets();
    let reserved = a == 0
        || a == 127
        || a >= 224
        || (a == 169 && b == 254)
        || (a == 192 && b == 0 && c == 0)
        || (a == 192 && b == 0 && c == 2)
        || (a == 198 && (b & 0xfe) == 18)
        || (a == 198 && b == 51 && c == 100)
        || (a == 203 && b == 0 && c == 113)
        || (a == 192 && b == 88 && c == 99);
    let internal = a == 10
        || (a == 172 && (b & 0xf0) == 16)
        || (a == 192 && b == 168)
        || (a == 100 && (b & 0xc0) == 64);
    !reserved && (private || !internal)
}

fn v6_allowed(address: Ipv6Addr, private: bool) -> bool {
    let segments = address.segments();
    let reserved = address.is_unspecified()
        || address.is_loopback()
        || address.is_multicast()
        || (segments[0] & 0xffc0) == 0xfe80
        || (segments[0] & 0xffc0) == 0xfec0
        || (segments[0] == 0x2001 && segments[1] == 0x0db8)
        || (segments[0] == 0x2001 && segments[1] < 0x0200)
        || segments[0] == 0x2002
        || (segments[0] == 0x0064 && segments[1] == 0xff9b)
        || (segments[0] == 0x0100 && segments[1..4] == [0, 0, 0])
        || segments[..6] == [0; 6]
        || (segments[0] & 0xfff0) == 0x3ff0;
    let internal = (segments[0] & 0xfe00) == 0xfc00;
    !reserved && (private || !internal)
}

/// Raised by the resolver for a host or address outside the allowed set.
#[derive(Debug)]
struct Denied;

impl fmt::Display for Denied {
    fn fmt(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("SOURCE_HOST_DENIED")
    }
}

impl std::error::Error for Denied {}

/// Resolves only allowed host names and returns only checked addresses, so the connection is made to an
/// address that was checked rather than to a second, unchecked answer.
struct Resolver {
    hosts: Arc<BTreeSet<String>>,
    private: bool,
}

impl Resolve for Resolver {
    fn resolve(&self, name: Name) -> Resolving {
        let host = name.as_str().to_ascii_lowercase();
        let (hosts, private) = (self.hosts.clone(), self.private);
        Box::pin(async move {
            if !hosts.contains(&host) {
                return Err(Box::new(Denied) as Box<dyn std::error::Error + Send + Sync>);
            }
            let addresses: Vec<SocketAddr> =
                tokio::net::lookup_host((host.as_str(), 0)).await?.collect();
            if addresses.is_empty()
                || addresses
                    .iter()
                    .any(|address| !address_allowed(address.ip(), private))
            {
                return Err(Box::new(Denied) as Box<dyn std::error::Error + Send + Sync>);
            }
            Ok(Box::new(addresses.into_iter()) as Addrs)
        })
    }
}

fn denied(error: &reqwest::Error) -> bool {
    let mut cause: Option<&(dyn std::error::Error + 'static)> = Some(error);
    while let Some(current) = cause {
        if current.is::<Denied>() {
            return true;
        }
        cause = current.source();
    }
    false
}

fn failure(error: &reqwest::Error) -> &'static str {
    if denied(error) {
        "SOURCE_HOST_DENIED"
    } else {
        "SOURCE_UNAVAILABLE"
    }
}

/// The host of an HTTPS URL the fetcher may request, or `SOURCE_HOST_DENIED`.
pub fn allowed_host<'a>(url: &'a Url, hosts: &BTreeSet<String>) -> Result<&'a str> {
    match domain(url) {
        Some(host)
            if url.scheme() == "https"
                && url.username().is_empty()
                && url.password().is_none()
                && hosts.contains(host) =>
        {
            Ok(host)
        }
        _ => Err("SOURCE_HOST_DENIED"),
    }
}

/// The host part of an OCI repository reference (`host[:port]/path`).
pub fn repository_host(repository: &str) -> Option<&str> {
    let authority = repository.split_once('/')?.0;
    Some(
        authority
            .split_once(':')
            .map_or(authority, |(host, _)| host),
    )
}

/// An HTTPS client confined to `hosts`.
pub struct Http {
    client: reqwest::Client,
    hosts: Arc<BTreeSet<String>>,
}

impl Http {
    pub fn new(hosts: BTreeSet<String>, private: bool, extra_root: Option<&[u8]>) -> Result<Self> {
        let hosts = Arc::new(hosts);
        let mut builder = reqwest::Client::builder()
            .https_only(true)
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .referer(false)
            .user_agent(USER_AGENT)
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(30))
            .pool_max_idle_per_host(1)
            .dns_resolver(Arc::new(Resolver {
                hosts: hosts.clone(),
                private,
            }));
        if let Some(pem) = extra_root {
            let roots =
                reqwest::Certificate::from_pem_bundle(pem).map_err(|_| "SOURCE_CA_INVALID")?;
            if roots.is_empty() {
                return Err("SOURCE_CA_INVALID");
            }
            for root in roots {
                builder = builder.add_root_certificate(root);
            }
        }
        Ok(Self {
            client: builder.build().map_err(|_| "SOURCE_UNAVAILABLE")?,
            hosts,
        })
    }

    /// GET `url`, following at most three redirects to allowed hosts when `follow` is set. A token is sent
    /// only to the host it was issued for.
    async fn get(
        &self,
        mut url: Url,
        accept: &str,
        range: Option<u64>,
        token: Option<&str>,
        follow: bool,
    ) -> Result<(Url, reqwest::Response)> {
        let origin = allowed_host(&url, &self.hosts)?.to_owned();
        for hop in 0..=MAX_REDIRECTS {
            let host = allowed_host(&url, &self.hosts)?;
            let mut headers = HeaderMap::new();
            headers.insert(
                header::ACCEPT,
                HeaderValue::from_str(accept).map_err(|_| "SOURCE_UNAVAILABLE")?,
            );
            if let Some(offset) = range.filter(|offset| *offset > 0) {
                headers.insert(
                    header::RANGE,
                    HeaderValue::from_str(&format!("bytes={offset}-"))
                        .map_err(|_| "SOURCE_UNAVAILABLE")?,
                );
            }
            if let Some(token) = token.filter(|_| host == origin) {
                headers.insert(
                    header::AUTHORIZATION,
                    HeaderValue::from_str(&format!("Bearer {token}"))
                        .map_err(|_| "SOURCE_UNAVAILABLE")?,
                );
            }
            let response = self
                .client
                .get(url.clone())
                .headers(headers)
                .send()
                .await
                .map_err(|error| failure(&error))?;
            if !response.status().is_redirection() || response.status() == StatusCode::NOT_MODIFIED
            {
                return Ok((url, response));
            }
            if !follow || hop == MAX_REDIRECTS {
                return Err("SOURCE_HOST_DENIED");
            }
            let location = response
                .headers()
                .get(header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .ok_or("SOURCE_UNAVAILABLE")?;
            url = url.join(location).map_err(|_| "SOURCE_HOST_DENIED")?;
        }
        Err("SOURCE_HOST_DENIED")
    }

    /// Reads at most `limit` + 1 bytes of a successful response, so an oversized body is detected without
    /// reading it all.
    async fn bounded(mut response: reqwest::Response, limit: usize) -> Result<Vec<u8>> {
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|error| failure(&error))? {
            let room = (limit + 1).saturating_sub(body.len());
            body.extend_from_slice(&chunk[..chunk.len().min(room)]);
            if body.len() > limit {
                break;
            }
        }
        Ok(body)
    }
}

/// One artifact to download: its digest, its exact size or, when `exact` is false, its maximum size, and for an
/// image artifact the OCI repository and endpoint it can be fetched from.
#[derive(Clone, Debug)]
pub struct Artifact {
    pub hex: String,
    pub size: u64,
    pub exact: bool,
    pub image: Option<(String, Endpoint)>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Endpoint {
    Manifest,
    Blob,
}

/// Accumulates one download into `<hex>.partial`, hashing as it writes, and enforces the size.
pub struct Sink {
    file: fs::File,
    partial: PathBuf,
    complete: PathBuf,
    digest: Context,
    written: u64,
    size: u64,
    exact: bool,
    progress: Arc<AtomicU64>,
}

impl Sink {
    /// Opens or resumes `<hex>.partial` in `dir`. A resumed prefix is hashed again from the file, never trusted.
    /// Returns None when `<hex>` is already complete in `dir`.
    pub fn open(dir: &Path, artifact: &Artifact, progress: Arc<AtomicU64>) -> Result<Option<Self>> {
        let complete = dir.join(&artifact.hex);
        if fs::symlink_metadata(&complete).is_ok_and(|metadata| metadata.is_file()) {
            return Ok(None);
        }
        let partial = dir.join(format!("{}.partial", artifact.hex));
        let mut file = fs::OpenOptions::new()
            .read(true)
            .append(true)
            .create(true)
            .open(&partial)
            .map_err(|_| "STORAGE_UNAVAILABLE")?;
        let mut digest = Context::new(&SHA256);
        let mut written = file.metadata().map_err(|_| "STORAGE_UNAVAILABLE")?.len();
        if written > artifact.size {
            file.set_len(0).map_err(|_| "STORAGE_UNAVAILABLE")?;
            written = 0;
        }
        file.seek(SeekFrom::Start(0))
            .map_err(|_| "STORAGE_UNAVAILABLE")?;
        let mut buffer = vec![0u8; 65536];
        let mut seen = 0u64;
        while seen < written {
            let count = file.read(&mut buffer).map_err(|_| "STORAGE_UNAVAILABLE")?;
            if count == 0 {
                break;
            }
            digest.update(&buffer[..count]);
            seen += count as u64;
        }
        if seen != written {
            return Err("STORAGE_UNAVAILABLE");
        }
        progress.fetch_add(written, Ordering::Relaxed);
        Ok(Some(Self {
            file,
            partial,
            complete,
            digest,
            written,
            size: artifact.size,
            exact: artifact.exact,
            progress,
        }))
    }

    pub fn offset(&self) -> u64 {
        self.written
    }

    /// Starts again from the first byte, when a server ignored the range request.
    fn restart(&mut self) -> Result<()> {
        self.file.set_len(0).map_err(|_| "STORAGE_UNAVAILABLE")?;
        self.progress.fetch_sub(self.written, Ordering::Relaxed);
        self.digest = Context::new(&SHA256);
        self.written = 0;
        Ok(())
    }

    fn push(&mut self, bytes: &[u8]) -> Result<()> {
        if self.written + bytes.len() as u64 > self.size {
            self.discard();
            return Err("ARTIFACT_TOO_LARGE");
        }
        self.file
            .write_all(bytes)
            .map_err(|_| "STORAGE_UNAVAILABLE")?;
        self.digest.update(bytes);
        self.written += bytes.len() as u64;
        self.progress
            .fetch_add(bytes.len() as u64, Ordering::Relaxed);
        Ok(())
    }

    fn digest_matches(&self, hex: &str) -> bool {
        self.digest
            .clone()
            .finish()
            .as_ref()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
            == hex
    }

    fn discard(&self) {
        let _ = fs::remove_file(&self.partial);
    }

    /// Completes a resumed file that already holds every byte, or empties it for a fresh download.
    fn complete_or_restart(mut self, hex: &str) -> Result<()> {
        if self.digest_matches(hex) {
            return self.finish(hex);
        }
        self.restart()?;
        Err("SOURCE_UNAVAILABLE")
    }

    /// Completes the download: the size must be exact (or within the maximum) and the digest must match, and
    /// only then is `<hex>.partial` renamed to `<hex>`. A short body keeps the partial file for a retry.
    fn finish(mut self, hex: &str) -> Result<()> {
        if self.written < self.size && self.exact {
            return Err("SOURCE_UNAVAILABLE");
        }
        if !self.digest_matches(hex) {
            self.discard();
            return Err("ARTIFACT_MISMATCH");
        }
        self.file.flush().map_err(|_| "STORAGE_UNAVAILABLE")?;
        self.file.sync_all().map_err(|_| "STORAGE_UNAVAILABLE")?;
        fs::rename(&self.partial, &self.complete).map_err(|_| "STORAGE_UNAVAILABLE")
    }
}

/// A bearer challenge's realm and the parameters to send back to it.
#[derive(Debug, Eq, PartialEq)]
pub struct Challenge {
    pub realm: String,
    pub params: Vec<(String, String)>,
}

/// Parses `WWW-Authenticate: Bearer realm="…",service="…",scope="…"`.
pub fn bearer_challenge(value: &str) -> Option<Challenge> {
    let rest = value
        .trim()
        .strip_prefix("Bearer ")
        .or_else(|| value.trim().strip_prefix("bearer "))?;
    let mut fields = BTreeMap::new();
    let mut rest = rest.trim();
    while !rest.is_empty() {
        let (name, after) = rest.split_once('=')?;
        let after = after.strip_prefix('"')?;
        let (value, tail) = after.split_once('"')?;
        if value.contains('\\')
            || fields
                .insert(name.trim().to_ascii_lowercase(), value.to_owned())
                .is_some()
        {
            return None;
        }
        rest = tail
            .trim_start()
            .strip_prefix(',')
            .unwrap_or(tail)
            .trim_start();
    }
    let realm = fields.remove("realm")?;
    let params = ["service", "scope"]
        .into_iter()
        .filter_map(|name| {
            fields
                .get(name)
                .map(|value| (name.to_owned(), value.clone()))
        })
        .collect();
    Some(Challenge { realm, params })
}

/// A configured source, opened for one fetch.
pub enum Source {
    Remote {
        base: Url,
        http: Http,
        tokens: BTreeMap<String, String>,
    },
    Local {
        dir: PathBuf,
    },
}

impl Source {
    /// Opens a source. `hosts` are the hosts a package fetch may contact beyond the source's own.
    pub fn open(
        base: &Base,
        root: &Path,
        private: bool,
        hosts: BTreeSet<String>,
        extra_root: Option<&[u8]>,
    ) -> Result<Self> {
        match base {
            Base::Https(url) => {
                let mut allowed = hosts;
                allowed.insert(url.host_str().ok_or("INVALID_SOURCE")?.to_owned());
                Ok(Self::Remote {
                    base: url.clone(),
                    http: Http::new(allowed, private, extra_root)?,
                    tokens: BTreeMap::new(),
                })
            }
            Base::Local(dir) => {
                // A local source must stay inside the sources root after symbolic links are resolved.
                let root = root.canonicalize().map_err(|_| "SOURCE_UNAVAILABLE")?;
                let dir = dir.canonicalize().map_err(|_| "SOURCE_UNAVAILABLE")?;
                if !dir.starts_with(&root) || dir == root {
                    return Err("SOURCE_HOST_DENIED");
                }
                Ok(Self::Local { dir })
            }
        }
    }

    fn local_file(dir: &Path, relative: &str) -> Result<fs::File> {
        let path = dir
            .join(relative)
            .canonicalize()
            .map_err(|_| "SOURCE_UNAVAILABLE")?;
        if !path.starts_with(dir) {
            return Err("SOURCE_HOST_DENIED");
        }
        let file = fs::File::open(&path).map_err(|_| "SOURCE_UNAVAILABLE")?;
        if !file.metadata().map_err(|_| "SOURCE_UNAVAILABLE")?.is_file() {
            return Err("SOURCE_UNAVAILABLE");
        }
        Ok(file)
    }

    /// The index bytes, at most one byte past the index limit. Index requests are never redirected.
    pub async fn index(&self) -> Result<Vec<u8>> {
        let limit = crate::source::MAX_BYTES;
        match self {
            Self::Local { dir } => {
                let mut bytes = Vec::new();
                Self::local_file(dir, "index.json")?
                    .take(limit as u64 + 1)
                    .read_to_end(&mut bytes)
                    .map_err(|_| "SOURCE_UNAVAILABLE")?;
                Ok(bytes)
            }
            Self::Remote { base, http, .. } => {
                let url = base.join("index.json").map_err(|_| "INVALID_SOURCE")?;
                let (_, response) = http.get(url, "application/json", None, None, false).await?;
                if response.status() != StatusCode::OK {
                    return Err("SOURCE_UNAVAILABLE");
                }
                Http::bounded(response, limit).await
            }
        }
    }

    /// Downloads `artifact` into `dir/<hex>`, resuming `dir/<hex>.partial`. A static source serves blobs under
    /// `blobs/sha256/<hex>`; an image artifact it does not have is fetched from its OCI registry.
    pub async fn fetch(
        &mut self,
        artifact: &Artifact,
        dir: &Path,
        progress: Arc<AtomicU64>,
    ) -> Result<()> {
        let Some(mut sink) = Sink::open(dir, artifact, progress)? else {
            return Ok(());
        };
        // Every byte arrived before an interruption, but the file was not yet renamed.
        if artifact.exact && sink.offset() == artifact.size {
            return sink.complete_or_restart(&artifact.hex);
        }
        let relative = format!("blobs/sha256/{}", artifact.hex);
        match self {
            Self::Local { dir: source } => {
                let mut file = Self::local_file(source, &relative)?;
                let length = file.metadata().map_err(|_| "SOURCE_UNAVAILABLE")?.len();
                if length > artifact.size || (artifact.exact && length != artifact.size) {
                    sink.discard();
                    return Err(if length > artifact.size {
                        "ARTIFACT_TOO_LARGE"
                    } else {
                        "ARTIFACT_MISMATCH"
                    });
                }
                file.seek(SeekFrom::Start(sink.offset()))
                    .map_err(|_| "SOURCE_UNAVAILABLE")?;
                let mut buffer = vec![0u8; 65536];
                loop {
                    let count = file.read(&mut buffer).map_err(|_| "SOURCE_UNAVAILABLE")?;
                    if count == 0 {
                        break;
                    }
                    sink.push(&buffer[..count])?;
                }
                sink.finish(&artifact.hex)
            }
            Self::Remote { base, http, tokens } => {
                let url = base.join(&relative).map_err(|_| "INVALID_SOURCE")?;
                let (_, response) = http
                    .get(url, "*/*", Some(sink.offset()), None, true)
                    .await?;
                if response.status() != StatusCode::NOT_FOUND || artifact.image.is_none() {
                    return Self::stream(response, sink, &artifact.hex).await;
                }
                let (repository, endpoint) = artifact.image.as_ref().ok_or("SOURCE_UNAVAILABLE")?;
                let (authority, name) = repository.split_once('/').ok_or("ARTIFACT_MISMATCH")?;
                let kind = if *endpoint == Endpoint::Manifest {
                    "manifests"
                } else {
                    "blobs"
                };
                let url = Url::parse(&format!(
                    "https://{authority}/v2/{name}/{kind}/sha256:{}",
                    artifact.hex
                ))
                .map_err(|_| "SOURCE_HOST_DENIED")?;
                let accept = if *endpoint == Endpoint::Manifest {
                    OCI_MANIFESTS
                } else {
                    "*/*"
                };
                let token = tokens.get(repository).cloned();
                let (_, mut response) = http
                    .get(
                        url.clone(),
                        accept,
                        Some(sink.offset()),
                        token.as_deref(),
                        true,
                    )
                    .await?;
                if response.status() == StatusCode::UNAUTHORIZED && token.is_none() {
                    let challenge = response
                        .headers()
                        .get(header::WWW_AUTHENTICATE)
                        .and_then(|value| value.to_str().ok())
                        .and_then(bearer_challenge)
                        .ok_or("SOURCE_UNAVAILABLE")?;
                    let token = Self::token(http, &challenge).await?;
                    tokens.insert(repository.clone(), token.clone());
                    response = http
                        .get(url, accept, Some(sink.offset()), Some(&token), true)
                        .await?
                        .1;
                }
                Self::stream(response, sink, &artifact.hex).await
            }
        }
    }

    /// Asks a registry's token realm for an anonymous pull token, sending back only the challenge's parameters.
    async fn token(http: &Http, challenge: &Challenge) -> Result<String> {
        let mut realm = Url::parse(&challenge.realm).map_err(|_| "SOURCE_HOST_DENIED")?;
        allowed_host(&realm, &http.hosts)?;
        if realm.query().is_some() {
            return Err("SOURCE_UNAVAILABLE");
        }
        if !challenge.params.is_empty() {
            realm
                .query_pairs_mut()
                .extend_pairs(challenge.params.iter());
        }
        let (_, response) = http
            .get(realm, "application/json", None, None, false)
            .await?;
        if response.status() != StatusCode::OK {
            return Err("SOURCE_UNAVAILABLE");
        }
        let body = Http::bounded(response, MAX_TOKEN_BYTES).await?;
        let document: serde_json::Value =
            serde_json::from_slice(&body).map_err(|_| "SOURCE_UNAVAILABLE")?;
        document["token"]
            .as_str()
            .or_else(|| document["access_token"].as_str())
            .filter(|token| {
                !token.is_empty()
                    && token.len() <= 8192
                    && token.bytes().all(|byte| byte.is_ascii_graphic())
            })
            .map(str::to_owned)
            .ok_or("SOURCE_UNAVAILABLE")
    }

    async fn stream(mut response: reqwest::Response, mut sink: Sink, hex: &str) -> Result<()> {
        match response.status() {
            StatusCode::PARTIAL_CONTENT if sink.offset() > 0 => {
                let range = response
                    .headers()
                    .get(header::CONTENT_RANGE)
                    .and_then(|value| value.to_str().ok());
                if !range
                    .is_some_and(|range| range.starts_with(&format!("bytes {}-", sink.offset())))
                {
                    return Err("SOURCE_UNAVAILABLE");
                }
            }
            StatusCode::OK => sink.restart()?,
            StatusCode::RANGE_NOT_SATISFIABLE if sink.offset() > 0 => {
                return sink.complete_or_restart(hex);
            }
            _ => return Err("SOURCE_UNAVAILABLE"),
        }
        if response
            .content_length()
            .is_some_and(|length| sink.offset() + length > sink.size)
        {
            sink.discard();
            return Err("ARTIFACT_TOO_LARGE");
        }
        while let Some(chunk) = response.chunk().await.map_err(|error| failure(&error))? {
            sink.push(&chunk)?;
        }
        sink.finish(hex)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!("fp-fetch-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).unwrap();
        path
    }

    fn hex(bytes: &[u8]) -> String {
        ring::digest::digest(&SHA256, bytes)
            .as_ref()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    }

    #[test]
    fn addresses_outside_public_ranges_are_refused() {
        for (address, public, private) in [
            ("93.184.216.34", true, true),
            ("2606:4700::1111", true, true),
            ("10.1.2.3", false, true),
            ("172.20.0.5", false, true),
            ("192.168.1.10", false, true),
            ("100.64.0.1", false, true),
            ("fd00::1", false, true),
            ("::ffff:192.168.1.10", false, true),
            ("::ffff:93.184.216.34", true, true),
            ("127.0.0.1", false, false),
            ("::1", false, false),
            ("::ffff:127.0.0.1", false, false),
            ("169.254.169.254", false, false),
            ("fe80::1", false, false),
            ("0.0.0.0", false, false),
            ("::", false, false),
            ("224.0.0.1", false, false),
            ("255.255.255.255", false, false),
            ("192.0.2.1", false, false),
            ("198.18.0.1", false, false),
            ("2001:db8::1", false, false),
            ("64:ff9b::a00:1", false, false),
            ("2002:a00:1::", false, false),
            ("::a00:1", false, false),
        ] {
            let ip: IpAddr = address.parse().unwrap();
            assert_eq!(address_allowed(ip, false), public, "{address} public");
            assert_eq!(address_allowed(ip, true), private, "{address} private");
        }
    }

    #[test]
    fn source_locations_are_https_hosts_or_directories_under_the_root() {
        let root = Path::new("/sources");
        assert_eq!(
            parse_base("https://static.example.org/fp/", root),
            Ok(Base::Https(
                Url::parse("https://static.example.org/fp/").unwrap()
            ))
        );
        assert!(parse_base("https://static.example.org:8443/", root).is_ok());
        assert_eq!(
            parse_base("file:///sources/mirror/", root),
            Ok(Base::Local(PathBuf::from("/sources/mirror")))
        );
        for refused in [
            "http://static.example.org/",
            "https://static.example.org",
            "https://user@static.example.org/",
            "https://static.example.org/?a=1",
            "https://static.example.org/#x",
            "https://10.0.0.1/",
            "https://[::1]/",
            "https://localhost/",
            "https://Static.example.org/",
            "https://1.2.3.4/",
            "file:///etc/",
            "file:///sources/",
            "file:///sources/../etc/",
            "file:///sources/a/b/",
            "file:///sources/.hidden/",
            "file:///sources/mirror",
            "ftp://static.example.org/",
        ] {
            assert_eq!(
                parse_base(refused, root),
                Err("INVALID_SOURCE"),
                "{refused}"
            );
        }
    }

    #[test]
    fn redirects_and_requests_stay_on_allowed_https_hosts() {
        let hosts: BTreeSet<String> = [
            "static.example.org".to_owned(),
            "cdn.example.org".to_owned(),
        ]
        .into();
        for (location, outcome) in [
            ("https://cdn.example.org/blob", Ok("cdn.example.org")),
            ("https://evil.example.org/blob", Err("SOURCE_HOST_DENIED")),
            ("http://cdn.example.org/blob", Err("SOURCE_HOST_DENIED")),
            (
                "https://user:secret@cdn.example.org/blob",
                Err("SOURCE_HOST_DENIED"),
            ),
            ("https://10.0.0.1/blob", Err("SOURCE_HOST_DENIED")),
            ("https://[fd00::1]/blob", Err("SOURCE_HOST_DENIED")),
        ] {
            let url = Url::parse(location).unwrap();
            assert_eq!(allowed_host(&url, &hosts), outcome, "{location}");
        }
        assert_eq!(
            repository_host("registry.example.org:5000/a/b"),
            Some("registry.example.org")
        );
        assert_eq!(
            repository_host("registry.example.org/a"),
            Some("registry.example.org")
        );
        assert_eq!(repository_host("nohost"), None);
    }

    #[tokio::test]
    async fn the_resolver_refuses_hosts_outside_the_allowed_set() {
        let resolver = Resolver {
            hosts: Arc::new(["allowed.example.org".to_owned()].into()),
            private: false,
        };
        let error = match resolver.resolve("other.example.org".parse().unwrap()).await {
            Err(error) => error,
            Ok(_) => panic!("resolved a host outside the set"),
        };
        assert!(error.is::<Denied>());
    }

    #[test]
    fn bearer_challenges_are_parsed_strictly() {
        assert_eq!(
            bearer_challenge(
                r#"Bearer realm="https://auth.example.org/token",service="registry.example.org",scope="repository:a/b:pull""#
            ),
            Some(Challenge {
                realm: "https://auth.example.org/token".into(),
                params: vec![
                    ("service".into(), "registry.example.org".into()),
                    ("scope".into(), "repository:a/b:pull".into())
                ]
            })
        );
        assert_eq!(
            bearer_challenge(r#"Bearer realm="https://auth.example.org/token""#)
                .unwrap()
                .params,
            vec![]
        );
        assert_eq!(bearer_challenge(r#"Basic realm="x""#), None);
        assert_eq!(bearer_challenge(r#"Bearer service="x""#), None);
        assert_eq!(bearer_challenge(r#"Bearer realm="a",realm="b""#), None);
    }

    fn artifact(content: &[u8], size: u64) -> Artifact {
        Artifact {
            hex: hex(content),
            size,
            exact: true,
            image: None,
        }
    }

    #[test]
    fn a_partial_download_resumes_after_rehashing_its_prefix() {
        let dir = scratch("resume");
        let content = b"0123456789abcdefghijklmnopqrstuvwxyz".repeat(5000);
        let wanted = artifact(&content, content.len() as u64);
        fs::write(
            dir.join(format!("{}.partial", wanted.hex)),
            &content[..70_000],
        )
        .unwrap();
        let progress = Arc::new(AtomicU64::new(0));
        let mut sink = Sink::open(&dir, &wanted, progress.clone())
            .unwrap()
            .unwrap();
        assert_eq!(sink.offset(), 70_000);
        sink.push(&content[70_000..]).unwrap();
        sink.finish(&wanted.hex).unwrap();
        assert_eq!(fs::read(dir.join(&wanted.hex)).unwrap(), content);
        assert!(!dir.join(format!("{}.partial", wanted.hex)).exists());
        assert_eq!(progress.load(Ordering::Relaxed), content.len() as u64);
        // A completed blob is not fetched again.
        assert!(Sink::open(&dir, &wanted, progress).unwrap().is_none());
    }

    #[test]
    fn a_tampered_prefix_fails_the_digest_and_is_discarded() {
        let dir = scratch("tampered");
        let content = b"layer bytes".repeat(1000);
        let wanted = artifact(&content, content.len() as u64);
        let mut prefix = content[..4000].to_vec();
        prefix[10] ^= 1;
        fs::write(dir.join(format!("{}.partial", wanted.hex)), &prefix).unwrap();
        let mut sink = Sink::open(&dir, &wanted, Arc::new(AtomicU64::new(0)))
            .unwrap()
            .unwrap();
        sink.push(&content[4000..]).unwrap();
        assert_eq!(sink.finish(&wanted.hex), Err("ARTIFACT_MISMATCH"));
        assert!(fs::read_dir(&dir).unwrap().next().is_none());
    }

    #[test]
    fn bytes_past_the_declared_size_are_refused() {
        let dir = scratch("size");
        let content = b"exactly sized".to_vec();
        let wanted = artifact(&content, content.len() as u64 - 1);
        let mut sink = Sink::open(&dir, &wanted, Arc::new(AtomicU64::new(0)))
            .unwrap()
            .unwrap();
        assert_eq!(sink.push(&content), Err("ARTIFACT_TOO_LARGE"));
        assert!(fs::read_dir(&dir).unwrap().next().is_none());
        // A short body keeps the partial file so a retry can resume it.
        let wanted = artifact(&content, content.len() as u64);
        let mut sink = Sink::open(&dir, &wanted, Arc::new(AtomicU64::new(0)))
            .unwrap()
            .unwrap();
        sink.push(&content[..5]).unwrap();
        assert_eq!(sink.finish(&wanted.hex), Err("SOURCE_UNAVAILABLE"));
        assert_eq!(
            fs::read(dir.join(format!("{}.partial", wanted.hex))).unwrap(),
            &content[..5]
        );
    }

    #[tokio::test]
    async fn a_local_source_resumes_and_stays_inside_its_directory() {
        let root = scratch("local");
        let source_dir = root.join("mirror");
        fs::create_dir_all(source_dir.join("blobs/sha256")).unwrap();
        let content = b"local layer".repeat(4096);
        let wanted = artifact(&content, content.len() as u64);
        fs::write(source_dir.join("blobs/sha256").join(&wanted.hex), &content).unwrap();
        fs::write(source_dir.join("index.json"), b"{}").unwrap();
        let base = parse_base(&format!("file://{}/mirror/", root.display()), &root).unwrap();
        let mut source = Source::open(&base, &root, false, BTreeSet::new(), None).unwrap();
        assert_eq!(source.index().await.unwrap(), b"{}");
        let job = scratch("local-job");
        fs::write(
            job.join(format!("{}.partial", wanted.hex)),
            &content[..1000],
        )
        .unwrap();
        source
            .fetch(&wanted, &job, Arc::new(AtomicU64::new(0)))
            .await
            .unwrap();
        assert_eq!(fs::read(job.join(&wanted.hex)).unwrap(), content);

        let short = artifact(&content, content.len() as u64 - 1);
        let fresh = scratch("local-fresh");
        assert_eq!(
            source
                .fetch(&short, &fresh, Arc::new(AtomicU64::new(0)))
                .await,
            Err("ARTIFACT_TOO_LARGE")
        );
        assert!(fs::read_dir(&fresh).unwrap().next().is_none());
        let missing = artifact(b"absent", 6);
        assert_eq!(
            source
                .fetch(&missing, &job, Arc::new(AtomicU64::new(0)))
                .await,
            Err("SOURCE_UNAVAILABLE")
        );

        // A symbolic link out of the source directory is refused.
        let outside = scratch("outside");
        let secret = b"outside the source".to_vec();
        fs::write(outside.join("secret"), &secret).unwrap();
        let escaping = artifact(&secret, secret.len() as u64);
        std::os::unix::fs::symlink(
            outside.join("secret"),
            source_dir.join("blobs/sha256").join(&escaping.hex),
        )
        .unwrap();
        assert_eq!(
            source
                .fetch(&escaping, &job, Arc::new(AtomicU64::new(0)))
                .await,
            Err("SOURCE_HOST_DENIED")
        );
        std::os::unix::fs::symlink(&outside, root.join("linked")).unwrap();
        let linked = parse_base(&format!("file://{}/linked/", root.display()), &root).unwrap();
        assert!(matches!(
            Source::open(&linked, &root, false, BTreeSet::new(), None),
            Err("SOURCE_HOST_DENIED")
        ));
    }
}
