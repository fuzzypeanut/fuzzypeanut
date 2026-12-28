//! Manifest-driven provisioning (PRD 0031 increment 4, decision D-1).
//!
//! Before the controller reconciles a fence whose handoff carries `provisioning`, it creates what the signed
//! manifest declares: one database per plugin with a migration role and a runtime role, migrations run by the
//! service image in a hardened one-shot container or Pod, generated secrets, and the egress bindings recorded in
//! the Registry approval. It connects as `fp_provisioner`, a PostgreSQL role that can create databases and roles
//! but is not the administrator. Since PostgreSQL 16 such a role administers only roles it created, so platform
//! roles and databases are out of its reach.
//!
//! Every step converges: state is the database catalog plus the Registry's step rows, steps run under a
//! per-database advisory lock, and passwords reach PostgreSQL only as SCRAM verifiers. The migration password
//! is generated fresh for each run and never stored. The runtime password is one per plugin, because the database
//! and its roles are shared by every organization that installs the plugin: it is generated once, kept by the
//! controller beside the application inputs and delivered to every fence, so installing the plugin for another
//! organization never breaks a running workload.

use crate::executor::{Adapter, Target, application, enroll, fingerprint, identifier};
use crate::{handoff, migration, sealed_input};
use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::{Method, StatusCode, Url};
use ring::{
    digest::{SHA256, digest},
    hmac, pbkdf2,
    rand::{SecureRandom, SystemRandom},
};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sqlx::{
    ConnectOptions, Connection, PgConnection, Row,
    postgres::{PgConnectOptions, PgSslMode},
};
use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs,
    io::{Read, Write},
    num::NonZeroU32,
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::{Path, PathBuf},
    str::FromStr,
};

pub(crate) type Result<T> = std::result::Result<T, &'static str>;

pub(crate) const DATABASE_FAILED: &str = "DATABASE_PROVISIONING_FAILED";
pub(crate) const MIGRATION_FAILED: &str = "MIGRATION_FAILED";
pub(crate) const INPUT_REQUIRED: &str = "INPUT_REQUIRED";
pub(crate) const EGRESS_REQUIRED: &str = "EGRESS_BINDING_REQUIRED";
const SCRAM_ITERATIONS: u32 = 4096;
const MAX_DOCUMENT_BYTES: u64 = 256 * 1024;

/// The database and roles of one plugin. The database name is `fp_a` and 16 hex digits of the SHA-256 of the
/// plugin ID, inside PostgreSQL's 63-byte limit and the `fp_*` host-based access rule.
#[derive(Debug, PartialEq)]
pub(crate) struct Names {
    pub(crate) database: String,
    pub(crate) migration: String,
    pub(crate) runtime: String,
}

pub(crate) fn names(plugin: &str) -> Names {
    let hash: String = digest(&SHA256, plugin.as_bytes())
        .as_ref()
        .iter()
        .take(8)
        .map(|b| format!("{b:02x}"))
        .collect();
    let database = format!("fp_a{hash}");
    Names {
        migration: format!("{database}_m"),
        runtime: format!("{database}_r"),
        database,
    }
}

/// A role or database name the controller derived itself, quoted. Anything else is refused.
fn ident(name: &str) -> Result<String> {
    let derived = name.strip_prefix("fp_a").is_some_and(|rest| {
        let (hash, suffix) = rest.split_at(rest.len().min(16));
        hash.len() == 16
            && hash
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            && matches!(suffix, "" | "_m" | "_r")
    });
    let role = (1..=63).contains(&name.len())
        && name.as_bytes()[0].is_ascii_lowercase()
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_');
    if derived || role {
        Ok(format!("\"{name}\""))
    } else {
        Err(DATABASE_FAILED)
    }
}

/// The statements of each step, built only from derived names and generated verifiers.
pub(crate) mod sql {
    use super::{Names, Result, ident};

    pub(crate) fn create_role(role: &str) -> Result<String> {
        Ok(format!("CREATE ROLE {} LOGIN NOINHERIT", ident(role)?))
    }

    pub(crate) fn create_database(names: &Names) -> Result<String> {
        Ok(format!(
            "CREATE DATABASE {} OWNER {} CONNECTION LIMIT 0",
            ident(&names.database)?,
            ident(&names.migration)?
        ))
    }

    /// Run as the migration role, which owns the database.
    pub(crate) fn database_grants(names: &Names, provisioner: &str) -> Result<Vec<String>> {
        let database = ident(&names.database)?;
        Ok(vec![
            format!("REVOKE ALL ON DATABASE {database} FROM PUBLIC"),
            format!(
                "GRANT CONNECT ON DATABASE {database} TO {}, {}, {}",
                ident(&names.migration)?,
                ident(&names.runtime)?,
                ident(provisioner)?
            ),
            format!("ALTER DATABASE {database} CONNECTION LIMIT -1"),
        ])
    }

    /// Run as the migration role inside the new database: the grants `provision-db.sh` makes.
    pub(crate) fn schema_grants(names: &Names) -> Result<Vec<String>> {
        let (migration, runtime) = (ident(&names.migration)?, ident(&names.runtime)?);
        Ok(vec![
            "REVOKE ALL ON SCHEMA public FROM PUBLIC".into(),
            format!("GRANT USAGE ON SCHEMA public TO {runtime}"),
            format!(
                "ALTER DEFAULT PRIVILEGES FOR ROLE {migration} IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO {runtime}"
            ),
            format!(
                "ALTER DEFAULT PRIVILEGES FOR ROLE {migration} IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO {runtime}"
            ),
        ])
    }

    /// A verifier holds only base64, digits, `$` and `:`, so it needs no escaping.
    pub(crate) fn set_password(role: &str, verifier: &str) -> Result<String> {
        if !verifier.starts_with("SCRAM-SHA-256$")
            || !verifier
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"+/=$:-".contains(&b))
        {
            return Err(super::DATABASE_FAILED);
        }
        Ok(format!("ALTER ROLE {} PASSWORD '{verifier}'", ident(role)?))
    }

    pub(crate) fn disable_password(role: &str) -> Result<String> {
        Ok(format!("ALTER ROLE {} PASSWORD NULL", ident(role)?))
    }

    pub(crate) fn set_role(role: &str) -> Result<String> {
        Ok(format!("SET ROLE {}", ident(role)?))
    }

    pub(crate) fn drop(names: &Names) -> Result<Vec<String>> {
        Ok(vec![
            format!("DROP DATABASE IF EXISTS {}", ident(&names.database)?),
            "RESET ROLE".into(),
            format!("DROP ROLE IF EXISTS {}", ident(&names.migration)?),
            format!("DROP ROLE IF EXISTS {}", ident(&names.runtime)?),
        ])
    }
}

/// A SCRAM-SHA-256 verifier (RFC 7677) as PostgreSQL stores it, so the password never reaches the server.
pub(crate) fn scram_verifier(password: &str, salt: &[u8; 16]) -> String {
    let mut salted = [0u8; 32];
    let iterations = NonZeroU32::new(SCRAM_ITERATIONS).unwrap_or(NonZeroU32::MIN);
    pbkdf2::derive(
        pbkdf2::PBKDF2_HMAC_SHA256,
        iterations,
        salt,
        password.as_bytes(),
        &mut salted,
    );
    let key = hmac::Key::new(hmac::HMAC_SHA256, &salted);
    let stored = digest(&SHA256, hmac::sign(&key, b"Client Key").as_ref());
    let server = hmac::sign(&key, b"Server Key");
    format!(
        "SCRAM-SHA-256${SCRAM_ITERATIONS}:{}${}:{}",
        STANDARD.encode(salt),
        STANDARD.encode(stored.as_ref()),
        STANDARD.encode(server.as_ref())
    )
}

