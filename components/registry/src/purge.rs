use crate::catalog::{authority, id, journal, lock_org};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::{digest::{SHA256, digest}, rand::{SecureRandom, SystemRandom}, signature};
use serde_json::{Value, json};
use sqlx::{PgPool, Postgres, Transaction};

type Result<T> = std::result::Result<T, &'static str>;

fn unavailable(_: sqlx::Error) -> &'static str { "PURGE_UNAVAILABLE" }

fn hash(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(digest(&SHA256, bytes).as_ref())
}

fn plan_hash(plan: &Value) -> Result<String> {
    Ok(hash(&serde_json_canonicalizer::to_vec(plan).map_err(|_| "INVALID_PURGE_PLAN")?))
}

fn prepare_input(plugin: &str, uninstall: &str, scope: &str) -> Result<(Value, String)> {
    id(plugin)?;
    id(uninstall)?;
    id(scope)?;
    let mut random = [0; 32];
    SystemRandom::new().fill(&mut random).map_err(|_| "PURGE_UNAVAILABLE")?;
    let confirmation = URL_SAFE_NO_PAD.encode(random);
    Ok((json!({"plugin":plugin,"uninstall":uninstall,"scope":scope,
        "nonce":hash(&random),"confirmationHash":hash(confirmation.as_bytes())}), confirmation))
}

fn confirm_input(input: &Value) -> Result<Value> {
    let plan = &input["plan"];
    let confirmation = input["confirmation"].as_str().ok_or("PURGE_CONFIRMATION_DENIED")?;
    if input["planHash"] != plan_hash(plan)? { return Err("PURGE_CONFIRMATION_DENIED"); }
    Ok(json!({"plan":plan,"confirmationHash":hash(confirmation.as_bytes())}))
}

fn add_binding(mut output: Value, confirmation: Option<String>) -> Result<Value> {
    if let Some(plan) = output.get("plan") {
        output["planHash"] = json!(plan_hash(plan)?);
        if let Some(secret) = confirmation { output["confirmation"] = json!(secret); }
    }
    Ok(output)
}

async fn operator_plan(tx: &mut Transaction<'_, Postgres>, org: &str, request: &str,
    action: &str, input: Value, confirmation: Option<String>) -> Result<Value>
{
    let out: Value = sqlx::query_scalar("SELECT registry_purge_plan($1,$2,NULL,$3,$4,NULL)")
        .bind(org).bind(request).bind(action).bind(input).fetch_one(&mut **tx).await.map_err(unavailable)?;
    if let Some(code) = out["code"].as_str() {
        return Err(match code {
            "PURGE_REQUEST_EXISTS" => "PURGE_REQUEST_EXISTS",
            "PURGE_UNKNOWN" => "PURGE_UNKNOWN",
            "PURGE_STALE_UNINSTALL" => "PURGE_STALE_UNINSTALL",
            "PURGE_OWNER_UNKNOWN" => "PURGE_OWNER_UNKNOWN",
            "PURGE_PENDING" => "PURGE_PENDING",
            _ => "PURGE_CONFIRMATION_DENIED",
        });
    }
    add_binding(out, confirmation)
}

