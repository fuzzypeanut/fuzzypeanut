//! A member's delegation for one application, turned into one for a route of another (PRD 0100).
//!
//! The Gateway asks after Authorization has verified which application calls. Identity trusts neither for the rules of
//! its own: the delegation must be one that it signed for a session a moment ago, the new route must belong to another
//! application and never to the platform, and the session is read again. The depth is signed, so a chain ends.
use super::*;
use jsonwebtoken::{DecodingKey, Validation, decode, decode_header};
use ring::signature::{Ed25519KeyPair, KeyPair};

const MAX_DEPTH: i64 = 3;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Request {
    delegation: String,
    action: String,
    resource_owner: String,
    resource_id: String,
    capability_version: String,
}

/// What Identity signs into a delegation. A field that an ordinary one has not is refused below.
#[derive(Deserialize)]
struct Given {
    sub: Uuid,
    iat: i64,
    nbf: i64,
    exp: i64,
    scope: String,
    organization_id: String,
    action: String,
    resource_owner: String,
    resource_type: String,
    session_ref: Option<Uuid>,
    #[serde(default)]
    service_depth: i64,
    membership: Option<Value>,
    command_digest: Option<String>,
    device_protocol: Option<String>,
    device_books: Option<Value>,
}

impl Given {
    fn usable(&self, now: i64) -> bool {
        self.iat <= now && self.nbf <= now && now < self.exp && self.exp - self.iat <= 5
            && self.scope == "authorization:check" && self.resource_type == "platform.route"
            && application(&self.resource_owner) && !self.action.starts_with("platform.")
            && self.membership.is_none() && self.command_digest.is_none()
            && self.device_protocol.is_none() && self.device_books.is_none() && (0..=MAX_DEPTH).contains(&self.service_depth)
    }
}

/// A plugin ID that is not the platform's own.
fn application(owner: &str) -> bool {
    identifier(owner) && owner.contains('.') && !owner.starts_with("platform.") && !owner.starts_with("fp.")
}

/// The public half of the key that signs delegations.
pub fn verifier(pem: &[u8]) -> Result<DecodingKey> {
    let body: String = std::str::from_utf8(pem)?.lines().map(str::trim).filter(|line| !line.starts_with("-----")).collect();
    let pair = Ed25519KeyPair::from_pkcs8_maybe_unchecked(&base64::engine::general_purpose::STANDARD.decode(body)?)
        .map_err(|_| anyhow::anyhow!("invalid delegation key"))?;
    let mut der = vec![0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00];
    der.extend_from_slice(pair.public_key().as_ref());
    let body = base64::engine::general_purpose::STANDARD.encode(der);
    Ok(DecodingKey::from_ed_pem(format!("-----BEGIN PUBLIC KEY-----\n{body}\n-----END PUBLIC KEY-----\n").as_bytes())?)
}

pub async fn delegate(State(app): State<Arc<App>>, headers: HeaderMap, bytes: axum::body::Bytes) -> Response {
    let Some(_permit) = app.capacity.wait().await else { return busy() };
    let claims = match app.trust.verify(&app.db, &headers, "identity:delegate-on-behalf").await {
        Ok(Some(claims)) => claims,
        Ok(None) => return unauthorized(),
        Err(_) => return unavailable(),
    };
    if claims.account_command_digest != Some(URL_SAFE_NO_PAD.encode(Sha256::digest(&bytes))) { return unauthorized(); }
    let Ok(body) = serde_json::from_slice::<Request>(&bytes) else { return invalid() };
    if !application(&body.resource_owner) || !bounded(&body.action, 128) || body.action.starts_with("platform.")
        || !bounded(&body.resource_id, 256) || !bounded(&body.capability_version, 128) {
        return invalid();
    }
    let (Some((issuer, key, key_id)), Some(own)) = (&app.delegation, &app.delegation_verifier) else { return unavailable() };
    let refused = || failure(StatusCode::FORBIDDEN, "DELEGATION_REFUSED");
    let mut validation = Validation::new(Algorithm::EdDSA);
    validation.set_issuer(&[issuer]);
    validation.set_audience(&["fp.authorization"]);
    validation.validate_nbf = true;
    validation.leeway = 0;
    if body.delegation.len() > 8192 || !decode_header(&body.delegation).is_ok_and(|header| header.kid == *key_id) { return refused(); }
    let Ok(given) = decode::<Given>(&body.delegation, own, &validation).map(|token| token.claims) else { return refused() };
    // As for the first delegation, the time counts from before the session is read.
    let checked_at = Utc::now().timestamp();
    let Some(session) = given.session_ref.filter(|_| given.usable(checked_at) && given.resource_owner != body.resource_owner) else {
        return refused();
    };
    if given.service_depth == MAX_DEPTH { return failure(StatusCode::FORBIDDEN, "LOOP_LIMIT"); }
    let digest = match sqlx::query_scalar::<_, Vec<u8>>("SELECT digest FROM platform_session WHERE session_ref=$1")
        .bind(session).fetch_optional(&app.db).await {
        Ok(digest) => digest.and_then(|digest| <[u8; 32]>::try_from(digest).ok()),
        Err(_) => return unavailable(),
    };
    let Some(digest) = digest else { return refused() };
    let expires = match current_session(&app.db, digest, Some(&given.organization_id)).await {
        Ok(Some((actor, expires, _))) if actor == given.sub => expires,
        Ok(_) => return refused(),
        Err(_) => return unavailable(),
    };
    let now = Utc::now().timestamp();
    let expiry = (checked_at + 4).min(claims.exp).min(expires.timestamp());
    if expiry <= now { return unauthorized(); }
    let depth = given.service_depth + 1;
    let mut header = Header::new(Algorithm::EdDSA);
    header.kid = key_id.clone();
    match encode(&header, &json!({
        "iss":issuer,"aud":"fp.authorization","sub":given.sub,"jti":Uuid::new_v4(),"iat":checked_at,"nbf":checked_at,
        "exp":expiry,"scope":"authorization:check","organization_id":given.organization_id,"action":body.action,
        "resource_owner":body.resource_owner,"resource_type":"platform.route","resource_id":body.resource_id,
        "capability_version":body.capability_version,"delegated_by":claims.iss,"session_ref":session,
        "on_behalf_of":given.resource_owner,"service_depth":depth
    }), key) {
        Ok(proof) => response(StatusCode::OK, json!({"proof":proof,"actorId":given.sub,"organizationId":given.organization_id,
            "onBehalfOf":given.resource_owner,"depth":depth})),
        Err(_) => unavailable(),
    }
}
