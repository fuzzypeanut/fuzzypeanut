//! For the live test components/gateway/tests/service_calls.py: does what the test asks for with this SDK.
//!
//! One JSON object in each line of the input, one in each line of the output, several at a time.
//! Arguments: application.json, the certificate authorities and the PKCS#8 key.
use std::{env, fs, io::{BufRead, Write, stdin, stdout}, sync::Arc, thread, time::Instant};

use base64::{Engine, engine::general_purpose::STANDARD};
use fuzzypeanut_sdk::services::{Caller, Direction, Kind, Request, ServiceError, Services, State};
use reqwest::Method;
use ring::signature::Ed25519KeyPair;
use serde_json::{Value, json};

fn main() {
    let files: Vec<Vec<u8>> = env::args().skip(1).map(|path| fs::read(path).unwrap()).collect();
    let key = Ed25519KeyPair::from_pkcs8_maybe_unchecked(&files[2]).unwrap();
    let application = serde_json::from_slice(&files[0]).unwrap();
    let services = Arc::new(Services::from_application(&application, &files[1], move |data| key.sign(data).as_ref().to_vec()).unwrap());
    for line in stdin().lock().lines() {
        let asked: Value = serde_json::from_str(&line.unwrap()).unwrap();
        let services = services.clone();
        thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
            let mut answer = match runtime.block_on(run(&services, &asked)) {
                Ok(value) => json!({"value":value}),
                Err(error) => json!({"kind":kind(error.kind),"code":error.code,"after":error.retry_after.map(|after| after.as_secs())}),
            };
            answer["id"] = asked["id"].clone();
            writeln!(stdout().lock(), "{answer}").unwrap();
        });
    }
}

async fn run(services: &Services, asked: &Value) -> Result<Value, ServiceError> {
    let text = |name: &str| asked[name].as_str();
    let need = |name: &str| text(name).unwrap_or_default();
    let major = asked["major"].as_u64().unwrap_or(1) as u32;
    let method = Method::from_bytes(text("method").unwrap_or("GET").as_bytes()).unwrap();
    let body = STANDARD.decode(need("body")).unwrap();
    let request = Request { method: method.clone(), operation: need("operation"), body: body.clone(), content_type: text("contentType"),
        idempotency_key: text("idempotencyKey"), parent: text("parent"), ..Request::default() };
    let answer = match need("do") {
        "providers" => return Ok(services.providers(need("interface"), major).await?.into_iter()
            .map(|item| json!([item.plugin_id, item.name, item.version])).collect()),
        "states" => {
            let ids: Vec<&str> = asked["ids"].as_array().unwrap().iter().filter_map(Value::as_str).collect();
            let states = services.grant_states(&ids).await?;
            let grants: Vec<Value> = states.grants.iter().map(|grant| json!({"grant_id":grant.grant_id,"reason":grant.reason,"revision":grant.revision,
                "state":match grant.state { State::Requested => "requested", State::Valid => "valid", State::Paused => "paused",
                    State::Withdrawn => "withdrawn", State::Unknown => "unknown" },
                "target":grant.target.as_ref().map(|target| json!({"consumer":target.consumer,"provider":target.provider,"interface":target.interface,
                    "major":target.major,"destination_id":target.destination_id,"directions":target.directions.iter().map(way).collect::<Vec<_>>()})),
            })).collect();
            return Ok(json!({"active":states.application_active,"grants":grants,"left":left(states.valid_until)}));
        }
        "verify" => {
            let call = services.verify(need("token"), &method, need("operation"), &body, text("authorization")).await?;
            let (member, grant) = match &call.caller {
                Caller::Member(member) => (Some(member), None),
                Caller::Grant { grant_id, revision, destination_id, direction } =>
                    (None, Some(json!([grant_id, revision, destination_id, way(direction)]))),
            };
            return Ok(json!({"call":[call.call_id, call.depth, call.organization_id, call.caller_plugin_id, call.interface, call.major, member],
                "grant":grant,"left":left(call.valid_until)}));
        }
        "call" => services.call(need("grant"), request).await?,
        _ => services.call_for_member(need("delegation"), need("provider"), need("interface"), major, request).await?,
    };
    Ok(json!([answer.status, STANDARD.encode(answer.body), answer.content_type, answer.content_range, answer.retry_after]))
}

fn left(until: Instant) -> f64 { until.saturating_duration_since(Instant::now()).as_secs_f64() }
fn way(direction: &Direction) -> &'static str { match direction { Direction::Call => "call", Direction::Return => "return" } }

fn kind(kind: Kind) -> &'static str {
    match kind { Kind::Retry => "retry", Kind::Unavailable => "unavailable", Kind::Refused => "refused", Kind::Unknown => "unknown" }
}
