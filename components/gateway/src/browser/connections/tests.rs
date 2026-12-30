use super::*;
use crate::{Peer, Workload, upload};
use axum::{Json, Router, body::to_bytes};
use std::sync::{Mutex, atomic::{AtomicBool, Ordering}};

const MAIL: &str = "org.example.mail";
const TRACKER: &str = "org.example.tracker";
const ROUTE: &str = "/api/v1/plugins/org.example.tracker/receiver";
const ORIGIN: &str = "https://fuzzypeanut.example";
const GRANT: &str = "11111111-1111-4111-8111-111111111111";
const REQUEST: &str = "22222222-2222-4222-8222-222222222222";
const RESOLVE: &str = "/internal/v1/registry/services/resolve";
const CONFIRM: &str = "/internal/v1/authorization/service-grants/confirm";
const WITHDRAW: &str = "/internal/v1/authorization/service-grants/withdraw";

fn hash() -> String { "a".repeat(64) }

fn grant(state: &str) -> Value {
    json!({"grantId":GRANT,"revision":1,"consumer":MAIL,"provider":TRACKER,"interface":"fp.mail.receiver","major":1,"destinationId":"queue-1",
        "directions":["call"],"state":state,"consumerInstallation":1,"providerInstallation":3,"createdAt":"2026-12-30T00:00:00Z",
        "createdBy":"33333333-3333-4333-8333-333333333333"})
}

fn destination() -> Value { json!({"destinationId":"queue-1","label":"Support","availability":"available"}) }

/// Registry, Identity, Authorization and the provider, each with what a test changes about it.
struct World {
    sides: Mutex<Value>,
    grants: Mutex<Value>,
    names: Mutex<Value>,
    destination: Mutex<(u16, Value)>,
    /// Without the permission to connect applications, without access to applications, and a provider that is silent.
    stranger: AtomicBool,
    outsider: AtomicBool,
    silent: AtomicBool,
    /// Authorization stores a request and its answer does not arrive.
    lost: AtomicBool,
    asked: Mutex<Vec<(String, Value)>>,
}

impl World {
    fn new() -> Arc<Self> {
        let candidate = format!("sha256:{}", hash());
        let operation = |path: &str, kind: &str| json!({"method":"GET","path":path,"kind":kind});
        Arc::new(Self {
            sides: Mutex::new(json!({"consumer":{"active":true,"installation":1,"use":"many","candidate":candidate},
                "providers":[{"pluginId":TRACKER,"name":"Tracker","installation":3,"candidate":candidate,"version":"1.0.0","path":ROUTE,"selected":true,
                    "operations":[operation("/destinations/{id}", "browser"), operation("/destination", "call")]}]})),
            grants: Mutex::new(json!([grant("requested")])),
            names: Mutex::new(json!({})),
            destination: Mutex::new((200, destination())),
            stranger: AtomicBool::default(), outsider: AtomicBool::default(), silent: AtomicBool::default(),
            lost: AtomicBool::default(), asked: Mutex::default(),
        })
    }

