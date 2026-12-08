//! WebAuthn state stays in the credential database and is consumed by PostgreSQL.
use anyhow::{Result, ensure};
use axum::{
    Json,
    extract::{ConnectInfo, State, rejection::JsonRejection},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::Response,
};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{PgPool, types::Json as DbJson};
use std::{net::SocketAddr, sync::Arc};
use uuid::Uuid;
use webauthn_rs::prelude::*;

use crate::{App, CredentialRequest, credentials::{Factors, verify_factors, reserve}, failure, session_response, unavailable, response};

const COOKIE: &str = "__Host-fp_passkey";

async fn budget(app: &App, peer: SocketAddr, headers: &HeaderMap, bucket: &str) -> Result<(), Response> {
    if !app.origin_matches(headers) {
        return Err(failure(StatusCode::FORBIDDEN,"ACCESS_DENIED"));
    }
    match reserve(&app.db,bucket,&peer.ip().to_string()).await {
        Ok(true) => Ok(()),
        Ok(false) => Err(failure(StatusCode::TOO_MANY_REQUESTS,"RATE_LIMITED")),
        Err(_) => Err(unavailable()),
    }
}

async fn save(db: &PgPool, purpose: &str, account: Option<(Uuid,i64)>, state: Value) -> Result<Uuid> {
    let id = Uuid::new_v4();
    let (subject,generation) = account.map_or((None,None),|(subject,generation)|(Some(subject),Some(generation)));
    sqlx::query("INSERT INTO passkey_challenge (id,purpose,account_id,state,passkey_generation) VALUES ($1,$2,$3,$4,$5)")
        .bind(id).bind(purpose).bind(subject).bind(state).bind(generation).execute(db).await?;
    Ok(id)
}

async fn consume(db: &PgPool, id: Uuid, purpose: &str) -> Result<Option<(Option<Uuid>,Value,Option<i64>)>> {
    Ok(sqlx::query_as("DELETE FROM passkey_challenge WHERE id=$1 AND purpose=$2
        AND expires_at>clock_timestamp() RETURNING account_id,state,passkey_generation")
        .bind(id).bind(purpose).fetch_optional(db).await?)
}

fn challenge_response(id: Uuid, public_key: Value) -> Response {
    let mut res = response(StatusCode::OK,json!({"challengeId":id,"publicKey":public_key}));
    let cookie = format!("{COOKIE}={id}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=180");
    if let Ok(cookie) = HeaderValue::from_str(&cookie) {
        res.headers_mut().insert(header::SET_COOKIE,cookie);
    }
    res
}

fn clear_cookie(res: &mut Response) {
    res.headers_mut().append(header::SET_COOKIE,HeaderValue::from_static(
        "__Host-fp_passkey=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0"));
}

fn cookie_matches(headers: &HeaderMap, expected: Uuid) -> bool {
    let mut values = headers.get_all(header::COOKIE).iter().filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';')).filter_map(|part| part.trim().split_once('='))
        .filter(|(name,_)| *name == COOKIE).map(|(_,value)| value);
    values.next().and_then(|value| Uuid::parse_str(value).ok()) == Some(expected) && values.next().is_none()
}

fn denied() -> Response {
    failure(StatusCode::UNAUTHORIZED,"AUTHENTICATION_REQUIRED")
}

pub async fn begin_enrollment(State(app): State<Arc<App>>,ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap, supplied: Result<Json<CredentialRequest>,JsonRejection>) -> Response {
    let Ok(Json(supplied)) = supplied else { return failure(StatusCode::BAD_REQUEST,"INVALID_REQUEST") };
    if !credentials_valid(&supplied) {
        return failure(StatusCode::BAD_REQUEST,"INVALID_REQUEST");
    }
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    if let Err(res) = budget(&app,peer,&headers,&supplied.login).await { return res; }
    let login = supplied.login.clone();
    let factors = Factors { login:supplied.login,password:supplied.password,code:supplied.code,recovery:false };
    let (subject,generation) = match verify_factors(&app.db,&app.key,&app.dummy,factors).await {
        Ok(Some((subject,_,generation))) => (subject,generation),
        Ok(None) => return denied(),
        Err(_) => return unavailable(),
    };
    let result = async {
        let (options,state) = app.webauthn.start_passkey_registration(subject,&login,&login,None)?;
        let mut options = serde_json::to_value(options)?;
        let selection = &mut options["publicKey"]["authenticatorSelection"];
        selection["residentKey"] = json!("required");
        selection["requireResidentKey"] = json!(true);
        let id = save(&app.db,"enroll",Some((subject,generation)),serde_json::to_value(state)?).await?;
        Ok::<_,anyhow::Error>(challenge_response(id,options["publicKey"].clone()))
    }.await;
    result.unwrap_or_else(|_| unavailable())
}

