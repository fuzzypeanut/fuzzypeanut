use fuzzypeanut_sdk::{AuthorizationCheck, Client, Decision, Error};
use reqwest::Method;
use serde_json::Value;

#[test]
#[ignore = "requires the dedicated HTTPS contract fixture"]
fn live_wire_conformance() {
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    runtime.block_on(async {
        let base = std::env::var("FP_SDK_TEST_ORIGIN").unwrap();
        let ca = std::fs::read(std::env::var("FP_SDK_TEST_CA").unwrap()).unwrap();
        let client = Client::new(&base, &ca).unwrap();
        let source: Value = serde_json::from_str(include_str!("../../../contracts/shell/sdk-fixtures.json")).unwrap();
        let proof = "fixture-proof";
        let page: Value = client.request(Method::GET, "/api/v1/fixture/page?cursor=opaque%2Bpage%3D%2F", proof, None, None)
            .await.unwrap();
        assert_eq!(page["items"][0], source["resource"]);
        assert_eq!(page["nextCursor"], "successor");
        let result: Value = client.request(Method::POST, "/api/v1/fixture/mutation", proof,
            Some(&source["request"]), Some("sdk-fixture")).await.unwrap();
        assert_eq!(result["decision"], "allow");
        let mut check: AuthorizationCheck = serde_json::from_value(source["request"].clone()).unwrap();
        let decision = client.check_authorization(&check, proof).await.unwrap();
        assert_eq!((decision.decision, decision.policy_revision), (Decision::Allow, 7));
        assert!(client.authorization(&check.action, &check.resource, proof).await.unwrap());
        check.action = "org.example.contacts.denied".into();
        assert_eq!(client.check_authorization(&check, proof).await.unwrap().decision, Decision::Deny);
        assert!(!client.authorization(&check.action, &check.resource, proof).await.unwrap());
        check.action = "org.example.contacts.malformed".into();
        assert!(matches!(client.check_authorization(&check, proof).await, Err(Error::InvalidDecision)));
        assert!(matches!(client.check_authorization(&check, "invalid-proof").await,
            Err(Error::Api {status:403, ..})));
        for (path, expected) in [("deny", 403), ("redirect", 307)] {
            let error = client.request::<Value>(Method::GET, &format!("/api/v1/fixture/{path}"), proof, None, None)
                .await.unwrap_err();
            assert!(matches!(error, Error::Api {status, code: Some(code), request_id: Some(id)}
                if status == expected && code == "ACCESS_DENIED" && id == "fixture-request"));
        }
    });
}
