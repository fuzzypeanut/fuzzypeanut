use crate::{artifact, dependency, manifest::items, signature, version};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{PgPool, Postgres, Transaction, postgres::{PgConnectOptions, PgPoolOptions, PgSslMode}};
use std::{collections::{BTreeMap, BTreeSet}, env, fs, path::Path, str::FromStr, time::Duration};

type Result<T> = std::result::Result<T, &'static str>;

fn unavailable(_: sqlx::Error) -> &'static str { "CATALOG_UNAVAILABLE" }

pub(crate) const SERVING_CONNECTIONS: u32 = 4;

pub(crate) async fn connect() -> Result<PgPool> {
    pool(PgPoolOptions::new()).await
}

/// Keeps its connections open while nobody uses them: a new one has no plans yet.
pub(crate) async fn connect_serving() -> Result<PgPool> {
    pool(PgPoolOptions::new().idle_timeout(None)).await
}

async fn pool(settings: PgPoolOptions) -> Result<PgPool> {
    let path = env::var("FP_DATABASE_URL_FILE").map_err(|_| "CATALOG_UNAVAILABLE")?;
    let url = fs::read_to_string(path).map_err(|_| "CATALOG_UNAVAILABLE")?;
    let options = PgConnectOptions::from_str(url.trim()).map_err(unavailable)?
        .ssl_mode(PgSslMode::VerifyFull)
        // Planning the serving views takes 30 to 70 ms and running them 1 to 2 ms. By default PostgreSQL plans a
        // statement again for each of its first five uses on a connection, which every Shell catalog refresh waits for.
        // PostgreSQL expects 100 elements in every JSON array, so the questions of the administrative pages look expensive
        // enough to be compiled first. That took 1.3 s for an answer of 1 ms, again on every call.
        .options([("statement_timeout", "2500"), ("lock_timeout", "1500"), ("plan_cache_mode", "force_generic_plan"), ("jit", "off")]);
    settings.max_connections(SERVING_CONNECTIONS).acquire_timeout(Duration::from_secs(2))
        .after_release(|connection, _| Box::pin(tidy(connection)))
        .connect_with(options).await.map_err(unavailable)
}

/// Prepares a connection for its next user when it comes back to the pool, also from a request that gave up at a time
/// limit or because its client went away. It covers two faults of sqlx 0.8.6, which 0.9.1 repairs, and a habit:
/// - A statement that fails after its request gave up leaves its error on the connection. sqlx then closes the
///   connection, which over TLS waits for PostgreSQL to say more and may never end, and the pool counts it as taken for
///   good. When every connection is lost, nothing is answered until a restart (issue 4449). So the error is read here.
/// - A `begin` that is given up leaves its transaction open. The next statement without a transaction of its own runs in
///   it, is answered as done and is never committed (issue 4393). So any open transaction is ended here. The pair does
///   nothing on a sound connection; `ROLLBACK` alone would put a warning into PostgreSQL's log each time. In a failed
///   transaction `BEGIN` is refused, and then only `ROLLBACK` helps.
/// - A connection keeps its buffers at the size of the largest content it has carried. So they shrink here; the last one
///   goes with the ping that the pool sends next.
async fn tidy(connection: &mut sqlx::PgConnection) -> std::result::Result<bool, sqlx::Error> {
    use sqlx::{Connection, Executor};
    let mut result = connection.execute("BEGIN; ROLLBACK").await;
    for _ in 0..3 {
        if !matches!(result, Err(sqlx::Error::Database(_))) { break; }
        result = connection.execute("ROLLBACK").await;
    }
    result?;
    connection.shrink_buffers();
    Ok(true)
}

pub(crate) async fn authority(tx: &mut Transaction<'_, Postgres>) -> Result<(i64, Value)> {
    sqlx::query_as("SELECT generation,trust FROM registry_authority WHERE singleton FOR UPDATE")
        .fetch_one(&mut **tx).await.map_err(unavailable)
}

pub(crate) fn id(value: &str) -> Result<&str> {
    if !value.is_empty() && value.len() <= 128
        && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-_.:".contains(&byte))
    {
        Ok(value)
    } else {
        Err("INVALID_REQUEST")
    }
}

pub(crate) async fn journal(tx: &mut Transaction<'_, Postgres>, action: &str, subject: &str) -> Result<()> {
    sqlx::query("INSERT INTO registry_journal (action,subject) VALUES ($1,$2)")
        .bind(action).bind(subject).execute(&mut **tx).await.map_err(unavailable)?;
    Ok(())
}

/// Trust only grows or revokes: every existing key keeps its key material, publisher and namespace, and a revoked
/// key never changes again.
pub(crate) fn check_trust_transition(old: &Value, replacement: &Value) -> Result<()> {
    signature::validate_trust(replacement)?;
    let keys = old.as_object().ok_or("INVALID_TRUST_STORE")?;
    for (id, old_key) in keys {
        let new_key = &replacement[id];
        if new_key.is_null() || old_key["public_key"] != new_key["public_key"]
            || old_key["publisher"] != new_key["publisher"] || old_key["namespace"] != new_key["namespace"]
            || (old_key["status"] == "revoked" && old_key != new_key)
        {
            return Err("INVALID_TRUST_TRANSITION");
        }
    }
    Ok(())
}

async fn change_trust(db: &PgPool, expected: i64, replacement: Value, resume_initial: bool) -> Result<Value> {
    let mut tx = db.begin().await.map_err(unavailable)?;
    let (generation, old) = authority(&mut tx).await?;
    // A crash after the first commit can precede the installer's registry-keys marker.
    // Under the authority lock, recognize only that exact first generation, without a second write.
    if resume_initial && expected == 0 && generation == 1 && old == replacement {
        tx.commit().await.map_err(unavailable)?;
        return Ok(json!({"trustGeneration":generation}));
    }
    if generation != expected {
        return Err("STALE_GENERATION");
    }
    check_trust_transition(&old, &replacement)?;
    let next: i64 = sqlx::query_scalar("UPDATE registry_authority SET generation=generation+1,trust=$1 RETURNING generation")
        .bind(&replacement).fetch_one(&mut *tx).await.map_err(unavailable)?;
    sqlx::query("SELECT registry_carry_trust_forward($1,$2,$3)").bind(generation).bind(next).bind(&replacement)
        .execute(&mut *tx).await.map_err(unavailable)?;
    journal(&mut tx, "trust", &next.to_string()).await?;
    tx.commit().await.map_err(unavailable)?;
    Ok(json!({"trustGeneration":next}))
}

/// The rules for new packages only (PRD 0066 S-2 and S-3). A package that was admitted before with the same digest may
/// be admitted again, for example when it is reinstalled from its source. "Before" means anywhere in this installation,
/// for every organization and architecture. `digest` is that of the verified signature.
pub(crate) async fn check_new(db: &PgPool, manifest: &Value, digest: &str) -> Result<()> {
    let Err(code) = crate::manifest::check_settings(manifest) else { return Ok(()) };
    // A release has one digest: it is taken, and not by another one.
    let admitted: bool = sqlx::query_scalar(
        "SELECT registry_fetch_version_taken($1,$2,'') AND NOT registry_fetch_version_taken($1,$2,$3)")
        .bind(manifest["id"].as_str()).bind(release(manifest)?).bind(digest).fetch_one(db).await.map_err(unavailable)?;
    if admitted { Ok(()) } else { Err(code) }
}

fn release(manifest: &Value) -> Result<String> {
    let mut release = semver::Version::parse(manifest["version"].as_str().ok_or("INVALID_MANIFEST")?)
        .map_err(|_| "INVALID_VERSION")?;
    release.build = semver::BuildMetadata::EMPTY;
    Ok(release.to_string())
}

/// Used for admission and again for every change to an admitted package, so a rule for new packages only
/// (`check_new`) belongs in the admission routes and not here.
pub(crate) fn verify_stage(manifest: &Value, trust: Value, blobs: &str, arch: &str) -> Result<(String,String,Value)> {
    let digest = signature::verify(manifest.clone(), trust)?;
    version::check_sdks(manifest)?;
    let workloads = tokio::task::block_in_place(|| artifact::verify(manifest, Path::new(blobs), arch))?;
    Ok((digest,release(manifest)?,json!(workloads)))
}

async fn stage(db: &PgPool, manifest: Value, blobs: &str, arch: &str) -> Result<Value> {
    let (generation, trust): (i64, Value) = sqlx::query_as("SELECT generation,trust FROM registry_authority WHERE singleton")
        .fetch_one(db).await.map_err(unavailable)?;
    check_new(db, &manifest, &signature::verify(manifest.clone(), trust.clone())?).await?;
    let (digest,version,workloads) = verify_stage(&manifest,trust,blobs,arch)?;
    let plugin = manifest["id"].as_str().ok_or("INVALID_MANIFEST")?;
    let mut tx = db.begin().await.map_err(unavailable)?;
    let outcome: String = sqlx::query_scalar("SELECT registry_stage_verified_package($1,$2,$3,$4,$5,$6,$7)")
        .bind(generation).bind(&digest).bind(arch).bind(plugin).bind(version).bind(&manifest).bind(workloads)
        .fetch_one(&mut *tx).await.map_err(unavailable)?;
    match outcome.as_str() {
        "STAGED" => journal(&mut tx, "stage", &digest).await?,
        "CURRENT" => (),
        "STALE_GENERATION" => return Err("STALE_GENERATION"),
        "VERSION_CONFLICT" => return Err("VERSION_CONFLICT"),
        _ => return Err("CATALOG_UNAVAILABLE"),
    }
    tx.commit().await.map_err(unavailable)?;
    Ok(json!({"candidate":digest,"trustGeneration":generation}))
}