pub(crate) fn random<const N: usize>() -> Result<[u8; N]> {
    let mut bytes = [0u8; N];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| DATABASE_FAILED)?;
    Ok(bytes)
}

/// A fresh 64-hex-digit password and its verifier.
fn credential() -> Result<(String, String)> {
    let password: String = random::<32>()?.iter().map(|b| format!("{b:02x}")).collect();
    let verifier = scram_verifier(&password, &random::<16>()?);
    Ok((password, verifier))
}

/// One service's provisioning declaration, as the handoff carries it.
#[derive(Deserialize, Debug, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Service {
    pub(crate) database: bool,
    pub(crate) migration: Option<Value>,
    #[serde(default)]
    pub(crate) generated_secrets: Vec<String>,
}

/// The provisioning work of one fence.
pub(crate) struct Plan {
    pub(crate) organization: String,
    pub(crate) request: String,
    pub(crate) fence: String,
    pub(crate) plugin: String,
    pub(crate) services: BTreeMap<String, Service>,
    pub(crate) bindings: application::Bindings,
    pub(crate) images: BTreeMap<String, String>,
    pub(crate) indexes: BTreeMap<String, String>,
    pub(crate) limits: BTreeMap<String, (u32, u32)>,
    pub(crate) identities: BTreeMap<String, String>,
}

impl Plan {
    pub(crate) fn from_snapshot(snapshot: &Value) -> Result<Self> {
        let invalid = |_| "HANDOFF_RESPONSE_INVALID";
        let text = |field: &str| {
            snapshot[field]
                .as_str()
                .filter(|v| identifier(v))
                .map(str::to_owned)
                .ok_or("HANDOFF_RESPONSE_INVALID")
        };
        let services: BTreeMap<String, Service> =
            serde_json::from_value(snapshot["provisioning"].clone()).map_err(invalid)?;
        let bindings: application::Bindings =
            serde_json::from_value(snapshot["inputs"].clone()).map_err(invalid)?;
        let images: BTreeMap<String, String> =
            serde_json::from_value(snapshot["workloads"].clone()).map_err(invalid)?;
        let indexes: BTreeMap<String, String> = serde_json::from_value(
            snapshot
                .get("workloadIndexes")
                .cloned()
                .unwrap_or(json!({})),
        )
        .map_err(invalid)?;
        let identities: BTreeMap<String, String> = serde_json::from_value(
            snapshot
                .get("workloadIdentities")
                .cloned()
                .unwrap_or(json!({})),
        )
        .map_err(invalid)?;
        let mut limits = BTreeMap::new();
        for (service, plan) in snapshot["executionPlans"]
            .as_object()
            .ok_or("HANDOFF_RESPONSE_INVALID")?
        {
            let cpu = plan["cpuMillis"]
                .as_u64()
                .and_then(|v| u32::try_from(v).ok())
                .ok_or("HANDOFF_RESPONSE_INVALID")?;
            let memory = plan["memoryMiB"]
                .as_u64()
                .and_then(|v| u32::try_from(v).ok())
                .ok_or("HANDOFF_RESPONSE_INVALID")?;
            limits.insert(service.clone(), (cpu, memory));
        }
        let names_ok = services
            .keys()
            .all(|s| application::key(s) && images.contains_key(s) && limits.contains_key(s))
            && services.values().all(|s| {
                s.generated_secrets.iter().all(|k| application::key(k))
                    && (s.migration.is_none() || s.database)
            })
            && bindings
                .egress
                .iter()
                .all(|(p, op)| application::key(p) && application::key(op))
            && bindings.secrets.iter().all(|(k, source)| {
                application::key(k)
                    && matches!(source.as_str(), "generated" | "administrator" | "operator")
            });
        if !names_ok {
            return Err("HANDOFF_RESPONSE_INVALID");
        }
        Ok(Self {
            organization: text("organization")?,
            request: text("requestId")?,
            fence: String::new(),
            plugin: text("plugin")?,
            services,
            bindings,
            images,
            indexes,
            limits,
            identities,
        })
    }

    pub(crate) fn database(&self) -> bool {
        self.services.values().any(|s| s.database)
    }

    pub(crate) fn generated(&self) -> BTreeSet<&str> {
        self.services
            .values()
            .flat_map(|s| s.generated_secrets.iter().map(String::as_str))
            .collect()
    }

    /// The deterministic name of a service's migration container or Pod, and of its Secret or directory.
    pub(crate) fn migration_name(&self, service: &str) -> String {
        let owner = fingerprint(&[&self.organization, &self.request, &self.fence]);
        format!(
            "fp-migrate-{}",
            fingerprint(&[&owner, "migration", service])
        )
    }

    /// The steps in order. Every step converges, so a step recorded done is repeated on a retry; the runtime
    /// credential keeps the plugin's stored password.
    pub(crate) fn steps(&self) -> Vec<String> {
        let mut steps = Vec::new();
        if self.database() {
            steps.extend(["roles", "database", "grants"].map(String::from));
            steps.extend(
                self.services
                    .iter()
                    .filter(|(_, s)| s.migration.is_some())
                    .map(|(id, _)| format!("migration:{id}")),
            );
        }
        steps.extend(["generated-secrets", "egress"].map(String::from));
        if self.database() {
            steps.push("runtime-credential".into());
        }
        steps.push("done".into());
        steps
    }
}

/// Where provisioning reports its steps: the Registry, or standard output for an operator run. An operator run may
/// carry sealed administrator inputs in the shape the Registry hands them over.
pub(crate) enum Report<'a> {
    Registry { target: &'a str },
    Output { sealed: Option<Value> },
}

impl Report<'_> {
    /// The fence's administrator-entered secrets, opened with their binding. A value that does not open, or a missing
    /// or invalid input key, is `INPUT_REQUIRED`; an unavailable Registry is transient.
    async fn administrator_inputs(&self, adapter: &Adapter, plan: &Plan) -> Result<Vec<sealed_input::Input>> {
        if !plan.bindings.secrets.values().any(|source| source == "administrator") {
            return Ok(Vec::new());
        }
        let target = match adapter.target {
            Target::Compose => "compose",
            Target::Kubernetes { .. } => "kubernetes",
        };
        let opened = match self {
            Report::Registry { target } => {
                sealed_input::take(&plan.organization, &plan.request, &plan.fence, target).await
            }
            Report::Output { sealed: Some(reply) } => {
                sealed_input::open_inputs(&plan.organization, &plan.request, target, reply)
            }
            Report::Output { sealed: None } => Ok(Vec::new()),
        };
        opened.map_err(|code| match code {
            "INPUT_KEY_UNCONFIGURED" | "INPUT_KEY_INVALID" | "INPUT_INVALID" => {
                eprintln!("administrator secrets could not be opened: {code}");
                INPUT_REQUIRED
            }
            transient => transient,
        })
    }

    /// Reports the administrator inputs written, so that the Registry deletes their ciphertext.
    async fn delivered(&self, plan: &Plan) -> Result<()> {
        match self {
            Report::Registry { target } => {
                sealed_input::delivered(&plan.organization, &plan.request, &plan.fence, target).await
            }
            Report::Output { .. } => {
                println!("{}", json!({"step":"generated-secrets","inputs":"delivered"}));
                Ok(())
            }
        }
    }

    async fn send(&self, plan: &Plan, step: &str, state: &str, code: Option<&str>) -> Result<()> {
        match self {
            Report::Registry { target } => {
                handoff::record_provisioning(
                    &plan.organization,
                    &plan.request,
                    &plan.fence,
                    target,
                    step,
                    state,
                    code,
                )
                .await
            }
            Report::Output { .. } => {
                println!("{}", json!({"step":step,"state":state,"code":code}));
                Ok(())
            }
        }
    }
}