    async fn serve(self: Arc<Self>, request: Request) -> Response {
        let (parts, body) = request.into_parts();
        let body = to_bytes(body, usize::MAX).await.unwrap();
        let path = parts.uri.path().to_owned();
        let input: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
        self.asked.lock().unwrap().push((path.clone(), input.clone()));
        let allowed = |value: Value| if self.stranger.load(Ordering::Acquire) { DENIED.into_response() } else { Json(value).into_response() };
        let candidate = format!("sha256:{}", hash());
        match path.as_str() {
            "/internal/v1/identity/sessions/lookup" => Json(json!({"actorId":"33333333-3333-4333-8333-333333333333"})).into_response(),
            "/internal/v1/identity/delegations" => Json(json!({"proof":"e30.e30.c2ln"})).into_response(),
            "/internal/v1/identity/workloads/readiness-proof" => Json(input).into_response(),
            "/.well-known/fp/readiness" => Json(json!({"proof":"ready"})).into_response(),
            "/api/v1/authorization/check" => Json(json!({"decision":if self.outsider.load(Ordering::Acquire) { "deny" } else { "allow" }})).into_response(),
            GRANTS if parts.method == Method::GET => allowed(json!({"grants":*self.grants.lock().unwrap(),"names":*self.names.lock().unwrap()})),
            GRANTS if self.lost.swap(false, Ordering::AcqRel) => StatusCode::BAD_GATEWAY.into_response(),
            GRANTS => allowed(json!({"grant":grant("requested")})),
            CONFIRM => {
                let mut active = grant("active");
                active["revision"] = json!(2);
                allowed(json!({"grant":active}))
            }
            WITHDRAW if input["revision"] == 1 => allowed(json!({"grant":grant("withdrawn")})),
            WITHDRAW => (StatusCode::CONFLICT, Json(json!({"code":"REVISION_CONFLICT"}))).into_response(),
            RESOLVE => Json(self.sides.lock().unwrap().clone()).into_response(),
            "/internal/v1/registry/applications" => Json(json!({"routes":[
                {"pluginId":MAIL,"label":"Mail","path":"/api/v1/plugins/org.example.mail","candidate":candidate}]})).into_response(),
            "/internal/v1/registry/routes/resolve" => {
                let (plugin, prefix) = if input["path"].as_str().unwrap().starts_with(ROUTE) { (TRACKER, ROUTE) }
                    else { (MAIL, "/api/v1/plugins/org.example.mail") };
                Json(json!({"route":{"pluginId":plugin,"routeId":"main","permission":format!("{plugin}.use"),"prefix":prefix},
                    "destination":{"workloadIdentity":format!("fp.workload.{}", hash()),"candidate":candidate,
                        "image":format!("tracker@sha256:{}", hash())}})).into_response()
            }
            provider if provider.starts_with(ROUTE) => {
                if self.silent.load(Ordering::Acquire) { return std::future::pending().await; }
                let (status, value) = self.destination.lock().unwrap().clone();
                (StatusCode::from_u16(status).unwrap(), Json(value)).into_response()
            }
            _ => StatusCode::NOT_FOUND.into_response(),
        }
    }

    fn asked(&self, path: &str) -> Vec<Value> {
        self.asked.lock().unwrap().iter().filter(|(asked, _)| asked == path).map(|(_, input)| input.clone()).collect()
    }

    /// How often the Registry was asked about the two sides, and the provider about the destination.
    fn questions(&self) -> (usize, usize) { (self.asked(RESOLVE).len(), self.asked(&format!("{ROUTE}/destinations/queue-1")).len()) }
}

async fn start(world: &Arc<World>, administrative: bool) -> Arc<App> {
    let serving = world.clone();
    let router = Router::new().fallback(move |request: Request| serving.clone().serve(request));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin: reqwest::Url = format!("http://{}/", listener.local_addr().unwrap()).parse().unwrap();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let peer = || Peer { origin: origin.clone(), client: reqwest::Client::builder().no_proxy().build().unwrap() };
    let workload = Workload { peer: peer(), candidate: format!("sha256:{}", hash()), image: format!("tracker@sha256:{}", hash()) };
    Arc::new(App { registry: peer(), identity: peer(), authorization: peer(), administration_only: administrative,
        workloads: BTreeMap::from([(format!("fp.workload.{}", hash()), Arc::new(workload))]),
        ..upload::tests::with_provider(Router::new()).await })
}

fn request(method: &str, path: &str, body: Value) -> Request {
    Request::builder().method(method).uri(path).header("host", "fuzzypeanut.example").header("origin", ORIGIN).header("x-fp-organization", "one")
        .header("cookie", format!("__Host-fp_session={}", URL_SAFE_NO_PAD.encode([1; 32])))
        .body(if body.is_null() { Body::empty() } else { Body::from(body.to_string()) }).unwrap()
}

async fn send(app: &Arc<App>, request: Request) -> (u16, Value) {
    use tower::ServiceExt;
    let response = crate::router(app.clone()).oneshot(request).await.unwrap();
    let status = response.status().as_u16();
    (status, serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap_or_default())
}

fn creation() -> Value {
    json!({"requestId":REQUEST,"consumer":MAIL,"provider":TRACKER,"interface":"fp.mail.receiver","major":1,"destinationId":"queue-1","directions":["call"]})
}

