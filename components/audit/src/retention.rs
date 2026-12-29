use anyhow::{Context, Result, ensure};
use jsonwebtoken::{Algorithm, DecodingKey, EncodingKey, Header, Validation, decode, encode};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Postgres, Transaction};
use std::{fs, io::{Read, Write}, os::unix::fs::OpenOptionsExt, path::Path};
use uuid::Uuid;
use crate::ledger::{self, Checkpoint};

const TYPE: &str = "fp-audit-retention+jwt";

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Boundary {
    version: u8,
    operation: Uuid,
    manual: bool,
    retention_days: Option<i32>,
    first: i64,
    preceding_evidence_sha256: Option<String>,
    through: Checkpoint,
    checkpoint: Checkpoint,
}

fn hash(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn load(path: &str, key: &str) -> Result<(Boundary, Vec<u8>)> {
    let mut bytes = Vec::new();
    fs::File::open(path)?.take(8193).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 8192, "retention evidence exceeds limit");
    let mut validation = Validation::new(Algorithm::EdDSA);
    validation.required_spec_claims.clear();
    validation.validate_exp = false;
    let signed = decode::<Boundary>(std::str::from_utf8(&bytes)?.trim(),
        &DecodingKey::from_ed_pem(&fs::read(key)?)?, &validation)?;
    let b = signed.claims;
    ensure!(signed.header.typ.as_deref() == Some(TYPE) && b.version == 1 && b.first > 0
        && b.first <= b.through.sequence && b.through.sequence < b.checkpoint.sequence
        && b.through.organization_id == b.checkpoint.organization_id, "invalid retention evidence");
    Ok((b, bytes))
}

fn start(previous: Option<&Boundary>, org: &str) -> Result<Option<(i64, [u8; 32])>> {
    previous.map(|b| {
        ensure!(b.through.organization_id == org, "retention organization mismatch");
        let digest = hex::decode(&b.through.digest)?.try_into()
            .map_err(|_| anyhow::anyhow!("invalid retention digest"))?;
        Ok((b.through.sequence, digest))
    }).transpose()
}

fn durable_file(path: &Path, bytes: &[u8]) -> Result<()> {
    let parent = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let temporary = parent.join(format!(".retention-{}", Uuid::new_v4()));
    let mut output = fs::OpenOptions::new().create_new(true).write(true).mode(0o400).open(&temporary)?;
    let result = (|| -> Result<()> {
        output.write_all(bytes)?;
        output.sync_all()?;
        if let Err(error) = fs::hard_link(&temporary, path) {
            ensure!(error.kind() == std::io::ErrorKind::AlreadyExists
                && fs::read(path)? == bytes, "retention evidence already exists with different contents");
        }
        fs::File::open(path)?.sync_all()?;
        fs::File::open(parent)?.sync_all()?;
        Ok(())
    })();
    let removal = fs::remove_file(&temporary);
    result?;
    removal?;
    Ok(())
}

/// The service's limits are for requests. A statement of an operator over months of records takes minutes, or waits for
/// another run that does. It does not hold up the requests meanwhile (migration 0008); the limit ends one that hangs.
async fn patient(tx: &mut Transaction<'_, Postgres>) -> Result<()> {
    sqlx::query("SELECT set_config('lock_timeout','30min',true),set_config('statement_timeout','30min',true)")
        .execute(&mut **tx).await?;
    Ok(())
}

pub async fn sign(db: &PgPool, org: &str, target: &str, checkpoint: Checkpoint,
    previous: Option<(&str, &str)>, key: &str, output: &str) -> Result<()> {
    let prior = previous.map(|(file, public)| load(file, public)).transpose()?;
    let base = start(prior.as_ref().map(|(b, _)| b), org)?;
    ledger::verify_range(db, org, Some(checkpoint.clone()), base, None, None).await?;
    if let Some((b, _)) = &prior {
        ledger::verify_range(db, org, Some(b.checkpoint.clone()), base, None, None).await?;
    }
    let manual = target != "expire";
    let end = if manual { target.parse()? } else {
        let mut tx = db.begin().await?;
        patient(&mut tx).await?;
        sqlx::query_scalar::<_, Option<i64>>("SELECT audit_expiry_candidate($1)")
            .bind(org).fetch_one(&mut *tx).await?.context("no eligible records")?
    };
    let first = base.map_or(1, |(seq, _)| seq + 1);
    ensure!(end >= first && end < checkpoint.sequence, "range must end before the signed checkpoint");
    let through = ledger::verify_range(db, org, None, base, Some(end), None).await?;
    let retention_days = sqlx::query_scalar::<_, Option<i32>>("SELECT audit_retention_days($1)")
        .bind(org).fetch_one(db).await?;
    let b = Boundary { version: 1, operation: Uuid::new_v4(), manual, retention_days, first,
        preceding_evidence_sha256: prior.map(|(_, bytes)| hash(&bytes)), through, checkpoint };
    let mut header = Header::new(Algorithm::EdDSA);
    header.typ = Some(TYPE.into());
    let signed = encode(&header, &b, &EncodingKey::from_ed_pem(&fs::read(key)?)?)?;
    durable_file(Path::new(output), signed.as_bytes())?;
    println!("{}", b.operation);
    Ok(())
}