/// The provisioner's connection settings. The URL file names the `fp_provisioner` database and the CA in
/// `sslrootcert`; certificate verification is always full.
pub(crate) struct Provisioner {
    options: PgConnectOptions,
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) ca: Vec<u8>,
}

impl Provisioner {
    pub(crate) fn load() -> Result<Self> {
        let path = env::var("FP_PROVISIONER_URL_FILE").map_err(|_| DATABASE_FAILED)?;
        let mut url = String::new();
        fs::File::open(path)
            .map_err(|_| DATABASE_FAILED)?
            .take(4096)
            .read_to_string(&mut url)
            .map_err(|_| DATABASE_FAILED)?;
        let url = url.trim();
        let parsed = Url::parse(url).map_err(|_| DATABASE_FAILED)?;
        let ca_path = parsed
            .query_pairs()
            .find(|(key, _)| key == "sslrootcert")
            .map(|(_, v)| v.into_owned())
            .ok_or(DATABASE_FAILED)?;
        let ca = fs::read(ca_path).map_err(|_| DATABASE_FAILED)?;
        let options = PgConnectOptions::from_str(url)
            .map_err(|_| DATABASE_FAILED)?
            .ssl_mode(PgSslMode::VerifyFull)
            .options([("statement_timeout", "15000"), ("lock_timeout", "5000")])
            .disable_statement_logging();
        let host = options.get_host().to_owned();
        let port = options.get_port();
        let valid_host = !host.is_empty()
            && host.len() <= 253
            && host
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b));
        if !valid_host || options.get_database() != Some("fp_provisioner") || ca.len() > 64 * 1024 {
            return Err(DATABASE_FAILED);
        }
        Ok(Self {
            options,
            host,
            port,
            ca,
        })
    }

    async fn connect(&self, database: Option<&str>) -> Result<PgConnection> {
        let options = match database {
            Some(name) => self.options.clone().database(name),
            None => self.options.clone(),
        };
        PgConnection::connect_with(&options).await.map_err(|error| {
            eprintln!(
                "provisioner connection failed: {}",
                error
                    .as_database_error()
                    .map_or("transport", |e| e.message())
            );
            DATABASE_FAILED
        })
    }

    /// A connection URL for a plugin role, at the provisioner's host. `ca` adds the given CA path.
    pub(crate) fn url(
        &self,
        role: &str,
        password: &str,
        database: &str,
        ca: Option<&str>,
    ) -> String {
        let query = ca
            .map(|path| format!("?sslrootcert={path}"))
            .unwrap_or_default();
        format!(
            "postgresql://{role}:{password}@{}:{}/{database}{query}",
            self.host, self.port
        )
    }
}

async fn execute(connection: &mut PgConnection, statement: &str) -> Result<()> {
    sqlx::raw_sql(statement)
        .execute(&mut *connection)
        .await
        .map(|_| ())
        .map_err(|error| {
            // The message names roles or objects, never a password: passwords are sent only as verifiers.
            eprintln!(
                "provisioning statement failed: {}",
                error
                    .as_database_error()
                    .map_or("transport", |e| e.message())
            );
            DATABASE_FAILED
        })
}

async fn query_bool(connection: &mut PgConnection, statement: &str, value: &str) -> Result<bool> {
    sqlx::query(statement)
        .bind(value)
        .fetch_one(&mut *connection)
        .await
        .and_then(|row| row.try_get::<bool, _>(0))
        .map_err(|_| DATABASE_FAILED)
}

/// The advisory lock serializing every provisioning of one database, held for the session.
async fn lock(connection: &mut PgConnection, database: &str) -> Result<()> {
    if query_bool(
        connection,
        "SELECT pg_try_advisory_lock(hashtextextended($1, 0))",
        database,
    )
    .await?
    {
        Ok(())
    } else {
        Err("PROVISIONING_BUSY")
    }
}

/// Fails unless the database is absent or owned by its migration role, and each role is absent or one this
/// provisioner may administer. The provisioner never adopts another owner's objects.
async fn check_ownership(connection: &mut PgConnection, names: &Names) -> Result<()> {
    let owner: Option<String> = sqlx::query_scalar(
        "SELECT pg_get_userbyid(datdba)::text FROM pg_database WHERE datname = $1",
    )
    .bind(&names.database)
    .fetch_optional(&mut *connection)
    .await
    .map_err(|_| DATABASE_FAILED)?;
    if owner.is_some_and(|owner| owner != names.migration) {
        eprintln!("refusing to adopt a database owned by a different role");
        return Err(DATABASE_FAILED);
    }
    for role in [&names.migration, &names.runtime] {
        let foreign = query_bool(connection,
            "SELECT EXISTS (SELECT FROM pg_roles WHERE rolname = $1) AND NOT pg_has_role($1, 'SET')", role).await?;
        if foreign {
            eprintln!("refusing to adopt a role this provisioner did not create");
            return Err(DATABASE_FAILED);
        }
    }
    Ok(())
}

async fn create_roles(connection: &mut PgConnection, names: &Names) -> Result<()> {
    for role in [&names.migration, &names.runtime] {
        if !query_bool(
            connection,
            "SELECT EXISTS (SELECT FROM pg_roles WHERE rolname = $1)",
            role,
        )
        .await?
        {
            execute(connection, &sql::create_role(role)?).await?;
        }
    }
    Ok(())
}

async fn create_database(connection: &mut PgConnection, names: &Names) -> Result<()> {
    if !query_bool(
        connection,
        "SELECT EXISTS (SELECT FROM pg_database WHERE datname = $1)",
        &names.database,
    )
    .await?
    {
        execute(connection, &sql::create_database(names)?).await?;
    }
    Ok(())
}

async fn grant(
    provisioner: &Provisioner,
    connection: &mut PgConnection,
    names: &Names,
) -> Result<()> {
    let user: String = sqlx::query_scalar("SELECT current_user::text")
        .fetch_one(&mut *connection)
        .await
        .map_err(|_| DATABASE_FAILED)?;
    execute(connection, &sql::set_role(&names.migration)?).await?;
    for statement in sql::database_grants(names, &user)? {
        execute(connection, &statement).await?;
    }
    execute(connection, "RESET ROLE").await?;
    let mut database = provisioner.connect(Some(&names.database)).await?;
    execute(&mut database, &sql::set_role(&names.migration)?).await?;
    for statement in sql::schema_grants(names)? {
        execute(&mut database, &statement).await?;
    }
    database.close().await.map_err(|_| DATABASE_FAILED)
}