async fn create(app: &Arc<App>, body: Value) -> (u16, Value) { send(app, request("POST", "/api/v1/services/grants", body)).await }

async fn confirm(app: &Arc<App>, revision: i64) -> (u16, Value) {
    send(app, request("POST", &format!("/api/v1/admin/connections/{GRANT}/confirm"), json!({"revision":revision}))).await
}

#[tokio::test]
async fn a_request_names_what_the_member_may_open_and_the_installations_that_the_registry_knows() {
    let world = World::new();
    let app = start(&world, false).await;
    let (status, shown) = create(&app, creation()).await;
    assert_eq!((status, &shown["state"], &shown["reason"]), (200, &json!("requested"), &json!("NOT_CONFIRMED")));
    assert!(shown.get("consumerInstallation").is_none() && shown.get("providerInstallation").is_none(), "{shown}");
    let sent = world.asked(GRANTS).pop().unwrap();
    assert_eq!((&sent["consumerInstallation"], &sent["providerInstallation"], &sent["requestId"]), (&json!(1), &json!(3), &json!(REQUEST)));
    // Authorization gets a proof over exactly this command.
    let signed = world.asked("/internal/v1/identity/delegations").into_iter().rfind(|asked| asked["action"] == MANAGE).unwrap();
    assert_eq!(signed["commandDigest"], URL_SAFE_NO_PAD.encode(ring::digest::digest(&ring::digest::SHA256, sent.to_string().as_bytes())));
    assert_eq!(world.questions(), (1, 1));
    // The provider answers this question and can do nothing more with it.
    let asked: Vec<_> = world.asked("/internal/v1/identity/delegations").into_iter().filter(|asked| asked["resourceType"] == "platform.route").collect();
    assert_eq!(asked.iter().map(|asked| &asked["onBehalf"]).collect::<Vec<_>>(), [&json!(false)]);

    for (field, value) in [("requestId", json!("x")), ("consumer", json!(TRACKER)), ("major", json!(0)), ("destinationId", json!("..")),
        ("destinationId", json!("a/b")), ("directions", json!([])), ("directions", json!(["return"])), ("directions", json!(["call", "call"])),
        ("consumerInstallation", json!(7))] {
        let mut wrong = creation();
        wrong[field] = value;
        assert_eq!(create(&app, wrong).await.0, 400, "{field}");
    }
}

#[tokio::test]
async fn a_request_whose_answer_was_lost_is_repeated_as_the_same_command() {
    let world = World::new();
    let app = start(&world, false).await;
    world.lost.store(true, Ordering::Release);
    assert_eq!(create(&app, creation()).await.0, 503);
    let (status, shown) = create(&app, creation()).await;
    assert_eq!((status, &shown["grantId"]), (200, &json!(GRANT)));
    let sent: Vec<_> = world.asked(GRANTS).into_iter().filter(|input| !input.is_null()).collect();
    assert_eq!((sent.len(), &sent[0]), (2, &sent[1]));
}

#[tokio::test]
async fn nobody_requests_a_destination_that_they_cannot_open() {
    let world = World::new();
    let app = start(&world, false).await;
    let with = |field: &str, value: Value| { let mut changed = destination(); changed[field] = value; changed };
    let turned = format!("Support{}", char::from_u32(0x202E).unwrap());
    for (answer, status, code) in [((404, json!({})), 403, None), ((403, json!({})), 403, None), ((500, json!({})), 503, None),
        ((200, with("availability", json!("unavailable"))), 409, Some("DESTINATION_UNAVAILABLE")), ((200, with("destinationId", json!("queue-2"))), 503, None),
        ((200, with("label", json!(turned))), 503, None), ((200, with("label", json!(""))), 503, None)] {
        *world.destination.lock().unwrap() = answer.clone();
        let (got, body) = create(&app, creation()).await;
        assert_eq!((got, body["code"].as_str()), (status, code), "{answer:?}");
    }
    *world.destination.lock().unwrap() = (200, destination());
    world.outsider.store(true, Ordering::Release);
    assert_eq!(create(&app, creation()).await.0, 403);
    world.outsider.store(false, Ordering::Release);
    // Calls back need a consumer that offers them.
    let mut both = creation();
    both["directions"] = json!(["call", "return"]);
    assert_eq!(create(&app, both.clone()).await, (409, json!({"code":"INTERFACE_UNAVAILABLE"})));
    world.sides.lock().unwrap()["consumer"]["returnPath"] = json!("/api/v1/plugins/org.example.mail/routing");
    assert_eq!(create(&app, both).await.0, 200);
    world.sides.lock().unwrap()["consumer"]["active"] = json!(false);
    assert_eq!(create(&app, creation()).await, (409, json!({"code":"CONSUMER_INACTIVE"})));
    assert_eq!(world.asked(GRANTS).into_iter().filter(|input| !input.is_null()).count(), 1);
    // Without the permission neither the Registry nor the provider is asked.
    let before = world.questions();
    world.stranger.store(true, Ordering::Release);
    assert_eq!(create(&app, creation()).await.0, 403);
    assert_eq!(world.questions(), before);
}

