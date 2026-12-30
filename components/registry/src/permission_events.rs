//! Delivers from `registry_permission_event` to Authorization what happened to the permissions of a plugin (PRD 0102).
//!
//! Configuration (all or none): FP_AUTHORIZATION_ORIGIN, FP_AUTHORIZATION_CA_FILE, FP_AUTHORIZATION_ISSUER and
//! FP_AUTHORIZATION_KEY_FILE (Ed25519 PKCS#8 PEM). Without it, events stay recorded, and a plugin that was uninstalled
//! or purged cannot be installed again.
use crate::outbox::Channel;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::digest::{SHA256, digest};
use serde_json::json;
use sqlx::PgPool;
use std::time::Duration;

type Result<T> = std::result::Result<T, &'static str>;
/// ID, organization, plugin, kind, number of the installation, permissions withdrawn, permissions defined.
type Event = (String, String, String, String, i64, Vec<String>, Vec<String>);

const BATCH: usize = 16;

pub struct Delivery(Channel);

impl Delivery {
    pub fn from_env() -> Result<Option<Self>> {
        Ok(Channel::from_env("FP_AUTHORIZATION", "/internal/v1/authorization/permission-events", "fp.authorization",
            "AUTHORIZATION_UNCONFIGURED")?.map(Self))
    }

    pub async fn run(self, db: PgPool) {
        loop {
            match self.deliver_batch(&db).await {
                Ok(BATCH) => continue,
                Ok(_) => tokio::time::sleep(Duration::from_secs(1)).await,
                Err(code) => {
                    eprintln!("Registry permission event delivery pending: {code}");
                    tokio::time::sleep(Duration::from_secs(5)).await;
                }
            }
        }
    }

    /// The oldest event of each plugin, those not tried for longest first. The events of one plugin keep their order,
    /// and one that Authorization refuses holds back only its own plugin.
    async fn deliver_batch(&self, db: &PgPool) -> Result<usize> {
        let events: Vec<Event> = sqlx::query_as(
            "SELECT id::text,organization,plugin,kind,installation,withdrawn,defined FROM registry_permission_event e
             WHERE delivered_at IS NULL AND NOT EXISTS (SELECT FROM registry_permission_event earlier
                WHERE earlier.organization=e.organization AND earlier.plugin=e.plugin AND earlier.delivered_at IS NULL
                    AND earlier.sequence<e.sequence)
             ORDER BY attempted_at NULLS FIRST,sequence LIMIT 16")
            .fetch_all(db).await.map_err(|_| "CATALOG_UNAVAILABLE")?;
        let mut failure = None;
        for event in &events {
            let sent = self.send(event).await;
            sqlx::query("UPDATE registry_permission_event SET attempted_at=clock_timestamp(),
                delivered_at=CASE WHEN $2 THEN clock_timestamp() END WHERE id=$1::text::uuid AND delivered_at IS NULL")
                .bind(&event.0).bind(sent.is_ok()).execute(db).await.map_err(|_| "CATALOG_UNAVAILABLE")?;
            match sent {
                Err("AUTHORIZATION_UNAVAILABLE") => return Err("AUTHORIZATION_UNAVAILABLE"),
                Err(code) => failure = Some(code),
                Ok(()) => {}
            }
        }
        failure.map_or(Ok(events.len()), Err)
    }

    async fn send(&self, (id, organization, plugin, kind, installation, withdrawn, defined): &Event) -> Result<()> {
        let body = serde_json::to_vec(&json!({"eventId": id, "organizationId": organization, "pluginId": plugin,
            "kind": kind, "installation": installation, "withdrawn": withdrawn, "defined": defined}))
            .map_err(|_| "AUTHORIZATION_REFUSED")?;
        let claims = json!({"sub": self.0.issuer, "scope": "authorization:permission-lifecycle",
            "organization_id": organization, "command_digest": URL_SAFE_NO_PAD.encode(digest(&SHA256, &body))});
        match self.0.post(claims, body).await {
            Some(status) if status.is_success() => Ok(()),
            Some(status) if status.is_client_error() => Err("AUTHORIZATION_REFUSED"),
            _ => Err("AUTHORIZATION_UNAVAILABLE"),
        }
    }
}