pub(crate) async fn lock_org(tx: &mut Transaction<'_, Postgres>, org: &str) -> Result<i64> {
    id(org)?;
    sqlx::query("INSERT INTO registry_organization VALUES ($1,0) ON CONFLICT DO NOTHING")
        .bind(org).execute(&mut **tx).await.map_err(unavailable)?;
    sqlx::query_scalar("SELECT generation FROM registry_organization WHERE organization=$1 FOR UPDATE")
        .bind(org).fetch_one(&mut **tx).await.map_err(unavailable)
}

async fn candidate(tx: &mut Transaction<'_, Postgres>, digest: &str, arch: &str) -> Result<(String, Value, Value)> {
    sqlx::query_as("SELECT plugin,manifest,workloads FROM registry_candidate WHERE digest=$1 AND architecture=$2")
        .bind(digest).bind(arch).fetch_optional(&mut **tx).await.map_err(unavailable)?.ok_or("CANDIDATE_UNKNOWN")
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Approval {
    pub(crate) grants: BTreeSet<String>,
    pub(crate) frontend: bool,
    /// How the platform supplies each declared input (handoff 1.12). Present only for platform-provisioned
    /// installations; operator-provisioned approvals omit it.
    #[serde(default)]
    pub(crate) inputs: Option<Value>,
}

/// A manifest key: lowercase words separated by single hyphens, at most 63 bytes.
fn key(value: &str) -> bool {
    (1..=63).contains(&value.len()) && value.as_bytes()[0].is_ascii_lowercase()
        && !value.ends_with('-') && !value.contains("--")
        && value.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn declared<'a>(manifest: &'a Value, field: &str) -> BTreeSet<&'a str> {
    items(&manifest["services"]).flat_map(|service| items(&service[field])).filter_map(Value::as_str).collect()
}

/// Checks recorded installation inputs against the signed declarations: every requested egress profile is bound to
/// an operator profile, and every secret reference names its source. Only a declared `generatedSecrets` entry may
/// be generated, and it must be.
pub(crate) fn check_inputs(manifest: &Value, inputs: &Value) -> Result<()> {
    let object = inputs.as_object().ok_or("INVALID_INPUTS")?;
    if object.keys().any(|field| !matches!(field.as_str(), "egress" | "secrets")) {
        return Err("INVALID_INPUTS");
    }
    let map = |field: &str| match &inputs[field] {
        Value::Null => Ok(serde_json::Map::new()),
        Value::Object(entries) => Ok(entries.clone()),
        _ => Err("INVALID_INPUTS"),
    };
    let (egress, secrets) = (map("egress")?, map("secrets")?);
    let (profiles, references, generated) =
        (declared(manifest, "egressProfiles"), declared(manifest, "secretRefs"), declared(manifest, "generatedSecrets"));
    if egress.keys().any(|name| !profiles.contains(name.as_str()))
        || secrets.keys().any(|name| !references.contains(name.as_str()))
        || egress.values().any(|profile| profile.as_str().is_none_or(|profile| !key(profile)))
    {
        return Err("INVALID_INPUTS");
    }
    if profiles.iter().any(|name| !egress.contains_key(*name)) {
        return Err("EGRESS_BINDING_REQUIRED");
    }
    for name in &references {
        let source = secrets.get(*name).and_then(Value::as_str).ok_or("INPUT_REQUIRED")?;
        let valid = if generated.contains(name) { source == "generated" }
            else { matches!(source, "administrator" | "operator") };
        if !valid {
            return Err("INVALID_INPUTS");
        }
    }
    Ok(())
}

pub(crate) fn check_grants(manifest: &Value, approval: &Approval) -> Result<()> {
    let requests: BTreeMap<_, _> = items(&manifest["permissions"]["requests"])
        .filter_map(|request| Some((request["id"].as_str()?, request["optional"].as_bool()?))).collect();
    if approval.grants.iter().any(|grant| !requests.contains_key(grant.as_str()))
        || requests.iter().any(|(permission, optional)| !optional && !approval.grants.contains(*permission))
    {
        return Err("GRANT_REQUIRED");
    }
    if !manifest["frontend"].is_null() && !approval.frontend {
        return Err("FRONTEND_UNAPPROVED");
    }
    if let Some(inputs) = &approval.inputs {
        check_inputs(manifest, inputs)?;
    }
    Ok(())
}

#[derive(Clone, Copy)]
pub(crate) enum ReleaseApproval {
    Install,
    Upgrade,
    Rollback,
}

async fn check_release_change(tx: &mut Transaction<'_, Postgres>, org: &str, plugin: &str,
    digest: &str, arch: &str, manifest: &Value, operation: ReleaseApproval) -> Result<()>
{
    let active: Option<(String, String, Value)> = sqlx::query_as(
        "SELECT a.candidate,a.architecture,c.manifest FROM registry_active a JOIN registry_candidate c
            ON c.digest=a.candidate AND c.architecture=a.architecture WHERE a.organization=$1 AND a.plugin=$2")
        .bind(org).bind(plugin).fetch_optional(&mut **tx).await.map_err(unavailable)?;
    let known = if matches!(operation, ReleaseApproval::Rollback) {
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM registry_activation_history
            WHERE organization=$1 AND plugin=$2 AND candidate=$3 AND architecture=$4)")
            .bind(org).bind(plugin).bind(digest).bind(arch)
            .fetch_one(&mut **tx).await.map_err(unavailable)?
    } else { false };
    verify_release_change(active, digest, arch, manifest, operation, known)
}

pub(crate) fn verify_release_change(active: Option<(String,String,Value)>, digest: &str, arch: &str,
    manifest: &Value, operation: ReleaseApproval, known: bool) -> Result<()>
{
    let Some((prior_digest, prior_arch, prior)) = active else {
        return if matches!(operation, ReleaseApproval::Install) { Ok(()) } else { Err("NO_ACTIVE_RELEASE") };
    };
    if matches!(operation, ReleaseApproval::Install) {
        return if prior_digest == digest && prior_arch == arch { Ok(()) } else { Err("EXPLICIT_RELEASE_CHANGE_REQUIRED") };
    }
    if prior_arch != arch || [manifest, &prior].into_iter().any(|candidate| {
        items(&candidate["services"]).any(|service| service["storage"]["database"] != false
            || !service["storage"]["objectQuotaBytes"].is_null() || !service["migration"].is_null())
    }) {
        return Err("STATEFUL_RELEASE_CHANGE_REQUIRES_RECOVERY");
    }
    if matches!(operation, ReleaseApproval::Upgrade) {
        let previous = semver::Version::parse(prior["version"].as_str().ok_or("INVALID_VERSION")?)
            .map_err(|_| "INVALID_VERSION")?;
        let next = semver::Version::parse(manifest["version"].as_str().ok_or("INVALID_VERSION")?)
            .map_err(|_| "INVALID_VERSION")?;
        let range = manifest["upgrade"]["from"].as_str().ok_or("INVALID_VERSION_RANGE")?;
        if manifest["upgrade"]["strategy"] != "compatible" || !next.cmp_precedence(&previous).is_gt()
            || !version::matches(range, &previous)?
        {
            return Err("INCOMPATIBLE_UPGRADE");
        }
    } else if !known {
        return Err("UNKNOWN_ROLLBACK_RELEASE");
    }
    Ok(())
}

async fn approve(db: &PgPool, org: &str, digest: &str, arch: &str, expected: i64, approval: Approval, operation: ReleaseApproval) -> Result<Value> {
    let mut tx = db.begin().await.map_err(unavailable)?;
    let (trust_generation, trust) = authority(&mut tx).await?;
    if lock_org(&mut tx, org).await? != expected {
        return Err("STALE_GENERATION");
    }
    let (plugin, manifest, _) = candidate(&mut tx, digest, arch).await?;
    if signature::verify(manifest.clone(), trust)? != digest {
        return Err("ARTIFACT_MISMATCH");
    }
    version::check_sdks(&manifest)?;
    check_grants(&manifest, &approval)?;
    let uninstalling: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM registry_uninstall
        WHERE organization=$1 AND plugin=$2 AND completed_at IS NULL)")
        .bind(org).bind(&plugin).fetch_one(&mut *tx).await.map_err(unavailable)?;
    if uninstalling { return Err("UNINSTALL_PENDING"); }
    let purging: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM registry_purge
        WHERE organization=$1 AND plugin=$2 AND confirmed_at IS NOT NULL AND completed_at IS NULL)")
        .bind(org).bind(&plugin).fetch_one(&mut *tx).await.map_err(unavailable)?;
    if purging { return Err("PURGE_PENDING"); }
    let permissions: bool = sqlx::query_scalar("SELECT registry_permissions_pending($1,$2)")
        .bind(org).bind(&plugin).fetch_one(&mut *tx).await.map_err(unavailable)?;
    if permissions { return Err("PERMISSIONS_PENDING"); }
    check_release_change(&mut tx, org, &plugin, digest, arch, &manifest, operation).await?;
    if !matches!(operation, ReleaseApproval::Install) {
        sqlx::query("INSERT INTO registry_release_transition VALUES ($1,$2) ON CONFLICT DO NOTHING")
            .bind(org).bind(&plugin).execute(&mut *tx).await.map_err(unavailable)?;
    }

    sqlx::query("INSERT INTO registry_approval (organization,plugin,candidate,architecture,trust_generation,grants,
        frontend,inputs) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
        ON CONFLICT (organization,plugin) DO UPDATE SET candidate=excluded.candidate,architecture=excluded.architecture,
        trust_generation=excluded.trust_generation,grants=excluded.grants,frontend=excluded.frontend,inputs=excluded.inputs")
        .bind(org).bind(&plugin).bind(digest).bind(arch).bind(trust_generation)
        .bind(json!(approval.grants)).bind(approval.frontend).bind(&approval.inputs)
        .execute(&mut *tx).await.map_err(unavailable)?;
    let generation: i64 = sqlx::query_scalar("UPDATE registry_organization SET generation=generation+1 WHERE organization=$1 RETURNING generation")
        .bind(org).fetch_one(&mut *tx).await.map_err(unavailable)?;
    let action = match operation {
        ReleaseApproval::Install => "approve",
        ReleaseApproval::Upgrade => "approve-upgrade",
        ReleaseApproval::Rollback => "approve-rollback",
    };
    journal(&mut tx, action, &format!("{org}/{plugin}/{digest}")).await?;
    tx.commit().await.map_err(unavailable)?;
    Ok(json!({"generation":generation,"trustGeneration":trust_generation}))
}

