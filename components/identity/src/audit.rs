//! Delivers account security events from `identity_audit_outbox` to the platform Audit ledger (AR-5).
//!
//! Configuration (all or none): FP_AUDIT_ORIGIN, FP_AUDIT_CA_FILE, FP_AUDIT_ISSUER, FP_AUDIT_KEY_FILE (Ed25519
//! PKCS#8 PEM) and FP_AUDIT_ORGANIZATION, the organization whose ledger receives account-level events. Without it,
//! events stay recorded in the outbox and are delivered once Audit is configured.
use anyhow::{Context, Result, bail};
use chrono::{DateTime, Utc};
use jsonwebtoken::{Algorithm, EncodingKey, Header, encode};
use reqwest::{Certificate, Client, Url};
use serde_json::json;
use sqlx::PgPool;
use std::{env, fs, time::Duration};
use uuid::Uuid;

pub struct Delivery {
    client: Client,
    url: Url,
    issuer: String,
    key: EncodingKey,
    organization: String,
}

#[derive(sqlx::FromRow)]
struct Event {
    id: Uuid,
    action: String,
    actor: String,
    target: Uuid,
    occurred_at: DateTime<Utc>,
}

impl Delivery {
    pub fn from_env() -> Result<Option<Self>> {
        let names = ["FP_AUDIT_ORIGIN", "FP_AUDIT_CA_FILE", "FP_AUDIT_ISSUER", "FP_AUDIT_KEY_FILE", "FP_AUDIT_ORGANIZATION"];
        let values: Vec<Option<String>> = names.iter().map(|name| env::var(name).ok()).collect();
        if values.iter().all(Option::is_none) { return Ok(None) }
        let [Some(origin), Some(ca), Some(issuer), Some(key), Some(organization)] = <[_; 5]>::try_from(values).unwrap()
            else { bail!("Audit delivery needs all of {}", names.join(", ")) };
        if !crate::identifier(&issuer) || !crate::identifier(&organization) { bail!("invalid Audit issuer or organization") }
        let client = Client::builder().tls_built_in_root_certs(false).https_only(true).no_proxy()
            .add_root_certificate(Certificate::from_pem(&fs::read(ca).context("cannot read Audit CA")?)?)
            .redirect(reqwest::redirect::Policy::none()).timeout(Duration::from_secs(5)).build()?;
        let url = Url::parse(&origin)?.join("/api/v1/audit/records")?;
        let key = EncodingKey::from_ed_pem(&fs::read(key).context("cannot read Audit key")?)?;
        Ok(Some(Self { client, url, issuer, key, organization }))
    }

    pub async fn run(self, db: PgPool) {
        loop {
            match self.deliver_batch(&db).await {
                Ok(16) => continue,
                Ok(_) => tokio::time::sleep(Duration::from_secs(2)).await,
                Err(error) => {
                    eprintln!("Identity audit delivery pending: {error}");
                    tokio::time::sleep(Duration::from_secs(10)).await;
                }
            }
        }
    }

    async fn deliver_batch(&self, db: &PgPool) -> Result<usize> {
        let events: Vec<Event> = sqlx::query_as("SELECT id, action, actor, target, occurred_at FROM identity_audit_outbox
            WHERE delivered_at IS NULL ORDER BY occurred_at, id LIMIT 16").fetch_all(db).await?;
        for event in &events {
            self.send(event).await?;
            sqlx::query("UPDATE identity_audit_outbox SET delivered_at=clock_timestamp() WHERE id=$1 AND delivered_at IS NULL")
                .bind(event.id).execute(db).await?;
        }
        Ok(events.len())
    }

    async fn send(&self, event: &Event) -> Result<()> {
        let now = Utc::now().timestamp();
        let target = event.target.to_string();
        let claims = json!({"iss": self.issuer, "aud": "fp.audit", "sub": event.actor, "iat": now, "nbf": now,
            "exp": now + 5, "jti": Uuid::new_v4(), "scope": "audit:write", "organization_id": self.organization,
            "action": event.action, "target": target, "event_id": event.id});
        let mut header = Header::new(Algorithm::EdDSA);
        header.kid = Some("default".into());
        let proof = encode(&header, &claims, &self.key)?;
        let record = json!({"id": event.id, "organizationId": self.organization, "actorId": event.actor,
            "action": event.action, "outcome": "success", "target": target, "occurredAt": event.occurred_at,
            "requestId": event.id});
        let status = self.client.post(self.url.clone()).bearer_auth(proof).json(&record).send().await
            .map_err(|_| anyhow::anyhow!("platform Audit request failed"))?.status();
        if !status.is_success() { bail!("platform Audit returned HTTP {status}") }
        Ok(())
    }
}
