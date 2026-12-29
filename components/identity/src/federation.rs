//! PRD 0041: an installation whose identity provider is an external OIDC IdP, with no fp_auth.
//!
//! Two paths are specific to it, both called only by an admitted OIDC adapter with a five-second proof:
//!
//! * Federated invitation acceptance binds the verified issuer and subject to the invited account and consumes the
//!   invitation (bootstrap, ordinary, organization and recovery invitations).
//! * Administrator step-up: appointing or removing an administrator requires a fresh IdP sign-in. The adapter requests
//!   it with `prompt=login` and `max_age`; Identity accepts the result only when the ID token's `auth_time` is at most
//!   [`STEP_UP_MAX_AGE`] seconds old. Requiring MFA is the IdP's job (owner decision 2026-12-17, open to revision).
use super::*;
use axum::body::Bytes;

/// Maximum age, in seconds, of the IdP authentication an administrator step-up accepts.
pub const STEP_UP_MAX_AGE: i64 = 300;
/// Tolerated clock difference between the IdP and this service when `auth_time` lies in the future.
const CLOCK_SKEW: i64 = 30;

fn hex_digest(value: &str) -> Option<Vec<u8>> {
    if value.len() != 64 || !value.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)) {
        return None;
    }
    (0..64).step_by(2).map(|index| u8::from_str_radix(&value[index..index + 2], 16).ok()).collect()
}

/// Whether an ID token authenticated at `auth_time` is fresh enough for a step-up at `now`.
pub fn fresh(auth_time: Option<i64>, now: i64) -> bool {
    auth_time.is_some_and(|time| time <= now + CLOCK_SKEW && now - time <= STEP_UP_MAX_AGE)
}

pub async fn accept_invitation(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable(); };
    let claims = match app.trust.verify(&app.db, &headers, "identity:accept-federated-invitation").await {
        Ok(Some(claims)) if claims.exp - claims.iat <= 5 => claims,
        Ok(_) => return unauthorized(),
        Err(_) => return unavailable(),
    };
    let (Some(provider), Some(issuer), Some(token), Some(expiry)) = (claims.provider_id.as_deref(),
        claims.upstream_issuer.as_deref(), claims.invitation_digest.as_deref().and_then(hex_digest),
        DateTime::from_timestamp(claims.exp, 0)) else { return invalid(); };
    if !identifier(provider) || !bounded(issuer, 512) || !bounded(&claims.sub, 255) { return invalid(); }
    let accepted = async {
        let mut tx = app.db.begin().await?;
        let fresh_proof = sqlx::query("INSERT INTO consumed_proof (workload,jti,expires_at)
            SELECT $1,$2,$3 WHERE clock_timestamp() < $3 ON CONFLICT DO NOTHING").bind(&claims.iss).bind(&claims.jti).bind(expiry).execute(&mut *tx).await?;
        if fresh_proof.rows_affected() == 0 { return Ok::<_, sqlx::Error>(None); }
        let account: Option<Uuid> = sqlx::query_scalar("SELECT accept_federated_invitation($1,$2,$3,$4,$5,$6)")
            .bind(&token).bind(provider).bind(issuer).bind(&claims.iss).bind(&claims.sub).bind(expiry)
            .fetch_one(&mut *tx).await?;
        tx.commit().await?;
        Ok(account)
    }.await;
    match accepted {
        Ok(Some(account)) => response(StatusCode::OK, json!({"actorId":account})),
        Ok(None) => failure(StatusCode::FORBIDDEN, "INVITATION_UNAVAILABLE"),
        Err(_) => unavailable(),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct StepUpChange {
    session_digest: String,
    account_id: Uuid,
    assigned: bool,
    revision: i64,
    request_id: Uuid,
}

/// Appoints or removes an account administrator after a fresh IdP sign-in of the acting administrator. The proof is
/// bound to the exact command; the session must be the administrator's, established through the same IdP identity.
pub async fn step_up_administrator(State(app): State<Arc<App>>, headers: HeaderMap, bytes: Bytes) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable(); };
    let digest = URL_SAFE_NO_PAD.encode(Sha256::digest(&bytes));
    let claims = match app.trust.verify(&app.db, &headers, "identity:step-up-account-administrators").await {
        Ok(Some(claims)) if claims.exp - claims.iat <= 5
            && claims.account_command_digest.as_deref() == Some(digest.as_str()) => claims,
        Ok(_) => return unauthorized(),
        Err(_) => return unavailable(),
    };
    if !fresh(claims.auth_time, Utc::now().timestamp()) {
        return failure(StatusCode::FORBIDDEN, "STEP_UP_REQUIRED");
    }
    let Ok(body) = serde_json::from_slice::<StepUpChange>(&bytes) else { return invalid(); };
    let Some(session) = hex_digest(&body.session_digest) else { return invalid(); };
    let (Some(provider), Some(issuer), Some(deadline)) = (claims.provider_id, claims.upstream_issuer,
        DateTime::from_timestamp(claims.exp, 0)) else { return unauthorized(); };
    if !(1..=9_007_199_254_740_991).contains(&body.revision) { return invalid(); }
    let result = sqlx::query_as::<_, (String, Option<i64>)>(
        "SELECT outcome,revision FROM manage_account_administrator($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)")
        .bind(&session).bind(body.account_id).bind(body.assigned).bind(body.request_id).bind(body.revision)
        .bind(claims.sub).bind(provider).bind(issuer).bind(claims.iss).bind(deadline).fetch_one(&app.db).await;
    match result {
        Ok((outcome, Some(revision))) if outcome == "saved" =>
            response(StatusCode::OK, json!({"administratorRevision":revision,"protected":body.assigned})),
        Ok((outcome, _)) if outcome == "conflict" => failure(StatusCode::CONFLICT, "ADMINISTRATOR_CONFLICT"),
        Ok(_) => failure(StatusCode::FORBIDDEN, "ACCESS_DENIED"),
        Err(_) => unavailable(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn step_up_requires_a_recent_authentication_time() {
        let now = 1_800_000_000;
        assert!(fresh(Some(now), now));
        assert!(fresh(Some(now - STEP_UP_MAX_AGE), now));
        assert!(!fresh(Some(now - STEP_UP_MAX_AGE - 1), now), "older than the maximum age");
        assert!(!fresh(None, now), "a missing auth_time is refused");
        assert!(fresh(Some(now + CLOCK_SKEW), now));
        assert!(!fresh(Some(now + CLOCK_SKEW + 1), now), "far in the future");
    }

    #[test]
    fn digests_are_lowercase_sha256_hex() {
        assert_eq!(hex_digest(&"ab".repeat(32)).unwrap(), vec![0xab; 32]);
        for invalid in ["AB".repeat(32), "ab".repeat(31), "zz".repeat(32), String::new()] {
            assert!(hex_digest(&invalid).is_none(), "{invalid}");
        }
    }
}