/// The provider release an administrator selected for each capability of an organization (PRD 0054).
pub(crate) type Selections = BTreeMap<String, Selected>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Selected {
    plugin_id: String,
    candidate: String,
}

pub(crate) async fn provider_selections<'a, E>(db: E, org: &str) -> Result<Selections>
where E: sqlx::Executor<'a, Database = Postgres>
{
    let selected: Value = sqlx::query_scalar("SELECT registry_provider_selections($1)")
        .bind(org).fetch_one(db).await.map_err(unavailable)?;
    serde_json::from_value(selected).map_err(|_| "CATALOG_UNAVAILABLE")
}

/// The capabilities `plugin` was selected for in another release than `candidate`. Running `candidate` leaves them
/// unavailable until an administrator tests and selects it. The selection for an interface follows the update instead.
pub(crate) fn reselection<'a>(selections: &'a Selections, plugin: &str, candidate: &str) -> Vec<&'a str> {
    selections.iter().filter(|(capability, chosen)| chosen.plugin_id == plugin && chosen.candidate != candidate
            && !capability.starts_with("fp."))
        .map(|(capability, _)| capability.as_str()).collect()
}

/// Whether a group update would leave a plugin without a capability it requires, because an administrator selected
/// another release of the provider than the one that runs afterwards, or one that offers a version outside the plugin's
/// range. RELEASES are the packages after the update by plugin, CHANGED the plugins it installs or switches off.
fn check_selections(releases: &BTreeMap<String, (String, Value)>, changed: &BTreeSet<String>, selections: &Selections)
    -> Result<()>
{
    for (capability, chosen) in selections {
        let running = releases.get(&chosen.plugin_id).filter(|(digest, _)| *digest == chosen.candidate);
        for (plugin, (_, manifest)) in releases {
            if *plugin == chosen.plugin_id || !changed.contains(plugin) && !changed.contains(&chosen.plugin_id) { continue; }
            for consumed in items(&manifest["capabilities"]["consumed"])
                .filter(|consumed| consumed["id"] == capability.as_str() && consumed["optional"] != true)
            {
                let Some((digest, provider)) = running else {
                    eprintln!("{plugin} requires {capability}, and {} was selected for it in another release", chosen.plugin_id);
                    return Err("PROVIDER_RESELECTION_REQUIRED");
                };
                let range = consumed["range"].as_str().ok_or("INVALID_MANIFEST")?;
                let mut suitable = false;
                for offered in bindable(digest, provider, capability, selections) {
                    let version = semver::Version::parse(offered["version"].as_str().ok_or("INVALID_MANIFEST")?)
                        .map_err(|_| "INVALID_VERSION")?;
                    suitable |= version::matches(range, &version)?;
                }
                if !suitable {
                    eprintln!("{plugin} requires {capability} {range}, which the selected {} does not offer", chosen.plugin_id);
                    return Err("CONSUMER_INCOMPATIBLE");
                }
            }
        }
    }
    Ok(())
}

/// The capability of `provider` that may bind to `wanted`: its own, or once selected, the one it declares to
/// implement it or that offers it as an interface. A selection excludes every other provider and every other release of the selected one.
fn bindable<'a>(digest: &str, provider: &'a Value, wanted: &str, selections: &Selections)
    -> impl Iterator<Item = &'a Value>
{
    let selected = selections.get(wanted)
        .map(|chosen| provider["id"] == chosen.plugin_id.as_str() && digest == chosen.candidate);
    let implementing: BTreeSet<&str> = items(&provider["providerDeclarations"])
        .filter(|declaration| selected == Some(true) && declaration["implements"] == wanted)
        .filter_map(|declaration| declaration["capability"].as_str())
        .chain(items(&provider["capabilities"]["provided"])
            .filter(|offered| selected == Some(true) && offered["interface"] == wanted).filter_map(|offered| offered["id"].as_str()))
        .collect();
    let wanted = wanted.to_owned();
    items(&provider["capabilities"]["provided"]).filter(move |offered| selected != Some(false)
        && (offered["id"] == wanted || offered["id"].as_str().is_some_and(|id| implementing.contains(id))))
}

fn resolve_capabilities(manifest: &Value, active: &[(String, Value)], selections: &Selections)
    -> Result<BTreeMap<String, Value>>
{
    let mut bindings = BTreeMap::new();
    for consumed in items(&manifest["capabilities"]["consumed"]).filter(|item| item["optional"] != true) {
        let id = consumed["id"].as_str().ok_or("INVALID_MANIFEST")?;
        let range = consumed["range"].as_str().ok_or("INVALID_MANIFEST")?;
        for (digest, provider) in active {
            for offered in bindable(digest, provider, id, selections) {
                let version = semver::Version::parse(offered["version"].as_str().ok_or("INVALID_MANIFEST")?)
                    .map_err(|_| "INVALID_VERSION")?;
                if version::matches(range,&version)?
                    && bindings.insert(id.to_owned(), json!({
                        "plugin":provider["id"],"candidate":digest,"version":version.to_string()
                    })).is_some()
                {
                    return Err("CAPABILITY_AMBIGUOUS");
                }
            }
        }
        if !bindings.contains_key(id) {
            return Err("DEPENDENCY_MISSING");
        }
    }
    Ok(bindings)
}

