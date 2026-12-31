//! Delivers the records about grants, refused calls and the installer's changes of permissions (PRD 0102) to the Audit
//! ledger of their organization, and deletes old ones about grants and calls (PRD 0100).
//!
//! Configuration (all or none): FP_AUDIT_ORIGIN, FP_AUDIT_CA_FILE, FP_AUDIT_ISSUER and FP_AUDIT_KEY_FILE (Ed25519 PKCS#8
//! PEM). Without it the records wait in the database.
use anyhow::{Context, Result, bail, ensure};
use chrono::Utc;
use jsonwebtoken::{Algorithm, EncodingKey, Header, encode};
use reqwest::{Certificate, Client, StatusCode, Url, redirect::Policy};
use serde_json::{Value, json};
use sqlx::PgPool;
use std::{env, fs, time::Duration};
use tokio::time::sleep;
use uuid::Uuid;

const BATCH: usize = 16;
const PRUNE_BATCH: i32 = 1000;

pub struct Delivery { client: Client, url: Url, issuer: String, key: EncodingKey }

#[derive(sqlx::FromRow)]
struct Event {
    event_id: String,
    organization: String,
    actor: String,
    action: String,
    outcome: String,
    target: String,
    occurred_at: String,
    consumer: Option<String>,
    provider: Option<String>,
    code: Option<String>,
}

impl Event {
    /// The form of contracts/identity/v1.md. An absent field is left out, because Audit compares a repeat with the first.
    fn record(&self) -> Value {
        let mut record = json!({"id":self.event_id,"organizationId":self.organization,"actorId":self.actor,"action":self.action,
            "outcome":self.outcome,"target":self.target,"occurredAt":self.occurred_at,"requestId":self.event_id});
        for (name, value) in [("consumer", &self.consumer), ("provider", &self.provider), ("code", &self.code)] {
            if let Some(value) = value { record[name] = json!(value); }
        }
        record
    }
}

impl Delivery {
    pub fn from_env() -> Result<Option<Self>> {
        let names = ["FP_AUDIT_ORIGIN", "FP_AUDIT_CA_FILE", "FP_AUDIT_ISSUER", "FP_AUDIT_KEY_FILE"];
        let values = names.map(|name| env::var(name).ok());
        if values.iter().all(Option::is_none) { return Ok(None); }
        let [Some(origin), Some(ca), Some(issuer), Some(key)] = values else { bail!("Audit delivery needs all of {}", names.join(", ")) };
        ensure!(crate::identifier(&issuer) && !crate::trust::workload_issuer(&issuer), "invalid Audit issuer");
        let client = Client::builder().tls_built_in_root_certs(false).https_only(true).no_proxy()
            .add_root_certificate(Certificate::from_pem(&fs::read(ca).context("cannot read Audit CA")?)?)
            .redirect(Policy::none()).timeout(Duration::from_secs(5)).build()?;
        Ok(Some(Self { client, url: Url::parse(&origin)?.join("/api/v1/audit/records")?, issuer,
            key: EncodingKey::from_ed_pem(&fs::read(key).context("cannot read Audit key")?)? }))
    }

    pub async fn run(self, db: PgPool) {
        loop {
            match self.deliver_batch(&db).await {
                Ok(BATCH) => continue,
                Ok(_) => sleep(Duration::from_secs(2)).await,
                Err(error) => {
                    eprintln!("Audit delivery of records pending: {error}");
                    sleep(Duration::from_secs(10)).await;
                }
            }
        }
    }

    /// How many records waited. One that Audit refuses is set aside for a day, so that it does not hold up the others.
    async fn deliver_batch(&self, db: &PgPool) -> Result<usize> {
        let events: Vec<Event> = sqlx::query_as("SELECT * FROM service_events_waiting()").fetch_all(db).await?;
        for event in &events {
            let status = self.send(event).await?;
            if refused(status) {
                let aside: i64 = sqlx::query_scalar("SELECT service_event_refused($1::text::uuid,$2)").bind(&event.event_id)
                    .bind(i32::from(status.as_u16())).fetch_one(db).await?;
                eprintln!("Audit refused the record {} with HTTP {status}. It is kept and sent again in a day. \
                    Records set aside now: {aside}", event.event_id);
                continue;
            }
            ensure!(status.is_success(), "HTTP {status}");
            sqlx::query("SELECT service_event_delivered($1::text::uuid)").bind(&event.event_id).execute(db).await?;
        }
        Ok(events.len())
    }

    async fn send(&self, event: &Event) -> Result<StatusCode> {
        let now = Utc::now().timestamp();
        let mut header = Header::new(Algorithm::EdDSA);
        header.kid = Some("default".into());
        let proof = encode(&header, &json!({"iss":self.issuer,"aud":"fp.audit","sub":event.actor,"iat":now,"nbf":now,"exp":now + 5,
            "jti":Uuid::new_v4(),"scope":"audit:write","organization_id":event.organization,"action":event.action,
            "target":event.target,"event_id":event.event_id}), &self.key)?;
        // Without the address, which an error of the client would name.
        Ok(self.client.post(self.url.clone()).bearer_auth(proof).json(&event.record()).send().await
            .map_err(|_| anyhow::anyhow!("no answer"))?.status())
    }
}

/// Whether Audit judged this record itself. Every other failure concerns the key, the load or the service, so all records wait.
fn refused(status: StatusCode) -> bool {
    matches!(status, StatusCode::BAD_REQUEST | StatusCode::CONFLICT | StatusCode::PAYLOAD_TOO_LARGE | StatusCode::UNPROCESSABLE_ENTITY)
}

/// Deletes what is no longer needed, once an hour, in batches with a pause for the requests of members.
pub async fn prune(db: PgPool) {
    loop {
        loop {
            match sqlx::query_scalar::<_, i32>("SELECT service_records_prune()").fetch_one(&db).await {
                Ok(deleted) if deleted >= PRUNE_BATCH => sleep(Duration::from_millis(100)).await,
                Ok(_) => break,
                Err(_) => {
                    eprintln!("Old grant records were not deleted: the database refused or gave no answer.");
                    break;
                }
            }
        }
        sleep(Duration::from_secs(3600)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_judgment_about_the_record_sets_it_aside() {
        assert!([400, 409, 413, 422].iter().all(|code| refused(StatusCode::from_u16(*code).unwrap())));
        assert!(![200, 201, 401, 403, 404, 408, 429, 500, 503].iter().any(|code| refused(StatusCode::from_u16(*code).unwrap())));
    }

    #[test]
    fn a_record_has_only_the_fields_that_its_event_has() {
        let mut event = Event { event_id: "e".into(), organization: "o".into(), actor: "a".into(), action: "fp.services.call".into(),
            outcome: "denied".into(), target: "t".into(), occurred_at: "2026-12-30T00:00:00.000000Z".into(), consumer: None,
            provider: None, code: Some("LOOP_LIMIT".into()) };
        assert_eq!(event.record(), json!({"id":"e","organizationId":"o","actorId":"a","action":"fp.services.call","outcome":"denied",
            "target":"t","occurredAt":"2026-12-30T00:00:00.000000Z","requestId":"e","code":"LOOP_LIMIT"}));
        event.code = None;
        event.consumer = Some("c".into());
        assert!(event.record().get("code").is_none() && event.record()["consumer"] == "c");
    }
}