/// Provisions one fence. Each step is reported before and after it runs; a failure records its stable code.
pub(crate) async fn run(adapter: &Adapter, plan: &Plan, report: &Report<'_>) -> Result<()> {
    let provisioner = if plan.database() {
        Some(Provisioner::load()?)
    } else {
        None
    };
    let names = names(&plan.plugin);
    let mut connection = None;
    if let Some(provisioner) = &provisioner {
        let mut session = provisioner.connect(None).await?;
        lock(&mut session, &names.database).await?;
        connection = Some(session);
    }
    for step in plan.steps() {
        report.send(plan, &step, "running", None).await?;
        let outcome = match (step.as_str(), &provisioner, connection.as_mut()) {
            ("roles", Some(_), Some(session)) => match check_ownership(session, &names).await {
                Ok(()) => create_roles(session, &names).await,
                Err(error) => Err(error),
            },
            ("database", Some(_), Some(session)) => create_database(session, &names).await,
            ("grants", Some(provisioner), Some(session)) => {
                grant(provisioner, session, &names).await
            }
            ("runtime-credential", Some(provisioner), Some(session)) => {
                runtime_credential(adapter, provisioner, session, plan, &names).await
            }
            ("generated-secrets", _, _) => secrets(adapter, plan, report).await,
            ("egress", _, _) => egress(adapter, plan),
            ("done", _, _) => Ok(()),
            (migration, Some(provisioner), Some(session))
                if migration.starts_with("migration:") =>
            {
                let service = &migration["migration:".len()..];
                migrate(adapter, provisioner, session, plan, &names, service).await
            }
            _ => Err(DATABASE_FAILED),
        };
        match outcome {
            Ok(()) => report.send(plan, &step, "done", None).await?,
            Err(code)
                if [
                    DATABASE_FAILED,
                    MIGRATION_FAILED,
                    INPUT_REQUIRED,
                    EGRESS_REQUIRED,
                ]
                .contains(&code) =>
            {
                report.send(plan, &step, "failed", Some(code)).await?;
                return Err(code);
            }
            // Transient: unavailable adapters or a busy lock are retried on the next pass without a failure record.
            Err(code) => return Err(code),
        }
    }
    Ok(())
}

async fn migrate(
    adapter: &Adapter,
    provisioner: &Provisioner,
    session: &mut PgConnection,
    plan: &Plan,
    names: &Names,
    service: &str,
) -> Result<()> {
    let name = plan.migration_name(service);
    let job = migration::Job::new(adapter, plan, service, &name)?;
    let mut state = migration::state(adapter, &job).await?;
    if state == migration::State::Created {
        // A slow engine finished creating it after an earlier pass gave up and removed its credential.
        migration::remove(adapter, &job).await?;
        state = migration::State::Absent;
    }
    // A migration started by an earlier pass is awaited with the credential it was given.
    let outcome = match state {
        migration::State::Absent | migration::State::Created => {
            let (password, verifier) = credential()?;
            execute(session, &sql::set_password(&names.migration, &verifier)?).await?;
            let url = provisioner.url(
                &names.migration,
                &password,
                &names.database,
                Some(migration::CA_PATH),
            );
            match migration::start(adapter, &job, &url, &provisioner.ca, provisioner).await {
                Ok(()) => migration::wait(adapter, &job).await,
                Err(error) => {
                    // A run created but not started would hold a credential disabled below; the retry starts afresh.
                    if migration::remove(adapter, &job).await.is_err() {
                        eprintln!("migration cleanup after a failed start did not complete");
                    }
                    Err(error)
                }
            }
        }
        migration::State::Running => migration::wait(adapter, &job).await,
        migration::State::Succeeded => Ok(true),
        migration::State::Failed => Ok(false),
    };
    // The migration login is disabled between runs, whatever the outcome.
    let disabled = execute(session, &sql::disable_password(&names.migration)?).await;
    // A finished run, successful or not, is removed with its credential; the step record keeps the failure code.
    // A run still in progress after a transient error is left for the next pass to await.
    let succeeded = match outcome {
        Ok(succeeded) => succeeded,
        Err(error) => {
            disabled?;
            return Err(error);
        }
    };
    let removed = migration::remove(adapter, &job).await;
    disabled?;
    removed?;
    if succeeded {
        Ok(())
    } else {
        Err(MIGRATION_FAILED)
    }
}

/// Sets the plugin's stored runtime password and delivers the runtime URL to every database service of the fence.
/// The password is the same for every organization and fence, so setting it again never breaks a running workload.
async fn runtime_credential(
    adapter: &Adapter,
    provisioner: &Provisioner,
    session: &mut PgConnection,
    plan: &Plan,
    names: &Names,
) -> Result<()> {
    let password = match adapter.target {
        Target::Compose => runtime_password(&input_root().map_err(|_| DATABASE_FAILED)?, names)?,
        // The controller cannot read a Secret back, so the password is derived, never stored, and workload enrollment
        // writes the same URL into each workload's application.json (`kubernetes_database_url`).
        Target::Kubernetes { .. } => derived_runtime_password(&plan.plugin)?,
    };
    let verifier = scram_verifier(&password, &random::<16>()?);
    execute(session, &sql::set_password(&names.runtime, &verifier)?).await?;
    if !matches!(adapter.target, Target::Compose) {
        return Ok(());
    }
    let url = provisioner.url(&names.runtime, &password, &names.database, None);
    for (service, _) in plan.services.iter().filter(|(_, s)| s.database) {
        let identity = plan
            .identities
            .get(service)
            .ok_or("HANDOFF_RESPONSE_INVALID")?;
        deliver_database_url(adapter, identity, &url).await?;
    }
    Ok(())
}

/// Kubernetes: the plugin's runtime password, HMAC-SHA256 of the plugin ID under the controller's database key
/// (`FP_CONTROLLER_DATABASE_KEY_FILE`, 32 bytes), as 64 hex digits. Every organization's workloads of the plugin get
/// the same password, and a reprovisioning sets the same one again.
fn derived_runtime_password(plugin: &str) -> Result<String> {
    let path = env::var("FP_CONTROLLER_DATABASE_KEY_FILE").map_err(|_| DATABASE_FAILED)?;
    let key = fs::read(path).map_err(|_| DATABASE_FAILED)?;
    if key.len() != 32 || !identifier(plugin) {
        return Err(DATABASE_FAILED);
    }
    let tag = hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, &key), format!("fp.database-runtime.v1\0{plugin}").as_bytes());
    Ok(tag.as_ref().iter().map(|b| format!("{b:02x}")).collect())
}

/// Kubernetes: the `databaseUrl` workload enrollment writes for a service of `plugin` that uses its database.
pub(crate) fn kubernetes_database_url(plugin: &str) -> Result<String> {
    let names = names(plugin);
    Ok(Provisioner::load()?.url(&names.runtime, &derived_runtime_password(plugin)?, &names.database, None))
}

/// Compose: writes `databaseUrl` into settings that lack it. Provisioning wrote it before the first start, but a cleanup
/// removes it with the rest of the bundle, and starting the installed plugin again runs no provisioning. Without this,
/// enrollment then writes settings without the URL, and an installation can already have such a bundle.
pub(crate) fn restore_database_url(root: &Path, identity: &str, plugin: &str) -> Result<()> {
    if has_database_url(&root.join(identity))? {
        return Ok(());
    }
    let inputs = input_root().map_err(|_| DATABASE_FAILED)?;
    let names = names(plugin);
    enroll::with_settings(root, identity, |bundle| {
        write_missing_database_url(bundle, &inputs, &names, |password| {
            Ok(Provisioner::load()?.url(&names.runtime, password, &names.database, None))
        })
    })
}

fn has_database_url(bundle: &Path) -> Result<bool> {
    Ok(settings(&bundle.join("application.json"))?.contains_key("databaseUrl"))
}