pub async fn verify(db: &PgPool, evidence: &str, public: &str) -> Result<Checkpoint> {
    let (b, _) = load(evidence, public)?;
    let org = &b.through.organization_id;
    ledger::verify_range(db, org, Some(b.checkpoint.clone()), start(Some(&b), org)?, None, None).await
}

pub async fn apply(db: &PgPool, evidence: &str, public: &str, destination: &str,
    previous: Option<&str>, confirmation: Option<&str>) -> Result<()> {
    let (b, bytes) = load(evidence, public)?;
    if b.manual {
        ensure!(confirmation.and_then(|v| Uuid::parse_str(v).ok()) == Some(b.operation),
            "manual purge requires confirmation with the signed operation UUID");
    } else {
        ensure!(confirmation.is_none(), "unexpected confirmation for policy expiration");
    }
    let org = &b.through.organization_id;
    let prior = previous.map(|file| load(file, public)).transpose()?;
    ensure!(b.preceding_evidence_sha256 == prior.as_ref().map(|(_, bytes)| hash(bytes)),
        "wrong preceding retention evidence");
    let base = start(prior.as_ref().map(|(prior, _)| prior), org)?;
    if verify(db, evidence, public).await.is_err() {
        let complete = async {
            ledger::verify_range(db, org, Some(b.checkpoint.clone()), base, None, None).await?;
            ledger::verify_range(db, org, Some(b.through.clone()), base, Some(b.through.sequence), None).await
        };
        if let Err(error) = complete.await {
            // Another run can have applied this same evidence since the first look. Then the ledger begins after it.
            verify(db, evidence, public).await.map_err(|_| error)?;
        }
    }
    let path = Path::new(destination).join(format!("{}.jws", b.operation));
    durable_file(&path, &bytes)?;
    let statement = if b.manual {
        "SELECT audit_apply_manual_purge($1,$2,$3,$4,$5,$6,$7,$8,$9)"
    } else {
        "SELECT audit_apply_expiration($1,$2,$3,$4,$5,$6,$7,$8,$9)"
    };
    let mut tx = db.begin().await?;
    patient(&mut tx).await?;
    sqlx::query(statement)
        .bind(org).bind(b.first).bind(b.through.sequence).bind(hex::decode(b.through.digest)?)
        .bind(b.checkpoint.sequence).bind(hex::decode(b.checkpoint.digest)?).bind(b.retention_days)
        .bind(b.operation).bind(Sha256::digest(&bytes).to_vec())
        .execute(&mut *tx).await?;
    tx.commit().await?;
    println!("{}", path.display());
    Ok(())
}

pub async fn archive(db: &PgPool, org: &str, checkpoint: Checkpoint, previous: Option<(&str, &str)>,
    operation: Uuid, destination: &str) -> Result<()> {
    let prior = previous.map(|(file, public)| load(file, public)).transpose()?;
    let base = start(prior.as_ref().map(|(b, _)| b), org)?;
    let permitted: bool = sqlx::query_scalar(
        "SELECT has_function_privilege(current_user,'audit_log_archive(varchar,uuid,bytea)','EXECUTE')")
        .fetch_one(db).await?;
    ensure!(permitted, "audit archive permission required");
    let output = Path::new(destination);
    let parent = output.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let temp = parent.join(format!(".archive-{}", Uuid::new_v4()));
    let mut file = fs::OpenOptions::new().write(true).create_new(true).mode(0o400).open(&temp)?;
    let result = async {
        ledger::verify_range(db, org, Some(checkpoint.clone()), base, Some(checkpoint.sequence),
            Some(&mut file)).await?;
        file.sync_all()?;
        // Hash the file incrementally so archive memory does not scale with ledger length.
        let mut hasher = Sha256::new();
        std::io::copy(&mut fs::File::open(&temp)?, &mut hasher)?;
        let digest = hasher.finalize();
        if let Err(error) = fs::hard_link(&temp, output) {
            ensure!(error.kind() == std::io::ErrorKind::AlreadyExists, "archive publication failed: {error}");
            let mut existing = Sha256::new();
            std::io::copy(&mut fs::File::open(output)?, &mut existing)?;
            ensure!(existing.finalize() == digest, "archive destination has different content");
        }
        fs::File::open(output)?.sync_all()?;
        fs::File::open(parent)?.sync_all()?;
        sqlx::query("SELECT audit_log_archive($1,$2,$3)")
            .bind(org).bind(operation).bind(digest.to_vec()).execute(db).await?;
        Ok::<_, anyhow::Error>(())
    }.await;
    let removal = fs::remove_file(temp);
    result?;
    removal?;
    Ok(())
}
