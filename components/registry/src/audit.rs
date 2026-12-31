//! Delivers source and publisher-trust administration events from `registry_audit_outbox` to the platform Audit
//! ledger of the organization the administrator acted in (PRD 0031 increment 5).
//!
//! Configuration (all or none): FP_AUDIT_ORIGIN, FP_AUDIT_CA_FILE, FP_AUDIT_ISSUER and FP_AUDIT_KEY_FILE (Ed25519
//! PKCS#8 PEM). Without it, events stay recorded in the outbox and are delivered once Audit is configured.
use crate::outbox::Channel;
use serde_json::json;
use sqlx::PgPool;
use std::time::Duration;

type Result<T> = std::result::Result<T, &'static str>;

const BATCH: usize = 16;

pub struct Delivery(Channel);

type Event = (String, String, String, String, String, String, String);

impl Delivery {
    pub fn from_env() -> Result<Option<Self>> {
        Ok(Channel::from_env("FP_AUDIT", "/api/v1/audit/records", "fp.audit", "AUDIT_UNCONFIGURED")?.map(Self))
    }

    pub async fn run(self, db: PgPool) {
        loop {
            match self.deliver_batch(&db).await {
                Ok(BATCH) => continue,
                Ok(_) => tokio::time::sleep(Duration::from_secs(2)).await,
                Err(code) => {
                    eprintln!("Registry audit delivery pending: {code}");
                    tokio::time::sleep(Duration::from_secs(10)).await;
                }
            }
        }
    }

    async fn deliver_batch(&self, db: &PgPool) -> Result<usize> {
        let events: Vec<Event> = sqlx::query_as(
            "SELECT id::text,organization,actor::text,action,target,request_id::text,
                to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')
             FROM registry_audit_outbox WHERE delivered_at IS NULL ORDER BY occurred_at,id LIMIT 16")
            .fetch_all(db).await.map_err(|_| "CATALOG_UNAVAILABLE")?;
        for event in &events {
            self.send(event).await?;
            sqlx::query(
                "UPDATE registry_audit_outbox SET delivered_at=clock_timestamp()
                WHERE id=$1::text::uuid AND delivered_at IS NULL",
            )
            .bind(&event.0)
            .execute(db)
            .await
            .map_err(|_| "CATALOG_UNAVAILABLE")?;
        }
        Ok(events.len())
    }

    async fn send(&self, event: &Event) -> Result<()> {
        let (id, organization, actor, action, target, request, occurred) = event;
        let claims = json!({"sub": actor, "scope": "audit:write", "organization_id": organization,
            "action": action, "target": target, "event_id": id});
        let record = json!({"id": id, "organizationId": organization, "actorId": actor, "action": action,
            "outcome": "success", "target": target, "occurredAt": occurred, "requestId": request});
        let body = serde_json::to_vec(&record).map_err(|_| "AUDIT_UNAVAILABLE")?;
        if !self.0.post(claims, body).await.ok_or("AUDIT_UNAVAILABLE")?.is_success() {
            return Err("AUDIT_REFUSED");
        }
        Ok(())
    }
}
