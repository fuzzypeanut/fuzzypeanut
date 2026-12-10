//! Delivers memberships owed by completed organization invitations (`membership_outbox`) to Authorization.
//!
//! Each admission is signed with Identity's delegation key as an `authorization:check` proof for
//! `platform.organizations.members.add`, naming the administrator who issued the invitation. Authorization re-checks
//! that the inviter still holds the permission and admits the account idempotently, so concurrent replicas and retries
//! are safe. A refusal is final and is recorded, with its Audit event, as `denied`.
//!
//! Configuration (both or neither): FP_AUTHORIZATION_ORIGIN and FP_AUTHORIZATION_CA_FILE, plus the delegation signer.
//! Without it, Identity refuses organization invitations rather than accepting memberships it cannot deliver.
use anyhow::{Context, Result, bail};
use jsonwebtoken::{Algorithm, EncodingKey, Header, encode};
use reqwest::{Certificate, Client, StatusCode, Url};
use serde_json::json;
use sqlx::PgPool;
use std::{env, fs, time::Duration};
use uuid::Uuid;

const ADD_MEMBER: &str = "platform.organizations.members.add";

pub struct Delivery {
    client: Client,
    url: Url,
    issuer: String,
    key: EncodingKey,
    key_id: Option<String>,
}

#[derive(sqlx::FromRow)]
struct Pending {
    invitation: Uuid,
    organization_id: String,
    account: Uuid,
    inviter: Uuid,
}

impl Delivery {
    pub fn from_env(delegation: Option<&(String, EncodingKey, Option<String>)>) -> Result<Option<Self>> {
        let (origin, ca) = match (env::var("FP_AUTHORIZATION_ORIGIN"), env::var("FP_AUTHORIZATION_CA_FILE")) {
            (Ok(origin), Ok(ca)) => (origin, ca),
            (Err(env::VarError::NotPresent), Err(env::VarError::NotPresent)) => return Ok(None),
            _ => bail!("membership delivery needs both FP_AUTHORIZATION_ORIGIN and FP_AUTHORIZATION_CA_FILE"),
        };
        let Some((issuer, key, key_id)) = delegation else {
            bail!("membership delivery needs the delegation signer (FP_DELEGATION_ISSUER and FP_DELEGATION_KEY_FILE)")
        };
        let client = Client::builder().tls_built_in_root_certs(false).https_only(true).no_proxy()
            .add_root_certificate(Certificate::from_pem(&fs::read(ca).context("cannot read Authorization CA")?)?)
            .redirect(reqwest::redirect::Policy::none()).timeout(Duration::from_secs(5)).build()?;
        let url = Url::parse(&origin)?.join("/internal/v1/authorization/invited-members")?;
        Ok(Some(Self { client, url, issuer: issuer.clone(), key: key.clone(), key_id: key_id.clone() }))
    }

    pub async fn run(self, db: PgPool) {
        loop {
            match self.deliver_batch(&db).await {
                Ok(16) => continue,
                Ok(_) => tokio::time::sleep(Duration::from_secs(2)).await,
                Err(error) => {
                    eprintln!("Identity membership delivery pending: {error}");
                    tokio::time::sleep(Duration::from_secs(10)).await;
                }
            }
        }
    }

    async fn deliver_batch(&self, db: &PgPool) -> Result<usize> {
        let pending: Vec<Pending> = sqlx::query_as("SELECT invitation, organization_id, account, inviter
            FROM membership_outbox WHERE delivered_at IS NULL ORDER BY created_at, invitation LIMIT 16")
            .fetch_all(db).await?;
        for item in &pending {
            let outcome = self.send(item).await?;
            sqlx::query("SELECT record_membership_outcome($1,$2)").bind(item.invitation).bind(outcome)
                .execute(db).await?;
        }
        Ok(pending.len())
    }

    async fn send(&self, item: &Pending) -> Result<&'static str> {
        let now = chrono::Utc::now().timestamp();
        let claims = json!({"iss": self.issuer, "aud": "fp.authorization", "sub": item.inviter, "jti": Uuid::new_v4(),
            "iat": now, "nbf": now, "exp": now + 5, "scope": "authorization:check",
            "organization_id": item.organization_id, "action": ADD_MEMBER, "resource_owner": "fp.authorization",
            "resource_type": "platform.organization", "resource_id": item.organization_id, "capability_version": "1.0.0",
            "membership": {"accountId": item.account, "requestId": item.invitation, "revision": 1, "eligible": true}});
        let mut header = Header::new(Algorithm::EdDSA);
        header.kid = self.key_id.clone();
        let proof = encode(&header, &claims, &self.key)?;
        let body = json!({"organizationId": item.organization_id, "memberId": item.account, "requestId": item.invitation});
        let status = self.client.post(self.url.clone()).bearer_auth(proof).json(&body).send().await
            .map_err(|_| anyhow::anyhow!("Authorization request failed"))?.status();
        match status {
            StatusCode::OK => Ok("admitted"),
            // The inviter no longer holds the permission, or the organization cannot take the member.
            StatusCode::FORBIDDEN | StatusCode::CONFLICT => Ok("denied"),
            _ => bail!("Authorization returned HTTP {status}"),
        }
    }
}