fn credentials_valid(supplied: &CredentialRequest) -> bool {
    crate::credentials::valid_login(&supplied.login) && (1..=512).contains(&supplied.password.len())
        && supplied.code.len() == 6 && supplied.code.bytes().all(|byte| byte.is_ascii_digit())
}

pub async fn begin_authentication(State(app): State<Arc<App>>,ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    if let Err(res) = budget(&app,peer,&headers,"passkey-begin").await { return res; }
    let result = async {
        let (options,state) = app.webauthn.start_discoverable_authentication()?;
        let options = serde_json::to_value(options)?;
        let id = save(&app.db,"authenticate",None,serde_json::to_value(state)?).await?;
        Ok::<_,anyhow::Error>(challenge_response(id,options["publicKey"].clone()))
    }.await;
    result.unwrap_or_else(|_| unavailable())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
pub struct Complete {
    challenge_id: Uuid,
    credential: Value,
}

pub async fn finish_enrollment(State(app): State<Arc<App>>,ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,supplied: Result<Json<Complete>,JsonRejection>) -> Response {
    let Ok(Json(body)) = supplied else { return failure(StatusCode::BAD_REQUEST,"INVALID_REQUEST") };
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    if let Err(res) = budget(&app,peer,&headers,"passkey-enroll-finish").await { return res; }
    if !cookie_matches(&headers,body.challenge_id) { return denied(); }
    let (subject,state,generation) = match consume(&app.db,body.challenge_id,"enroll").await {
        Ok(Some((Some(subject),state,Some(generation)))) => (subject,state,generation),
        Ok(_) => return denied(),
        Err(_) => return unavailable(),
    };
    let (Ok(state),Ok(credential)) = (serde_json::from_value::<PasskeyRegistration>(state),
        serde_json::from_value::<RegisterPublicKeyCredential>(body.credential)) else { return denied() };
    let Ok(key) = app.webauthn.finish_passkey_registration(&credential,&state) else { return denied() };
    let id: &[u8] = key.cred_id().as_ref();
    if !(1..=1024).contains(&id.len()) { return denied(); }
    match sqlx::query("WITH active AS (
        SELECT id FROM local_account WHERE id=$2 AND enabled AND passkey_generation=$4 FOR UPDATE)
        INSERT INTO passkey_credential (id,account_id,credential)
        SELECT $1,id,$3 FROM active ON CONFLICT DO NOTHING")
        .bind(id).bind(subject).bind(DbJson(&key)).bind(generation).execute(&app.db).await {
        Ok(outcome) if outcome.rows_affected() == 1 => {
            let mut res = response(StatusCode::OK,json!({"status":"enrolled"}));
            clear_cookie(&mut res);
            res
        }
        Ok(_) => denied(),
        Err(_) => unavailable(),
    }
}

async fn verify(app: &App, body: Complete) -> Result<Option<Uuid>> {
    let Some((None,state,None)) = consume(&app.db,body.challenge_id,"authenticate").await? else { return Ok(None) };
    let (Ok(state),Ok(credential)) = (serde_json::from_value::<DiscoverableAuthentication>(state),
        serde_json::from_value::<PublicKeyCredential>(body.credential)) else { return Ok(None) };
    let Ok((subject,id)) = app.webauthn.identify_discoverable_authentication(&credential) else { return Ok(None) };
    if !(1..=1024).contains(&id.len()) { return Ok(None); }
    let mut tx = app.db.begin().await?;
    let found: Option<DbJson<Passkey>> = sqlx::query_scalar("SELECT p.credential FROM passkey_credential p
        JOIN local_account a ON a.id=p.account_id WHERE p.id=$1 AND p.account_id=$2 AND a.enabled FOR UPDATE OF p")
        .bind(id).bind(subject).fetch_optional(&mut *tx).await?;
    let Some(DbJson(mut key)) = found else { return Ok(None) };
    let Ok(assertion) = app.webauthn.finish_discoverable_authentication_v2(&credential,state,&key)
        else { return Ok(None) };
    ensure!(assertion.user_verified(),"verified passkey required");
    if key.update_credential(&assertion) == Some(true) {
        sqlx::query("UPDATE passkey_credential SET credential=$2 WHERE id=$1")
            .bind(id).bind(DbJson(key)).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    Ok(Some(subject))
}

pub async fn finish_authentication(State(app): State<Arc<App>>,ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,supplied: Result<Json<Complete>,JsonRejection>) -> Response {
    let Ok(Json(body)) = supplied else { return failure(StatusCode::BAD_REQUEST,"INVALID_REQUEST") };
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    if let Err(res) = budget(&app,peer,&headers,"passkey-finish").await { return res; }
    if !cookie_matches(&headers,body.challenge_id) { return denied(); }
    match verify(&app,body).await {
        Ok(Some(subject)) => {
            let mut res = session_response(&app,subject).await;
            clear_cookie(&mut res);
            res
        }
        Ok(None) => denied(),
        Err(_) => unavailable(),
    }
}
