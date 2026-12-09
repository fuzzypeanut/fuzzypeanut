//! Self-service replacement of an exposed TOTP authenticator.
//!
//! Start runs through the shared fresh-verification flow and stores a pending seed bound to the
//! current platform session. Confirmation proves possession of the new seed, revokes the account's
//! other platform sessions, then atomically swaps the seed and replaces every recovery code.
use super::*;
use sha2::{Digest,Sha256};

const CEREMONY_MINUTES: i32 = 10;

#[derive(Deserialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
pub struct Confirm {
    ceremony_id: Uuid,
    code: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
pub struct Cancel {
    ceremony_id: Uuid,
}

fn purpose(ceremony: Uuid, subject: Uuid) -> Vec<u8> {
    format!("fp-auth-authenticator-replacement-v1:{ceremony}:{subject}").into_bytes()
}

fn session_digest(handle: &str) -> Vec<u8> {
    Sha256::digest(handle.as_bytes()).to_vec()
}

fn current_handle(headers: &HeaderMap) -> Option<&str> {
    let mut handles = session_handles(headers);
    match (handles.next(), handles.next()) {
        (Some(handle), None) if credentials::valid_recovery(handle) => Some(handle),
        _ => None,
    }
}

fn unavailable_ceremony() -> Response {
    failure(StatusCode::UNAUTHORIZED,"REPLACEMENT_UNAVAILABLE")
}

/// Called after fresh password plus TOTP or recovery-code verification of the session's account.
pub(crate) async fn start(app: &App, subject: Uuid, handle: &str) -> Response {
    let Ok(seed) = credentials::random::<20>() else { return unavailable() };
    let ceremony = Uuid::new_v4();
    let Ok(sealed) = credentials::seal(&app.key,&purpose(ceremony,subject),seed.to_vec()) else { return unavailable() };
    let started = async {
        let mut tx = app.db.begin().await?;
        // One pending ceremony per account. Starting again cancels the earlier attempt.
        let expires: DateTime<Utc> = sqlx::query_scalar("INSERT INTO authenticator_replacement
            (id,account_id,session_digest,encrypted_totp,expires_at)
            VALUES ($1,$2,$3,$4,clock_timestamp() + make_interval(mins => $5))
            ON CONFLICT (account_id) DO UPDATE SET id=excluded.id,session_digest=excluded.session_digest,
                encrypted_totp=excluded.encrypted_totp,expires_at=excluded.expires_at
            RETURNING expires_at")
            .bind(ceremony).bind(subject).bind(session_digest(handle)).bind(sealed).bind(CEREMONY_MINUTES)
            .fetch_one(&mut *tx).await?;
        credentials::record(&mut tx,"authenticator_replacement_started",Some(subject)).await?;
        tx.commit().await?;
        anyhow::Ok(expires)
    };
    match started.await {
        Ok(expires) => response(StatusCode::OK,json!({"ceremonyId":ceremony,
            "seed":data_encoding::BASE32_NOPAD.encode(&seed),"expiresAt":expires})),
        Err(_) => unavailable(),
    }
}

pub async fn confirm(State(app): State<Arc<App>>,ConnectInfo(peer): ConnectInfo<SocketAddr>,headers: HeaderMap,
    supplied: Result<Json<Confirm>,JsonRejection>) -> Response {
    if !app.origin_matches(&headers) { return failure(StatusCode::FORBIDDEN,"ACCESS_DENIED"); }
    let Ok(Json(body)) = supplied else { return failure(StatusCode::BAD_REQUEST,"INVALID_REQUEST") };
    if body.code.len() != 6 || !body.code.bytes().all(|b| b.is_ascii_digit()) {
        return failure(StatusCode::BAD_REQUEST,"INVALID_REQUEST");
    }
    let Some(handle) = current_handle(&headers) else { return failure(StatusCode::UNAUTHORIZED,"AUTHENTICATION_REQUIRED") };
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let digest = session_digest(handle);
    let pending: Result<Option<(Uuid,String,Vec<u8>)>,_> = sqlx::query_as(
        "SELECT r.account_id,a.login,r.encrypted_totp FROM authenticator_replacement r
         JOIN local_account a ON a.id=r.account_id
         WHERE r.id=$1 AND r.session_digest=$2 AND r.expires_at>clock_timestamp() AND a.enabled")
        .bind(body.ceremony_id).bind(&digest).fetch_optional(&app.db).await;
    let (subject,login,pending) = match pending {
        Ok(Some(found)) => found,
        Ok(None) => return unavailable_ceremony(),
        Err(_) => return unavailable(),
    };
    match reserve(&app.db,&login,&peer.ip().to_string()).await {
        Ok(true) => {}
        Ok(false) => {
            let mut res = failure(StatusCode::TOO_MANY_REQUESTS,"RATE_LIMITED");
            res.headers_mut().insert(header::RETRY_AFTER,header::HeaderValue::from_static("60"));
            return res;
        }
        Err(_) => return unavailable(),
    }
    if let Err(response) = verify_credential_session(&app,subject,handle).await { return response; }
    let Ok(seed) = credentials::open(&app.key,&purpose(body.ceremony_id,subject),&pending) else { return unavailable() };
    let now = Utc::now().timestamp();
    match credentials::totp_matches(seed.clone(),&body.code,now) {
        Ok(true) => {}
        Ok(false) => {
            if record(&app.db,"authenticator_replacement_denied",subject).await.is_err() { return unavailable(); }
            return failure(StatusCode::UNAUTHORIZED,"AUTHENTICATOR_VERIFICATION_FAILED");
        }
        Err(_) => return unavailable(),
    }
    // Contain first: a failure here leaves the ceremony and the old credential untouched for retry.
    if let Err(response) = revoke_other_sessions(&app,subject,handle).await { return response; }
    let Ok(codes) = credentials::new_recovery_codes() else { return unavailable() };
    let Ok(sealed) = credentials::seal(&app.key,subject.as_bytes(),seed) else { return unavailable() };
    match replace(&app.db,body.ceremony_id,subject,&digest,&pending,sealed,now.div_euclid(30),&codes).await {
        Ok(true) => {}
        Ok(false) => return failure(StatusCode::CONFLICT,"REPLACEMENT_UNAVAILABLE"),
        Err(_) => return unavailable(),
    }
    // A session established from factors verified before the swap committed is caught here.
    // The new codes are disclosed only once, so this sweep cannot fail the request.
    if revoke_other_sessions(&app,subject,handle).await.is_err() {
        let _ = record(&app.db,"session_revocation_incomplete",subject).await;
    }
    response(StatusCode::OK,json!({"codes":codes}))
}

pub async fn cancel(State(app): State<Arc<App>>,headers: HeaderMap,
    supplied: Result<Json<Cancel>,JsonRejection>) -> Response {
    if !app.origin_matches(&headers) { return failure(StatusCode::FORBIDDEN,"ACCESS_DENIED"); }
    let Ok(Json(body)) = supplied else { return failure(StatusCode::BAD_REQUEST,"INVALID_REQUEST") };
    let Some(handle) = current_handle(&headers) else { return failure(StatusCode::UNAUTHORIZED,"AUTHENTICATION_REQUIRED") };
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let cancelled = async {
        let mut tx = app.db.begin().await?;
        let account: Option<Uuid> = sqlx::query_scalar(
            "DELETE FROM authenticator_replacement WHERE id=$1 AND session_digest=$2 RETURNING account_id")
            .bind(body.ceremony_id).bind(session_digest(handle)).fetch_optional(&mut *tx).await?;
        if account.is_some() {
            credentials::record(&mut tx,"authenticator_replacement_cancelled",account).await?;
        }
        tx.commit().await?;
        anyhow::Ok(account.is_some())
    };
    match cancelled.await {
        Ok(true) => response(StatusCode::OK,json!({"status":"cancelled"})),
        Ok(false) => unavailable_ceremony(),
        Err(_) => unavailable(),
    }
}

async fn record(db: &PgPool, action: &str, subject: Uuid) -> Result<()> {
    let mut tx = db.begin().await?;
    credentials::record(&mut tx,action,Some(subject)).await?;
    tx.commit().await?;
    Ok(())
}

/// Consumes the ceremony and swaps the seed and recovery codes in one transaction.
/// Returns false when another request consumed, replaced or outlived the ceremony first.
#[allow(clippy::too_many_arguments)]
async fn replace(db: &PgPool, ceremony: Uuid, subject: Uuid, digest: &[u8], pending: &[u8], sealed: Vec<u8>,
    step: i64, codes: &[String]) -> Result<bool> {
    let mut tx = db.begin().await?;
    let consumed: Option<Vec<u8>> = sqlx::query_scalar("DELETE FROM authenticator_replacement
        WHERE id=$1 AND account_id=$2 AND session_digest=$3 AND expires_at>clock_timestamp()
        RETURNING encrypted_totp")
        .bind(ceremony).bind(subject).bind(digest).fetch_optional(&mut *tx).await?;
    if consumed.as_deref() != Some(pending) { return Ok(false); }
    // Advancing the replay step keeps the confirmation code from also completing a sign-in.
    let updated = sqlx::query("UPDATE local_account SET encrypted_totp=$2,last_step=greatest(last_step,$3)
        WHERE id=$1 AND enabled")
        .bind(subject).bind(sealed).bind(step).execute(&mut *tx).await?.rows_affected() == 1;
    if !updated { return Ok(false); }
    sqlx::query("DELETE FROM recovery_code WHERE account_id=$1").bind(subject).execute(&mut *tx).await?;
    credentials::insert_recovery_codes(&mut tx,subject,codes.iter().map(String::as_str)).await?;
    credentials::record(&mut tx,"authenticator_replaced",Some(subject)).await?;
    tx.commit().await?;
    Ok(true)
}

async fn revoke_other_sessions(app: &App, subject: Uuid, handle: &str) -> Result<(),Response> {
    let Ok(url) = app.identity.join("/internal/v1/identity/sessions/revoke-others") else { return Err(unavailable()) };
    let Ok(proof) = app.proof(&subject.to_string(),"identity:revoke") else { return Err(unavailable()) };
    let revoked = app.client.post(url).bearer_auth(proof).json(&json!({"handle":handle})).send().await;
    match revoked.map(|reply| reply.status()) {
        Ok(StatusCode::NO_CONTENT) => Ok(()),
        Ok(StatusCode::UNAUTHORIZED) => Err(failure(StatusCode::UNAUTHORIZED,"AUTHENTICATION_REQUIRED")),
        _ => Err(unavailable()),
    }
}
