//! Sources and fetch jobs (PRD 0031 S-2, S-4).
//!
//! A fetch verifies the source index and then the plugin manifest against the installation's current publisher
//! trust before it downloads any image. It downloads into a directory of its own under the package store,
//! resuming interrupted downloads, and runs the same artifact verification as admission on that directory. Only
//! then are the blobs renamed into the package store and the candidate recorded through the existing staging
//! path. A refused job removes its directory, so nothing appears under a digest and no candidate is recorded.

use crate::{
    artifact,
    catalog::{self, id, journal},
    fetch::{self, Artifact, Base, Endpoint, Source},
    manifest::items,
    signature, source, strict_json, version,
};
use serde_json::{Value, json};
use sqlx::PgPool;
use std::{
    collections::{BTreeMap, BTreeSet},
    env,
    ffi::CString,
    fs,
    os::unix::{ffi::OsStrExt, fs::PermissionsExt},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

type Result<T> = std::result::Result<T, &'static str>;

const LEASE_SECONDS: i32 = 30;
const HEARTBEAT: Duration = Duration::from_secs(5);
const IDLE: Duration = Duration::from_secs(2);
const MAX_ATTEMPTS: i32 = 5;
/// Referenced documents the index does not size, such as contracts, are bounded like manifests.
const MAX_REFERENCE_BYTES: u64 = strict_json::MAX_BYTES as u64;
const METADATA_BYTES: u64 = strict_json::MAX_BYTES as u64;

fn unavailable(_: sqlx::Error) -> &'static str {
    "CATALOG_UNAVAILABLE"
}

/// Where the fetcher reads local sources and writes packages.
pub struct Settings {
    pub blobs: PathBuf,
    pub root: PathBuf,
    pub extra_root: Option<Vec<u8>>,
}

impl Settings {
    pub(crate) fn from_env(blobs: bool) -> Result<Self> {
        let path = |name: &str, default: Option<&str>| -> Result<PathBuf> {
            let value = env::var(name)
                .ok()
                .or(default.map(str::to_owned))
                .ok_or("FETCHER_UNCONFIGURED")?;
            let path = PathBuf::from(value);
            if path.is_absolute() {
                Ok(path)
            } else {
                Err("FETCHER_UNCONFIGURED")
            }
        };
        let extra_root = match env::var("FP_SOURCES_CA_FILE") {
            Ok(file) => Some(fs::read(file).map_err(|_| "SOURCE_CA_INVALID")?),
            Err(_) => None,
        };
        Ok(Self {
            blobs: if blobs {
                path("FP_REGISTRY_PACKAGE_BLOBS", None)?
            } else {
                PathBuf::new()
            },
            root: path("FP_SOURCES_ROOT", Some("/sources"))?,
            extra_root,
        })
    }
}

pub(crate) fn now() -> Result<i64> {
    let seconds = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| "CLOCK_UNAVAILABLE")?
        .as_secs();
    i64::try_from(seconds).map_err(|_| "CLOCK_UNAVAILABLE")
}

pub(crate) fn kind(base: &Base) -> source::Kind {
    if matches!(base, Base::Local(_)) {
        source::Kind::Local
    } else {
        source::Kind::Https
    }
}

fn hex_of(digest: &Value) -> Result<String> {
    digest
        .as_str()
        .and_then(|digest| digest.strip_prefix("sha256:"))
        .filter(|hex| {
            hex.len() == 64
                && hex
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        })
        .map(str::to_owned)
        .ok_or("ARTIFACT_MISMATCH")
}

pub(crate) fn exact(digest: &Value, size: &Value, image: Option<(&str, Endpoint)>) -> Result<Artifact> {
    Ok(Artifact {
        hex: hex_of(digest)?,
        size: size.as_u64().ok_or("ARTIFACT_MISMATCH")?,
        exact: true,
        image: image.map(|(repository, endpoint)| (repository.to_owned(), endpoint)),
    })
}

/// A plugin version to fetch from one source.
pub struct Request<'a> {
    pub base: &'a Base,
    pub private: bool,
    pub fingerprint: &'a str,
    pub index: &'a [u8],
    pub last_serial: Option<u64>,
    pub plugin: &'a str,
    pub version: &'a str,
    pub architecture: &'a str,
}

/// The selected index entry, checked before any download.
pub(crate) struct Selection {
    pub(crate) entry: Value,
    pub(crate) publisher: String,
    pub(crate) hosts: BTreeSet<String>,
    pub(crate) expired: bool,
}

pub(crate) fn select(request: &Request) -> Result<Selection> {
    let verified = source::verify(
        request.index,
        &source::Expected {
            fingerprint: request.fingerprint,
            last_serial: request.last_serial,
            kind: kind(request.base),
            now: now()?,
        },
    )?;
    let entry = source::select(&verified.index, request.plugin, request.version)?.clone();
    let publisher = items(&verified.index["plugins"])
        .find(|plugin| plugin["id"] == request.plugin)
        .and_then(|plugin| plugin["publisher"].as_str())
        .ok_or("VERSION_UNKNOWN")?
        .to_owned();
    if !matches!(request.architecture, "amd64" | "arm64")
        || items(&entry["images"])
            .any(|image| !image["platforms"][request.architecture].is_string())
    {
        return Err("WORKLOAD_POLICY");
    }
    let mut hosts: BTreeSet<String> = items(&verified.index["hosts"])
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    for image in items(&entry["images"]) {
        let repository = image["repository"].as_str().ok_or("INDEX_INVALID")?;
        hosts.insert(
            fetch::repository_host(repository)
                .ok_or("INDEX_INVALID")?
                .to_owned(),
        );
    }
    Ok(Selection {
        entry,
        publisher,
        hosts,
        expired: verified.expired,
    })
}

/// A package whose manifest is verified and whose remaining artifacts are still to be downloaded.
pub struct Plan {
    source: Source,
    selection: Selection,
    manifest: Value,
    pub candidate: String,
    pub release: String,
    architecture: String,
}

/// A package downloaded into its job directory and verified by the admission checks.
pub struct Prepared {
    pub manifest: Value,
    pub candidate: String,
    pub release: String,
    pub workloads: Value,
    needed: BTreeSet<String>,
}