async fn intent(db: &PgPool, org: &str, digest: &str, arch: &str, expected: i64, request: &str) -> Result<Value> {
    id(request)?;
    let mut tx = db.begin().await.map_err(unavailable)?;
    let (trust_generation, trust) = authority(&mut tx).await?;
    let generation = lock_org(&mut tx, org).await?;
    if let Some((old, target, previous, revision, snapshot)) =
        sqlx::query_as::<_, (String,String,i64,i64,Value)>("SELECT candidate,architecture,organization_generation,trust_generation,snapshot
            FROM registry_intent WHERE organization=$1 AND request_id=$2")
            .bind(org).bind(request).fetch_optional(&mut *tx).await.map_err(unavailable)?
    {
        if old != digest || target != arch || previous != expected {
            return Err("IDEMPOTENCY_CONFLICT");
        }
        if generation != previous || trust_generation != revision {
            return Err("STALE_GENERATION");
        }
        let (_, manifest, _) = candidate(&mut tx, digest, arch).await?;
        version::check_sdks(&manifest)?;
        return Ok(snapshot);
    }
    if generation != expected {
        return Err("STALE_GENERATION");
    }
    let (plugin, manifest, workloads) = candidate(&mut tx, digest, arch).await?;
    if signature::verify(manifest.clone(), trust.clone())? != digest {
        return Err("ARTIFACT_MISMATCH");
    }
    let approval: (Value,bool,i64,Option<Value>) = sqlx::query_as("SELECT grants,frontend,trust_generation,inputs FROM registry_approval
        WHERE organization=$1 AND plugin=$2 AND candidate=$3 AND architecture=$4")
        .bind(org).bind(&plugin).bind(digest).bind(arch).fetch_optional(&mut *tx).await.map_err(unavailable)?
        .ok_or("GRANT_REQUIRED")?;
    if approval.2 != trust_generation {
        return Err("STALE_GENERATION");
    }
    let grants = serde_json::from_value(approval.0).map_err(|_| "CATALOG_UNAVAILABLE")?;
    let approval = Approval { grants, frontend: approval.1, inputs: approval.3 };
    check_grants(&manifest, &approval)?;
    let active = sqlx::query_as::<_,(String, Value)>("SELECT c.digest,c.manifest FROM registry_eligible_activation a JOIN registry_candidate c
        ON c.digest=a.candidate AND c.architecture=a.architecture WHERE a.organization=$1 AND a.plugin<>$2 AND a.architecture=$3")
        .bind(org).bind(&plugin).bind(arch).fetch_all(&mut *tx).await.map_err(unavailable)?;
    let selections = provider_selections(&mut *tx, org).await?;
    let snapshot = install_plan(org, request, &plugin, digest, arch, generation, trust_generation,
        manifest, workloads, approval, trust, active, &selections)?;
    let occupied: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM registry_intent
        WHERE organization=$1 AND plugin=$2 AND organization_generation=$3 AND trust_generation=$4)")
        .bind(org).bind(&plugin).bind(generation).bind(trust_generation)
        .fetch_one(&mut *tx).await.map_err(unavailable)?;
    if occupied { return Err("OPERATION_CONFLICT"); }
    sqlx::query("INSERT INTO registry_intent VALUES ($1,$2,$3,$4,$5,$6,$7,$8)")
        .bind(org).bind(request).bind(plugin).bind(digest).bind(arch).bind(generation).bind(trust_generation)
        .bind(&snapshot).execute(&mut *tx).await.map_err(unavailable)?;
    journal(&mut tx, "intent", request).await?;
    tx.commit().await.map_err(unavailable)?;
    Ok(snapshot)
}

/// Whether MANIFEST can run beside the ACTIVE packages with everything that it requires: the plugins it names and those
/// its capabilities are bound to, and what those require in turn.
fn check_requirements<'a>(manifest: &'a Value, active: impl Iterator<Item = &'a Value>, bindings: &BTreeMap<String, Value>)
    -> Result<()>
{
    let required: Vec<&str> = std::iter::once(&manifest["id"]).chain(bindings.values().map(|provider| &provider["plugin"]))
        .filter_map(Value::as_str).collect();
    dependency::installable(active.chain([manifest]), &required)
}

pub(crate) fn install_plan(org: &str, request: &str, plugin: &str, digest: &str, arch: &str,
    generation: i64, trust_generation: i64, manifest: Value, workloads: Value, approval: Approval,
    trust: Value, active: Vec<(String, Value)>, selections: &Selections) -> Result<Value>
{
    version::check_sdks(&manifest)?;
    for (_, package) in &active {
        signature::verify(package.clone(), trust.clone())?;
    }
    let bindings = resolve_capabilities(&manifest, &active, selections)?;
    check_requirements(&manifest, active.iter().map(|(_, package)| package), &bindings)?;
    let execution_plans: BTreeMap<_, _> = items(&manifest["services"])
        .map(|service| (service["id"].as_str().unwrap_or_default().to_owned(), service["resources"].clone()))
        .collect();
    let workload_ports: BTreeMap<_, _> = items(&manifest["services"])
        .map(|service| (service["id"].as_str().unwrap_or_default().to_owned(), service["port"].clone()))
        .collect();
    // Operator-provisioned inputs are named, never valued, by the signed service declaration.
    let declared = |field: &str| -> BTreeMap<String, Value> {
        items(&manifest["services"])
            .filter(|service| service[field].as_array().is_some_and(|names| !names.is_empty()))
            .map(|service| (service["id"].as_str().unwrap_or_default().to_owned(), service[field].clone()))
            .collect()
    };
    let (workload_secrets, workload_egress) = (declared("secretRefs"), declared("egressProfiles"));
    // Services whose signed declaration says they write to the organization audit log (Q2).
    let workload_audit: BTreeMap<_, _> = items(&manifest["services"])
        .filter(|service| service["audit"] == true)
        .map(|service| (service["id"].as_str().unwrap_or_default().to_owned(), json!(true)))
        .collect();
    // Every service of an application that takes part in calls between applications (PRD 0100).
    let workload_services: BTreeMap<_, _> = items(&manifest["services"]).filter(|_| crate::services::takes_part(&manifest))
        .map(|service| (service["id"].as_str().unwrap_or_default().to_owned(), json!(true)))
        .collect();
    // A service signed by an OCI index digest runs the platform manifest approved from it. Engines that store the
    // index address the image only through the index, so the executor also receives the signed index digest.
    let workload_indexes: BTreeMap<_, _> = items(&manifest["services"])
        .filter_map(|service| {
            let id = service["id"].as_str()?;
            let signed = service["image"]["digest"].as_str()?;
            let approved = workloads[id].as_str()?.rsplit_once('@')?.1;
            (signed != approved).then(|| (id.to_owned(), json!(signed)))
        })
        .collect();
    let route_plan = crate::manifest::approved_routes(&manifest, &approval.grants);
    let provisioning = approval.inputs.is_some().then(|| provisioning_plan(&manifest));
    let mut snapshot = json!({"organization":org,"requestId":request,"plugin":plugin,"candidate":digest,
        "architecture":arch,"generation":generation,"trustGeneration":trust_generation,
        "workloads":workloads,"executionPlans":execution_plans,"workloadPorts":workload_ports,
        "workloadSecrets":workload_secrets,"workloadEgress":workload_egress,"workloadIndexes":workload_indexes,"workloadAudit":workload_audit,
        "workloadServices":workload_services,"routingPlans":route_plan,"grants":approval.grants,"bindings":bindings,"state":"pending"});
    if let (Some(inputs), Some(provisioning)) = (approval.inputs, provisioning) {
        snapshot["inputs"] = inputs;
        snapshot["provisioning"] = provisioning;
    }
    Ok(snapshot)
}

/// What the deployment controller provisions for each service before it reconciles the fence (handoff 1.12).
pub(crate) fn provisioning_plan(manifest: &Value) -> Value {
    let services: serde_json::Map<_, _> = items(&manifest["services"]).map(|service| {
        (service["id"].as_str().unwrap_or_default().to_owned(), json!({
            "database": service["storage"]["database"] == true,
            "migration": service["migration"],
            "generatedSecrets": service.get("generatedSecrets").cloned().unwrap_or_else(|| json!([])),
        }))
    }).collect();
    Value::Object(services)
}

async fn revoke_approval(db: &PgPool, org: &str, plugin: &str, expected: i64) -> Result<Value> {
    id(plugin)?;
    id(org)?;
    let (outcome,generation) = sqlx::query_as::<_,(String,Option<i64>)>(
        "SELECT outcome,result_generation FROM registry_withdraw_plugin($1,$2,$3,session_user::text,NULL)")
        .bind(org).bind(plugin).bind(expected).fetch_one(db).await.map_err(unavailable)?;
    match (outcome.as_str(),generation) {
        ("SAVED",Some(generation)) => Ok(json!({"generation":generation})),
        ("STALE_GENERATION",_) => Err("STALE_GENERATION"),
        ("OPERATION_UNKNOWN",_) => Err("OPERATION_UNKNOWN"),
        _ => Err("CATALOG_UNAVAILABLE"),
    }
}

async fn uninstall(db: &PgPool, org: &str, plugin: &str, request: &str, target: &str,
    expected: i64, replacing: bool) -> Result<Value>
{
    id(org)?;
    id(plugin)?;
    id(request)?;
    if !matches!(target, "compose" | "kubernetes") {
        return Err("INVALID_TARGET");
    }
    let outcome: String = sqlx::query_scalar(
        "SELECT registry_uninstall_retained($1,$2,$3,$4,$5,session_user::text,NULL,NULL,$6)")
        .bind(org).bind(plugin).bind(request).bind(target).bind(expected).bind(replacing)
        .fetch_one(db).await.map_err(unavailable)?;
    match outcome.as_str() {
        "cleanupPending" | "uninstalled" => Ok(json!({"state":outcome,"data":"retained"})),
        "STALE_GENERATION" => Err("STALE_GENERATION"),
        "IDEMPOTENCY_CONFLICT" => Err("IDEMPOTENCY_CONFLICT"),
        "OPERATION_CONFLICT" => Err("OPERATION_CONFLICT"),
        "OPERATION_UNKNOWN" => Err("OPERATION_UNKNOWN"),
        "DISABLE_REQUIRED" => Err("DISABLE_REQUIRED"),
        "DEPENDENCY_IN_USE" => Err("DEPENDENCY_IN_USE"),
        _ => Err("CATALOG_UNAVAILABLE"),
    }
}

async fn inspect(db: &PgPool, org: &str, request: &str) -> Result<Value> {
    id(org)?;
    id(request)?;
    let (org_generation, current_org, trust_generation, current_trust, snapshot) =
        sqlx::query_as::<_,(i64,i64,i64,i64,Value)>("SELECT i.organization_generation,o.generation,
            i.trust_generation,a.generation,i.snapshot FROM registry_intent i
            JOIN registry_organization o ON i.organization=o.organization
            CROSS JOIN registry_authority a WHERE i.organization=$1 AND i.request_id=$2 AND NOT pg_is_in_recovery()")
        .bind(org).bind(request).fetch_optional(db).await.map_err(unavailable)?.ok_or("OPERATION_UNKNOWN")?;
    if org_generation != current_org || trust_generation != current_trust {
        return Err("STALE_GENERATION");
    }
    Ok(snapshot)
}

async fn execution_fence(db: &PgPool, org: &str, request: &str, blobs: &str) -> Result<Value> {
    let initial = inspect(db, org, request).await?;
    let digest = initial["candidate"].as_str().ok_or("CATALOG_UNAVAILABLE")?;
    let arch = initial["architecture"].as_str().ok_or("CATALOG_UNAVAILABLE")?;
    let (manifest, trust): (Value, Value) = sqlx::query_as(
        "SELECT c.manifest,a.trust FROM registry_candidate c CROSS JOIN registry_authority a
         WHERE c.digest=$1 AND c.architecture=$2 AND NOT pg_is_in_recovery()")
        .bind(digest).bind(arch).fetch_one(db).await.map_err(unavailable)?;
    if signature::verify(manifest.clone(), trust)? != digest {
        return Err("ARTIFACT_MISMATCH");
    }
    version::check_sdks(&manifest)?;
    let workloads = tokio::task::block_in_place(|| artifact::verify(&manifest, Path::new(blobs), arch))?;
    if json!(workloads) != initial["workloads"] {
        return Err("ARTIFACT_MISMATCH");
    }

    let mut tx = db.begin().await.map_err(unavailable)?;
    let (trust_generation, _) = authority(&mut tx).await?;
    let generation = lock_org(&mut tx, org).await?;
    if initial["generation"].as_i64() != Some(generation)
        || initial["trustGeneration"].as_i64() != Some(trust_generation)
    {
        return Err("STALE_GENERATION");
    }
    let existing: Option<String> = sqlx::query_scalar(
        "SELECT nonce::text FROM registry_execution_fence WHERE organization=$1 AND request_id=$2")
        .bind(org).bind(request).fetch_optional(&mut *tx).await.map_err(unavailable)?;
    if let Some(nonce) = existing {
        return Ok(json!({"state":"prepared","fence":nonce,"intent":initial}));
    }
    let nonce: String = sqlx::query_scalar(
        "INSERT INTO registry_execution_fence (organization,request_id,nonce)
         VALUES ($1,$2,gen_random_uuid()) RETURNING nonce::text")
        .bind(org).bind(request).fetch_one(&mut *tx).await.map_err(unavailable)?;
    journal(&mut tx, "prepare-execution", request).await?;
    tx.commit().await.map_err(unavailable)?;
    Ok(json!({"state":"prepared","fence":nonce,"intent":initial}))
}

async fn inspect_fence(db: &PgPool, org: &str, request: &str, fence: &str) -> Result<Value> {
    id(org)?;
    id(request)?;
    id(fence)?;
    let snapshot: Value = sqlx::query_scalar(
        "SELECT i.snapshot FROM registry_execution_fence f
         JOIN registry_intent i USING (organization,request_id)
         JOIN registry_organization o USING (organization)
         CROSS JOIN registry_authority a
         WHERE f.organization=$1 AND f.request_id=$2 AND f.nonce::text=$3
           AND i.organization_generation=o.generation AND i.trust_generation=a.generation
           AND NOT pg_is_in_recovery()")
        .bind(org).bind(request).bind(fence).fetch_optional(db).await.map_err(unavailable)?
        .ok_or("EXECUTION_FENCE_INVALID")?;
    Ok(snapshot)
}

async fn pending_native_install(db: &PgPool, org: &str) -> Result<Value> {
    id(org)?;
    let pending = sqlx::query_as::<_,(String,String)>("
        SELECT i.request_id,f.nonce::text FROM registry_install_receipt r
        JOIN registry_intent i ON i.organization=r.organization AND i.request_id=r.request_id::text
        JOIN registry_execution_fence f ON f.organization=i.organization AND f.request_id=i.request_id
        JOIN registry_organization o ON o.organization=i.organization
        CROSS JOIN registry_authority a
        WHERE i.organization=$1 AND i.organization_generation=o.generation AND i.trust_generation=a.generation
          AND NOT pg_is_in_recovery() AND NOT EXISTS (
            SELECT FROM registry_execution_observation observation WHERE observation.organization=i.organization
                AND observation.request_id=i.request_id AND observation.state IN ('quarantined','cleaned'))
          AND NOT EXISTS (
            SELECT FROM registry_runtime_activation runtime JOIN registry_eligible_activation e USING (organization,plugin)
            WHERE runtime.organization=i.organization AND runtime.request_id=i.request_id)
        ORDER BY i.request_id").bind(org).fetch_all(db).await.map_err(unavailable)?;
    Ok(json!({"organization":org,"installations":pending.into_iter()
        .map(|(request,fence)| json!({"requestId":request,"fence":fence})).collect::<Vec<_>>()}))
}

/// Read-only plan for a group of stateful replacements. Take generation,
/// approvals and live controller fences from one database snapshot. No
/// authority to retire or install is granted here.
/// An application withdrawn because its publisher key was revoked keeps its approval and its last activation. It is
/// planned too, as `withdrawn`, so that a release signed with another key can replace it (PRD 0095 R-18); nothing
/// makes it run again. One that does not run for any other reason is refused.
async fn replacement_plan(db: &PgPool, org: &str, target: &str, arch: &str, changes: &[&str]) -> Result<Value> {
    id(org)?;
    if changes.is_empty() || !matches!(target, "compose" | "kubernetes") || !matches!(arch, "amd64" | "arm64") {
        return Err("INVALID_REQUEST");
    }
    for plugin in changes { id(plugin)?; }
    #[derive(sqlx::FromRow)]
    struct Current {
        plugin: String,
        candidate: String,
        manifest: Value,
        generation: i64,
        request: Option<String>,
        fence: Option<String>,
        source: Option<String>,
        manifest_digest: Option<String>,
        approval: sqlx::types::Json<Approval>,
        withdrawn: bool,
    }
    let current = sqlx::query_as::<_, Current>("
        SELECT p.plugin,p.candidate,c.manifest,o.generation,r.request_id AS request,f.nonce::text AS fence,
               s.source,s.command->>'manifestDigest' AS manifest_digest,
               jsonb_build_object('grants',p.grants,'frontend',p.frontend,'inputs',p.inputs) AS approval,
               coalesce(a.trust->(c.manifest->'integrity'->>'keyId')->>'status'='revoked',false) AS withdrawn
        FROM registry_approval p JOIN registry_organization o USING (organization)
        JOIN registry_candidate c ON c.digest=p.candidate AND c.architecture=p.architecture
        CROSS JOIN registry_authority a
        LEFT JOIN registry_active e ON e.organization=p.organization AND e.plugin=p.plugin
            AND e.candidate=p.candidate AND e.architecture=p.architecture AND e.architecture=$3
            AND (a.trust->(c.manifest->'integrity'->>'keyId')->>'status'='revoked'
                OR EXISTS (SELECT FROM registry_eligible_activation g
                    WHERE g.organization=p.organization AND g.plugin=p.plugin))
        LEFT JOIN registry_runtime_activation r ON r.organization=e.organization AND r.plugin=e.plugin AND r.target=$2
        LEFT JOIN registry_execution_fence f ON f.organization=r.organization AND f.request_id=r.request_id
        LEFT JOIN registry_source_install s ON s.organization=r.organization AND s.request_id::text=r.request_id
            AND s.candidate=p.candidate AND s.architecture=p.architecture AND s.state='approved'
        WHERE p.organization=$1 AND NOT pg_is_in_recovery()")
        .bind(org).bind(target).bind(arch).fetch_all(db).await.map_err(unavailable)?;
    let generation: i64 = sqlx::query_scalar(
        "SELECT generation FROM registry_organization WHERE organization=$1 AND NOT pg_is_in_recovery()")
        .bind(org).fetch_optional(db).await.map_err(unavailable)?.ok_or("OPERATION_UNKNOWN")?;
    if current.iter().any(|row| row.generation != generation) { return Err("STALE_GENERATION"); }
    let by_id: BTreeMap<_, _> = current.iter().map(|row| (row.plugin.as_str(), row)).collect();
    // Nothing runs of a change without an approval. Disabled, it gets the new release (replace-disabled); uninstalled or
    // never installed, there is nothing to replace.
    let held = sqlx::query_as::<_, (String, Value, String)>("
        SELECT d.plugin,c.manifest->'version',d.candidate FROM registry_disabled_plugins($1) d
        JOIN registry_candidate c ON c.digest=d.candidate AND c.architecture=d.architecture ORDER BY d.plugin")
        .bind(org).fetch_all(db).await.map_err(unavailable)?;
    let (approved, stopped): (Vec<&str>, Vec<&str>) = changes.iter().copied().partition(|plugin| by_id.contains_key(plugin));
    let disabled: Vec<_> = held.iter().filter(|(plugin, ..)| stopped.contains(&plugin.as_str()))
        .map(|(plugin, version, candidate)| json!({"pluginId":plugin, "version":version, "candidate":candidate})).collect();
    let absent: Vec<_> = stopped.iter().filter(|plugin| held.iter().all(|(name, ..)| name != *plugin)).collect();
    let mut retire = Vec::new();
    for plugin in dependency::retirement_order(current.iter().map(|row| &row.manifest), &approved)? {
        let row = by_id.get(plugin).ok_or("OPERATION_UNKNOWN")?;
        let (Some(request), Some(fence)) = (&row.request, &row.fence) else {
            eprintln!("{plugin} has no eligible activation on {target} ({arch})");
            return Err("ACTIVATION_REQUIRED");
        };
        if !crate::source_install::matches_unattended(&row.manifest, &row.approval) {
            return Err("APPROVAL_REQUIRED");
        }
        retire.push(json!({"pluginId":plugin, "version":row.manifest["version"], "candidate":row.candidate,
            "requestId":request, "fence":fence, "grants":row.approval.grants, "withdrawn":row.withdrawn,
            "source":row.source, "manifestDigest":row.manifest_digest}));
    }
    Ok(json!({"generation":generation, "retire":retire, "disabled":disabled, "absent":absent}))
}

/// Whether the packages of a group update, STAGED as PLUGIN=DIGEST in the order of their installation, will find what
/// they require. PLUGIN= without a digest is one that the update switches off. check-replacement sees one package at a
/// time; the installation would refuse this one only after the applications were retired. The read grants no authority.
async fn check_replacement_requirements(db: &PgPool, org: &str, arch: &str, expected: i64, staged: &[&str]) -> Result<Value> {
    id(org)?;
    let mut tx = db.begin().await.map_err(unavailable)?;
    if lock_org(&mut tx, org).await? != expected { return Err("STALE_GENERATION"); }
    let staged = staged.iter().map(|item| item.split_once('=').ok_or("INVALID_REQUEST")).collect::<Result<Vec<_>>>()?;
    let mut active = sqlx::query_as::<_,(String, Value)>("SELECT c.digest,c.manifest FROM registry_eligible_activation a
        JOIN registry_candidate c ON c.digest=a.candidate AND c.architecture=a.architecture
        WHERE a.organization=$1 AND a.architecture=$2 AND a.plugin<>ALL($3)")
        .bind(org).bind(arch).bind(staged.iter().map(|(plugin, _)| *plugin).collect::<Vec<_>>())
        .fetch_all(&mut *tx).await.map_err(unavailable)?;
    let selections = provider_selections(&mut *tx, org).await?;
    for (plugin, digest) in staged.into_iter().filter(|(_, digest)| !digest.is_empty()) {
        let (owner, manifest, _) = candidate(&mut tx, digest, arch).await?;
        if owner != plugin { return Err("CANDIDATE_UNKNOWN"); }
        // Only the required plugins are checked here. The installation reports a capability that no provider offers.
        let bindings = resolve_capabilities(&manifest, &active, &selections).unwrap_or_default();
        check_requirements(&manifest, active.iter().map(|(_, package)| package), &bindings)
            .inspect_err(|_| eprintln!("{plugin} cannot be installed beside the applications of this organization"))?;
        active.push((digest.to_owned(), manifest));
    }
    Ok(json!({"generation":expected}))
}

/// Check the staged candidate against the live approval before the first revocation. ACCEPTED is a JSON array of
/// the newly declared inputs the operator approved for it, each egress:PROFILE or secret:REFERENCE.
/// The generation is checked again by revoke-approval. This read grants no authority.
async fn check_replacement(db: &PgPool, org: &str, plugin: &str, digest: &str, arch: &str, expected: i64, accepted: &str) -> Result<Value> {
    id(org)?;
    id(plugin)?;
    let accepted = serde_json::from_str(accepted).map_err(|_| "INVALID_REQUEST")?;
    let (generation, running, manifest, approval, trust) = sqlx::query_as::<_, (i64, Value, Value, sqlx::types::Json<Approval>, Value)>("
        SELECT o.generation,r.manifest,c.manifest,jsonb_build_object('grants',p.grants,'frontend',p.frontend,'inputs',p.inputs),a.trust
        FROM registry_approval p JOIN registry_organization o USING (organization)
        JOIN registry_candidate r ON r.digest=p.candidate AND r.architecture=p.architecture
        JOIN registry_candidate c ON c.plugin=p.plugin AND c.architecture=p.architecture
        CROSS JOIN registry_authority a
        WHERE p.organization=$1 AND p.plugin=$2 AND c.digest=$3 AND c.architecture=$4 AND NOT pg_is_in_recovery()")
        .bind(org).bind(plugin).bind(digest).bind(arch).fetch_optional(db).await.map_err(unavailable)?
        .ok_or("CANDIDATE_UNKNOWN")?;
    if generation != expected { return Err("STALE_GENERATION"); }
    if signature::verify(manifest.clone(), trust)? != digest { return Err("ARTIFACT_MISMATCH"); }
    version::check_sdks(&manifest)?;
    let grants = crate::source_install::check_replacement(&running, &manifest, approval.0, &accepted)?;
    // The candidate cannot run without these. `missing` are those that are disabled or not installed now.
    let requires: Vec<&str> = items(&manifest["dependencies"]).filter(|dependency| dependency["optional"] == false)
        .filter_map(|dependency| dependency["id"].as_str()).collect();
    let missing: Vec<String> = sqlx::query_scalar("
        SELECT required FROM unnest($2::text[]) required WHERE NOT EXISTS (
            SELECT FROM registry_approval p WHERE p.organization=$1 AND p.plugin=required)")
        .bind(org).bind(&requires).fetch_all(db).await.map_err(unavailable)?;
    Ok(json!({"candidate":digest, "grants":grants, "requires":requires, "missing":missing}))
}

/// PRD 0102: what an update carries over from the release of PLUGIN that ORG approved to the staged candidate DIGEST. The
/// read changes no access. PERMISSIONS_PENDING: Authorization has not confirmed every event of the plugin yet, and a late
/// one could undo the answer.
async fn carried_permissions(db: &PgPool, org: &str, plugin: &str, digest: &str, arch: &str) -> Result<Value> {
    id(org)?;
    id(plugin)?;
    let (running, grants, release, pending) = sqlx::query_as::<_, (Value, sqlx::types::Json<BTreeSet<String>>, Value, bool)>("
        SELECT r.manifest,p.grants,c.manifest,EXISTS (SELECT FROM registry_permission_event e
            WHERE e.organization=p.organization AND e.plugin=p.plugin AND e.delivered_at IS NULL)
        FROM registry_approval p JOIN registry_candidate r ON r.digest=p.candidate AND r.architecture=p.architecture
        JOIN registry_candidate c ON c.plugin=p.plugin AND c.architecture=p.architecture
        WHERE p.organization=$1 AND p.plugin=$2 AND c.digest=$3 AND c.architecture=$4 AND NOT pg_is_in_recovery()")
        .bind(org).bind(plugin).bind(digest).bind(arch).fetch_optional(db).await.map_err(unavailable)?
        .ok_or("CANDIDATE_UNKNOWN")?;
    if pending { return Err("PERMISSIONS_PENDING"); }
    Ok(crate::manifest::carry_over(&running, &grants.0, &release))
}

/// PRD 0095 R-20: enabling the disabled PLUGIN will start the staged candidate DIGEST instead of its last release. It
/// approves nothing: an administrator still reviews and confirms the enablement in the Shell.
async fn replace_disabled(db: &PgPool, org: &str, plugin: &str, digest: &str, arch: &str) -> Result<Value> {
    id(org)?;
    id(plugin)?;
    let mut tx = db.begin().await.map_err(unavailable)?;
    let (_, trust) = authority(&mut tx).await?;
    lock_org(&mut tx, org).await?;
    if sqlx::query_scalar::<_, i32>("SELECT 1 FROM registry_approval WHERE organization=$1 AND plugin=$2")
        .bind(org).bind(plugin).fetch_optional(&mut *tx).await.map_err(unavailable)?.is_some()
    {
        return Err("DISABLE_REQUIRED");
    }
    let (request, prior, inputs) = sqlx::query_as::<_, (String, Value, Option<Value>)>("
        SELECT d.request_id,c.manifest,i.snapshot->'inputs' FROM registry_disabled_plugins($1) d
        JOIN registry_candidate c ON c.digest=d.candidate AND c.architecture=d.architecture
        JOIN registry_intent i ON i.organization=$1 AND i.request_id=d.request_id WHERE d.plugin=$2 AND d.architecture=$3")
        .bind(org).bind(plugin).bind(arch).fetch_optional(&mut *tx).await.map_err(unavailable)?
        .ok_or("OPERATION_UNKNOWN")?;
    let manifest: Value = sqlx::query_scalar(
        "SELECT manifest FROM registry_candidate WHERE plugin=$1 AND digest=$2 AND architecture=$3")
        .bind(plugin).bind(digest).bind(arch).fetch_optional(&mut *tx).await.map_err(unavailable)?
        .ok_or("CANDIDATE_UNKNOWN")?;
    if signature::verify(manifest.clone(), trust)? != digest { return Err("ARTIFACT_MISMATCH"); }
    version::check_sdks(&manifest)?;
    let release = |manifest: &Value| manifest["version"].as_str().and_then(|text| semver::Version::parse(text).ok())
        .ok_or("INVALID_VERSION");
    if release(&manifest)?.cmp_precedence(&release(&prior)?).is_lt() { return Err("INCOMPATIBLE_UPGRADE"); }
    let inputs = crate::source_install::replacement_inputs(&manifest, &inputs.unwrap_or_default());
    sqlx::query("INSERT INTO registry_disabled_replacement (organization,plugin,request_id,candidate,architecture,inputs)
        VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (organization,plugin) DO UPDATE SET request_id=excluded.request_id,
            candidate=excluded.candidate,architecture=excluded.architecture,inputs=excluded.inputs")
        .bind(org).bind(plugin).bind(request).bind(digest).bind(arch).bind(inputs)
        .execute(&mut *tx).await.map_err(unavailable)?;
    journal(&mut tx, "replace-disabled", &format!("{org}/{plugin}/{digest}")).await?;
    tx.commit().await.map_err(unavailable)?;
    Ok(json!({"candidate":digest}))
}

/// Checks a whole group update, STAGED as PLUGIN=DIGEST, against the provider selections before anything is retired. PLUGIN=
/// without a digest is a plugin that the update switches off.
/// check-replacement sees one package at a time. The read grants no authority.
async fn check_replacement_selections(db: &PgPool, org: &str, arch: &str, expected: i64, staged: &[&str]) -> Result<Value> {
    id(org)?;
    let mut tx = db.begin().await.map_err(unavailable)?;
    if lock_org(&mut tx, org).await? != expected { return Err("STALE_GENERATION"); }
    let mut releases: BTreeMap<String, (String, Value)> = sqlx::query_as::<_, (String, String, Value)>("
        SELECT p.plugin,p.candidate,c.manifest FROM registry_approval p
        JOIN registry_candidate c ON c.digest=p.candidate AND c.architecture=p.architecture WHERE p.organization=$1")
        .bind(org).fetch_all(&mut *tx).await.map_err(unavailable)?
        .into_iter().map(|(plugin, digest, manifest)| (plugin, (digest, manifest))).collect();
    let mut changed = BTreeSet::new();
    for item in staged {
        let (plugin, digest) = item.split_once('=').ok_or("INVALID_REQUEST")?;
        if digest.is_empty() {
            releases.remove(plugin);
            changed.insert(plugin.to_owned());
            continue;
        }
        let (owner, manifest, _) = candidate(&mut tx, digest, arch).await?;
        if owner != plugin { return Err("CANDIDATE_UNKNOWN"); }
        releases.insert(owner.clone(), (digest.to_owned(), manifest));
        changed.insert(owner);
    }
    check_selections(&releases, &changed, &provider_selections(&mut *tx, org).await?)?;
    Ok(json!({"generation":expected}))
}

/// The native installations of ORG for TARGET whose fence may still run, activated or not: what an operator
/// reconciles after restoring an installation or restarting its applications.
async fn native_installs(db: &PgPool, org: &str, target: &str) -> Result<Value> {
    id(org)?;
    if !matches!(target, "compose" | "kubernetes") { return Err("INVALID_REQUEST"); }
    let installed = sqlx::query_as::<_,(String,String,String)>("
        SELECT i.request_id,f.nonce::text,i.plugin FROM registry_install_receipt r
        JOIN registry_intent i ON i.organization=r.organization AND i.request_id=r.request_id::text
        JOIN registry_execution_fence f ON f.organization=i.organization AND f.request_id=i.request_id
        JOIN registry_organization o ON o.organization=i.organization
        CROSS JOIN registry_authority a
        WHERE i.organization=$1 AND r.command->>'target'=$2 AND i.organization_generation=o.generation
          AND i.trust_generation=a.generation AND NOT pg_is_in_recovery() AND NOT EXISTS (
            SELECT FROM registry_execution_observation observation WHERE observation.organization=i.organization
                AND observation.request_id=i.request_id AND observation.target=$2
                AND observation.state IN ('quarantined','cleaned'))
        ORDER BY i.organization_generation,i.request_id").bind(org).bind(target).fetch_all(db).await.map_err(unavailable)?;
    Ok(json!({"organization":org,"target":target,"installations":installed.into_iter()
        .map(|(request,fence,plugin)| json!({"requestId":request,"fence":fence,"pluginId":plugin})).collect::<Vec<_>>()}))
}

async fn observe_execution(db: &PgPool, org: &str, request: &str, fence: &str, target: &str, state: &str) -> Result<Value> {
    id(org)?;
    id(request)?;
    id(fence)?;
    if !matches!(target, "compose" | "kubernetes") || !matches!(state, "running" | "quarantined" | "cleaned") {
        return Err("INVALID_REQUEST");
    }
    let mut tx = db.begin().await.map_err(unavailable)?;
    let (trust, _) = authority(&mut tx).await?;
    let generation = lock_org(&mut tx, org).await?;
    let (expected_org, expected_trust): (i64, i64) = sqlx::query_as(
        "SELECT i.organization_generation,i.trust_generation FROM registry_execution_fence f
         JOIN registry_intent i USING (organization,request_id)
         WHERE f.organization=$1 AND f.request_id=$2 AND f.nonce::text=$3")
        .bind(org).bind(request).bind(fence).fetch_optional(&mut *tx).await.map_err(unavailable)?
        .ok_or("EXECUTION_FENCE_INVALID")?;
    if state == "running" && (generation != expected_org || trust != expected_trust) {
        return Err("EXECUTION_FENCE_INVALID");
    }
    let previous: Option<String> = sqlx::query_scalar(
        "SELECT state FROM registry_execution_observation WHERE organization=$1 AND request_id=$2 AND target=$3")
        .bind(org).bind(request).bind(target).fetch_optional(&mut *tx).await.map_err(unavailable)?;
    if previous.as_deref() != Some(state) {
        if matches!((previous.as_deref(), state), (Some("cleaned"), _) | (Some("quarantined"), "running")) {
            return Err("INVALID_EXECUTION_TRANSITION");
        }
        sqlx::query("INSERT INTO registry_execution_observation (organization,request_id,target,state)
            VALUES ($1,$2,$3,$4) ON CONFLICT (organization,request_id,target)
            DO UPDATE SET state=excluded.state, recorded_at=clock_timestamp()")
            .bind(org).bind(request).bind(target).bind(state).execute(&mut *tx).await.map_err(unavailable)?;
        journal(&mut tx, "observe-execution", &format!("{org}/{request}/{target}/{state}")).await?;
    }
    tx.commit().await.map_err(unavailable)?;
    Ok(json!({"target":target,"state":state}))
}

pub async fn run(args: &[&str]) -> Result<Value> {
    let db = connect().await?;
    let generation = |value: &str| value.parse::<i64>().ok().filter(|value| *value >= 0).ok_or("INVALID_REQUEST");
    match args {
        ["controller-key", rest @ ..] => crate::handoff::manage(&db, rest).await,
        ["migrate"] => {
            sqlx::migrate!().run(&db).await.map_err(|_| "CATALOG_MIGRATION_FAILED")?;
            Ok(json!({}))
        }
        ["trust", expected, path] => change_trust(&db, generation(expected)?, crate::read_json(path)?, false).await,
        ["trust", "0", path, "--resume"] => change_trust(&db, 0, crate::read_json(path)?, true).await,
        // The generation `trust` expects and the trust it replaces, public keys only, for an installer that changes trust
        // after installation (PRD 0040 R-11) and keeps what an administrator changed in the Shell (PRD 0095 R-17).
        ["trust-generation"] => {
            let (generation, trust): (i64, Value) = sqlx::query_as("SELECT generation,trust FROM registry_authority WHERE singleton")
                .fetch_one(&db).await.map_err(unavailable)?;
            Ok(json!({"trustGeneration": generation, "trust": trust}))
        }
        ["stage", manifest, blobs, arch] => {
            let manifest = crate::validate(&crate::validator()?, manifest)?;
            stage(&db, manifest, blobs, arch).await
        }
        [action @ ("approve" | "approve-upgrade" | "approve-rollback"), org, digest, arch, expected, path] => {
            let approval = serde_json::from_value(crate::read_json(path)?).map_err(|_| "INVALID_REQUEST")?;
            let operation = match *action {
                "approve-upgrade" => ReleaseApproval::Upgrade,
                "approve-rollback" => ReleaseApproval::Rollback,
                _ => ReleaseApproval::Install,
            };
            approve(&db, org, digest, arch, generation(expected)?, approval, operation).await
        }
        ["intent", org, digest, arch, expected, request] => intent(&db, org, digest, arch, generation(expected)?, request).await,
        ["revoke-approval", org, plugin, expected] => revoke_approval(&db, org, plugin, generation(expected)?).await,
        ["uninstall-retain", org, plugin, request, target, expected] =>
            uninstall(&db, org, plugin, request, target, generation(expected)?, false).await,
        // Of a provider that the same update installs again: a disabled consumer does not hold it (PRD 0095 R-20).
        ["uninstall-retain", org, plugin, request, target, expected, "--replacing"] =>
            uninstall(&db, org, plugin, request, target, generation(expected)?, true).await,
        ["purge", rest @ ..] => crate::purge::run(&db, rest).await,
        ["inspect-intent", org, request] => inspect(&db, org, request).await,
        ["prepare-execution", org, request, blobs] => execution_fence(&db, org, request, blobs).await,
        ["optional-capabilities", org] => {
            id(org)?;
            crate::routing::optional_diagnostics(&db, org).await.map_err(unavailable)
        }
        ["service-providers", org, consumer, interface, major] =>
            crate::services::inspect(&db, org, consumer, interface, major).await,
        ["source", rest @ ..] => crate::staging::source_command(&db, rest).await,
        ["source-fetch", rest @ ..] => crate::staging::request_fetch(&db, rest).await,
        ["source-install", rest @ ..] => crate::source_install::install_command(&db, rest).await,
        ["source-install-status", rest @ ..] => crate::source_install::status_command(&db, rest).await,
        ["generation", org] => {
            id(org)?;
            let generation: Option<i64> = sqlx::query_scalar(
                "SELECT generation FROM registry_organization WHERE organization=$1 AND NOT pg_is_in_recovery()")
                .bind(org).fetch_optional(&db).await.map_err(unavailable)?;
            Ok(json!({"generation": generation.unwrap_or(0)}))
        }
        ["pending-native-installs", org] => pending_native_install(&db, org).await,
        ["check-replacement-requirements", org, arch, expected, staged @ ..] =>
            check_replacement_requirements(&db, org, arch, generation(expected)?, staged).await,
        ["check-replacement", org, plugin, digest, arch, expected, accepted @ ..] if accepted.len() < 2 =>
            check_replacement(&db, org, plugin, digest, arch, generation(expected)?, accepted.first().unwrap_or(&"[]")).await,
        ["check-replacement-selections", org, arch, expected, staged @ ..] =>
            check_replacement_selections(&db, org, arch, generation(expected)?, staged).await,
        ["carried-permissions", org, plugin, digest, arch] => carried_permissions(&db, org, plugin, digest, arch).await,
        ["replace-disabled", org, plugin, digest, arch] => replace_disabled(&db, org, plugin, digest, arch).await,
        ["replacement-plan", org, target, arch, changes @ ..] => replacement_plan(&db, org, target, arch, changes).await,
        ["native-installs", org, target] => native_installs(&db, org, target).await,
        ["inspect-execution", org, request, fence] => inspect_fence(&db, org, request, fence).await,
        ["observe-execution", org, request, fence, target, state] =>
            observe_execution(&db, org, request, fence, target, state).await,
        _ => Err("USAGE: fp-registry catalog migrate|trust|stage|approve|approve-upgrade|approve-rollback|revoke-approval|uninstall-retain|optional-capabilities|service-providers|intent|inspect-intent|prepare-execution|inspect-execution|observe-execution|source|source-fetch|source-install|source-install-status|replacement-plan|check-replacement|check-replacement-selections|carried-permissions|replace-disabled|generation"),
    }
}

#[cfg(test)]
mod tests {
    use super::{check_inputs, connect_serving, provisioning_plan, verify_release_change, ReleaseApproval};
    use serde_json::json;
    use sqlx::Connection;
    use std::{future::{Future, poll_fn}, task::Poll, time::Duration};

    /// Without `tidy` the INSERT is answered as done and nobody else ever sees its row.
    #[tokio::test]
    #[ignore = "needs a PostgreSQL over TLS, see tests/run-pool.sh"]
    async fn a_begin_that_was_given_up_leaves_no_transaction_behind() {
        let observer = connect_serving().await.unwrap();
        sqlx::query("CREATE TABLE given_up (a int)").execute(&observer).await.unwrap();
        for failed in [false, true] {
            let pool = connect_serving().await.unwrap();
            let mut connection = pool.acquire().await.unwrap();
            // The first look sends BEGIN. An answer that is already there counts as finished; then once more.
            loop {
                let mut begin = Box::pin(connection.begin());
                if poll_fn(|context| Poll::Ready(begin.as_mut().poll(context).is_pending())).await { break; }
            }
            if failed {
                assert!(sqlx::query("SELECT 1/0").execute(&mut *connection).await.is_err());
            }
            drop(connection);
            while pool.num_idle() == 0 { tokio::time::sleep(Duration::from_millis(10)).await; }
            sqlx::query("INSERT INTO given_up VALUES (1)").execute(&pool).await.unwrap();
            assert_eq!(pool.size(), 1, "the INSERT used another connection");
            let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM given_up").fetch_one(&observer).await.unwrap();
            assert_eq!(rows, 1, "after a failed statement: {failed}");
            sqlx::query("DELETE FROM given_up").execute(&observer).await.unwrap();
        }
        sqlx::query("DROP TABLE given_up").execute(&observer).await.unwrap();
    }

    /// What the administrative pages ask, on a new database without statistics. Compiled by PostgreSQL, one answer took
    /// 1.3 s, and the four that a page asks for at once ran into the time limit (PRD 0102). The fastest of five calls counts,
    /// so that a busy host does not matter.
    #[tokio::test]
    #[ignore = "needs a PostgreSQL over TLS, see tests/run-pool.sh"]
    async fn the_administrative_pages_get_their_answers_at_once() {
        let pool = connect_serving().await.unwrap();
        sqlx::migrate!().run(&pool).await.unwrap();
        sqlx::query("INSERT INTO registry_controller_key(issuer,organization,key_id,public_key,allow_catalog_admin)
            VALUES ('gateway','org','key','pem',true)").execute(&pool).await.unwrap();
        let mut connection = pool.acquire().await.unwrap();
        let state = |operation| format!("SELECT registry_browser_install_state('org',gen_random_uuid(),'gateway','key','pem',
            now()+interval '1 minute','{{\"operation\":\"{operation}\"}}',false)::text");
        let signed = "'gateway','key','pem',now()+interval '1 minute'";
        let mut questions: Vec<String> = ["install", "upgrade", "rollback", "enable"].map(state).into();
        questions.extend([
            format!("SELECT registry_permission_catalog('org',{signed})::text"),
            format!("SELECT registry_permission_release('org','org.example.plugin',{signed})::text"),
            format!("SELECT registry_browser_providers('org',{signed})::text"),
            format!("SELECT registry_browser_sources('org',{signed})::text"),
            format!("SELECT registry_browser_trust('org',{signed})::text"),
            format!("SELECT plugins::text FROM registry_browser_approved_plugins('org',{signed})"),
        ]);
        for question in questions {
            let mut fastest = Duration::MAX;
            for _ in 0..5 {
                let start = std::time::Instant::now();
                let answer: Option<String> = sqlx::query_scalar(&question).fetch_one(&mut *connection).await.unwrap();
                fastest = fastest.min(start.elapsed());
                assert!(!answer.unwrap_or_default().contains("DENIED"), "{question}");
            }
            println!("{fastest:?} {question}");
            assert!(fastest < Duration::from_millis(100), "{fastest:?} for {question}");
        }
    }

    fn manifest() -> serde_json::Value {
        json!({"services":[
            {"id":"api","storage":{"database":true},"migration":{"targetRevision":"3","mode":"expand"},
             "secretRefs":["sealing-key","storage-credential"],"generatedSecrets":["sealing-key"],
             "egressProfiles":["destinations"]},
            {"id":"worker","storage":{"database":false}}
        ]})
    }

    /// PRD 0095 A-2: upgrades from stable 1.0.0 through the development builds of 1.0.1 to 1.0.1.
    #[test]
    fn upgrades_continue_through_development_builds_after_a_stable_release() {
        let release = |version: &str, from: &str| json!({"version":version, "services":[],
            "upgrade":{"from":from, "strategy":"compatible"}});
        let upgrade = |from: &str, manifest: &serde_json::Value| verify_release_change(
            Some(("sha256:old".into(), "amd64".into(), release(from, ">=1.0.0 <2.0.0"))),
            "sha256:new", "amd64", manifest, ReleaseApproval::Upgrade, false);
        let first = release("1.0.1-dev.1", ">=1.0.0-dev.1 <=1.0.1-dev.1");
        let second = release("1.0.1-dev.2", ">=1.0.0-dev.1 <=1.0.1-dev.2");
        let stable = release("1.0.1", ">=1.0.0-dev.1 <=1.0.1-dev.2");
        for (from, to) in [("1.0.0", &first), ("1.0.0", &second), ("1.0.1-dev.1", &second), ("1.0.1-dev.2", &stable),
            ("1.0.0", &stable), ("1.0.0-dev.30", &stable)]
        {
            assert_eq!(upgrade(from, to), Ok(()), "{from} to {}", to["version"]);
        }
        // Not back to an older build, and not with the range that the packages declare before 1.0.0.
        assert_eq!(upgrade("1.0.1", &second), Err("INCOMPATIBLE_UPGRADE"));
        assert_eq!(upgrade("1.0.1-dev.1", &release("1.0.1-dev.2", ">=1.0.0-dev.1 <2.0.0")), Err("INCOMPATIBLE_UPGRADE"));
    }

    #[test]
    fn inputs_bind_every_egress_profile_and_name_every_secret_source() {
        let inputs = json!({"egress":{"destinations":"mail-out"},
            "secrets":{"sealing-key":"generated","storage-credential":"operator"}});
        assert_eq!(check_inputs(&manifest(), &inputs), Ok(()));
        let unbound = json!({"secrets":{"sealing-key":"generated","storage-credential":"operator"}});
        assert_eq!(check_inputs(&manifest(), &unbound), Err("EGRESS_BINDING_REQUIRED"));
        let missing = json!({"egress":{"destinations":"mail-out"},"secrets":{"sealing-key":"generated"}});
        assert_eq!(check_inputs(&manifest(), &missing), Err("INPUT_REQUIRED"));
    }

    #[test]
    fn only_declared_generated_secrets_are_generated() {
        for (sealing, storage) in [("administrator", "operator"), ("generated", "generated")] {
            let inputs = json!({"egress":{"destinations":"mail-out"},
                "secrets":{"sealing-key":sealing,"storage-credential":storage}});
            assert_eq!(check_inputs(&manifest(), &inputs), Err("INVALID_INPUTS"), "{sealing} {storage}");
        }
    }

    #[test]
    fn inputs_refuse_undeclared_names_and_malformed_profiles() {
        let secrets = json!({"sealing-key":"generated","storage-credential":"operator"});
        for egress in [json!({"destinations":"mail-out","other":"x"}), json!({"destinations":"Mail Out"}),
            json!({"destinations":7})] {
            assert_eq!(check_inputs(&manifest(), &json!({"egress":egress,"secrets":secrets})), Err("INVALID_INPUTS"));
        }
        assert_eq!(check_inputs(&manifest(), &json!({"egress":{"destinations":"x"},"secrets":secrets,"extra":1})),
            Err("INVALID_INPUTS"));
        assert_eq!(check_inputs(&manifest(), &json!([])), Err("INVALID_INPUTS"));
    }

    #[test]
    fn the_provisioning_plan_follows_each_service_declaration() {
        assert_eq!(provisioning_plan(&manifest()), json!({
            "api":{"database":true,"migration":{"targetRevision":"3","mode":"expand"},"generatedSecrets":["sealing-key"]},
            "worker":{"database":false,"migration":null,"generatedSecrets":[]}
        }));
    }
}