#[tokio::test]
async fn only_the_administrative_gateway_confirms_and_reads_the_destination_again() {
    let world = World::new();
    let (application, administration) = (start(&world, false).await, start(&world, true).await);
    assert_eq!(confirm(&application, 1).await.0, 404);
    assert_eq!(send(&application, request("GET", "/api/v1/admin/connections", Value::Null)).await.0, 404);
    assert_eq!(create(&administration, creation()).await.0, 404);
    assert_eq!(confirm(&administration, 2).await, (409, json!({"code":"REVISION_CONFLICT"})));
    *world.destination.lock().unwrap() = (404, json!({}));
    assert_eq!(confirm(&administration, 1).await.0, 403);
    assert!(world.asked(CONFIRM).is_empty());
    *world.destination.lock().unwrap() = (200, destination());
    let (status, shown) = confirm(&administration, 1).await;
    assert_eq!((status, &shown["state"], &shown["revision"]), (200, &json!("valid"), &json!(2)));
    assert_eq!(world.asked(CONFIRM), [json!({"grantId":GRANT,"revision":1,"consumerInstallation":1,"providerInstallation":3})]);
    // A repeat passes the installations that were confirmed, not those of today, and asks nobody about the destination.
    let mut active = grant("active");
    active["revision"] = json!(2);
    *world.grants.lock().unwrap() = json!([active]);
    world.sides.lock().unwrap()["providers"][0]["installation"] = json!(4);
    let before = world.questions();
    confirm(&administration, 1).await;
    assert_eq!(world.asked(CONFIRM).pop(), Some(json!({"grantId":GRANT,"revision":1,"consumerInstallation":1,"providerInstallation":3})));
    assert_eq!(world.questions().1, before.1);
    *world.grants.lock().unwrap() = json!([]);
    assert_eq!(confirm(&administration, 1).await.0, 404);
}

#[tokio::test]
async fn the_origin_the_session_and_the_revision_count_on_both_listeners() {
    for (administrative, base) in [(false, "/api/v1/services/grants"), (true, "/api/v1/admin/connections")] {
        let world = World::new();
        let app = start(&world, administrative).await;
        let path = format!("{base}/{GRANT}?revision=1");
        let without = |name: &'static str, value: Option<&'static str>| {
            let mut changed = request("DELETE", &path, Value::Null);
            changed.headers_mut().remove(name);
            if let Some(value) = value { changed.headers_mut().insert(name, value.parse().unwrap()); }
            changed
        };
        assert_eq!(send(&app, without("origin", None)).await.0, 403);
        assert_eq!(send(&app, without("origin", Some("https://other.example"))).await.0, 403);
        assert_eq!(send(&app, without("cookie", None)).await.0, 401);
        assert_eq!(send(&app, without("x-fp-organization", None)).await.0, 400);
        for wrong in [format!("{base}/{GRANT}"), format!("{base}/{GRANT}?revision=0"), format!("{base}/{GRANT}?revision=1&x=1"),
            format!("{base}/{}?revision=1", GRANT.replace('-', ""))] {
            assert_eq!(send(&app, request("DELETE", &wrong, Value::Null)).await.0, 400, "{wrong}");
        }
        assert!(world.asked(WITHDRAW).is_empty());
        let (status, shown) = send(&app, request("DELETE", &path, Value::Null)).await;
        assert_eq!((status, &shown["state"], &shown["reason"]), (200, &json!("withdrawn"), &json!("GRANT_WITHDRAWN")));
        assert_eq!(send(&app, request("DELETE", &format!("{base}/{GRANT}?revision=9"), Value::Null)).await, (409, json!({"code":"REVISION_CONFLICT"})));
        // A withdrawal needs neither the Registry nor the provider.
        assert_eq!(world.questions(), (0, 0));
    }
}

