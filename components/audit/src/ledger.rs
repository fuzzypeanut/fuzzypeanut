use anyhow::{Context, Result, ensure};
use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Postgres, Transaction};
use uuid::Uuid;

pub const MAX_SEQUENCE: i64 = 9_007_199_254_740_991;
const ZERO: [u8; 32] = [0; 32];

pub fn identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value.bytes().all(|c| c.is_ascii_alphanumeric() || b"._:-".contains(&c))
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Event {
    pub id: Uuid,
    pub organization_id: String,
    pub actor_id: String,
    pub action: String,
    pub outcome: Outcome,
    pub target: String,
    pub occurred_at: DateTime<Utc>,
    pub request_id: String,
    // Present only on Gateway settings disclosures. Historical payloads and
    // their checkpoint bytes remain unchanged.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub application_id: Option<String>,
    // The declared setting whose diagnostic test was answered. Absent for a view of all settings.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub test_id: Option<String>,
    // Only for grants and refused calls between applications (PRD 0100): the two sides and the code of the refusal.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub consumer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Outcome {
    Success,
    Denied,
    Failure,
}

impl Event {
    pub fn valid(&self) -> bool {
        [&self.organization_id, &self.actor_id, &self.action, &self.target, &self.request_id]
            .into_iter().all(|value| identifier(value))
            && self.application_id.as_ref().is_none_or(|id| self.action == "settings.diagnosis" && identifier(id))
            && self.test_id.as_ref().is_none_or(|id| self.application_id.is_some() && identifier(id))
            && [&self.consumer, &self.provider, &self.code].into_iter().flatten()
                .all(|value| self.action.starts_with("fp.services.") && identifier(value))
    }

    fn payload(&self) -> Result<Value> {
        let mut payload = serde_json::to_value(self)?;
        let instant = DateTime::from_timestamp_micros(self.occurred_at.timestamp_micros())
            .context("timestamp out of range")?;
        let precision = if instant.timestamp_subsec_micros() == 0 {
            SecondsFormat::Secs
        } else {
            SecondsFormat::Micros
        };
        payload["occurredAt"] = Value::String(instant.to_rfc3339_opts(precision, false));
        Ok(payload)
    }
}

pub enum Append {
    Created(i64),
    Replay(i64),
    Conflict,
    Expired,
}

fn digest(previous: &[u8], org: &str, sequence: i64, issuer: &str, payload: &Value) -> Result<[u8; 32]> {
    let mut h = Sha256::new();
    h.update(previous);
    // Canonical sorted object keys, compact separators and UTC microseconds match the v1 prototype.
    let sorted: std::collections::BTreeMap<&str, &Value> = payload.as_object()
        .context("payload is not an object")?.iter().map(|(k, v)| (k.as_str(), v)).collect();
    h.update(serde_json::to_vec(&(org, sequence, issuer, sorted))?);
    Ok(h.finalize().into())
}

async fn lock(tx: &mut Transaction<'_, Postgres>, org: &str) -> Result<()> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(org).execute(&mut **tx).await?;
    Ok(())
}