pub async fn run(db: &PgPool, args: &[&str]) -> Result<Value> {
    let mut tx = db.begin().await.map_err(unavailable)?;
    authority(&mut tx).await?;
    let [action, org, request, rest @ ..] = args else { return Err("INVALID_PURGE_REQUEST") };
    id(org)?;
    id(request)?;
    lock_org(&mut tx, org).await?;
    let output = match (*action, rest) {
        ("bind-owner", [plugin, scope, owner_key]) => {
            id(plugin)?;
            id(scope)?;
            if URL_SAFE_NO_PAD.decode(owner_key).ok().filter(|key| key.len() == 32).is_none() {
                return Err("INVALID_PURGE_OWNER");
            }
            let inserted = sqlx::query("INSERT INTO registry_purge_owner VALUES ($1,$2,$3,$4)
                ON CONFLICT DO NOTHING")
                .bind(org).bind(plugin).bind(scope).bind(owner_key).execute(&mut *tx).await.map_err(unavailable)?;
            if inserted.rows_affected() != 1 { return Err("PURGE_OWNER_ALREADY_BOUND"); }
            journal(&mut tx, "purge-owner-bound", &format!("{org}/{plugin}/{scope}")).await?;
            json!({"state":"bound"})
        }
        ("prepare", [plugin, uninstall, scope]) => {
            let (input, confirmation) = prepare_input(plugin, uninstall, scope)?;
            operator_plan(&mut tx, org, request, action, input, Some(confirmation)).await?
        }
        ("confirm", [confirmation_file]) => {
            let input = crate::read_json(confirmation_file)?;
            operator_plan(&mut tx, org, request, action, confirm_input(&input)?, None).await?
        }
        ("status", []) | ("complete", [_]) => {
            let (plan, confirmed, receipt): (Value, bool, Option<String>) = sqlx::query_as(
                "SELECT plan,confirmed_at IS NOT NULL,receipt FROM registry_purge
                 WHERE organization=$1 AND request_id=$2")
                .bind(org).bind(request).fetch_optional(&mut *tx).await.map_err(unavailable)?
                .ok_or("PURGE_UNKNOWN")?;
            let binding = plan_hash(&plan)?;
            if let ("complete", [path]) = (*action, rest) {
                let input = crate::read_json(path)?;
                let signed = input["signature"].as_str().ok_or("PURGE_RECEIPT_DENIED")?;
                let key = plan["ownerKey"].as_str().ok_or("PURGE_RECEIPT_DENIED")?;
                let message = format!("fp.retained-purge.v1/deleted/{binding}");
                if !confirmed || input["planHash"] != binding {
                    return Err("PURGE_RECEIPT_DENIED");
                }
                signature::UnparsedPublicKey::new(&signature::ED25519,
                    URL_SAFE_NO_PAD.decode(key).map_err(|_| "PURGE_RECEIPT_DENIED")?)
                    .verify(message.as_bytes(), &URL_SAFE_NO_PAD.decode(signed).map_err(|_| "PURGE_RECEIPT_DENIED")?)
                    .map_err(|_| "PURGE_RECEIPT_DENIED")?;
                if let Some(previous) = receipt {
                    if previous != signed { return Err("PURGE_RECEIPT_DENIED"); }
                } else {
                    sqlx::query("UPDATE registry_purge SET completed_at=clock_timestamp(),receipt=$3
                        WHERE organization=$1 AND request_id=$2")
                        .bind(org).bind(request).bind(signed).execute(&mut *tx).await.map_err(unavailable)?;
                    journal(&mut tx, "purge-verified", &format!("{org}/{request}/{binding}")).await?;
                }
                json!({"state":"purged","planHash":binding})
            } else {
                json!({"state":if receipt.is_some() {"purged"} else if confirmed {"confirmed"} else {"prepared"},
                    "plan":plan,"planHash":binding})
            }
        }
        _ => return Err("INVALID_PURGE_REQUEST"),
    };
    tx.commit().await.map_err(unavailable)?;
    Ok(output)
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct BrowserRequest {
    organization: String,
    actor: String,
    change: Option<BrowserChange>,
}

#[derive(serde::Deserialize)]
#[serde(tag="operation",rename_all="lowercase",rename_all_fields="camelCase",deny_unknown_fields)]
enum BrowserChange {
    Prepare { request_id: String, generation: i64, plugin: String, uninstall: String, scope: String },
    Confirm { request_id: String, generation: i64, confirmation: String, plan_hash: String, plan: Value },
}

pub async fn browser(
    axum::extract::State(db): axum::extract::State<PgPool>,
    headers: axum::http::HeaderMap,
    bytes: axum::body::Bytes,
) -> axum::response::Response {
    use crate::handoff::{Request,authenticate,reply};
    use axum::http::StatusCode;
    let invalid = || reply(StatusCode::BAD_REQUEST,json!({"code":"INVALID_REQUEST"}));
    let denied = || reply(StatusCode::FORBIDDEN,json!({"code":"ACCESS_DENIED"}));
    let failed = || reply(StatusCode::SERVICE_UNAVAILABLE,json!({"code":"PURGE_UNAVAILABLE"}));
    let Ok(command) = serde_json::from_slice::<BrowserRequest>(&bytes) else { return invalid(); };
    if id(&command.organization).is_err() || !crate::catalog_admin::uuid(&command.actor) { return invalid(); }
    let signed = Request {organization:command.organization.clone(),request:"catalog-purge".into(),
        fence:digest(&SHA256,&bytes).as_ref().iter().map(|byte| format!("{byte:02x}")).collect()};
    let signer = match authenticate(&db,&headers,&signed,"registry:catalog-admin").await {
        Ok(Some(signer)) => signer,
        Ok(None) => return denied(),
        Err(_) => return failed(),
    };
    let (action, request, generation, mut input, secret) = match command.change {
        None => ("list",String::new(),0,json!({}),None),
        Some(BrowserChange::Prepare {request_id,generation,plugin,uninstall,scope}) => {
            let Ok((input, secret)) = prepare_input(&plugin,&uninstall,&scope) else { return invalid(); };
            ("prepare",request_id,generation,input,Some(secret))
        }
        Some(BrowserChange::Confirm {request_id,generation,confirmation,plan_hash,plan}) => {
            let input = json!({"confirmation":confirmation,"planHash":plan_hash,"plan":plan});
            let Ok(input) = confirm_input(&input) else {
                return reply(StatusCode::CONFLICT,json!({"code":"PURGE_CONFIRMATION_DENIED"}));
            };
            ("confirm",request_id,generation,input,None)
        }
    };
    if action!="list" && (!crate::catalog_admin::uuid(&request) || !(0..=9_007_199_254_740_991).contains(&generation)) {
        return invalid();
    }
    input["generation"] = json!(generation);
    let Ok(expiry) = i64::try_from(signer.expires) else { return denied(); };
    let out: Value = match sqlx::query_scalar(
        "SELECT registry_browser_purge($1,$2,$3::text::uuid,$4,$5,$6,$7,$8,to_timestamp($9::bigint))")
        .bind(&command.organization).bind(request).bind(&command.actor).bind(action).bind(input)
        .bind(&signer.issuer).bind(&signer.key_id).bind(&signer.public_key).bind(expiry).fetch_one(&db).await
    {
        Ok(value) => value,
        Err(_) => return failed(),
    };
    match out["code"].as_str() {
        Some("ACCESS_DENIED") => denied(),
        Some(_) => reply(StatusCode::CONFLICT,out),
        None => match add_binding(out,secret) {
            Ok(value) => reply(StatusCode::OK,value),
            Err(_) => failed(),
        },
    }
}
