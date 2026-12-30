use std::time::Duration;

use fuzzypeanut_sdk::services::{Kind, Request, ServiceError, Services, command_digest, content_digest, retry_pause};
use serde_json::Value;

#[test]
fn a_proof_covers_what_the_contract_says() {
    let vectors: Value = serde_json::from_str(include_str!("../../../contracts/fixtures/service-call-vectors.json")).unwrap();
    let cases = vectors["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 3);
    for case in cases {
        let text = |name: &str| case[name].as_str();
        let digest = content_digest(text("body").unwrap().as_bytes());
        assert_eq!(command_digest(text("method").unwrap(), text("target").unwrap(), &digest, text("delegation"), text("parentCall")),
            text("commandDigest").unwrap(), "{}", case["id"]);
    }
}

#[test]
fn waits_grow_to_five_minutes_and_differ() {
    for (attempt, seconds) in [(0, 1), (1, 1), (2, 2), (5, 16), (9, 256), (10, 300), (u32::MAX, 300)] {
        let waits: Vec<Duration> = (0..64).map(|_| retry_pause(attempt, None)).collect();
        let middle = Duration::from_secs(seconds);
        assert!(waits.iter().all(|wait| *wait >= middle * 3 / 4 && *wait <= middle * 5 / 4), "{attempt}: {waits:?}");
        assert!(waits.iter().any(|wait| *wait != waits[0]));
    }
    let asked = ServiceError { kind: Kind::Retry, code: "CALL_LIMIT".into(), retry_after: Some(Duration::from_secs(900)) };
    assert_eq!(retry_pause(1, Some(&asked)), Duration::from_secs(900));
}

#[test]
fn calls_can_run_in_tasks_of_a_server() {
    fn send<T: Send>(_: T) {}
    fn shared<T: Send + Sync + 'static>() {}
    #[allow(unused)]
    fn check(services: &Services) {
        send(services.call("", Request::default()));
        send(services.call_for_member("", "", "", 1, Request::default()));
        send(services.verify("", &reqwest::Method::GET, "", b"", None));
        send(services.grant_states(&[]));
        send(services.providers("", 1));
    }
    shared::<Services>();
}
