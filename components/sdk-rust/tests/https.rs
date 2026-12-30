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

        // Holds on access and the installation's mark. "foreign" gets answers that do not fit the question.
        use fuzzypeanut_sdk::{AccessHoldCheck, DataMarkQuestion, HoldState};
        let people = vec![mixed[0].to_owned(), "00000000-0000-4000-8000-000000000010".to_owned()];
        let question = |organization: &str| fuzzypeanut_sdk::ApplicationAccessCheck { organization_id: organization.into(),
            member_ids: people.clone(), ..capitals.clone() };
        let opened = client.open_access_holds(&question("plain"), "fixture-proof").await.unwrap().holds;
        assert_eq!(opened.iter().map(|hold| (hold.member_id.as_str(), hold.hold_id.clone())).collect::<Vec<_>>(),
            [(mixed[0], mixed[0].to_lowercase())]);
        let holds = |organization: &str| AccessHoldCheck { organization_id: organization.into(), hold_ids: people.clone() };
        let states = client.check_access_holds(&holds("plain"), "fixture-proof").await.unwrap().holds;
        assert_eq!(states.into_iter().map(|hold| (hold.hold_id, hold.state)).collect::<Vec<_>>(),
            [(people[0].clone(), HoldState::Standing), (people[1].clone(), HoldState::Ended)]);
        let mark = |organization: &str| DataMarkQuestion { organization_id: organization.into() };
        assert_eq!(client.read_data_mark(&mark("plain"), "fixture-proof").await.unwrap().data_mark, "0a".repeat(32));
        assert!(client.open_access_holds(&question("foreign"), "fixture-proof").await.is_err());
        assert!(client.check_access_holds(&holds("foreign"), "fixture-proof").await.is_err());
        assert!(client.read_data_mark(&mark("foreign"), "fixture-proof").await.is_err());
    });
}

