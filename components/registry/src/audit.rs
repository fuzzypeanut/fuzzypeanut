//! Delivers source and publisher-trust administration events from `registry_audit_outbox` to the platform Audit
//! ledger of the organization the administrator acted in (PRD 0031 increment 5).
//!
//! Configuration (all or none): FP_AUDIT_ORIGIN, FP_AUDIT_CA_FILE, FP_AUDIT_ISSUER and FP_AUDIT_KEY_FILE (Ed25519
//! PKCS#8 PEM). Without it, events stay recorded in the outbox and are delivered once Audit is configured.
use jsonwebtoken::{Algorithm, EncodingKey, Header, encode};
use reqwest::{Certificate, Client, Url, header};
use ring::rand::{SecureRandom, SystemRandom};
use serde_json::json;
use sqlx::PgPool;
use std::{
    env, fs,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

type Result<T> = std::result::Result<T, &'static str>;

const BATCH: usize = 16;

pub struct Delivery {
    client: Client,
    url: Url,
    issuer: String,
    key: EncodingKey,
}

type Event = (String, String, String, String, String, String, String);

impl Delivery {
    pub fn from_env() -> Result<Option<Self>> {
        let names = [
            "FP_AUDIT_ORIGIN",
            "FP_AUDIT_CA_FILE",
            "FP_AUDIT_ISSUER",
            "FP_AUDIT_KEY_FILE",
        ];
        let values: Vec<Option<String>> = names.iter().map(|name| env::var(name).ok()).collect();
        if values.iter().all(Option::is_none) {
            return Ok(None);
        }
        let [Some(origin), Some(ca), Some(issuer), Some(key)] =
            <[_; 4]>::try_from(values).map_err(|_| "AUDIT_UNCONFIGURED")?
        else {
            return Err("AUDIT_UNCONFIGURED");
        };
        crate::catalog::id(&issuer).map_err(|_| "AUDIT_UNCONFIGURED")?;
        let ca = Certificate::from_pem(&fs::read(ca).map_err(|_| "AUDIT_UNCONFIGURED")?)
            .map_err(|_| "AUDIT_UNCONFIGURED")?;
        let client = Client::builder()
            .tls_built_in_root_certs(false)
            .add_root_certificate(ca)
            .https_only(true)
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(5))
            .build()
            .map_err(|_| "AUDIT_UNCONFIGURED")?;
        let url = Url::parse(&origin)
            .and_then(|url| url.join("/api/v1/audit/records"))
            .map_err(|_| "AUDIT_UNCONFIGURED")?;
        let key = EncodingKey::from_ed_pem(&fs::read(key).map_err(|_| "AUDIT_UNCONFIGURED")?)
            .map_err(|_| "AUDIT_UNCONFIGURED")?;
        Ok(Some(Self {
            client,
            url,
            issuer,
            key,
        }))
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
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| "CLOCK_UNAVAILABLE")?
            .as_secs();
        let mut nonce = [0u8; 16];
        SystemRandom::new()
            .fill(&mut nonce)
            .map_err(|_| "AUDIT_UNAVAILABLE")?;
        let jti: String = nonce.iter().map(|byte| format!("{byte:02x}")).collect();
        let claims = json!({"iss": self.issuer, "aud": "fp.audit", "sub": actor, "iat": now, "nbf": now,
            "exp": now + 5, "jti": jti, "scope": "audit:write", "organization_id": organization,
            "action": action, "target": target, "event_id": id});
        let mut jwt = Header::new(Algorithm::EdDSA);
        jwt.kid = Some("default".into());
        let proof = encode(&jwt, &claims, &self.key).map_err(|_| "AUDIT_UNAVAILABLE")?;
        let record = json!({"id": id, "organizationId": organization, "actorId": actor, "action": action,
            "outcome": "success", "target": target, "occurredAt": occurred, "requestId": request});
        let body = serde_json::to_vec(&record).map_err(|_| "AUDIT_UNAVAILABLE")?;
        let status = self
            .client
            .post(self.url.clone())
            .bearer_auth(proof)
            .header(header::CONTENT_TYPE, "application/json")
            .body(body)
            .send()
            .await
            .map_err(|_| "AUDIT_UNAVAILABLE")?
            .status();
        if !status.is_success() {
            return Err("AUDIT_REFUSED");
        }
        Ok(())
    }
}
