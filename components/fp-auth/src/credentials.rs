use anyhow::{Result, bail, ensure};
use argon2::{Argon2, PasswordHash, PasswordHasher, PasswordVerifier, password_hash::SaltString};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::Utc;
use ring::{
    aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey},
    rand::{SecureRandom, SystemRandom},
};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Postgres, Transaction};
use std::{collections::HashSet, fs};
use totp_rs::{Algorithm, TOTP};
use uuid::Uuid;

pub fn random<const N: usize>() -> Result<[u8; N]> {
    let mut bytes = [0; N];
    SystemRandom::new().fill(&mut bytes).map_err(|_| anyhow::anyhow!("randomness unavailable"))?;
    Ok(bytes)
}

pub fn key(path: &str) -> Result<LessSafeKey> {
    let bytes = URL_SAFE_NO_PAD.decode(fs::read_to_string(path)?.trim())?;
    Ok(LessSafeKey::new(UnboundKey::new(&AES_256_GCM, &bytes)
        .map_err(|_| anyhow::anyhow!("invalid envelope key"))?))
}

pub fn valid_login(login: &str) -> bool {
    let first = login.bytes().next();
    login.len() <= 128 && first.is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && login.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._-".contains(&b))
}

pub fn valid_recovery(code: &str) -> bool {
    code.len() == 43 && URL_SAFE_NO_PAD.decode(code).is_ok_and(|bytes| bytes.len() == 32)
}

pub fn password_hash(password: String) -> Result<String> {
    let salt = SaltString::encode_b64(&random::<16>()?).map_err(|_| anyhow::anyhow!("salt error"))?;
    Argon2::default().hash_password(password.as_bytes(), &salt).map(|hash| hash.to_string())
        .map_err(|_| anyhow::anyhow!("password hashing failed"))
}

/// Seals a TOTP seed as nonce || ciphertext || tag with purpose-bound associated data.
pub(crate) fn seal(key: &LessSafeKey, aad: &[u8], mut seed: Vec<u8>) -> Result<Vec<u8>> {
    let nonce = random::<12>()?;
    key.seal_in_place_append_tag(Nonce::assume_unique_for_key(nonce), Aad::from(aad), &mut seed)
        .map_err(|_| anyhow::anyhow!("credential encryption failed"))?;
    Ok([nonce.as_slice(), &seed].concat())
}

pub(crate) fn open(key: &LessSafeKey, aad: &[u8], envelope: &[u8]) -> Result<Vec<u8>> {
    ensure!(envelope.len() >= 12, "invalid credential envelope");
    let (nonce, data) = envelope.split_at(12);
    let mut data = data.to_vec();
    let seed = key.open_in_place(Nonce::try_assume_unique_for_key(nonce)
        .map_err(|_| anyhow::anyhow!("invalid credential nonce"))?, Aad::from(aad), &mut data)
        .map_err(|_| anyhow::anyhow!("credential decryption failed"))?;
    Ok(seed.to_vec())
}

/// Checks a six-digit SHA-1 TOTP code for the current 30-second step only.
pub(crate) fn totp_matches(seed: Vec<u8>, code: &str, now: i64) -> Result<bool> {
    let generator = TOTP::new(Algorithm::SHA1, 6, 0, 30, seed)
        .map_err(|_| anyhow::anyhow!("invalid credential parameters"))?;
    Ok(generator.check(code, now as u64))
}

pub(crate) fn new_recovery_codes() -> Result<Vec<String>> {
    (0..8).map(|_| Ok(URL_SAFE_NO_PAD.encode(random::<32>()?))).collect()
}

pub(crate) async fn record(tx: &mut Transaction<'_, Postgres>, action: &str, account: Option<Uuid>) -> Result<()> {
    sqlx::query("INSERT INTO credential_event (id,account_id,action) VALUES ($1,$2,$3)")
        .bind(Uuid::new_v4()).bind(account).bind(action).execute(&mut **tx).await?;
    Ok(())
}

