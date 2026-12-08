use super::*;
use ring::aead::{Aad,Nonce};
use totp_rs::{Algorithm,TOTP};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Setup {
    token: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
pub struct Finish {
    token: String,
    login: String,
    password: String,
    code: String,
    setup_token: String,
}

#[derive(serde::Serialize,Deserialize)]
#[serde(rename_all="camelCase")]
struct Material {
    seed: String,
    recovery_codes: Vec<String>,
    expires: i64,
}

#[derive(Deserialize)]
struct EnrollmentSubject {
    subject: Uuid,
}

async fn authorize(app: &App, headers: &HeaderMap, peer: SocketAddr, token: &str) -> Result<(),Response> {
    if !app.origin_matches(headers) { return Err(failure(StatusCode::FORBIDDEN,"ACCESS_DENIED")); }
    if !credentials::valid_recovery(token) { return Err(failure(StatusCode::BAD_REQUEST,"INVALID_REQUEST")); }
    match reserve(&app.db, "local-enrollment", &peer.ip().to_string()).await {
        Ok(true) => Ok(()),
        Ok(false) => Err(failure(StatusCode::TOO_MANY_REQUESTS,"RATE_LIMITED")),
        Err(_) => Err(unavailable()),
    }
}

async fn invitation(app: &App, token: &str, subject: Option<Uuid>) -> Result<Uuid,Response> {
    let purpose = subject.map_or_else(|| app.workload.clone(),|id| id.to_string());
    let proof = app.proof(&purpose,"identity:enroll-local").map_err(|_| unavailable())?;
    let url = app.identity.join("/internal/v1/identity/accounts/enrollment").map_err(|_| unavailable())?;
    let answer = app.client.post(url).bearer_auth(proof).json(&json!({"token":token,"subject":subject}))
        .send().await.map_err(|_| unavailable())?;
    match answer.status() {
        StatusCode::OK => answer.json::<EnrollmentSubject>().await.map(|result| result.subject).map_err(|_| unavailable()),
        StatusCode::UNAUTHORIZED => Err(failure(StatusCode::UNAUTHORIZED,"INVITATION_UNAVAILABLE")),
        _ => Err(unavailable()),
    }
}

pub async fn setup(State(app): State<Arc<App>>,ConnectInfo(peer): ConnectInfo<SocketAddr>,headers: HeaderMap,
    supplied: Result<Json<Setup>,JsonRejection>) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let Ok(Json(body)) = supplied else { return failure(StatusCode::BAD_REQUEST,"INVALID_REQUEST") };
    if let Err(response) = authorize(&app,&headers,peer,&body.token).await { return response; }
    let subject = match invitation(&app,&body.token,None).await {
        Ok(subject) => subject,
        Err(response) => return response,
    };
    match sqlx::query_scalar::<_,bool>("SELECT EXISTS(SELECT 1 FROM local_account WHERE id=$1)")
        .bind(subject).fetch_one(&app.db).await
    {
        Ok(false) => (),
        Ok(true) => return failure(StatusCode::CONFLICT,"ENROLLMENT_CONFLICT"),
        Err(_) => return unavailable(),
    }
    let Ok(seed) = credentials::random::<20>() else { return unavailable() };
    let mut codes = Vec::with_capacity(8);
    for _ in 0..8 {
        let Ok(code) = credentials::random::<32>() else { return unavailable() };
        codes.push(URL_SAFE_NO_PAD.encode(code));
    }
    let material = Material { seed:data_encoding::BASE32_NOPAD.encode(&seed),recovery_codes:codes,
        expires:Utc::now().timestamp()+600 };
    let Ok(mut sealed) = serde_json::to_vec(&material) else { return unavailable() };
    let Ok(nonce) = credentials::random::<12>() else { return unavailable() };
    let purpose = format!("fp-auth-enrollment-v1:{}",body.token);
    if app.key.seal_in_place_append_tag(Nonce::assume_unique_for_key(nonce),Aad::from(purpose.as_bytes()),&mut sealed).is_err() {
        return unavailable();
    }
    response(StatusCode::OK,json!({"seed":material.seed,"recoveryCodes":material.recovery_codes,
        "setupToken":URL_SAFE_NO_PAD.encode([nonce.as_slice(),&sealed].concat())}))
}

pub async fn finish(State(app): State<Arc<App>>,ConnectInfo(peer): ConnectInfo<SocketAddr>,headers: HeaderMap,
    supplied: Result<Json<Finish>,JsonRejection>) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let Ok(Json(body)) = supplied else { return failure(StatusCode::BAD_REQUEST,"INVALID_REQUEST") };
    if let Err(response) = authorize(&app,&headers,peer,&body.token).await { return response; }
    let invalid = || failure(StatusCode::BAD_REQUEST,"INVALID_REQUEST");
    if !credentials::valid_login(&body.login) || !(15..=512).contains(&body.password.len())
        || body.code.len()!=6 || !body.code.bytes().all(|byte| byte.is_ascii_digit())
    { return invalid(); }
    let Ok(mut sealed) = URL_SAFE_NO_PAD.decode(&body.setup_token) else { return invalid() };
    if sealed.len()<12 { return invalid(); }
    let (nonce,data) = sealed.split_at_mut(12);
    let Ok(nonce) = Nonce::try_assume_unique_for_key(nonce) else { return invalid() };
    let purpose = format!("fp-auth-enrollment-v1:{}",body.token);
    let Ok(decoded) = app.key.open_in_place(nonce,Aad::from(purpose.as_bytes()),data) else { return invalid() };
    let Ok(material) = serde_json::from_slice::<Material>(decoded) else { return invalid() };
    if material.expires<=Utc::now().timestamp() { return failure(StatusCode::UNAUTHORIZED,"SETUP_EXPIRED"); }
    let Ok(seed) = data_encoding::BASE32_NOPAD.decode(material.seed.as_bytes()) else { return invalid() };
    let Ok(totp) = TOTP::new(Algorithm::SHA1,6,0,30,seed.clone()) else { return invalid() };
    if !totp.check(&body.code,Utc::now().timestamp() as u64) {
        return failure(StatusCode::UNAUTHORIZED,"AUTHENTICATOR_VERIFICATION_FAILED");
    }
    let subject = match invitation(&app,&body.token,None).await {
        Ok(subject) => subject,
        Err(response) => return response,
    };
    let Ok(Ok(hash)) = tokio::task::spawn_blocking(move || credentials::password_hash(body.password)).await
        else { return unavailable() };
    let Ok(mut tx) = app.db.begin().await else { return unavailable() };
    match credentials::insert_account(&mut tx,&app.key,subject,&body.login,&hash,seed).await {
        Ok(true) => (),
        Ok(false) => return failure(StatusCode::CONFLICT,"ENROLLMENT_CONFLICT"),
        Err(_) => return unavailable(),
    }
    if credentials::insert_recovery_codes(&mut tx,subject,material.recovery_codes.iter().map(String::as_str)).await.is_err()
        || credentials::record(&mut tx,"initial_enrollment",Some(subject)).await.is_err()
    { return unavailable(); }
    // A failed Identity call rolls back the new credentials. If Identity commits first
    // and the local commit fails, the same invitation can finish for the same subject.
    match invitation(&app,&body.token,Some(subject)).await {
        Ok(confirmed) if confirmed==subject => (),
        Ok(_) => return unavailable(),
        Err(response) => return response,
    }
    match tx.commit().await {
        Ok(()) => response(StatusCode::OK,json!({"status":"enrolled"})),
        Err(_) => unavailable(),
    }
}