/// Writes the URL that `url` builds from the stored runtime password, unless the settings have one.
fn write_missing_database_url(bundle: &Path, inputs: &Path, names: &Names, url: impl FnOnce(&str) -> Result<String>) -> Result<()> {
    if has_database_url(bundle)? {
        return Ok(());
    }
    // A new password would not be the one that the database role has.
    if fs::symlink_metadata(credential_directory(inputs, names).join("runtime-password")).is_err() {
        return Err(DATABASE_FAILED);
    }
    write_database_url(bundle, &url(&runtime_password(inputs, names)?)?)
}

/// The settings in `application.json`, none if the file does not exist.
fn settings(file: &Path) -> Result<Map<String, Value>> {
    match fs::symlink_metadata(file) {
        Ok(metadata) if metadata.is_file() && metadata.len() <= MAX_DOCUMENT_BYTES => {
            serde_json::from_slice(&fs::read(file).map_err(|_| DATABASE_FAILED)?).map_err(|_| DATABASE_FAILED)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Map::new()),
        _ => Err(DATABASE_FAILED),
    }
}

/// Replaces `application.json` atomically with the URL added, keeping every other field.
fn write_database_url(bundle: &Path, url: &str) -> Result<()> {
    ensure_directory(bundle)?;
    let file = bundle.join("application.json");
    let mut config = settings(&file)?;
    config.insert("databaseUrl".into(), json!(url));
    replace(
        &file,
        &serde_json::to_vec(&Value::Object(config)).map_err(|_| DATABASE_FAILED)?,
        DATABASE_FAILED,
    )
}

/// Writes `databaseUrl` into the fence's `application.json`.
///
/// Compose: the bundle file is replaced atomically, keeping every other field. Kubernetes: the controller cannot
/// read the workload Secret, so the complete `application.json` is written by workload enrollment, which takes
/// this URL; until enrollment runs in the controller, Kubernetes provisioning stops here.
pub(crate) async fn deliver_database_url(
    adapter: &Adapter,
    identity: &str,
    url: &str,
) -> Result<()> {
    let Target::Compose = adapter.target else {
        eprintln!(
            "runtime credential delivery on Kubernetes requires controller workload enrollment"
        );
        return Err(DATABASE_FAILED);
    };
    let hash = identity
        .strip_prefix("fp.workload.")
        .filter(|h| h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or("HANDOFF_RESPONSE_INVALID")?;
    let root = env::var("FP_CONNECTED_CREDENTIAL_ROOT")
        .unwrap_or_else(|_| "/run/fp/workload-credentials".into());
    let root = Path::new(&root);
    if !root.is_absolute() || hash.bytes().any(|b| b.is_ascii_uppercase()) {
        return Err(DATABASE_FAILED);
    }
    write_database_url(&root.join(identity), url)
}

/// A directory the controller owns, created if absent. Symbolic links are refused.
fn ensure_directory(path: &Path) -> Result<()> {
    match fs::DirBuilder::new().mode(0o750).create(path) {
        Ok(()) => Ok(()),
        Err(error)
            if error.kind() == std::io::ErrorKind::AlreadyExists
                && fs::symlink_metadata(path).is_ok_and(|m| m.is_dir()) =>
        {
            Ok(())
        }
        Err(_) => Err(DATABASE_FAILED),
    }
}

/// Atomically replaces `path` with `bytes`, readable by the controller's group only.
fn replace(path: &Path, bytes: &[u8], code: &'static str) -> Result<()> {
    let partial = partial(path)?;
    write_new(&partial, bytes, code)?;
    fs::rename(&partial, path).map_err(|_| code)
}

fn partial(path: &Path) -> Result<PathBuf> {
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or(DATABASE_FAILED)?;
    Ok(path.with_file_name(format!(".{name}.partial")))
}

fn write_new(path: &Path, bytes: &[u8], code: &'static str) -> Result<()> {
    match fs::remove_file(path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err(code),
    }
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o440)
        .open(path)
        .map_err(|_| code)?;
    file.write_all(bytes)
        .and_then(|()| file.sync_all())
        .map_err(|_| code)
}

/// The Compose application input root, which the controller owns.
fn input_root() -> Result<PathBuf> {
    let root = PathBuf::from(
        env::var("FP_APPLICATION_INPUT_ROOT")
            .unwrap_or_else(|_| "/run/fp/application-inputs".into()),
    );
    if root.is_absolute() {
        Ok(root)
    } else {
        Err(INPUT_REQUIRED)
    }
}

/// The Compose input directory of the plugin within the organization, created if absent.
fn input_directory(plan: &Plan) -> Result<PathBuf> {
    let directory = input_root()?.join(application::scope(&plan.organization, &plan.plugin));
    ensure_directory(&directory).map_err(|_| INPUT_REQUIRED)?;
    Ok(directory)
}

/// The controller's directory for a plugin's database credential, below the input root but outside every
/// organization's input scope, so no workload mount reaches it.
fn credential_directory(root: &Path, names: &Names) -> PathBuf {
    root.join(names.database.replacen("fp_a", "fp-database-", 1))
}

/// The plugin's runtime password: generated once as 64 hex digits, kept with mode 0440 and reused for every
/// organization and fence. Concurrent first writers converge on one value through a hard link.
pub(crate) fn runtime_password(root: &Path, names: &Names) -> Result<String> {
    let directory = credential_directory(root, names);
    ensure_directory(&directory)?;
    let path = directory.join("runtime-password");
    if fs::symlink_metadata(&path).is_err() {
        let password: String = random::<32>()?.iter().map(|b| format!("{b:02x}")).collect();
        let partial = partial(&path)?;
        write_new(&partial, password.as_bytes(), DATABASE_FAILED)?;
        let linked = fs::hard_link(&partial, &path);
        fs::remove_file(&partial).map_err(|_| DATABASE_FAILED)?;
        match linked {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(_) => return Err(DATABASE_FAILED),
        }
    }
    let metadata = fs::symlink_metadata(&path).map_err(|_| DATABASE_FAILED)?;
    if !metadata.is_file() || metadata.len() != 64 {
        return Err(DATABASE_FAILED);
    }
    let password = fs::read_to_string(&path).map_err(|_| DATABASE_FAILED)?;
    if password.len() != 64 || !password.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(DATABASE_FAILED);
    }
    Ok(password)
}

/// The Kubernetes Secret holding a plugin's generated secrets within an organization.
const CONTROLLER_LABEL: &str = "fuzzypeanut.io/enrolled-by";

pub(crate) fn generated_secret_name(organization: &str, plugin: &str) -> String {
    application::generated_scope(&application::scope(organization, plugin))
}

/// The secrets step: administrator-entered secrets are taken from the Registry, opened and written with the
/// generated ones, then reported delivered so that the Registry deletes their ciphertext. A retry after a crash
/// before the report takes and writes the same values again.
async fn secrets(adapter: &Adapter, plan: &Plan, report: &Report<'_>) -> Result<()> {
    let inputs = report.administrator_inputs(adapter, plan).await?;
    generated_secrets(adapter, plan, &inputs).await?;
    if inputs.is_empty() {
        Ok(())
    } else {
        report.delivered(plan).await
    }
}