/// Fills `dir/<hex>` from the package store when the store already has the blob, by hard link where the store
/// allows it. The copy is verified again like any download.
fn reuse(store: &Path, dir: &Path, hex: &str) {
    let (stored, target) = (store.join(hex), dir.join(hex));
    if !target.exists()
        && fs::symlink_metadata(&stored).is_ok_and(|metadata| metadata.is_file())
        && fs::hard_link(&stored, &target).is_err()
    {
        let partial = dir.join(format!("{hex}.copy"));
        if fs::copy(&stored, &partial).is_ok() {
            let _ = fs::rename(&partial, &target);
        } else {
            let _ = fs::remove_file(&partial);
        }
    }
}

async fn download(
    source: &mut Source,
    store: &Path,
    dir: &Path,
    artifact: &Artifact,
    progress: &Arc<AtomicU64>,
) -> Result<()> {
    reuse(store, dir, &artifact.hex);
    source.fetch(artifact, dir, progress.clone()).await
}

fn document(dir: &Path, hex: &str) -> Result<Value> {
    strict_json::parse(&fs::read(dir.join(hex)).map_err(|_| "STORAGE_UNAVAILABLE")?)
        .map_err(|_| "ARTIFACT_MISMATCH")
}

/// Verifies the index and selection, downloads only the manifest, and verifies it against `trust` (signature,
/// publisher key and namespace binding, SDKs) and against the index entry.
pub async fn plan(
    request: &Request<'_>,
    settings: &Settings,
    trust: &Value,
    dir: &Path,
    progress: &Arc<AtomicU64>,
) -> Result<Plan> {
    let selection = select(request)?;
    if selection.expired {
        eprintln!("WARNING INDEX_EXPIRED: accepted from a local directory source");
    }
    let mut source = Source::open(
        request.base,
        &settings.root,
        request.private,
        selection.hosts.clone(),
        settings.extra_root.as_deref(),
    )?;
    let entry = &selection.entry;
    let wanted = exact(
        &entry["manifest"]["digest"],
        &entry["manifest"]["size"],
        None,
    )?;
    source.fetch(&wanted, dir, progress.clone()).await?;
    let manifest =
        strict_json::parse(&fs::read(dir.join(&wanted.hex)).map_err(|_| "STORAGE_UNAVAILABLE")?)
            .map_err(|_| "ARTIFACT_MISMATCH")?;
    let (manifest, candidate) = verify_manifest(manifest, trust, &selection, request.plugin, request.version)?;
    let mut release = semver::Version::parse(request.version).map_err(|_| "INVALID_VERSION")?;
    release.build = semver::BuildMetadata::EMPTY;
    Ok(Plan {
        source,
        selection,
        manifest,
        candidate,
        release: release.to_string(),
        architecture: request.architecture.to_owned(),
    })
}

/// Verifies a fetched manifest against `trust` (signature, publisher key and namespace binding, SDKs) and against
/// the selected index entry: the same plugin, publisher and version, every service's image and every frontend asset.
/// Returns the validated manifest and its candidate digest.
pub(crate) fn verify_manifest(
    manifest: Value,
    trust: &Value,
    selection: &Selection,
    plugin: &str,
    release: &str,
) -> Result<(Value, String)> {
    let entry = &selection.entry;
    let manifest = crate::validate_manifest(&crate::validator()?, manifest)?;
    let candidate = signature::verify(manifest.clone(), trust.clone())?;
    version::check_sdks(&manifest)?;
    if manifest["id"] != plugin
        || manifest["publisher"] != selection.publisher.as_str()
        || manifest["version"] != release
    {
        return Err("ARTIFACT_MISMATCH");
    }
    // Every service is listed once in the index, with the image the signed manifest names.
    let services: Vec<&Value> = items(&manifest["services"]).collect();
    if services.len() != items(&entry["images"]).count()
        || !services.iter().all(|service| {
            items(&entry["images"]).any(|image| {
                image["service"] == service["id"]
                    && image["repository"] == service["image"]["repository"]
                    && image["index"]["digest"] == service["image"]["digest"]
            })
        })
    {
        return Err("ARTIFACT_MISMATCH");
    }
    for asset in items(&manifest["frontend"]["assets"]) {
        if !items(&entry["frontend"])
            .any(|listed| listed["path"] == asset["path"] && listed["digest"] == asset["digest"])
        {
            return Err("ARTIFACT_MISMATCH");
        }
    }
    Ok((manifest, candidate))
}

// Both statvfs fields are narrower than u64 on 32-bit targets.
#[allow(clippy::useless_conversion)]
fn available_bytes(path: &Path) -> Option<u64> {
    let path = CString::new(path.as_os_str().as_bytes()).ok()?;
    // SAFETY: statvfs only writes into the zeroed struct it is given and reads the NUL-terminated path.
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    (unsafe { libc::statvfs(path.as_ptr(), &mut stat) } == 0)
        .then(|| u64::from(stat.f_bavail).saturating_mul(u64::from(stat.f_frsize)))
}