pub async fn append(db: &PgPool, event: Event, issuer: &str, expires: i64) -> Result<Append> {
    let payload = event.payload()?;
    let org = &event.organization_id;
    let mut tx = db.begin().await?;
    lock(&mut tx, org).await?;
    if Utc::now().timestamp() >= expires {
        return Ok(Append::Expired);
    }
    if let Some((seq, old)) = sqlx::query_as::<_, (i64, Value)>(
        "SELECT sequence, payload FROM audit_record WHERE organization=$1 AND issuer=$2 AND event_id=$3"
    ).bind(org).bind(issuer).bind(event.id).fetch_optional(&mut *tx).await? {
        tx.commit().await?;
        return Ok(if old == payload { Append::Replay(seq) } else { Append::Conflict });
    }
    if let Some((sequence, prior, stored)) = sqlx::query_as::<_, (i64, Vec<u8>, Vec<u8>)>(
        "SELECT sequence,prior_digest,digest FROM audit_retired_event WHERE organization=$1 AND issuer=$2 AND event_id=$3"
    ).bind(org).bind(issuer).bind(event.id).fetch_optional(&mut *tx).await? {
        return Ok(if stored == digest(&prior, org, sequence, issuer, &payload)? {
            Append::Replay(sequence)
        } else {
            Append::Conflict
        });
    }
    let tail = sqlx::query_as::<_, (i64, Vec<u8>)>(
        "SELECT sequence, digest FROM audit_record WHERE organization=$1 ORDER BY sequence DESC LIMIT 1"
    ).bind(org).fetch_optional(&mut *tx).await?;
    let (previous_seq, prior) = tail.unwrap_or_else(|| (0, ZERO.to_vec()));
    let seq = previous_seq + 1;
    ensure!(seq <= MAX_SEQUENCE, "ledger sequence exhausted");
    let entry = digest(&prior, org, seq, issuer, &payload)?;
    sqlx::query("INSERT INTO audit_record (organization,sequence,issuer,event_id,payload,prior_digest,digest)
        VALUES ($1,$2,$3,$4,$5,$6,$7)")
        .bind(org).bind(seq).bind(issuer).bind(event.id).bind(payload)
        .bind(prior).bind(entry.as_slice()).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(Append::Created(seq))
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Checkpoint {
    pub version: u8,
    pub organization_id: String,
    pub sequence: i64,
    pub digest: String,
}

// The supplied checkpoint is retained outside the database by the operator.
pub async fn checkpoint(db: &PgPool, org: &str, expected: Option<Checkpoint>) -> Result<Checkpoint> {
    verify_range(db, org, expected, None, None, None).await
}

pub(crate) async fn verify_range(db: &PgPool, org: &str, expected: Option<Checkpoint>,
    boundary: Option<(i64, [u8; 32])>, through: Option<i64>, mut archive: Option<&mut dyn std::io::Write>) -> Result<Checkpoint> {
    ensure!(identifier(org), "invalid organization");
    if let Some(anchor) = &expected {
        ensure!(anchor.version == 1 && anchor.organization_id == org
            && (1..=MAX_SEQUENCE).contains(&anchor.sequence)
            && hex::decode(&anchor.digest).is_ok_and(|bytes| bytes.len() == 32),
            "invalid external checkpoint");
    }
    let mut tx = db.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        .execute(&mut *tx).await?;
    let (mut seq, mut previous) = boundary.unwrap_or((0, ZERO));
    let first: Option<i64> = sqlx::query_scalar("SELECT min(sequence) FROM audit_record WHERE organization=$1")
        .bind(org).fetch_one(&mut *tx).await?;
    ensure!(first == Some(seq + 1), "ledger does not begin at the authorized boundary");
    loop {
        let rows = sqlx::query_as::<_, (i64, String, Uuid, Value, Vec<u8>, Vec<u8>)>(
            "SELECT sequence,issuer,event_id,payload,prior_digest,digest FROM audit_record
             WHERE organization=$1 AND sequence>$2 AND sequence<=$3 ORDER BY sequence LIMIT 256"
        ).bind(org).bind(seq).bind(through.unwrap_or(MAX_SEQUENCE)).fetch_all(&mut *tx).await?;
        if rows.is_empty() {
            break;
        }
        for (number, issuer, event_id, payload, prior, stored) in rows {
            ensure!(number == seq + 1 && prior == previous, "ledger sequence or linkage mismatch");
            let event: Event = serde_json::from_value(payload.clone())?;
            ensure!(event.id == event_id && event.organization_id == org && event.valid()
                    && event.payload()? == payload, "ledger event metadata mismatch");
            previous = digest(&prior, org, number, &issuer, &payload)?;
            ensure!(stored == previous, "ledger digest mismatch");
            if let Some(output) = archive.as_deref_mut() {
                serde_json::to_writer(&mut *output, &serde_json::json!({
                    "sequence":number, "issuer":issuer, "event":payload,
                    "priorDigest":hex::encode(prior), "digest":hex::encode(previous)
                }))?;
                output.write_all(b"\n")?;
            }
            seq = number;
            if let Some(anchor) = &expected
                && anchor.sequence == seq {
                ensure!(anchor.digest == hex::encode(previous), "external checkpoint mismatch");
            }
        }
    }
    ensure!(seq > 0 && through.is_none_or(|end| end == seq), "ledger range incomplete");
    if let Some(anchor) = expected {
        ensure!(seq >= anchor.sequence, "ledger truncated before external checkpoint");
    }
    tx.commit().await?;
    Ok(Checkpoint { version: 1, organization_id: org.into(), sequence: seq, digest: hex::encode(previous) })
}
