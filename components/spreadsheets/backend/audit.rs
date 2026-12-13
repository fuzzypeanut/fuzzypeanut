use anyhow::{Context, Result, anyhow};
use axum::http::Method;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::{DateTime, Utc};
use fuzzypeanut_sdk::Client;
use ring::signature::Ed25519KeyPair;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::PgPool;
use std::time::Duration;
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Config {
    origin: String,
    issuer: String,
    key: String,
}

pub(crate) struct Delivery {
    client: Client,
    issuer: String,
    signer: Ed25519KeyPair,
    organization: String,
}

#[derive(sqlx::FromRow)]
struct Change {
    audit_id: Uuid,
    actor: Uuid,
    request_id: Uuid,
    workbook_id: Uuid,
    operation: String,
    changed_at: DateTime<Utc>,
}

impl Delivery {
    pub(crate) fn new(config: Config, organization: String, ca: &[u8]) -> Result<Self> {
        let client = Client::new(&config.origin, ca)
            .map_err(|_| anyhow!("invalid Audit origin or trust root"))?;
        let key = URL_SAFE_NO_PAD
            .decode(config.key)
            .context("invalid Audit key encoding")?;
        let signer = Ed25519KeyPair::from_pkcs8_maybe_unchecked(&key)
            .map_err(|_| anyhow!("invalid Audit key"))?;
        Ok(Self {
            client,
            issuer: config.issuer,
            signer,
            organization,
        })
    }

    pub(crate) async fn run(self, db: PgPool) {
        loop {
            match self.deliver_batch(&db).await {
                Ok(16) => continue,
                Ok(_) => tokio::time::sleep(Duration::from_secs(1)).await,
                Err(error) => {
                    eprintln!("Spreadsheets audit delivery pending: {error}");
                    tokio::time::sleep(Duration::from_secs(5)).await;
                }
            }
        }
    }

    async fn deliver_batch(&self, db: &PgPool) -> Result<usize> {
        let changes: Vec<Change> = sqlx::query_as(
            "SELECT audit_id, actor, request_id, workbook_id, action AS operation, occurred_at AS changed_at
             FROM workbook_mutation WHERE organization = $1 AND audit_delivered_at IS NULL
             ORDER BY occurred_at, audit_id LIMIT 16",
        )
        .bind(&self.organization)
        .fetch_all(db)
        .await?;
        for change in &changes {
            self.send(change).await?;
            sqlx::query("UPDATE workbook_mutation SET audit_delivered_at = now()
                         WHERE organization = $1 AND audit_id = $2 AND audit_delivered_at IS NULL")
                .bind(&self.organization).bind(change.audit_id).execute(db).await?;
        }
        Ok(changes.len())
    }

    async fn send(&self, change: &Change) -> Result<()> {
        let action = format!("org.fuzzypeanut.spreadsheets.workbook.{}", change.operation);
        let now = Utc::now().timestamp();
        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"EdDSA","typ":"JWT"}"#);
        let claims = json!({
            "iss": self.issuer, "aud": "fp.audit", "sub": change.actor,
            "iat": now, "nbf": now, "exp": now + 5, "jti": Uuid::new_v4(),
            "scope": "audit:write", "organization_id": self.organization,
            "action": action, "target": change.workbook_id, "event_id": change.audit_id
        });
        let message = format!(
            "{header}.{}",
            URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims)?)
        );
        let proof = format!(
            "{message}.{}",
            URL_SAFE_NO_PAD.encode(self.signer.sign(message.as_bytes()))
        );
        let event = json!({
            "id": change.audit_id, "organizationId": self.organization, "actorId": change.actor,
            "action": action, "outcome": "success", "target": change.workbook_id,
            "occurredAt": change.changed_at, "requestId": change.request_id
        });
        self.client
            .request::<Value>(
                Method::POST,
                "/api/v1/audit/records",
                &proof,
                Some(&event),
                None,
            )
            .await
            .map_err(|error| match error {
                fuzzypeanut_sdk::Error::Api { status, .. } => {
                    anyhow!("platform Audit returned HTTP {status}")
                }
                _ => anyhow!("platform Audit request failed"),
            })?;
        Ok(())
    }
}