/// Downloads the image metadata, checks the package size and free space, downloads layers and referenced assets,
/// and runs the admission artifact checks on the job directory.
pub async fn complete(
    mut plan: Plan,
    settings: &Settings,
    dir: &Path,
    progress: &Arc<AtomicU64>,
    total: &Arc<AtomicU64>,
) -> Result<Prepared> {
    let store = settings.blobs.as_path();
    let arch = plan.architecture.as_str();
    let mut needed = BTreeSet::new();
    let mut sizes: BTreeMap<String, u64> = BTreeMap::new();
    let mut layers: Vec<Artifact> = Vec::new();
    let images: Vec<Value> = items(&plan.selection.entry["images"]).cloned().collect();
    for image in &images {
        let repository = image["repository"].as_str().ok_or("ARTIFACT_MISMATCH")?;
        let index = exact(
            &image["index"]["digest"],
            &image["index"]["size"],
            Some((repository, Endpoint::Manifest)),
        )?;
        if !needed.insert(index.hex.clone()) {
            continue;
        }
        download(&mut plan.source, store, dir, &index, progress).await?;
        sizes.insert(index.hex.clone(), index.size);
        let mut manifest = document(dir, &index.hex)?;
        let platform = hex_of(&image["platforms"][arch])?;
        if manifest["mediaType"] == artifact::INDEX {
            let matching: Vec<Value> = items(&manifest["manifests"])
                .filter(|child| {
                    child["platform"]["os"] == "linux" && child["platform"]["architecture"] == arch
                })
                .cloned()
                .collect();
            let [child] = matching.as_slice() else {
                return Err("WORKLOAD_POLICY");
            };
            let child = exact(
                &child["digest"],
                &child["size"],
                Some((repository, Endpoint::Manifest)),
            )?;
            if child.hex != platform {
                return Err("ARTIFACT_MISMATCH");
            }
            if child.size > METADATA_BYTES {
                return Err("ARTIFACT_TOO_LARGE");
            }
            download(&mut plan.source, store, dir, &child, progress).await?;
            needed.insert(child.hex.clone());
            sizes.insert(child.hex.clone(), child.size);
            manifest = document(dir, &child.hex)?;
        } else if platform != index.hex {
            return Err("ARTIFACT_MISMATCH");
        }
        let config = exact(
            &manifest["config"]["digest"],
            &manifest["config"]["size"],
            Some((repository, Endpoint::Blob)),
        )?;
        if config.size > METADATA_BYTES {
            return Err("ARTIFACT_TOO_LARGE");
        }
        download(&mut plan.source, store, dir, &config, progress).await?;
        needed.insert(config.hex.clone());
        sizes.insert(config.hex.clone(), config.size);
        for layer in items(&manifest["layers"]) {
            let layer = exact(
                &layer["digest"],
                &layer["size"],
                Some((repository, Endpoint::Blob)),
            )?;
            if needed.insert(layer.hex.clone()) {
                sizes.insert(layer.hex.clone(), layer.size);
                layers.push(layer);
            }
        }
    }
    let mut referenced = BTreeMap::new();
    artifact::references(&plan.manifest, &mut referenced)?;
    let mut assets = Vec::new();
    for digest in referenced.into_values().collect::<BTreeSet<_>>() {
        let hex = hex_of(&json!(digest))?;
        let listed =
            items(&plan.selection.entry["frontend"]).find(|asset| asset["digest"] == digest);
        let artifact = match listed {
            Some(asset) => exact(&asset["digest"], &asset["size"], None)?,
            None => Artifact {
                hex,
                size: MAX_REFERENCE_BYTES,
                exact: false,
                image: None,
            },
        };
        if needed.insert(artifact.hex.clone()) {
            sizes.insert(artifact.hex.clone(), artifact.size);
            assets.push(artifact);
        }
    }
    let package: u64 = sizes.values().sum();
    if package > artifact::MAX_CONTENT_BYTES {
        return Err("ARTIFACT_TOO_LARGE");
    }
    total.store(package, Ordering::Relaxed);
    let missing: u64 = layers
        .iter()
        .chain(&assets)
        .filter(|artifact| !store.join(&artifact.hex).exists() && !dir.join(&artifact.hex).exists())
        .map(|artifact| artifact.size)
        .sum();
    if available_bytes(dir).is_none_or(|free| free < missing) {
        return Err("STORAGE_INSUFFICIENT");
    }
    for artifact in layers.iter().chain(&assets) {
        download(&mut plan.source, store, dir, artifact, progress).await?;
    }
    let manifest = plan.manifest;
    let workloads = tokio::task::block_in_place(|| artifact::verify(&manifest, dir, arch))?;
    Ok(Prepared {
        manifest,
        candidate: plan.candidate,
        release: plan.release,
        workloads: json!(workloads),
        needed,
    })
}

/// Renames the verified blobs into the package store. A blob the store already holds is left as it is.
pub fn promote(prepared: &Prepared, dir: &Path, store: &Path) -> Result<()> {
    for hex in &prepared.needed {
        let (source, target) = (dir.join(hex), store.join(hex));
        if fs::symlink_metadata(&target).is_ok_and(|metadata| metadata.is_file()) {
            continue;
        }
        fs::set_permissions(&source, fs::Permissions::from_mode(0o440))
            .map_err(|_| "STORAGE_UNAVAILABLE")?;
        fs::rename(&source, &target).map_err(|_| "STORAGE_UNAVAILABLE")?;
    }
    fs::File::open(store)
        .and_then(|directory| directory.sync_all())
        .map_err(|_| "STORAGE_UNAVAILABLE")
}

pub(crate) fn remove(dir: &Path) {
    if dir.exists() && fs::remove_dir_all(dir).is_err() {
        eprintln!(
            "WARNING STORAGE_UNAVAILABLE: could not remove {}",
            dir.display()
        );
    }
}

struct Job {
    id: String,
    source: String,
    url: String,
    fingerprint: String,
    private: bool,
    plugin: String,
    version: String,
    architecture: String,
    index: Option<Vec<u8>>,
    serial: Option<i64>,
    attempt: i32,
}

type ClaimRow = (
    String,
    String,
    String,
    String,
    bool,
    String,
    String,
    String,
    Option<Vec<u8>>,
    Option<i64>,
    i32,
);

async fn claim(db: &PgPool) -> Result<Option<Job>> {
    let row: Option<ClaimRow> = sqlx::query_as(
        "SELECT id::text,source,url,fingerprint,private_network,plugin,version,
        architecture,index,serial,attempts FROM registry_claim_fetch_job($1)",
    )
    .bind(LEASE_SECONDS)
    .fetch_optional(db)
    .await
    .map_err(unavailable)?;
    Ok(row.map(
        |(
            id,
            source,
            url,
            fingerprint,
            private,
            plugin,
            version,
            architecture,
            index,
            serial,
            attempt,
        )| Job {
            id,
            source,
            url,
            fingerprint,
            private,
            plugin,
            version,
            architecture,
            index,
            serial,
            attempt,
        },
    ))
}

async fn trust(db: &PgPool) -> Result<(i64, Value)> {
    sqlx::query_as("SELECT generation,trust FROM registry_fetch_trust()")
        .fetch_optional(db)
        .await
        .map_err(unavailable)?
        .ok_or("CATALOG_UNAVAILABLE")
}