#[test]
#[ignore = "requires the dedicated HTTPS contract fixture"]
fn calls_between_applications_have_one_outcome() {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    use fuzzypeanut_sdk::services::{Caller, Direction, Kind, MAX_BODY, Request, Services, State};
    use serde_json::json;
    const ID: &str = "6f1c2b9e-0c55-4e0e-9a5e-2f0b8d6c4a11";
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    runtime.block_on(async {
        let ca = std::fs::read(std::env::var("FP_SDK_TEST_CA").unwrap()).unwrap();
        let platform = std::env::var("FP_SDK_TEST_ORIGIN").unwrap();
        let services = |origin: Value| Services::from_application(&json!({"workloadIdentity":"fp.workload.fixture","authorizationOrigin":platform,
            "services":origin}), &ca, |_| vec![7; 64]);
        let ours = services(json!({"origin":platform})).unwrap();
        let post = |operation| Request { method: Method::POST, operation, body: b"{}".to_vec(), content_type: Some("application/json"), ..Request::default() };
        let failed = async |operation| { let error = ours.call(ID, post(operation)).await.unwrap_err(); (error.kind, error.code) };
        let is = |kind, code: &str| (kind, code.to_owned());

        // The provider's answer, whatever its status is
        let answer = ours.call(ID, Request { idempotency_key: Some("1"), parent: Some(ID), ..post("/echo?a=1&b=%2F") }).await.unwrap();
        assert_eq!((answer.status, answer.content_range.as_deref()), (409, Some("bytes 0-1/2")));
        assert_eq!(serde_json::from_slice::<Value>(&answer.body).unwrap(), json!({"Accept":"application/json","Content-Type":"application/json",
            "Idempotency-Key":"1","X-FP-Parent-Call":ID,"Content-Length":"2"}));
        let read = ours.call_for_member("a.b.c", "org.example.desk", "fp.mail.receiver", 1, Request { operation: "/echo", ..Request::default() }).await;
        assert_eq!(serde_json::from_slice::<Value>(&read.unwrap().body).unwrap()["Content-Length"], Value::Null);
        assert_eq!(ours.call(ID, post("/full")).await.unwrap().body.len(), MAX_BODY);
        assert_eq!(ours.call(ID, post("/redirect")).await.unwrap().status, 307, "a redirect is an answer and is not followed");

        // What may have happened is unknown, and nothing is repeated
        for operation in ["/short", "/large", "/wrong"] { assert_eq!(failed(operation).await, is(Kind::Unknown, "OUTCOME_UNKNOWN"), "{operation}"); }
        let busy = ours.call(ID, post("/busy")).await.unwrap_err();
        assert_eq!((busy.kind, busy.code.as_str(), busy.retry_after), (Kind::Retry, "CALL_LIMIT", Some(std::time::Duration::from_secs(15))));
        let client = Client::new(&platform, &ca).unwrap();
        let counts: Value = client.request(Method::GET, "/api/v1/fixture/questions", "fixture-proof", None, None).await.unwrap();
        for operation in ["short", "large", "wrong", "busy", "redirect"] { assert_eq!(counts[operation], 1, "{operation}"); }

        // What was never sent
        let refused = is(Kind::Refused, "INVALID_ARGUMENT");
        for operation in ["", "echo", "/a/../b", "/a?b=\"", "/a#b", "/a?b c"] { assert_eq!(failed(operation).await, refused, "{operation}"); }
        for wrong in [Request { content_type: Some("a\r\nb: c"), ..post("/never") }, Request { accept: Some(""), ..post("/never") },
            Request { idempotency_key: Some("a "), ..post("/never") }, Request { parent: Some("other"), ..post("/never") }, Request { method: Method::HEAD, ..post("/never") },
            Request { body: vec![0; MAX_BODY + 1], ..post("/never") }] {
            assert_eq!(ours.call(ID, wrong).await.unwrap_err().code, refused.1);
        }
        assert_eq!(ours.call("other", post("/never")).await.unwrap_err().code, refused.1);
        let nobody = services(json!({"origin":"https://fp-client:1"})).unwrap().call(ID, post("/never")).await.unwrap_err();
        assert_eq!((nobody.kind, nobody.code), is(Kind::Retry, "PLATFORM_UNAVAILABLE"));
        let absent = services(Value::Null).unwrap().call(ID, post("/never")).await.unwrap_err();
        assert_eq!((absent.kind, absent.code), is(Kind::Unavailable, "PROVIDER_UNAVAILABLE"));
        for origin in [json!({}), json!({"origin":"http://fp-client"}), json!({"origin":"https://fp-client/path"})] {
            assert!(matches!(services(origin), Err(Error::Origin)));
        }

        // Questions
        let other = "ad15e5ce-660e-46d2-904b-2cc520acbde3";
        let states = ours.grant_states(&[ID, other]).await.unwrap();
        assert!(states.allows(ID) && !states.allows(other) && states.current());
        let target = states.grants[0].target.as_ref().unwrap();
        assert_eq!((target.destination_id.as_str(), &target.directions[..]), ("a", &[Direction::Call, Direction::Return][..]));
        assert_eq!((states.grants[1].state, &states.grants[1].target), (State::Unknown, &None));
        assert_eq!(ours.grant_states(&[ID, ID]).await.unwrap_err().code, refused.1);
        let question = ours.providers("fp.mail.receiver", 1).await.unwrap_err();
        assert_eq!((question.kind, question.code), is(Kind::Retry, "PLATFORM_UNAVAILABLE"), "a question is never unknown");

        // Who calls
        let token = "t".repeat(43);
        let delegation = |member: &str| format!("Bearer a.{}.c", URL_SAFE_NO_PAD.encode(json!({"sub":member}).to_string()));
        let verify = async |operation: &str, authorization: Option<String>|
            ours.verify(&token, &Method::POST, operation, b"{}", authorization.as_deref()).await;
        let call = verify("/grant", None).await.unwrap();
        assert_eq!(call.caller, Caller::Grant { grant_id: ID.into(), revision: 2, destination_id: "a".into(), direction: Direction::Call });
        assert!(call.current() && call.caller_plugin_id == "org.example.mail");
        assert_eq!(verify("/member", Some(delegation(ID))).await.unwrap().caller, Caller::Member(ID.into()));
        for (operation, authorization, kind) in [("/grant", Some(delegation(ID)), Kind::Refused), ("/member", None, Kind::Refused),
            ("/member", Some(delegation(other)), Kind::Refused), ("/member", Some("Bearer x".into()), Kind::Refused), ("/no", None, Kind::Refused),
            ("/both", None, Kind::Retry), ("/deep", None, Kind::Retry), ("/down", None, Kind::Retry)] {
            assert_eq!(verify(operation, authorization).await.unwrap_err().kind, kind, "{operation}");
        }
        assert_eq!(ours.verify("short", &Method::POST, "/grant", b"", None).await.unwrap_err().kind, Kind::Refused);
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