/// The opened administrator secrets as (reference, value), each for this plugin and bound as an administrator
/// secret. Anything else is refused.
fn administrator_values<'a>(plan: &Plan, inputs: &'a [sealed_input::Input]) -> Result<BTreeMap<&'a str, &'a [u8]>> {
    let mut values = BTreeMap::new();
    for input in inputs {
        let bound = plan.bindings.secrets.get(&input.reference).map(String::as_str) == Some("administrator");
        if input.plugin != plan.plugin || !bound || values.insert(input.reference.as_str(), input.value.as_slice()).is_some() {
            return Err(INPUT_REQUIRED);
        }
    }
    Ok(values)
}

/// Generates each declared secret as 32 random bytes, only where none exists, so sealing keys survive
/// reinstallation and upgrade. Administrator secrets are written from the opened values, replacing an earlier value;
/// one with neither a value nor an earlier one is `INPUT_REQUIRED`. Operator secrets must already be present.
async fn generated_secrets(adapter: &Adapter, plan: &Plan, inputs: &[sealed_input::Input]) -> Result<()> {
    let generated = plan.generated();
    let administrator = administrator_values(plan, inputs)?;
    match &adapter.target {
        Target::Compose => {
            if plan.bindings.secrets.is_empty() {
                return Ok(());
            }
            let directory = input_directory(plan)?;
            for (name, value) in &administrator {
                replace(&directory.join(format!("secret.{name}")), value, INPUT_REQUIRED)?;
            }
            for (name, source) in &plan.bindings.secrets {
                let path = directory.join(format!("secret.{name}"));
                let present = fs::symlink_metadata(&path).map(|m| m.is_file());
                match (present, source.as_str()) {
                    (Ok(true), _) => {}
                    (Ok(false), _) => return Err(INPUT_REQUIRED),
                    (Err(_), "generated") if generated.contains(name.as_str()) => {
                        let partial = partial(&path)?;
                        write_new(&partial, &random::<32>()?, INPUT_REQUIRED)?;
                        // A hard link never replaces a value another pass wrote first.
                        let linked = fs::hard_link(&partial, &path);
                        fs::remove_file(&partial).map_err(|_| INPUT_REQUIRED)?;
                        match linked {
                            Ok(()) => {}
                            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                            Err(_) => return Err(INPUT_REQUIRED),
                        }
                    }
                    (Err(_), _) => return Err(INPUT_REQUIRED),
                }
            }
            Ok(())
        }
        Target::Kubernetes {
            namespace,
            installation,
            ..
        } => {
            // The controller's own Secret of this scope's provisioned secrets, which the Pod projects beside the
            // operator's application Secret. Without read access, it creates the Secret with fresh generated values;
            // when it exists, a JSON Patch `test` of the controller label guards every change, administrator values
            // are replaced, and a generated value is added only where none exists (a `move` onto itself fails
            // exactly when the key is absent), so sealing keys survive reinstallation and upgrade.
            let mut data = Map::new();
            for name in &generated {
                data.insert(format!("secret.{name}"), json!(STANDARD.encode(random::<32>()?)));
            }
            for (name, value) in &administrator {
                data.insert(format!("secret.{name}"), json!(STANDARD.encode(value)));
            }
            if data.is_empty() {
                return Ok(());
            }
            let mut labels = Map::new();
            labels.insert(CONTROLLER_LABEL.into(), json!("controller"));
            if let Some(id) = installation {
                labels.insert("fuzzypeanut.io/installation".into(), json!(id));
            }
            let name = generated_secret_name(&plan.organization, &plan.plugin);
            let collection = format!("/api/v1/namespaces/{namespace}/secrets");
            let body = json!({"apiVersion":"v1","kind":"Secret","type":"Opaque",
                "metadata":{"name":name,"labels":labels},"data":data});
            let (status, _) = adapter.call(Method::POST, &collection, &[], Some(&body)).await?;
            match status {
                StatusCode::CREATED => return Ok(()),
                StatusCode::CONFLICT => {}
                _ => return Err(INPUT_REQUIRED),
            }
            let resource = format!("{collection}/{name}");
            let ours = json!({"op":"test","path":"/metadata/labels/fuzzypeanut.io~1enrolled-by","value":"controller"});
            let path = |name: &str| format!("/data/secret.{name}");
            let mut replace = vec![ours.clone()];
            replace.extend(administrator.iter().map(|(name, value)|
                json!({"op":"add","path":path(name),"value":STANDARD.encode(value)})));
            if replace.len() > 1 {
                let (status, _) = adapter.patch(&resource, &json!(replace)).await?;
                if status != StatusCode::OK {
                    return Err(INPUT_REQUIRED);
                }
            }
            for name in &generated {
                let present = json!([ours, {"op":"move","from":path(name),"path":path(name)}]);
                if adapter.patch(&resource, &present).await?.0 == StatusCode::OK {
                    continue;
                }
                let add = json!([ours, {"op":"add","path":path(name),"value":STANDARD.encode(random::<32>()?)}]);
                if adapter.patch(&resource, &add).await?.0 != StatusCode::OK {
                    return Err(INPUT_REQUIRED);
                }
            }
            Ok(())
        }
    }
}

/// Kubernetes: once a purged plugin's database is dropped, deletes the controller's Secret of its generated and
/// administrator secrets in `organization`, so a later installation starts from fresh values. A JSON Patch `test` of
/// the controller label tells it from an operator's Secret of the same name, which stays; the delete is bound to the
/// UID that test saw. Compose keeps these values in the scope's input directory, which stays with the operator's.
pub(crate) async fn drop_generated_secrets(adapter: &Adapter, organization: &str, plugin: &str) -> Result<()> {
    let Target::Kubernetes { namespace, .. } = &adapter.target else {
        return Ok(());
    };
    let resource = format!("/api/v1/namespaces/{namespace}/secrets/{}", generated_secret_name(organization, plugin));
    let ours = json!([{"op":"test","path":"/metadata/labels/fuzzypeanut.io~1enrolled-by","value":"controller"}]);
    let (status, object) = adapter.patch(&resource, &ours).await?;
    let uid = match status {
        StatusCode::OK => object["metadata"]["uid"].as_str().ok_or(DATABASE_FAILED)?.to_owned(),
        // None, or the operator's own Secret: nothing of the controller's to delete.
        StatusCode::NOT_FOUND | StatusCode::UNPROCESSABLE_ENTITY => return Ok(()),
        _ => return Err(DATABASE_FAILED),
    };
    let options = json!({"preconditions":{"uid":uid}});
    match adapter.call(Method::DELETE, &resource, &[], Some(&options)).await?.0 {
        status if status.is_success() || status == StatusCode::NOT_FOUND => Ok(()),
        _ => Err(DATABASE_FAILED),
    }
}

/// Resolves each recorded egress binding against the operator's profiles. On Compose each bound profile's
/// destination document is delivered as the requested profile's `egress.<name>.json`.
fn egress(adapter: &Adapter, plan: &Plan) -> Result<()> {
    if plan.bindings.egress.is_empty() {
        return Ok(());
    }
    let policy = application::policy().map_err(|_| EGRESS_REQUIRED)?;
    let compose = matches!(adapter.target, Target::Compose);
    let directory = if compose {
        Some(input_directory(plan).map_err(|_| EGRESS_REQUIRED)?)
    } else {
        None
    };
    for (requested, profile) in &plan.bindings.egress {
        let definition = policy.egress_profiles.get(profile).ok_or(EGRESS_REQUIRED)?;
        if let Some(directory) = &directory {
            let source = definition
                .destination_file
                .as_deref()
                .ok_or(EGRESS_REQUIRED)?;
            if definition.compose_network.is_none() {
                return Err(EGRESS_REQUIRED);
            }
            let mut document = Vec::new();
            fs::File::open(source)
                .map_err(|_| EGRESS_REQUIRED)?
                .take(MAX_DOCUMENT_BYTES + 1)
                .read_to_end(&mut document)
                .map_err(|_| EGRESS_REQUIRED)?;
            if document.len() as u64 > MAX_DOCUMENT_BYTES
                || serde_json::from_slice::<Value>(&document).is_err()
            {
                return Err(EGRESS_REQUIRED);
            }
            replace(
                &directory.join(format!("egress.{requested}.json")),
                &document,
                EGRESS_REQUIRED,
            )?;
        }
    }
    Ok(())
}