fn outcome_code(outcome: &str) -> &'static str {
    match outcome {
        "VERSION_CONFLICT" => "VERSION_CONFLICT",
        "ARTIFACT_MISMATCH" => "ARTIFACT_MISMATCH",
        "STALE_GENERATION" => "STALE_GENERATION",
        "LEASE_LOST" => "LEASE_LOST",
        _ => "CATALOG_UNAVAILABLE",
    }
}

async fn run(
    db: &PgPool,
    settings: &Settings,
    job: &Job,
    dir: &Path,
    progress: &Arc<AtomicU64>,
    total: &Arc<AtomicU64>,
) -> Result<String> {
    let base = fetch::parse_base(&job.url, &settings.root)?;
    let index = job.index.as_deref().ok_or("SOURCE_UNAVAILABLE")?;
    let request = Request {
        base: &base,
        private: job.private,
        fingerprint: &job.fingerprint,
        index,
        last_serial: job.serial.and_then(|serial| u64::try_from(serial).ok()),
        plugin: &job.plugin,
        version: &job.version,
        architecture: &job.architecture,
    };
    fs::create_dir_all(dir).map_err(|_| "STORAGE_UNAVAILABLE")?;
    let (_, snapshot) = trust(db).await?;
    let plan = plan(&request, settings, &snapshot, dir, progress).await?;
    catalog::check_new(db, &plan.manifest, &plan.candidate).await?;
    let taken: bool = sqlx::query_scalar("SELECT registry_fetch_version_taken($1,$2,$3)")
        .bind(&job.plugin)
        .bind(&plan.release)
        .bind(&plan.candidate)
        .fetch_one(db)
        .await
        .map_err(unavailable)?;
    if taken {
        return Err("VERSION_CONFLICT");
    }
    let prepared = complete(plan, settings, dir, progress, total).await?;
    beat(db, &job.id, job.attempt, progress, total).await;
    for _ in 0..3 {
        // Trust may have changed while downloading: verify against the trust the candidate is recorded under.
        let (generation, current) = trust(db).await?;
        if signature::verify(prepared.manifest.clone(), current)? != prepared.candidate {
            return Err("ARTIFACT_MISMATCH");
        }
        promote(&prepared, dir, &settings.blobs)?;
        let outcome: String = sqlx::query_scalar(
            "SELECT registry_stage_fetched_package($1::text::uuid,$2,$3,$4,$5,$6,$7,$8,$9)",
        )
        .bind(&job.id)
        .bind(job.attempt)
        .bind(generation)
        .bind(&prepared.candidate)
        .bind(&job.architecture)
        .bind(&job.plugin)
        .bind(&prepared.release)
        .bind(&prepared.manifest)
        .bind(&prepared.workloads)
        .fetch_one(db)
        .await
        .map_err(unavailable)?;
        match outcome.as_str() {
            "STAGED" | "CURRENT" => return Ok(prepared.candidate),
            "STALE_GENERATION" => continue,
            other => return Err(outcome_code(other)),
        }
    }
    Err("STALE_GENERATION")
}

/// Renews the job's lease and records its progress.
async fn beat(db: &PgPool, id: &str, attempt: i32, progress: &AtomicU64, total: &AtomicU64) {
    let done = i64::try_from(progress.load(Ordering::Relaxed)).unwrap_or(i64::MAX);
    let size = i64::try_from(total.load(Ordering::Relaxed))
        .unwrap_or(i64::MAX)
        .max(done);
    let _ = sqlx::query("SELECT registry_fetch_heartbeat($1::text::uuid,$2,$3,$4,$5)")
        .bind(id)
        .bind(attempt)
        .bind(done)
        .bind(size)
        .bind(LEASE_SECONDS)
        .execute(db)
        .await;
}

async fn process(db: &PgPool, settings: &Settings, job: Job) {
    let dir = settings.blobs.join(format!(".incoming.fetch-{}", job.id));
    let (progress, total) = (Arc::new(AtomicU64::new(0)), Arc::new(AtomicU64::new(0)));
    let heartbeat = {
        let (db, id, attempt) = (db.clone(), job.id.clone(), job.attempt);
        let (progress, total) = (progress.clone(), total.clone());
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(HEARTBEAT).await;
                beat(&db, &id, attempt, &progress, &total).await;
            }
        })
    };
    let outcome = run(db, settings, &job, &dir, &progress, &total).await;
    heartbeat.abort();
    let record = match outcome {
        Ok(candidate) => {
            remove(&dir);
            eprintln!("fetch {} staged {candidate} from {}", job.id, job.source);
            return;
        }
        // Another fetcher holds the claim, or the database is unreachable: the lease expires and the job resumes.
        Err(code @ ("LEASE_LOST" | "CATALOG_UNAVAILABLE")) => {
            eprintln!("fetch {} interrupted {code}", job.id);
            return;
        }
        // A source that could not be reached is retried later, keeping partial downloads for resume.
        Err(code @ ("SOURCE_UNAVAILABLE" | "STORAGE_UNAVAILABLE")) => {
            let delay = 10 * job.attempt;
            let state: std::result::Result<String, _> =
                sqlx::query_scalar("SELECT registry_retry_fetch($1::text::uuid,$2,$3,$4,$5)")
                    .bind(&job.id)
                    .bind(job.attempt)
                    .bind(code)
                    .bind(delay)
                    .bind(MAX_ATTEMPTS)
                    .fetch_one(db)
                    .await;
            if matches!(state.as_deref(), Ok("refused")) {
                remove(&dir);
            }
            eprintln!("fetch {} {code} {}", job.id, state.unwrap_or_default());
            return;
        }
        Err(code) => code,
    };
    remove(&dir);
    let _ = sqlx::query("SELECT registry_refuse_fetch($1::text::uuid,$2,$3)")
        .bind(&job.id)
        .bind(job.attempt)
        .bind(record)
        .execute(db)
        .await;
    eprintln!("fetch {} refused {record}", job.id);
}

/// `watch-fetches`: runs queued fetch jobs one at a time until stopped.
pub async fn watch() -> Result<()> {
    let settings = Settings::from_env(true)?;
    let db = catalog::connect().await?;
    loop {
        // Refreshes, review downloads and the continuation of staged source installations are short; a package
        // fetch can be long, so they run first on every pass.
        let worked = crate::source_install::work(&db, &settings).await;
        match claim(&db).await {
            Ok(Some(job)) => process(&db, &settings, job).await,
            Ok(None) if worked => {}
            Ok(None) => tokio::time::sleep(IDLE).await,
            Err(code) => {
                eprintln!("watch-fetches {code}");
                tokio::time::sleep(IDLE * 3).await;
            }
        }
    }
}