#[tokio::test]
async fn the_list_shows_names_and_labels_and_does_not_wait_for_a_silent_provider() {
    let world = World::new();
    *world.grants.lock().unwrap() = json!([grant("active"), grant("setAside")]);
    let app = start(&world, true).await;
    let list = || request("GET", "/api/v1/admin/connections", Value::Null);
    let (status, found) = send(&app, list()).await;
    assert_eq!(status, 200);
    let (first, second) = (&found["connections"][0], &found["connections"][1]);
    assert_eq!((&first["consumerName"], &first["providerName"], &first["destinationLabel"]), (&json!("Mail"), &json!(TRACKER), &json!("Support")));
    assert!(world.asked("/internal/v1/identity/delegations").iter().all(|asked| asked["resourceType"] != "platform.route" || asked["onBehalf"] == false));
    assert_eq!((&first["grant"]["state"], &second["grant"]["state"], &second["grant"]["reason"]), (&json!("valid"), &json!("paused"), &json!("SET_ASIDE")));
    assert_eq!(first.get("requesterName"), None);
    let named = async |name: &str| {
        *world.names.lock().unwrap() = json!({"33333333-3333-4333-8333-333333333333":name});
        send(&app, list()).await.1["connections"][0]["requesterName"].clone()
    };
    assert_eq!(named("Ada Example").await, "Ada Example");
    // A name that could deceive the reader is not shown. The ID is there in any case.
    assert_eq!(named("Ada\u{202e}elpmaxE").await, Value::Null);
    world.silent.store(true, Ordering::Release);
    let (status, found) = send(&app, list()).await;
    assert_eq!((status, found["connections"][0].get("destinationLabel")), (200, None));
    world.stranger.store(true, Ordering::Release);
    assert_eq!(send(&app, list()).await.0, 403);
}

#[tokio::test]
async fn a_member_sees_the_providers_that_they_may_use_without_the_permission_to_connect() {
    let world = World::new();
    world.stranger.store(true, Ordering::Release);
    let app = start(&world, false).await;
    let browse = |query: &str| request("GET", &format!("/api/v1/services/providers?{query}"), Value::Null);
    let query = format!("consumer={MAIL}&interface=fp.mail.receiver&major=1");
    assert_eq!(send(&app, browse(&query)).await, (200, json!({"providers":[{"pluginId":TRACKER,"name":"Tracker","version":"1.0.0","path":ROUTE,
        "operations":[{"method":"GET","path":"/destinations/{id}"}]}]})));
    for wrong in ["consumer=a&interface=b", "consumer=a&interface=b&major=0", "consumer=a&interface=b&major=1&x=1"] {
        assert_eq!(send(&app, browse(wrong)).await.0, 400, "{wrong}");
    }
    for name in [json!(format!("Tracker{}", char::from_u32(0x202E).unwrap())), json!("Tra\ncker"), Value::Null] {
        world.sides.lock().unwrap()["providers"][0]["name"] = name;
        assert_eq!(send(&app, browse(&query)).await.1["providers"][0]["name"], TRACKER);
    }
    world.sides.lock().unwrap()["providers"][0]["selected"] = json!(false);
    assert_eq!(send(&app, browse(&query)).await, (200, json!({"providers":[]})));
    world.sides.lock().unwrap()["consumer"].as_object_mut().unwrap().remove("use");
    assert_eq!(send(&app, browse(&query)).await.0, 403);
    world.outsider.store(true, Ordering::Release);
    assert_eq!(send(&app, browse(&query)).await.0, 403);
}