/// Drops a plugin's provisioned database and both roles (retained-data purge). `confirm` must repeat the
/// database name. Refuses a database another role owns; succeeds when nothing remains.
pub(crate) async fn drop_database(plugin: &str, confirm: &str) -> Result<()> {
    let names = names(plugin);
    if !identifier(plugin) || confirm != names.database {
        return Err("INVALID_REQUEST");
    }
    let provisioner = Provisioner::load()?;
    let mut session = provisioner.connect(None).await?;
    lock(&mut session, &names.database).await?;
    check_ownership(&mut session, &names).await?;
    let database = query_bool(
        &mut session,
        "SELECT EXISTS (SELECT FROM pg_database WHERE datname = $1)",
        &names.database,
    )
    .await?;
    let role = query_bool(
        &mut session,
        "SELECT EXISTS (SELECT FROM pg_roles WHERE rolname = $1)",
        &names.migration,
    )
    .await?;
    if database || role {
        if role {
            execute(&mut session, &sql::set_role(&names.migration)?).await?;
        }
        for statement in sql::drop(&names)? {
            execute(&mut session, &statement).await?;
        }
    }
    // The stored runtime password goes with its role; a Kubernetes controller has no such directory.
    if let Ok(root) = input_root() {
        match fs::remove_dir_all(credential_directory(&root, &names)) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(DATABASE_FAILED),
        }
    }
    println!("{}", json!({"database":names.database,"state":"dropped"}));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snapshot() -> Value {
        json!({"organization":"org-a","requestId":"req-1","plugin":"org.fuzzypeanut.mail",
            "workloads":{"api":"registry.example/mail@sha256:".to_owned() + &"a".repeat(64)},
            "executionPlans":{"api":{"cpuMillis":250,"memoryMiB":128}},
            "workloadIdentities":{"api":"fp.workload.".to_owned() + &"b".repeat(64)},
            "provisioning":{"api":{"database":true,"migration":{"targetRevision":"3","mode":"expand"},
                "generatedSecrets":["sealing-key"]}},
            "inputs":{"egress":{"destinations":"mail-out"},"secrets":{"sealing-key":"generated"}}})
    }

    #[test]
    fn names_are_derived_from_the_plugin_within_postgres_limits() {
        let derived = names("org.fuzzypeanut.mail");
        assert_eq!(
            derived,
            Names {
                database: "fp_a92243ba978925b9e".into(),
                migration: "fp_a92243ba978925b9e_m".into(),
                runtime: "fp_a92243ba978925b9e_r".into()
            }
        );
        assert!(derived.migration.len() <= 63);
        assert_ne!(names("org.example.other").database, derived.database);
    }

    #[test]
    fn only_derived_and_plain_role_names_are_quoted() {
        assert_eq!(
            ident("fp_a92243ba978925b9e_m"),
            Ok("\"fp_a92243ba978925b9e_m\"".into())
        );
        assert_eq!(ident("fp_provisioner"), Ok("\"fp_provisioner\"".into()));
        for invalid in ["", "Fp", "a\"b", "fp_a12; DROP", "x y", &"a".repeat(64)] {
            assert!(ident(invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn statements_create_owned_isolated_objects() {
        let n = names("org.fuzzypeanut.mail");
        assert_eq!(
            sql::create_role(&n.runtime).unwrap(),
            "CREATE ROLE \"fp_a92243ba978925b9e_r\" LOGIN NOINHERIT"
        );
        assert_eq!(
            sql::create_database(&n).unwrap(),
            "CREATE DATABASE \"fp_a92243ba978925b9e\" OWNER \"fp_a92243ba978925b9e_m\" CONNECTION LIMIT 0"
        );
        let grants = sql::database_grants(&n, "fp_provisioner").unwrap();
        assert_eq!(
            grants[0],
            "REVOKE ALL ON DATABASE \"fp_a92243ba978925b9e\" FROM PUBLIC"
        );
        assert!(grants[1].starts_with(
            "GRANT CONNECT ON DATABASE \"fp_a92243ba978925b9e\" TO \"fp_a92243ba978925b9e_m\""
        ));
        assert_eq!(
            grants[2],
            "ALTER DATABASE \"fp_a92243ba978925b9e\" CONNECTION LIMIT -1"
        );
        let schema = sql::schema_grants(&n).unwrap();
        assert_eq!(schema[0], "REVOKE ALL ON SCHEMA public FROM PUBLIC");
        assert!(
            schema[2].contains("FOR ROLE \"fp_a92243ba978925b9e_m\"")
                && schema[2].ends_with("TO \"fp_a92243ba978925b9e_r\"")
        );
        assert_eq!(
            sql::drop(&n).unwrap()[0],
            "DROP DATABASE IF EXISTS \"fp_a92243ba978925b9e\""
        );
    }

    #[test]
    fn passwords_reach_postgres_only_as_scram_verifiers() {
        let salt: [u8; 16] = std::array::from_fn(|i| i as u8);
        // Computed independently with Python's hashlib and hmac.
        assert_eq!(
            scram_verifier(&"0123456789abcdef".repeat(4), &salt),
            "SCRAM-SHA-256$4096:AAECAwQFBgcICQoLDA0ODw==$TX7+UsrUBzwTduL9bIMwpuJPwYfRDYpqrxHg2uTRAgE=:aYgdktib+LCYPSZ1/ognnmdY1b6RltHVRA6R52w9gcg="
        );
        let n = names("org.fuzzypeanut.mail");
        assert!(sql::set_password(&n.runtime, "plaintext").is_err());
        assert!(sql::set_password(&n.runtime, "SCRAM-SHA-256$4096:a'b").is_err());
        assert_eq!(
            sql::disable_password(&n.migration).unwrap(),
            "ALTER ROLE \"fp_a92243ba978925b9e_m\" PASSWORD NULL"
        );
    }

    #[test]
    fn the_plan_orders_steps_and_repeats_every_step_on_retry() {
        let mut plan = Plan::from_snapshot(&snapshot()).unwrap();
        plan.fence = "fence-1".into();
        assert_eq!(
            plan.steps(),
            [
                "roles",
                "database",
                "grants",
                "migration:api",
                "generated-secrets",
                "egress",
                "runtime-credential",
                "done"
            ]
        );
        let name = plan.migration_name("api");
        assert!(name.starts_with("fp-migrate-") && name.len() == "fp-migrate-".len() + 32);
        plan.fence = "fence-2".into();
        assert_ne!(plan.migration_name("api"), name);
    }

    #[test]
    fn a_plan_without_a_database_only_resolves_inputs() {
        let mut value = snapshot();
        value["provisioning"]["api"] =
            json!({"database":false,"migration":null,"generatedSecrets":[]});
        let plan = Plan::from_snapshot(&value).unwrap();
        assert_eq!(plan.steps(), ["generated-secrets", "egress", "done"]);
    }

    #[test]
    fn malformed_plans_are_refused() {
        let cases = [
            (
                "provisioning",
                json!({"api":{"database":false,"migration":{"targetRevision":"1","mode":"expand"}}}),
            ),
            ("provisioning", json!({"Api":{"database":true}})),
            ("provisioning", json!({"api":{"database":true,"extra":1}})),
            ("inputs", json!({"egress":{"destinations":"Bad Name"}})),
            ("inputs", json!({"secrets":{"sealing-key":"somewhere"}})),
            ("plugin", json!("org/example")),
        ];
        for (field, value) in cases {
            let mut snapshot = snapshot();
            snapshot[field] = value;
            assert!(Plan::from_snapshot(&snapshot).is_err(), "{field}");
        }
    }

    /// A fresh directory below the system temporary directory, removed by the caller.
    fn scratch(label: &str) -> PathBuf {
        let suffix: String = random::<8>()
            .unwrap()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let path = env::temp_dir().join(format!("fp-provision-{label}-{suffix}"));
        fs::create_dir(&path).unwrap();
        path
    }

    #[test]
    fn every_organization_gets_the_plugins_one_stored_runtime_password() {
        let root = scratch("runtime");
        let mut first = Plan::from_snapshot(&snapshot()).unwrap();
        first.fence = "fence-1".into();
        let mut value = snapshot();
        value["organization"] = json!("org-b");
        value["requestId"] = json!("req-2");
        let mut second = Plan::from_snapshot(&value).unwrap();
        second.fence = "fence-2".into();
        // The database and roles are per plugin, so both organizations' fences share them and their password.
        assert_eq!(names(&first.plugin), names(&second.plugin));
        let password = runtime_password(&root, &names(&first.plugin)).unwrap();
        assert_eq!(password.len(), 64);
        assert_eq!(
            runtime_password(&root, &names(&second.plugin)).unwrap(),
            password
        );
        assert_ne!(
            runtime_password(&root, &names("org.example.other")).unwrap(),
            password
        );
        let stored = root.join("fp-database-92243ba978925b9e/runtime-password");
        assert_eq!(fs::read_to_string(&stored).unwrap(), password);
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&stored).unwrap().permissions().mode() & 0o777,
            0o440
        );
        // The directory lies outside every organization's input scope.
        assert!(!application::scope("org-a", "org.fuzzypeanut.mail").starts_with("fp-database-"));
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_damaged_stored_runtime_password_is_refused() {
        let root = scratch("damaged");
        let n = names("org.fuzzypeanut.mail");
        let directory = credential_directory(&root, &n);
        fs::create_dir(&directory).unwrap();
        fs::write(directory.join("runtime-password"), "short").unwrap();
        assert_eq!(runtime_password(&root, &n), Err(DATABASE_FAILED));
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_missing_database_url_is_restored_from_the_stored_password() {
        let root = scratch("restore");
        let n = names("org.fuzzypeanut.mail");
        let password = runtime_password(&root, &n).unwrap();
        let expected = format!("url:{password}");
        let build = |password: &str| Ok(format!("url:{password}"));
        let read = |bundle: &Path| settings(&bundle.join("application.json")).unwrap();
        // No settings, after a cleanup.
        let bundle = root.join("absent");
        write_missing_database_url(&bundle, &root, &n, build).unwrap();
        assert_eq!(Value::Object(read(&bundle)), json!({"databaseUrl":expected}));
        // A complete bundle without the URL keeps its other files and fields.
        let bundle = root.join("incomplete");
        fs::create_dir(&bundle).unwrap();
        fs::write(bundle.join("tls.crt"), "certificate").unwrap();
        fs::write(bundle.join("application.json"), r#"{"workloadIdentity":"w","audit":{"issuer":"w"}}"#).unwrap();
        write_missing_database_url(&bundle, &root, &n, build).unwrap();
        assert_eq!(Value::Object(read(&bundle)), json!({"workloadIdentity":"w","audit":{"issuer":"w"},"databaseUrl":expected}));
        assert_eq!(fs::read_to_string(bundle.join("tls.crt")).unwrap(), "certificate");
        // A URL that exists stays, and the file is not written again.
        let bundle = root.join("present");
        fs::create_dir(&bundle).unwrap();
        let text = r#"{ "databaseUrl": "operator", "extra": 1 }"#;
        fs::write(bundle.join("application.json"), text).unwrap();
        write_missing_database_url(&bundle, &root, &n, |_| panic!("the URL exists")).unwrap();
        assert_eq!(fs::read_to_string(bundle.join("application.json")).unwrap(), text);
        // Settings that cannot be read are refused and stay as they are.
        fs::write(bundle.join("application.json"), "[]").unwrap();
        assert_eq!(write_missing_database_url(&bundle, &root, &n, build), Err(DATABASE_FAILED));
        assert_eq!(fs::read_to_string(bundle.join("application.json")).unwrap(), "[]");
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn restoring_the_database_url_never_creates_a_password() {
        let root = scratch("no-password");
        let n = names("org.fuzzypeanut.mail");
        let bundle = root.join("bundle");
        let restore = || write_missing_database_url(&bundle, &root, &n, |_| panic!("no password to use"));
        assert_eq!(restore(), Err(DATABASE_FAILED));
        let directory = credential_directory(&root, &n);
        assert!(!directory.exists() && !bundle.exists());
        fs::create_dir(&directory).unwrap();
        fs::write(directory.join("runtime-password"), "short").unwrap();
        assert_eq!(restore(), Err(DATABASE_FAILED));
        assert_eq!(fs::read_to_string(directory.join("runtime-password")).unwrap(), "short");
        assert_eq!(fs::read_dir(&directory).unwrap().count(), 1);
        assert!(!bundle.exists());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn only_this_plugins_administrator_secrets_are_written() {
        let mut value = snapshot();
        value["inputs"]["secrets"]["api-token"] = json!("administrator");
        value["inputs"]["secrets"]["storage"] = json!("operator");
        let plan = Plan::from_snapshot(&value).unwrap();
        let input = |plugin: &str, reference: &str| sealed_input::Input {
            plugin: plugin.into(), reference: reference.into(), value: b"correct horse".to_vec() };
        let written = [input("org.fuzzypeanut.mail", "api-token")];
        let values = administrator_values(&plan, &written).unwrap();
        assert_eq!(values.get("api-token"), Some(&&b"correct horse"[..]));
        for refused in [input("org.example.other", "api-token"), input("org.fuzzypeanut.mail", "storage"),
            input("org.fuzzypeanut.mail", "sealing-key"), input("org.fuzzypeanut.mail", "undeclared")]
        {
            assert_eq!(administrator_values(&plan, &[refused]).err(), Some(INPUT_REQUIRED));
        }
        let twice = [input("org.fuzzypeanut.mail", "api-token"), input("org.fuzzypeanut.mail", "api-token")];
        assert_eq!(administrator_values(&plan, &twice).err(), Some(INPUT_REQUIRED));
    }

    #[test]
    fn generated_secrets_live_beside_but_apart_from_operator_inputs() {
        let generated = generated_secret_name("org-a", "org.fuzzypeanut.mail");
        assert_eq!(
            generated.trim_start_matches("fp-generated-"),
            application::scope("org-a", "org.fuzzypeanut.mail").trim_start_matches("fp-application-")
        );
    }
}
