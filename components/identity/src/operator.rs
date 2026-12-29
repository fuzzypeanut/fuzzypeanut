//! Operator commands require the isolated database owner execution boundary.
use anyhow::{Result, bail, ensure};
use sqlx::PgPool;
use uuid::Uuid;

use crate::{bounded, identifier};

pub async fn run(db: &PgPool, arguments: &[&str]) -> Result<()> {
    let [actor, command, args @ ..] = arguments else {
        bail!("operator requires actor and command");
    };
    ensure!(identifier(actor), "invalid operator identifier");
    let mut tx = db.begin().await?;
    let mut user_id = None;
    let mut provider_id = None;
    let mut organization_id = None;
    // Keep a reviewed server change and organization provider edits in one ordering.
    if matches!(*command, "restrict-organization" | "approve-provider" | "disallow-provider") {
        sqlx::query("SELECT singleton FROM server_auth_policy WHERE singleton FOR SHARE").fetch_one(&mut *tx).await?;
    }
    match (*command, args) {
        ("bootstrap-enrollment", [target, provider, credential_file]) => {
            ensure!(identifier(provider), "invalid enrollment provider");
            let target = Uuid::parse_str(target)?;
            let token = std::fs::read_to_string(credential_file)?;
            let digest = crate::session_digest(token.trim())
                .ok_or_else(|| anyhow::anyhow!("invalid enrollment invitation"))?;
            let issued: bool = sqlx::query_scalar("SELECT issue_bootstrap_invitation($1,$2,$3,$4)")
                .bind(actor).bind(target).bind(provider).bind(digest.as_slice()).fetch_one(&mut *tx).await?;
            ensure!(issued,"first administrator invitation unavailable");
            tx.commit().await?;
            return Ok(());
        }
        ("recover-account", [target, provider, credential_file]) => {
            // Contains the account and issues a single-use recovery invitation; prints the retired credential subjects.
            ensure!(identifier(provider), "invalid enrollment provider");
            let target = Uuid::parse_str(target)?;
            let token = std::fs::read_to_string(credential_file)?;
            let digest = crate::session_digest(token.trim())
                .ok_or_else(|| anyhow::anyhow!("invalid recovery invitation"))?;
            let retired: Vec<String> = sqlx::query_scalar("SELECT issue_recovery_invitation($1,$2,$3,$4)")
                .bind(actor).bind(target).bind(provider).bind(digest.as_slice()).fetch_all(&mut *tx).await?;
            tx.commit().await?;
            for subject in retired { println!("{subject}"); }
            return Ok(());
        }
        ("create-user", [name]) => {
            ensure!(bounded(name, 160), "invalid display name");
            let id = Uuid::new_v4();
            sqlx::query("SELECT create_canonical_account($1,$2)")
                .bind(id).bind(name).execute(&mut *tx).await?;
            user_id = Some(id);
        }
        ("publish-verified-directory-contact", [id, file]) => {
            let id = Uuid::parse_str(id)?;
            let contact = read_directory_contact(file)?;
            let result = sqlx::query("UPDATE canonical_user SET directory_email=$2,directory_username=$3 WHERE id=$1")
                .bind(id).bind(contact.email).bind(contact.username).execute(&mut *tx).await?;
            ensure!(result.rows_affected() == 1, "account unavailable");
            user_id = Some(id);
        }
        ("add-provider", [id, issuer, workload]) => {
            ensure!(identifier(id) && identifier(workload) && bounded(issuer, 512), "invalid provider configuration");
            sqlx::query("INSERT INTO provider (id,issuer,asserting_workload) VALUES ($1,$2,$3)")
                .bind(id).bind(issuer).bind(workload).execute(&mut *tx).await?;
            provider_id = Some(id);
        }
        ("enable-provider" | "disable-provider", [id]) => {
            let enable = *command == "enable-provider";
            let revision: Option<i64> = sqlx::query_scalar("SELECT set_provider_enabled($1,$2)")
                .bind(id).bind(enable).fetch_one(&mut *tx).await?;
            ensure!(revision.is_some(), "provider unavailable");
            provider_id = Some(id);
        }
        ("disable-user" | "enable-user", [id]) => {
            let id = Uuid::parse_str(id)?;
            let changed: bool = sqlx::query_scalar("SELECT apply_account_status($1,$2)")
                .bind(id).bind(*command == "enable-user").fetch_one(&mut *tx).await?;
            ensure!(changed, "user or recovery binding unavailable");
            user_id = Some(id);
        }
        ("admit-account-administrator" | "withdraw-account-administrator", [id]) => {
            let id = Uuid::parse_str(id)?;
            let current: bool = sqlx::query_scalar("SELECT enabled FROM canonical_user WHERE id=$1 FOR UPDATE")
                .bind(id).fetch_one(&mut *tx).await?;
            if *command == "admit-account-administrator" {
                ensure!(current, "account unavailable");
            }
            sqlx::query("SELECT set_account_administrator($1,$2,true)")
                .bind(id).bind(*command == "admit-account-administrator").execute(&mut *tx).await?;
            user_id = Some(id);
        }
        ("migrate-binding", [old_provider, old_subject, new_provider, new_subject, id]) => {
            ensure!(identifier(old_provider) && identifier(new_provider)
                && bounded(old_subject, 255) && bounded(new_subject, 255), "invalid binding");
            let id = Uuid::parse_str(id)?;
            let active: Option<Uuid> = sqlx::query_scalar(
                "SELECT id FROM canonical_user WHERE id=$1 AND enabled FOR UPDATE")
                .bind(id).fetch_optional(&mut *tx).await?;
            ensure!(active.is_some(), "user unavailable");
            let removed: bool = sqlx::query_scalar("SELECT retire_identity_binding($1,$2,$3)")
                .bind(id).bind(old_provider).bind(old_subject).fetch_one(&mut *tx).await?;
            ensure!(removed, "old binding unavailable");
            let inserted = sqlx::query("INSERT INTO identity_binding (issuer,subject,provider_id,user_id)
                SELECT issuer,$2,id,$3 FROM provider WHERE id=$1 AND enabled")
                .bind(new_provider).bind(new_subject).bind(id).execute(&mut *tx).await?;
            ensure!(inserted.rows_affected() == 1, "replacement provider unavailable");
            sqlx::query("INSERT INTO identity_operator_journal (id,action,actor,user_id,provider_id)
                VALUES ($1,'retire-migrated-binding',$2,$3,$4)")
                .bind(Uuid::new_v4()).bind(actor).bind(id).bind(old_provider)
                .execute(&mut *tx).await?;
            user_id = Some(id);
            provider_id = Some(new_provider);
        }
        ("link" | "unlink", [provider, subject, id]) => {
            ensure!(identifier(provider) && bounded(subject, 255), "invalid binding");
            let id = Uuid::parse_str(id)?;
            sqlx::query("SELECT id FROM canonical_user WHERE id=$1 FOR UPDATE")
                .bind(id).fetch_one(&mut *tx).await?;
            if *command == "link" {
                let created: bool = sqlx::query_scalar("SELECT create_identity_binding($1,$2,$3)")
                    .bind(id).bind(provider).bind(subject).fetch_one(&mut *tx).await?;
                ensure!(created, "binding or provider unavailable");
            } else {
                let removed: bool = sqlx::query_scalar("SELECT retire_identity_binding($1,$2,$3)")
                    .bind(id).bind(provider).bind(subject).fetch_one(&mut *tx).await?;
                ensure!(removed, "binding or provider unavailable");
            }
            user_id = Some(id);
            provider_id = Some(provider);
        }
        ("restrict-organization", [org]) => {
            ensure!(identifier(org), "invalid organization");
            sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,1))").bind(org).execute(&mut *tx).await?;
            sqlx::query("INSERT INTO organization_auth_policy (organization_id) VALUES ($1)
                ON CONFLICT (organization_id) DO UPDATE SET restricted=true,revision=organization_auth_policy.revision+1
                WHERE NOT organization_auth_policy.restricted")
                .bind(org).execute(&mut *tx).await?;
            organization_id = Some(org);
        }
        ("approve-provider" | "disallow-provider", [org, provider]) => {
            ensure!(identifier(org) && identifier(provider), "invalid provider policy");
            sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,1))").bind(org).execute(&mut *tx).await?;
            let result = if *command == "approve-provider" {
                sqlx::query("INSERT INTO organization_provider (organization_id,provider_id) VALUES ($1,$2)
                    ON CONFLICT DO NOTHING").bind(org).bind(provider).execute(&mut *tx).await?
            } else {
                sqlx::query("DELETE FROM organization_provider WHERE organization_id=$1 AND provider_id=$2")
                    .bind(org).bind(provider).execute(&mut *tx).await?
            };
            ensure!(result.rows_affected() == 1, "provider policy already matches request");
            sqlx::query("UPDATE organization_auth_policy SET revision=revision+1 WHERE organization_id=$1")
                .bind(org).execute(&mut *tx).await?;
            organization_id = Some(org);
            provider_id = Some(provider);
        }
        ("prune-expired", []) => {
            sqlx::query("DELETE FROM consumed_proof WHERE expires_at < now() - interval '1 minute'").execute(&mut *tx).await?;
            sqlx::query("DELETE FROM platform_session WHERE expires_at < now()").execute(&mut *tx).await?;
        }
        _ => bail!("invalid operator command"),
    }
    sqlx::query("INSERT INTO identity_operator_journal (id,action,actor,user_id,provider_id,organization_id)
        VALUES ($1,$2,$3,$4,$5,$6)")
        .bind(Uuid::new_v4()).bind(command).bind(actor).bind(user_id).bind(provider_id).bind(organization_id)
        .execute(&mut *tx).await?;
    tx.commit().await?;
    if *command == "create-user" {
        println!("{}", user_id.expect("create-user assigns its identifier"));
    }
    Ok(())
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct DirectoryContact {
    email: Option<String>,
    username: Option<String>,
}

fn read_directory_contact(path: &str) -> Result<DirectoryContact> {
    use std::io::Read;
    let mut bytes = Vec::new();
    std::fs::File::open(path)?.take(2049).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 2048, "directory contact file too large");
    let contact: DirectoryContact = serde_json::from_slice(&bytes)
        .map_err(|_| anyhow::anyhow!("invalid directory contact file"))?;
    ensure!(contact.email.as_deref().is_none_or(|email| {
        bounded(email, 254) && !email.chars().any(char::is_whitespace)
            && email.split_once('@').is_some_and(|(local, domain)|
                !local.is_empty() && !domain.is_empty() && !domain.contains('@'))
    }), "invalid public email");
    ensure!(contact.username.as_deref().is_none_or(|username|
        bounded(username, 128) && username.trim() == username), "invalid public username");
    Ok(contact)
}