pub(crate) fn source_name(name: &str) -> Result<&str> {
    let valid = !name.is_empty()
        && name.len() <= 63
        && name.as_bytes()[0].is_ascii_lowercase()
        && !name.ends_with('-')
        && !name.contains("--")
        && name
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-');
    if valid {
        Ok(name)
    } else {
        Err("INVALID_REQUEST")
    }
}

type SourceRow = (
    String,
    String,
    String,
    bool,
    bool,
    Option<i64>,
    Option<String>,
    Option<bool>,
    Option<String>,
);

async fn list(db: &PgPool) -> Result<Value> {
    let rows: Vec<SourceRow> = sqlx::query_as("SELECT s.name,s.url,s.fingerprint,s.enabled,s.private_network,
        s.last_serial,i.digest,i.expired,to_char(i.fetched_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')
        FROM registry_source s LEFT JOIN registry_source_index i ON i.source=s.name ORDER BY s.name")
        .fetch_all(db).await.map_err(unavailable)?;
    Ok(
        json!({"sources": rows.into_iter().map(|(name, url, fingerprint, enabled, private, serial, digest, expired, fetched)| json!({
        "name": name, "url": url, "fingerprint": fingerprint, "enabled": enabled, "privateNetwork": private,
        "serial": serial, "indexDigest": digest, "expired": expired, "fetchedAt": fetched,
    })).collect::<Vec<_>>()}),
    )
}

async fn add(
    db: &PgPool,
    name: &str,
    url: &str,
    fingerprint: &str,
    private: bool,
) -> Result<Value> {
    source_name(name)?;
    fetch::parse_base(url, &Settings::from_env(false)?.root)?;
    if fingerprint.len() != 64
        || !fingerprint
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err("INVALID_REQUEST");
    }
    let mut tx = db.begin().await.map_err(unavailable)?;
    let existing: Option<(String, String, bool)> = sqlx::query_as(
        "SELECT url,fingerprint,private_network FROM registry_source WHERE name=$1 OR url=$2 FOR UPDATE")
        .bind(name).bind(url).fetch_optional(&mut *tx).await.map_err(unavailable)?;
    match existing {
        Some(current) if current == (url.to_owned(), fingerprint.to_owned(), private) => {}
        Some(_) => return Err("SOURCE_CONFLICT"),
        None => {
            sqlx::query("INSERT INTO registry_source (name,url,fingerprint,private_network) VALUES ($1,$2,$3,$4)")
                .bind(name).bind(url).bind(fingerprint).bind(private).execute(&mut *tx).await.map_err(unavailable)?;
            journal(
                &mut tx,
                "source-add",
                &format!("{name} {url} {fingerprint}"),
            )
            .await?;
        }
    }
    tx.commit().await.map_err(unavailable)?;
    Ok(json!({"source": name}))
}

async fn set_enabled(db: &PgPool, name: &str, enabled: bool) -> Result<Value> {
    source_name(name)?;
    let mut tx = db.begin().await.map_err(unavailable)?;
    let changed = sqlx::query("UPDATE registry_source SET enabled=$2 WHERE name=$1")
        .bind(name)
        .bind(enabled)
        .execute(&mut *tx)
        .await
        .map_err(unavailable)?
        .rows_affected();
    if changed == 0 {
        return Err("SOURCE_UNKNOWN");
    }
    journal(
        &mut tx,
        if enabled {
            "source-enable"
        } else {
            "source-disable"
        },
        name,
    )
    .await?;
    tx.commit().await.map_err(unavailable)?;
    Ok(json!({"source": name, "enabled": enabled}))
}

async fn remove_source(db: &PgPool, name: &str) -> Result<Value> {
    source_name(name)?;
    let mut tx = db.begin().await.map_err(unavailable)?;
    let busy: Option<bool> = sqlx::query_scalar("SELECT EXISTS (SELECT FROM registry_fetch_job
        WHERE source=s.name AND state IN ('queued','fetching')) FROM registry_source s WHERE s.name=$1 FOR UPDATE")
        .bind(name).fetch_optional(&mut *tx).await.map_err(unavailable)?;
    match busy {
        None => return Err("SOURCE_UNKNOWN"),
        Some(true) => return Err("SOURCE_BUSY"),
        Some(false) => {}
    }
    sqlx::query("DELETE FROM registry_source WHERE name=$1")
        .bind(name)
        .execute(&mut *tx)
        .await
        .map_err(unavailable)?;
    journal(&mut tx, "source-remove", name).await?;
    tx.commit().await.map_err(unavailable)?;
    Ok(json!({"source": name, "removed": true}))
}

/// Downloads a source's index and verifies it with the source's key, last accepted serial and expiry rule.
pub(crate) async fn fetch_index(
    settings: &Settings,
    url: &str,
    fingerprint: &str,
    private: bool,
    last: Option<i64>,
) -> Result<(Vec<u8>, source::Verified)> {
    let base = fetch::parse_base(url, &settings.root)?;
    let source = Source::open(
        &base,
        &settings.root,
        private,
        BTreeSet::new(),
        settings.extra_root.as_deref(),
    )?;
    let bytes = source.index().await?;
    let verified = source::verify(
        &bytes,
        &source::Expected {
            fingerprint,
            last_serial: last.and_then(|serial| u64::try_from(serial).ok()),
            kind: kind(&base),
            now: now()?,
        },
    )?;
    Ok((bytes, verified))
}

/// Fetches and verifies a source's index now, and keeps it as the source's last verified index.
async fn refresh(db: &PgPool, name: &str) -> Result<Value> {
    source_name(name)?;
    let settings = Settings::from_env(false)?;
    let row: Option<(String, String, bool, bool, Option<i64>)> = sqlx::query_as(
        "SELECT url,fingerprint,private_network,enabled,last_serial FROM registry_source WHERE name=$1")
        .bind(name).fetch_optional(db).await.map_err(unavailable)?;
    let (url, fingerprint, private, enabled, last) = row.ok_or("SOURCE_UNKNOWN")?;
    if !enabled {
        return Err("SOURCE_DISABLED");
    }
    let (bytes, verified) = fetch_index(&settings, &url, &fingerprint, private, last).await?;
    let serial = i64::try_from(verified.serial).map_err(|_| "INDEX_INVALID")?;
    let mut tx = db.begin().await.map_err(unavailable)?;
    let current: Option<(String, String, Option<i64>)> = sqlx::query_as(
        "SELECT url,fingerprint,last_serial FROM registry_source WHERE name=$1 FOR UPDATE",
    )
    .bind(name)
    .fetch_optional(&mut *tx)
    .await
    .map_err(unavailable)?;
    let (current_url, current_fingerprint, current_serial) = current.ok_or("SOURCE_UNKNOWN")?;
    if current_url != url || current_fingerprint != fingerprint {
        return Err("SOURCE_CONFLICT");
    }
    if current_serial.is_some_and(|accepted| serial < accepted) {
        return Err("INDEX_ROLLBACK");
    }
    sqlx::query("INSERT INTO registry_source_index (source,serial,digest,expired,index) VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT (source) DO UPDATE SET serial=excluded.serial,digest=excluded.digest,expired=excluded.expired,
        index=excluded.index,fetched_at=clock_timestamp()")
        .bind(name).bind(serial).bind(&verified.digest).bind(verified.expired).bind(&bytes)
        .execute(&mut *tx).await.map_err(unavailable)?;
    sqlx::query("UPDATE registry_source SET last_serial=$2 WHERE name=$1")
        .bind(name)
        .bind(serial)
        .execute(&mut *tx)
        .await
        .map_err(unavailable)?;
    journal(
        &mut tx,
        "source-refresh",
        &format!("{name} {serial} {}", verified.digest),
    )
    .await?;
    tx.commit().await.map_err(unavailable)?;
    let mut summary = json!({"source": name, "serial": serial, "digest": verified.digest, "expired": verified.expired});
    if verified.expired {
        summary["warning"] = json!("INDEX_EXPIRED");
    }
    Ok(summary)
}

/// `catalog source add NAME URL FINGERPRINT [--private] | enable NAME | disable NAME | remove NAME | list | refresh NAME`.
pub async fn source_command(db: &PgPool, args: &[&str]) -> Result<Value> {
    match args {
        ["add", name, url, fingerprint] => add(db, name, url, fingerprint, false).await,
        ["add", name, url, fingerprint, "--private"] => add(db, name, url, fingerprint, true).await,
        ["enable", name] => set_enabled(db, name, true).await,
        ["disable", name] => set_enabled(db, name, false).await,
        ["remove", name] => remove_source(db, name).await,
        ["list"] => list(db).await,
        ["refresh", name] => refresh(db, name).await,
        _ => Err(
            "USAGE: fp-registry catalog source add NAME URL FINGERPRINT [--private] | enable NAME | disable NAME | remove NAME | list | refresh NAME",
        ),
    }
}

type StoredSource = (String, String, bool, bool, Option<Vec<u8>>, Option<i64>);
type JobRow = (
    String,
    String,
    String,
    String,
    String,
    Option<String>,
    Option<String>,
    i64,
    Option<i64>,
);

fn status(id: &str, row: JobRow) -> Value {
    let (source, plugin, version, architecture, state, code, candidate, done, total) = row;
    json!({"job": id, "source": source, "plugin": plugin, "version": version, "architecture": architecture,
        "state": state, "code": code, "candidate": candidate, "bytesDone": done, "bytesTotal": total})
}

/// `catalog source-fetch SOURCE PLUGIN VERSION ARCH REQUEST`: queues a fetch of one plugin version from a source's
/// last verified index, or reports the state of the job REQUEST already started. A version the index does not
/// offer for ARCH is refused at once and no job is created.
pub async fn request_fetch(db: &PgPool, args: &[&str]) -> Result<Value> {
    let [name, plugin, release, architecture, request] = args else {
        return Err("USAGE: fp-registry catalog source-fetch SOURCE PLUGIN VERSION ARCH REQUEST");
    };
    source_name(name)?;
    id(plugin)?;
    semver::Version::parse(release).map_err(|_| "INVALID_REQUEST")?;
    if !matches!(*architecture, "amd64" | "arm64") || !crate::catalog_admin::uuid(request) {
        return Err("INVALID_REQUEST");
    }
    let select_job =
        "SELECT source,plugin,version,architecture,state,code,candidate,bytes_done,bytes_total
        FROM registry_fetch_job WHERE id=$1::text::uuid";
    let existing: Option<JobRow> = sqlx::query_as(select_job)
        .bind(request)
        .fetch_optional(db)
        .await
        .map_err(unavailable)?;
    if let Some(row) = existing {
        if (
            row.0.as_str(),
            row.1.as_str(),
            row.2.as_str(),
            row.3.as_str(),
        ) != (*name, *plugin, *release, *architecture)
        {
            return Err("IDEMPOTENCY_CONFLICT");
        }
        return Ok(status(request, row));
    }
    let settings = Settings::from_env(false)?;
    let source: Option<StoredSource> = sqlx::query_as(
        "SELECT s.url,s.fingerprint,s.private_network,s.enabled,i.index,i.serial FROM registry_source s
         LEFT JOIN registry_source_index i ON i.source=s.name WHERE s.name=$1")
        .bind(name).fetch_optional(db).await.map_err(unavailable)?;
    let (url, fingerprint, private, enabled, index, serial) = source.ok_or("SOURCE_UNKNOWN")?;
    if !enabled {
        return Err("SOURCE_DISABLED");
    }
    let index = index.ok_or("SOURCE_UNAVAILABLE")?;
    let base = fetch::parse_base(&url, &settings.root)?;
    select(&Request {
        base: &base,
        private,
        fingerprint: &fingerprint,
        index: &index,
        last_serial: serial.and_then(|serial| u64::try_from(serial).ok()),
        plugin,
        version: release,
        architecture,
    })?;
    let mut tx = db.begin().await.map_err(unavailable)?;
    sqlx::query(
        "INSERT INTO registry_fetch_job (id,source,plugin,version,architecture,state)
        VALUES ($1::text::uuid,$2,$3,$4,$5,'queued') ON CONFLICT (id) DO NOTHING",
    )
    .bind(request)
    .bind(name)
    .bind(plugin)
    .bind(release)
    .bind(architecture)
    .execute(&mut *tx)
    .await
    .map_err(unavailable)?;
    journal(
        &mut tx,
        "source-fetch",
        &format!("{request} {name}/{plugin}/{release}/{architecture}"),
    )
    .await?;
    tx.commit().await.map_err(unavailable)?;
    let row: JobRow = sqlx::query_as(select_job)
        .bind(request)
        .fetch_one(db)
        .await
        .map_err(unavailable)?;
    if (
        row.0.as_str(),
        row.1.as_str(),
        row.2.as_str(),
        row.3.as_str(),
    ) != (*name, *plugin, *release, *architecture)
    {
        return Err("IDEMPOTENCY_CONFLICT");
    }
    Ok(status(request, row))
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    use ring::{
        digest::{SHA256, digest},
        rand::SystemRandom,
        signature::{Ed25519KeyPair, KeyPair},
    };

    const APPLICATION: &str = include_str!("../../../contracts/fixtures/application.json");
    const VECTORS: &str = include_str!("../../../contracts/fixtures/sources-vectors.json");

    fn scratch(name: &str) -> PathBuf {
        let path = env::temp_dir().join(format!("fp-staging-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).unwrap();
        path
    }

    fn sha(bytes: &[u8]) -> String {
        digest(&SHA256, bytes)
            .as_ref()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    }

    /// A local source holding one signed plugin version, its publisher trust and the bytes it serves.
    struct Fixture {
        root: PathBuf,
        mirror: PathBuf,
        index: Vec<u8>,
        fingerprint: String,
        trust: Value,
        plugin: String,
        version: String,
        layer: String,
    }

    fn fixture(name: &str) -> Fixture {
        let root = scratch(name);
        let mirror = root.join("mirror");
        let blobs = mirror.join("blobs/sha256");
        fs::create_dir_all(&blobs).unwrap();
        let put = |bytes: &[u8]| -> Value {
            let hex = sha(bytes);
            fs::write(blobs.join(&hex), bytes).unwrap();
            json!({"digest": format!("sha256:{hex}"), "size": bytes.len()})
        };
        let asset = put(b"fixture frontend and contract bytes");
        let layer = put(&b"fixture layer bytes ".repeat(2048));
        let config = put(
            json!({"os": "linux", "architecture": "amd64", "config": {}})
                .to_string()
                .as_bytes(),
        );
        let image = put(json!({"mediaType": artifact::IMAGE, "schemaVersion": 2, "config": config, "layers": [layer]})
            .to_string().as_bytes());
        let mut child = image.clone();
        child["mediaType"] = json!(artifact::IMAGE);
        child["platform"] = json!({"os": "linux", "architecture": "amd64"});
        let oci_index = put(
            json!({"mediaType": artifact::INDEX, "schemaVersion": 2, "manifests": [child]})
                .to_string()
                .as_bytes(),
        );

        let mut manifest: Value = serde_json::from_str(APPLICATION).unwrap();
        fn bind(value: &mut Value, digest: &Value) {
            match value {
                Value::Object(object) => {
                    if object.contains_key("path") && object.contains_key("digest") {
                        object.insert("digest".into(), digest.clone());
                    }
                    object.values_mut().for_each(|child| bind(child, digest));
                }
                Value::Array(array) => array.iter_mut().for_each(|child| bind(child, digest)),
                _ => {}
            }
        }
        bind(&mut manifest, &asset["digest"]);
        for service in manifest["services"].as_array_mut().unwrap() {
            service["image"] = json!({"repository": "registry.example.org/fixture/api", "digest": oci_index["digest"]});
        }
        let publisher = Ed25519KeyPair::from_pkcs8(
            Ed25519KeyPair::generate_pkcs8(&SystemRandom::new())
                .unwrap()
                .as_ref(),
        )
        .unwrap();
        manifest["integrity"]
            .as_object_mut()
            .unwrap()
            .remove("signature");
        let signature = publisher.sign(&serde_json_canonicalizer::to_vec(&manifest).unwrap());
        manifest["integrity"]["signature"] = json!(URL_SAFE_NO_PAD.encode(signature.as_ref()));
        let manifest_entry = put(manifest.to_string().as_bytes());
        let trust = json!({manifest["integrity"]["keyId"].as_str().unwrap(): {
            "publisher": manifest["publisher"], "namespace": manifest["publisher"], "status": "active",
            "public_key": URL_SAFE_NO_PAD.encode(publisher.public_key().as_ref()),
        }});
        let images: Vec<Value> = manifest["services"].as_array().unwrap().iter().map(|service| json!({
            "service": service["id"], "repository": "registry.example.org/fixture/api", "index": oci_index,
            "platforms": {"amd64": image["digest"]},
        })).collect();
        let frontend: Vec<Value> = items(&manifest["frontend"]["assets"])
            .map(|listed| json!({"path": listed["path"], "digest": asset["digest"], "size": asset["size"]})).collect();
        let vectors: Value = serde_json::from_str(VECTORS).unwrap();
        let seed = vectors["keys"]["index"]["seed"].as_str().unwrap();
        let seed: Vec<u8> = (0..seed.len())
            .step_by(2)
            .map(|at| u8::from_str_radix(&seed[at..at + 2], 16).unwrap())
            .collect();
        let index_key = Ed25519KeyPair::from_seed_unchecked(&seed).unwrap();
        let unsigned = json!({
            "schemaVersion": "1.0.0",
            "source": {"name": "fixture", "serial": 1, "generatedAt": "2026-01-01T00:00:00Z", "expiresAt": "2099-01-01T00:00:00Z"},
            "signingKey": {"keyId": "fixture-index", "publicKey": ""},
            "hosts": [],
            "plugins": [{"id": manifest["id"], "publisher": manifest["publisher"], "name": "Fixture", "versions": [{
                "version": manifest["version"], "manifest": manifest_entry, "images": images, "frontend": frontend,
                "revoked": false,
            }]}],
            "integrity": {},
        });
        let index =
            serde_json_canonicalizer::to_vec(&source::sign(unsigned, &index_key).unwrap()).unwrap();
        fs::write(mirror.join("index.json"), &index).unwrap();
        Fixture {
            root,
            mirror,
            index,
            fingerprint: vectors["keys"]["index"]["fingerprint"]
                .as_str()
                .unwrap()
                .to_owned(),
            trust,
            plugin: manifest["id"].as_str().unwrap().to_owned(),
            version: manifest["version"].as_str().unwrap().to_owned(),
            layer: hex_of(&layer["digest"]).unwrap(),
        }
    }

    struct Run {
        settings: Settings,
        dir: PathBuf,
    }

    fn run_dirs(fixture: &Fixture) -> Run {
        let store = fixture.root.join("packages");
        let dir = store.join(".incoming.fetch-test");
        fs::create_dir_all(&dir).unwrap();
        Run {
            settings: Settings {
                blobs: store,
                root: fixture.root.clone(),
                extra_root: None,
            },
            dir,
        }
    }

    async fn fetch(
        fixture: &Fixture,
        run: &Run,
        architecture: &str,
        trust: &Value,
    ) -> Result<Prepared> {
        let base = fetch::parse_base(
            &format!("file://{}/mirror/", fixture.root.display()),
            &fixture.root,
        )
        .unwrap();
        let request = Request {
            base: &base,
            private: false,
            fingerprint: &fixture.fingerprint,
            index: &fixture.index,
            last_serial: None,
            plugin: &fixture.plugin,
            version: &fixture.version,
            architecture,
        };
        let (progress, total) = (Arc::new(AtomicU64::new(0)), Arc::new(AtomicU64::new(0)));
        let plan = plan(&request, &run.settings, trust, &run.dir, &progress).await?;
        complete(plan, &run.settings, &run.dir, &progress, &total).await
    }

    /// Files directly in the package store, excluding job directories.
    fn stored(run: &Run) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(&run.settings.blobs)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .filter(|name| !name.starts_with(".incoming."))
            .collect();
        names.sort();
        names
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_verified_package_is_renamed_into_the_store() {
        let fixture = fixture("verified");
        let run = run_dirs(&fixture);
        let prepared = fetch(&fixture, &run, "amd64", &fixture.trust)
            .await
            .unwrap();
        assert!(
            stored(&run).is_empty(),
            "nothing reaches the store before promotion"
        );
        promote(&prepared, &run.dir, &run.settings.blobs).unwrap();
        remove(&run.dir);
        let names = stored(&run);
        assert_eq!(names.len(), prepared.needed.len());
        assert!(names.contains(&fixture.layer));
        let manifest = prepared.manifest.clone();
        assert_eq!(
            artifact::verify(&manifest, &run.settings.blobs, "amd64")
                .unwrap()
                .len(),
            2
        );
        assert_eq!(
            prepared.candidate,
            signature::verify(manifest, fixture.trust.clone()).unwrap()
        );
        // A second fetch reuses the stored blobs and changes nothing.
        fs::create_dir_all(&run.dir).unwrap();
        let again = fetch(&fixture, &run, "amd64", &fixture.trust)
            .await
            .unwrap();
        promote(&again, &run.dir, &run.settings.blobs).unwrap();
        assert_eq!(stored(&run), names);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn refusals_leave_nothing_under_a_digest() {
        let fixture = fixture("refusals");
        let run = run_dirs(&fixture);
        // Before any image is downloaded: unsupported architecture, unknown publisher.
        assert_eq!(
            fetch(&fixture, &run, "arm64", &fixture.trust).await.err(),
            Some("WORKLOAD_POLICY")
        );
        assert!(fs::read_dir(&run.dir).unwrap().next().is_none());
        assert_eq!(
            fetch(&fixture, &run, "amd64", &json!({})).await.err(),
            Some("PUBLISHER_UNTRUSTED")
        );
        assert_eq!(
            fs::read_dir(&run.dir).unwrap().count(),
            1,
            "only the manifest was downloaded"
        );
        // A tampered layer of the same size is refused by its digest.
        let layer = fixture.mirror.join("blobs/sha256").join(&fixture.layer);
        let mut bytes = fs::read(&layer).unwrap();
        bytes[0] ^= 1;
        fs::write(&layer, &bytes).unwrap();
        assert_eq!(
            fetch(&fixture, &run, "amd64", &fixture.trust).await.err(),
            Some("ARTIFACT_MISMATCH")
        );
        remove(&run.dir);
        assert!(stored(&run).is_empty());
        // An oversized layer is refused while it is read.
        bytes.push(0);
        fs::write(&layer, &bytes).unwrap();
        fs::create_dir_all(&run.dir).unwrap();
        assert_eq!(
            fetch(&fixture, &run, "amd64", &fixture.trust).await.err(),
            Some("ARTIFACT_TOO_LARGE")
        );
        remove(&run.dir);
        assert!(stored(&run).is_empty());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_tampered_index_or_manifest_is_refused_before_downloading() {
        let mut fixture = fixture("tampered");
        let run = run_dirs(&fixture);
        let original = fixture.index.clone();
        let text = String::from_utf8(original.clone()).unwrap().replacen(
            "\"serial\":1",
            "\"serial\":2",
            1,
        );
        fixture.index = text.into_bytes();
        assert_eq!(
            fetch(&fixture, &run, "amd64", &fixture.trust).await.err(),
            Some("INDEX_SIGNATURE_INVALID")
        );
        assert!(fs::read_dir(&run.dir).unwrap().next().is_none());
        fixture.index = original;
        let index: Value = serde_json::from_slice(&fixture.index).unwrap();
        let manifest = hex_of(&index["plugins"][0]["versions"][0]["manifest"]["digest"]).unwrap();
        let path = fixture.mirror.join("blobs/sha256").join(&manifest);
        let mut bytes = fs::read(&path).unwrap();
        let at = bytes.len() - 3;
        bytes[at] ^= 1;
        fs::write(&path, &bytes).unwrap();
        assert_eq!(
            fetch(&fixture, &run, "amd64", &fixture.trust).await.err(),
            Some("ARTIFACT_MISMATCH")
        );
        assert!(fs::read_dir(&run.dir).unwrap().next().is_none());
    }
}