pub async fn reserve(db: &PgPool, login: &str, peer: &str) -> Result<bool> {
    let mut tx = db.begin().await?;
    let budget_window = Utc::now().timestamp().div_euclid(60);
    let mut allowed = true;
    for (principal, limit) in [("global".to_owned(), 300), (format!("peer:{peer}"), 60), (format!("login:{login}"), 8)] {
        let digest = Sha256::digest(principal.as_bytes());
        let attempts: i32 = sqlx::query_scalar("INSERT INTO auth_budget (principal,budget_window,attempts)
            VALUES ($1,$2,1) ON CONFLICT (principal,budget_window)
            DO UPDATE SET attempts=least(auth_budget.attempts,300)+1 RETURNING attempts")
            .bind(digest.as_slice()).bind(budget_window).fetch_one(&mut *tx).await?;
        if attempts > limit {
            allowed = false;
            break;
        }
    }
    tx.commit().await?;
    Ok(allowed)
}

pub struct Factors {
    pub login: String,
    pub password: String,
    pub code: String,
    pub recovery: bool,
}

pub async fn verify_factors(db: &PgPool, key: &LessSafeKey, dummy: &str, factors: Factors) -> Result<Option<(Uuid,String,i64)>> {
    let account: Option<(Uuid, String, i64)> = sqlx::query_as(
        "SELECT id,password_hash,passkey_generation FROM local_account WHERE login=$1 AND enabled")
        .bind(&factors.login).fetch_optional(db).await?;
    let expected = account.as_ref().map_or(dummy, |(_, hash, _)| hash).to_owned();
    let password = factors.password;
    let verified = tokio::task::spawn_blocking(move || {
        PasswordHash::new(&expected).is_ok_and(|hash| Argon2::default().verify_password(password.as_bytes(), &hash).is_ok())
    }).await?;
    let mut tx = db.begin().await?;
    let (Some((subject, password_hash, generation)), true) = (account, verified) else {
        record(&mut tx, "denied", None).await?;
        tx.commit().await?;
        return Ok(None);
    };
    let accepted = if factors.recovery {
        let digest = Sha256::digest(factors.code.as_bytes());
        sqlx::query("DELETE FROM recovery_code r USING local_account a
            WHERE r.account_id=$1 AND r.digest=$2 AND a.id=r.account_id AND a.enabled AND a.password_hash=$3")
            .bind(subject).bind(digest.as_slice()).bind(&password_hash).execute(&mut *tx).await?.rows_affected() == 1
    } else {
        let (encrypted,): (Vec<u8>,) = sqlx::query_as("SELECT encrypted_totp FROM local_account WHERE id=$1")
            .bind(subject).fetch_one(&mut *tx).await?;
        let seed = open(key, subject.as_bytes(), &encrypted)?;
        let now = Utc::now().timestamp();
        // The envelope comparison rejects a code checked against a seed that was
        // replaced while this verification waited for the account row.
        totp_matches(seed, &factors.code, now)? && sqlx::query("UPDATE local_account SET last_step=$2
            WHERE id=$1 AND enabled AND password_hash=$3 AND last_step<$2 AND encrypted_totp=$4")
            .bind(subject).bind(now.div_euclid(30)).bind(&password_hash).bind(&encrypted)
            .execute(&mut *tx).await?.rows_affected() == 1
    };
    let action = match (accepted, factors.recovery) {
        (true, true) => "recovery_verified",
        (true, false) => "factors_verified",
        _ => "denied",
    };
    record(&mut tx, action, accepted.then_some(subject)).await?;
    tx.commit().await?;
    Ok(accepted.then_some((subject,password_hash,generation)))
}

pub async fn remove_passkeys(db: &PgPool, subject: Uuid, password_hash: &str, generation: i64, key: Option<Uuid>) -> Result<bool> {
    let mut tx = db.begin().await?;
    let updated = sqlx::query("UPDATE local_account SET passkey_generation=passkey_generation+1
        WHERE id=$1 AND enabled AND password_hash=$2 AND passkey_generation=$3
        AND ($4::uuid IS NULL OR EXISTS (SELECT FROM passkey_credential WHERE account_id=$1 AND management_id=$4))")
        .bind(subject).bind(password_hash).bind(generation).bind(key).execute(&mut *tx).await?.rows_affected()==1;
    if updated {
        sqlx::query("DELETE FROM passkey_credential WHERE account_id=$1 AND ($2::uuid IS NULL OR management_id=$2)")
            .bind(subject).bind(key).execute(&mut *tx).await?;
        sqlx::query("DELETE FROM passkey_challenge WHERE account_id=$1 AND purpose='enroll'")
            .bind(subject).execute(&mut *tx).await?;
        record(&mut tx,if key.is_some() {"passkey_removed"} else {"passkeys_removed"},Some(subject)).await?;
    }
    tx.commit().await?;
    Ok(updated)
}

pub async fn change_password(db: &PgPool, subject: Uuid, previous: &str, replacement: String) -> Result<bool> {
    let hash = tokio::task::spawn_blocking(move || password_hash(replacement)).await??;
    let mut tx = db.begin().await?;
    let updated = sqlx::query("UPDATE local_account SET password_hash=$3 WHERE id=$1 AND password_hash=$2 AND enabled")
        .bind(subject).bind(previous).bind(hash).execute(&mut *tx).await?.rows_affected() == 1;
    if updated {
        record(&mut tx,"password_changed",Some(subject)).await?;
    }
    tx.commit().await?;
    Ok(updated)
}

pub async fn rotate_recovery_codes(db: &PgPool, subject: Uuid) -> Result<Vec<String>> {
    let codes = new_recovery_codes()?;
    let mut tx = db.begin().await?;
    let enabled: Option<Uuid> = sqlx::query_scalar("SELECT id FROM local_account WHERE id=$1 AND enabled FOR UPDATE")
        .bind(subject).fetch_optional(&mut *tx).await?;
    ensure!(enabled.is_some(), "credential account unavailable");
    sqlx::query("DELETE FROM recovery_code WHERE account_id=$1").bind(subject).execute(&mut *tx).await?;
    insert_recovery_codes(&mut tx, subject, codes.iter().map(String::as_str)).await?;
    record(&mut tx, "recovery_codes_rotated", Some(subject)).await?;
    tx.commit().await?;
    Ok(codes)
}

pub(crate) async fn insert_recovery_codes<'a>(tx: &mut Transaction<'_, Postgres>, subject: Uuid,
    codes: impl IntoIterator<Item = &'a str>) -> Result<()> {
    for code in codes {
        sqlx::query("INSERT INTO recovery_code (account_id,digest) VALUES ($1,$2)")
            .bind(subject).bind(Sha256::digest(code.as_bytes()).as_slice()).execute(&mut **tx).await?;
    }
    Ok(())
}

pub(crate) async fn insert_account(tx: &mut Transaction<'_, Postgres>, key: &LessSafeKey,
    subject: Uuid, login: &str, hash: &str, seed: Vec<u8>) -> Result<bool> {
    let row = sqlx::query("INSERT INTO local_account (id,login,password_hash,encrypted_totp) VALUES ($1,$2,$3,$4)
        ON CONFLICT DO NOTHING")
        .bind(subject).bind(login).bind(hash).bind(seal(key, subject.as_bytes(), seed)?)
        .execute(&mut **tx).await?;
    Ok(row.rows_affected() == 1)
}

/// Recovery and reset containment: each credential can never authenticate again, every recovery code, passkey and
/// pending ceremony is deleted, and its sign-in name is freed. Subjects this provider never held, or already retired,
/// are skipped so a retry is safe. `administrator` names the canonical account administrator who reset the account;
/// without one the installation operator retired it.
pub async fn retire_subjects(db: &PgPool, subjects: &[Uuid], administrator: Option<Uuid>) -> Result<()> {
    let mut tx = db.begin().await?;
    for &subject in subjects {
        let enabled: Option<bool> = sqlx::query_scalar("SELECT enabled FROM local_account WHERE id=$1 FOR UPDATE")
            .bind(subject).fetch_optional(&mut *tx).await?;
        let Some(enabled) = enabled else { continue };
        for table in ["recovery_code", "passkey_credential", "passkey_challenge", "authenticator_replacement"] {
            sqlx::query(&format!("DELETE FROM {table} WHERE account_id=$1")).bind(subject).execute(&mut *tx).await?;
        }
        if enabled {
            sqlx::query("UPDATE local_account SET enabled=false,login='retired.'||id::text,password_hash='',
                encrypted_totp=''::bytea WHERE id=$1").bind(subject).execute(&mut *tx).await?;
            let action = if administrator.is_some() { "admin_retire" } else { "operator_retire" };
            sqlx::query("INSERT INTO credential_event (id,account_id,action,actor) VALUES ($1,$2,$3,$4)")
                .bind(Uuid::new_v4()).bind(subject).bind(action).bind(administrator.map(|id| id.to_string()))
                .execute(&mut *tx).await?;
        }
    }
    tx.commit().await?;
    Ok(())
}

pub async fn operator(db: &PgPool, key: &LessSafeKey, args: &[&str]) -> Result<()> {
    match args {
        ["prune-budgets"] => {
            sqlx::query("DELETE FROM auth_budget WHERE budget_window<$1")
                .bind(Utc::now().timestamp().div_euclid(60)-1).execute(db).await?;
            sqlx::query("DELETE FROM passkey_challenge WHERE expires_at<clock_timestamp()").execute(db).await?;
            sqlx::query("DELETE FROM authenticator_replacement WHERE expires_at<clock_timestamp()").execute(db).await?;
        }
        [command @ ("bootstrap" | "add-account"), login, password, seed, recovery] => {
            ensure!(valid_login(login), "invalid login");
            let password = fs::read_to_string(password)?;
            let password = password.strip_suffix('\n').unwrap_or(&password);
            ensure!((15..=512).contains(&password.len()), "invalid password length");
            let seed = fs::read_to_string(seed)?;
            let seed = data_encoding::BASE32_NOPAD.decode(seed.trim().as_bytes())
                .map_err(|_| anyhow::anyhow!("invalid TOTP seed"))?;
            ensure!(seed.len() == 20, "invalid TOTP seed length");
            let recovery = fs::read_to_string(recovery)?;
            let codes: HashSet<_> = recovery.lines().collect();
            ensure!((2..=12).contains(&codes.len()) && codes.len() == recovery.lines().count()
                && codes.iter().all(|code| valid_recovery(code)), "invalid recovery input");
            let subject = Uuid::new_v4();
            let hash = password_hash(password.to_owned())?;
            let mut tx = db.begin().await?;
            sqlx::query("LOCK TABLE local_account IN EXCLUSIVE MODE").execute(&mut *tx).await?;
            let has_accounts: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM local_account)")
                .fetch_one(&mut *tx).await?;
            ensure!(has_accounts == (*command == "add-account"), "invalid bootstrap state");
            ensure!(insert_account(&mut tx,key,subject,login,&hash,seed).await?, "credential account already exists");
            insert_recovery_codes(&mut tx, subject, codes).await?;
            record(&mut tx, command, Some(subject)).await?;
            tx.commit().await?;
            println!("{subject}");
        }
        ["retire-account", subjects @ ..] if !subjects.is_empty() => {
            let subjects = subjects.iter().map(|subject| Uuid::parse_str(subject)).collect::<Result<Vec<_>,_>>()?;
            retire_subjects(db, &subjects, None).await?;
        }
        _ => bail!("invalid credential operator command"),
    }
    Ok(())
}
