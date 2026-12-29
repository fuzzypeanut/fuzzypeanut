use fuzzypeanut_sdk::{AuthorizationCheck, Client, Decision, Error, GroupMembershipCheck, OfficeResources, collect_pages};
use fuzzypeanut_sdk::office_resources::CreateOfficeResourceRequest;
use reqwest::Method;
use serde_json::Value;

#[test]
#[ignore = "requires the dedicated HTTPS contract fixture"]
fn application_access_is_shared_bounded_and_never_guessed() {
    use fuzzypeanut_sdk::application_access::{Access, ApplicationAccess, Route};
    use std::time::Duration;
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    runtime.block_on(async {
        let ca = std::fs::read(std::env::var("FP_SDK_TEST_CA").unwrap()).unwrap();
        let client = Client::new(&std::env::var("FP_SDK_TEST_ORIGIN").unwrap(), &ca).unwrap();
        let access = ApplicationAccess::new("fp.workload.fixture", Route { action: "org.example.use".into(), route_id: "main".into(),
            capability_version: "1.0.0".into() }, |_| vec![7; 64]);
        let member = |n: usize| format!("00000000-0000-4000-8000-{n:012}");
        let asked = async |organization: &str| client.request::<Value>(Method::GET, "/api/v1/fixture/questions", "fixture-proof", None, None)
            .await.unwrap()[organization].as_u64().unwrap_or(0);
        let everyone: Vec<String> = (1..=250).map(member).collect();
        let ids: Vec<&str> = everyone.iter().map(String::as_str).collect();
        for _ in 0..3 {
            let answers = access.check(&client, "home", &ids).await;
            assert_eq!(answers.len(), 250);
            assert!(answers.iter().all(|(id, answer)| *answer == if id.ends_with('0') { Access::Denied } else { Access::Allowed }));
        }
        assert_eq!(asked("home").await, 3, "250 members are three questions, and their answers are shared");
        assert_eq!(access.health().await.failures, 0);

        for _ in 0..20 { assert_eq!(access.check(&client, "down", &ids[..1]).await[ids[0]], Access::Unknown); }
        assert_eq!(asked("down").await, 1, "callers do not repeat a question that has just failed");
        assert_eq!((access.health().await.failures, access.health().await.status), (1, Some(503)));
        assert_eq!(access.check(&client, "home", &ids[..1]).await[ids[0]], Access::Allowed, "organizations are independent");
        assert_eq!(access.check(&client, "foreign", &ids[..1]).await[ids[0]], Access::Unknown, "an answer about somebody else");

        let started = std::time::Instant::now();
        assert_eq!(access.check(&client, "failing", &ids[..1]).await[ids[0]], Access::Allowed);
        while started.elapsed() < Duration::from_millis(3800) {
            assert_eq!(access.check(&client, "failing", &ids[..1]).await[ids[0]], Access::Allowed, "after {:?}", started.elapsed());
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        tokio::time::sleep(Duration::from_millis(4100).saturating_sub(started.elapsed())).await;
        assert_eq!(access.check(&client, "failing", &ids[..1]).await[ids[0]], Access::Unknown);
        assert!((2..=6).contains(&asked("failing").await));

        // Long work ends when the last "yes" does, not when the open question ends. Without a "yes" it ends at once.
        let started = std::time::Instant::now();
        access.lost(&client, "hang", ids[0]).await;
        assert!(started.elapsed() < Duration::from_millis(500));
        assert_eq!(access.check(&client, "hang", &ids[..1]).await[ids[0]], Access::Allowed);
        access.lost(&client, "hang", ids[0]).await;
        let elapsed = started.elapsed();
        assert!(elapsed > Duration::from_millis(3500) && elapsed < Duration::from_millis(4500), "{elapsed:?}");

        // Health is readable while a question is open.
        let mut open = std::pin::pin!(access.check(&client, "slow", &ids[..1]));
        assert!(tokio::time::timeout(Duration::from_millis(500), &mut open).await.is_err(), "the question is still open");
        assert!(tokio::time::timeout(Duration::from_millis(500), access.health()).await.is_ok(), "health waited for an open question");
        assert_eq!(open.await[ids[0]], Access::Allowed);

        // Others need not wait for all batches of a long question.
        {
            let mut long = std::pin::pin!(access.check(&client, "slow", &ids));
            let mut short = std::pin::pin!(access.check(&client, "home", &ids[..1]));
            let answers = std::future::poll_fn(|context| {
                assert!(long.as_mut().poll(context).is_pending(), "a short question waited for all batches");
                short.as_mut().poll(context)
            }).await;
            assert_eq!(answers[ids[0]], Access::Allowed);
        }

        // One capital letter or one ID that is none must not spoil the answer for the others.
        let mixed = ["AD15E5CE-660E-46D2-904B-2CC520ACBDE3", "alice", ids[0]];
        let answers = access.check(&client, "mixed", &mixed).await;
        assert_eq!(mixed.map(|id| answers[id]), [Access::Allowed, Access::Unknown, Access::Allowed]);
        let capitals = fuzzypeanut_sdk::ApplicationAccessCheck { organization_id: "plain".into(), action: "org.example.use".into(),
            route_id: "main".into(), capability_version: "1.0.0".into(), member_ids: vec![mixed[0].into()] };
        assert_eq!(client.check_application_access(&capitals, "fixture-proof").await.unwrap().allowed_member_ids, [mixed[0]]);

        // The generated operation, with a proof that the caller made.
        let check = fuzzypeanut_sdk::ApplicationAccessCheck { organization_id: "plain".into(), action: "org.example.use".into(),
            route_id: "main".into(), capability_version: "1.0.0".into(), member_ids: everyone[..10].to_vec() };
        let decision = client.check_application_access(&check, "fixture-proof").await.unwrap();
        assert_eq!((decision.allowed_member_ids, decision.policy_revision), (everyone[..9].to_vec(), 3));
    });
}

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
        check.action = "org.fuzzypeanut.contacts.denied".into();
        assert_eq!(client.check_authorization(&check, proof).await.unwrap().decision, Decision::Deny);
        assert!(!client.authorization(&check.action, &check.resource, proof).await.unwrap());
        check.action = "org.fuzzypeanut.contacts.malformed".into();
        assert!(matches!(client.check_authorization(&check, proof).await, Err(Error::InvalidDecision)));
        assert!(matches!(client.check_authorization(&check, "invalid-proof").await,
            Err(Error::Api {status:403, ..})));
        for case in source["errorCases"].as_array().unwrap() {
            let method = Method::from_bytes(case["method"].as_str().unwrap().as_bytes()).unwrap();
            let body = (method != Method::GET).then(|| serde_json::json!({}));
            let path = format!("/api/v1/fixture/error/{}", case["name"].as_str().unwrap());
            let Err(Error::Api { status, code, request_id }) = client.request::<Value>(method, &path, proof, body.as_ref(), None).await
            else { panic!("{case}") };
            let expected = &case["expected"];
            assert_eq!(status as u64, expected["status"].as_u64().unwrap(), "{case}");
            assert_eq!(code.as_deref(), expected["code"].as_str(), "{case}");
            assert_eq!(request_id.as_deref(), expected["requestId"].as_str(), "{case}");
        }
        let check = AuthorizationCheck { action: source["request"]["action"].as_str().unwrap().into(), ..check };
        use fuzzypeanut_sdk::{SettingsPermission, SettingsPermissionCheck};
        let mut settings = SettingsPermissionCheck {
            check: check.clone(), permission: SettingsPermission::Server, member_id: None,
        };
        let result = client.check_settings_permission(&settings, proof).await.unwrap();
        assert_eq!((result.decision, result.policy_revision), (Decision::Deny, 7));
        settings.permission = SettingsPermission::Organization;
        assert!(matches!(client.check_settings_permission(&settings, proof).await, Err(Error::InvalidDecision)));
        settings.permission = SettingsPermission::Diagnose;
        settings.member_id = Some("ad15e5ce-660e-46d2-904b-2cc520acbde3".into());
        let result = client.check_settings_permission(&settings, proof).await.unwrap();
        assert_eq!((result.decision, result.policy_revision), (Decision::Allow, 7));
        assert!(matches!(client.check_settings_permission(&settings, "invalid-proof").await,
            Err(Error::Api {status:403, ..})));
        let grant = fuzzypeanut_sdk::DiagnosisGroupAccessCheck {
            check: check.clone(), member_id: settings.member_id.unwrap(), group_ids: vec!["family".into(), "guests".into()],
        };
        let result = client.check_diagnosis_group_access(&grant, proof).await.unwrap();
        assert_eq!((result.decision, result.policy_revision), (Decision::Allow, 8));
        assert!(matches!(client.check_diagnosis_group_access(&grant, "invalid-proof").await,
            Err(Error::Api {status:403, ..})));
        let membership = client.check_current_group_membership(&GroupMembershipCheck {
            check: check.clone(), group_ids: vec!["family".into(), "guests".into()] }, proof).await.unwrap();
        assert_eq!((membership.matched_group_ids, membership.policy_revision), (vec!["family".to_owned()], 7));
        let office = OfficeResources::new(&client, "/api/v1/plugins/org.fuzzypeanut.documents").unwrap();
        let items = collect_pages(|cursor| {
            let office = &office;
            async move {
                let page = office.list_office_resources(None, cursor.as_deref(), Some(2), proof).await?;
                Ok((page.items, page.next_cursor))
            }
        }).await.unwrap();
        let ids: Vec<String> = items.into_iter().map(|item| item.reference.id).collect();
        assert_eq!(serde_json::to_value(ids).unwrap(), source["cursorCases"][0]["ids"]);
        let key = source["idempotencyCases"]["key"].as_str().unwrap();
        let budget = CreateOfficeResourceRequest { title: "Budget".into() };
        for _ in 0..2 {
            let created = office.create_office_resource(key, &budget, proof).await.unwrap();
            assert_eq!(serde_json::to_value(created).unwrap(), source["officeResource"]);
        }
        let other = CreateOfficeResourceRequest { title: "Other".into() };
        let Err(Error::Api { status, code, request_id }) = office.create_office_resource(key, &other, proof).await
        else { panic!("reused Idempotency-Key accepted") };
        assert_eq!((status, code.as_deref(), request_id.as_deref()), (409, Some("IDEMPOTENCY_CONFLICT"), Some("request-replay")));
        assert!(matches!(office.create_office_resource("", &budget, proof).await, Err(Error::Argument(_))));
        for (path, expected) in [("deny", 403), ("redirect", 307)] {
            let error = client.request::<Value>(Method::GET, &format!("/api/v1/fixture/{path}"), proof, None, None)
                .await.unwrap_err();
            assert!(matches!(error, Error::Api {status, code: Some(code), request_id: Some(id)}
                if status == expected && code == "ACCESS_DENIED" && id == "fixture-request"));
        }
    });
}
