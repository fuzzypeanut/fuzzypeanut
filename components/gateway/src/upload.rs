//! Request bodies that the Gateway keeps until it has all of them. The proof that goes with one lives for seconds and is
//! made after the last byte. So a slow upload holds memory for minutes.
use super::{IDLE_LIMIT, INVALID, Result};
use axum::{body::{Body, BodyDataStream, HttpBody}, http::StatusCode};
use futures_util::StreamExt;
use std::time::Duration;
use tokio::time::{Instant, timeout_at};

/// What a client can send before the Gateway asks who it is. Anything larger or slower needs access first, and then has
/// one of the slots for uploads, which are limited for each member.
const UNKNOWN_SIZE: usize = 256 * 1024;
/// The same for a request that has no slot at that time, so that their number is not limited.
pub(crate) const UNCOUNTED_SIZE: usize = 16 * 1024;

#[derive(Clone, Copy)]
pub(crate) struct Pace {
    /// What came with the head of the request may still be on its way through the server. Anything later is slow.
    unknown: Duration,
    /// How long a client with access may send nothing.
    idle: Duration,
    /// How long a body can take in all. Five minutes are enough for the largest one at 14 KB each second.
    total: Duration,
    /// How long a client can take for an answer that is held whole.
    pub(crate) held: Duration,
    /// How long an application can work before its answer begins. The longest known work, an assistant's in Mail, takes
    /// up to four minutes.
    pub(crate) answer: Duration,
}

pub(crate) const PACE: Pace = Pace { unknown: Duration::from_millis(20), idle: IDLE_LIMIT, total: Duration::from_secs(300),
    held: Duration::from_secs(600), answer: Duration::from_secs(300) };

pub(crate) struct Upload {
    pace: Pace,
    limit: usize,
    /// What arrives before the Gateway asks.
    unknown: usize,
    stream: BodyDataStream,
    /// What the client announced, as far as it is allowed.
    size: usize,
    data: Vec<u8>,
    started: Instant,
}

impl Upload {
    pub(crate) fn new(body: Body, pace: Pace, limit: usize) -> Self {
        let size = body.size_hint().lower().min(limit as u64) as usize;
        Self { pace, limit, unknown: UNKNOWN_SIZE, stream: body.into_data_stream(), size, data: Vec::new(), started: Instant::now() }
    }

    /// For a request without a slot.
    pub(crate) fn uncounted(self) -> Self {
        Self { unknown: UNCOUNTED_SIZE, ..self }
    }

    /// Takes the next part of the body. `false`: that was the end.
    async fn part(&mut self, until: Instant) -> Result<bool> {
        match timeout_at(until, self.stream.next()).await.map_err(|_| StatusCode::REQUEST_TIMEOUT)? {
            Some(Ok(part)) if self.data.len() + part.len() > self.limit => Err(StatusCode::PAYLOAD_TOO_LARGE),
            Some(Ok(part)) => {
                self.data.extend_from_slice(&part);
                Ok(true)
            }
            Some(Err(_)) => Err(INVALID),
            None => Ok(false),
        }
    }

    /// Reads a body that is small and arrives at once, like almost every request. `false`: there is more to come.
    pub(crate) async fn small(&mut self) -> Result<bool> {
        while self.data.len() <= self.unknown {
            match self.part(self.started + self.pace.unknown).await {
                Ok(true) => {}
                Ok(false) => return Ok(true),
                Err(StatusCode::REQUEST_TIMEOUT) => return Ok(false),
                Err(error) => return Err(error),
            }
        }
        Ok(false)
    }

    /// Reads the rest, for a client that has access.
    pub(crate) async fn rest(&mut self) -> Result<()> {
        self.data.reserve_exact(self.size.saturating_sub(self.data.len()));
        while self.part((Instant::now() + self.pace.idle).min(self.started + self.pace.total)).await? {}
        Ok(())
    }

    pub(crate) fn into_data(self) -> Vec<u8> {
        self.data
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::{PACE, Pace};
    use crate::{*, places::STRANGERS};
    use axum::{Json, body::to_bytes, routing::post};
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

    const ORIGIN: &str = "https://fuzzypeanut.example";

    /// Every service that the Gateway asks, in one server: which sessions exist, whether policy still allows them, and how many proofs Identity has issued.
    #[derive(Default)]
    struct World {
        accounts: Mutex<BTreeMap<String, Uuid>>,
        withdrawn: AtomicBool,
        proofs: AtomicU64,
        /// Requests that reached the application.
        served: AtomicU64,
        /// Audit has as many exports as it allows.
        full: AtomicBool,
        /// Readiness proofs that Identity was asked about, whether it has withdrawn the workload's key, and whether it
        /// has stopped answering.
        readiness: AtomicU64,
        key_withdrawn: AtomicBool,
        silent: AtomicBool,
    }

    const EXPORT: usize = 8 * 1024 * 1024;

    fn handle(seed: u8) -> String { URL_SAFE_NO_PAD.encode([seed; 32]) }

    fn signer() -> Signer {
        let key = Ed25519KeyPair::from_seed_unchecked(&[7; 32]).unwrap();
        Signer { issuer: "fp.gateway".into(), key_id: "test".into(), key }
    }

    fn binding() -> Value {
        let hash = "a".repeat(64);
        json!({"route":{"pluginId":"org.example.files","routeId":"personal","permission":"org.example.files.personal",
            "prefix":"/api/v1/plugins/org.example.files"},"destination":{"workloadIdentity":format!("fp.workload.{hash}"),
            "candidate":format!("sha256:{hash}"),"image":format!("files@sha256:{hash}")}})
    }

    async fn services(world: Arc<World>) -> SocketAddr {
        let (delegating, looking, admitting) = (world.clone(), world.clone(), world.clone());
        let (checking, exporting, proving, serving) = (world.clone(), world.clone(), world.clone(), world);
        let router = Router::new()
            .route("/internal/v1/registry/routes/resolve", post(|| async { Json(binding()) }))
            .route("/internal/v1/identity/delegations", post(move |Json(input): Json<Value>| async move {
                if delegating.silent.load(Ordering::Acquire) { std::future::pending::<()>().await; }
                let account = delegating.accounts.lock().unwrap().get(input["handle"].as_str().unwrap()).copied();
                let account = account.ok_or(StatusCode::UNAUTHORIZED)?;
                let number = delegating.proofs.fetch_add(1, Ordering::AcqRel) + 1;
                let claims = json!({"sub":account.to_string(),"number":number});
                Ok::<_, StatusCode>(Json(json!({"proof":format!("e30.{}.c2ln", URL_SAFE_NO_PAD.encode(claims.to_string()))})))
            }))
            .route("/internal/v1/identity/sessions/revoke", post(|| async { StatusCode::NO_CONTENT }))
            .route("/internal/v1/identity/sessions/lookup", post(move |Json(input): Json<Value>| async move {
                let account = looking.accounts.lock().unwrap().get(input["handle"].as_str().unwrap()).copied();
                account.map(|account| Json(json!({"actorId":account.to_string()}))).ok_or(StatusCode::UNAUTHORIZED)
            }))
            .route("/internal/v1/registry/capabilities/provider", post(|| async {
                let binding = binding();
                Json(json!({"pluginId":binding["route"]["pluginId"],"path":binding["route"]["prefix"],
                    "candidate":binding["destination"]["candidate"]}))
            }))
            // A device's password is the handle of its member here. Each check is one of the proofs.
            .route("/internal/v1/identity/devices/access", post(move |headers: HeaderMap, Json(input): Json<Value>| async move {
                if admitting.silent.load(Ordering::Acquire) { std::future::pending::<()>().await; }
                // Only a repeated check may say that it is one.
                if headers.contains_key("x-fp-recheck") != (input["recheck"] == true) { return Err(StatusCode::BAD_REQUEST); }
                let account = admitting.accounts.lock().unwrap().get(input["password"].as_str().unwrap()).copied();
                let account = account.ok_or(StatusCode::UNAUTHORIZED)?;
                if input["route"].is_null() { return Ok(Json(json!({"organization":"one"}))); }
                let number = admitting.proofs.fetch_add(1, Ordering::AcqRel) + 1;
                let claims = json!({"sub":account.to_string(),"number":number});
                Ok::<_, StatusCode>(Json(json!({"organization":"one",
                    "proof":format!("e30.{}.c2ln", URL_SAFE_NO_PAD.encode(claims.to_string()))})))
            }))
            // No application here has settings that a member may change.
            .route("/internal/v1/registry/applications", post(|| async { Json(json!({"routes":[]})) }))
            .route("/api/v1/authorization/check", post(move || async move {
                Json(json!({"decision":if checking.withdrawn.load(Ordering::Acquire) { "deny" } else { "allow" }}))
            }))
            .route("/.well-known/fp/readiness", post(|| async { Json(json!({"proof":"ready"})) }))
            .route("/api/v1/audit/records/export", axum::routing::get(move || async move {
                exporting.served.fetch_add(1, Ordering::AcqRel);
                if exporting.full.load(Ordering::Acquire) { return StatusCode::TOO_MANY_REQUESTS.into_response(); }
                vec![b'\n'; EXPORT].into_response()
            }))
            .route("/internal/v1/identity/workloads/readiness-proof", post(move |Json(input): Json<Value>| async move {
                proving.readiness.fetch_add(1, Ordering::AcqRel);
                if proving.silent.load(Ordering::Acquire) { std::future::pending::<()>().await; }
                if proving.key_withdrawn.load(Ordering::Acquire) { Err(StatusCode::UNAUTHORIZED) } else { Ok(Json(input)) }
            }))
            // The application answers with what it received, and the number of the proof it came with.
            .fallback(move |request: Request| async move {
                let proof = unique_header(request.headers(), "authorization").unwrap().rsplit('.').nth(1).unwrap().to_owned();
                let claims: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(proof).unwrap()).unwrap();
                serving.served.fetch_add(1, Ordering::AcqRel);
                if request.uri().path().ends_with("/silent") { std::future::pending::<()>().await; }
                if request.uri().path().ends_with("/large") { return vec![b'x'; EXPORT].into_response(); }
                let body = to_bytes(request.into_body(), REQUEST_LIMIT).await.unwrap();
                Json(json!({"size":body.len(),"proof":claims["number"]})).into_response()
            })
            .layer(axum::extract::DefaultBodyLimit::disable());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        address
    }

    /// The Gateway in front of a credential provider.
    pub(crate) async fn with_provider(router: Router) -> App {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}/", listener.local_addr().unwrap()).parse().unwrap();
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let provider = Peer { origin, client: Client::builder().no_proxy().build().unwrap() };
        App { local_auth: Some(provider), ..app(Arc::default()).await }
    }

    async fn app(world: Arc<World>) -> App {
        let origin: Url = format!("http://{}/", services(world).await).parse().unwrap();
        let peer = || Peer { origin: origin.clone(), client: Client::builder().no_proxy().build().unwrap() };
        let destination = &binding()["destination"];
        let text = |name: &str| destination[name].as_str().unwrap().to_owned();
        let workload = Workload { peer: peer(), candidate: text("candidate"), image: text("image") };
        App { public_origin: ORIGIN.into(), application_origin: None, administration_only: false, registry: peer(),
            identity: peer(), authorization: peer(), registry_key: signer(), identity_key: signer(),
            service_key: Some(signer()), services_identity_file: None, calls: Arc::default(),
            workloads: BTreeMap::from([(text("workloadIdentity"), Arc::new(workload))]), dynamic: None,
            places: places::Places::new(), adapters: places::Adapters::new(),
            streams: Streams::new(WEBDAV), uploads: Streams::new(UPLOADS), answers: Streams::new(ANSWERS),
            exports: Streams::new(EXPORTS), held: Streams::new(held::HELD), pages: held::Pages::default(),
            modules: held::Modules::default(), readiness: readiness::Checks::default(), pace: TEST, local_auth: None, local_provider_id: None,
            federation: BTreeMap::new(), federated_account_linking: false, federated_account_migration: false,
            federated_account_unlinking: false, provider_administration: false, audit: None, session_key: Some(signer()),
            session_revocation_key: Some(signer()), membership_key: None, account_administration_key: None, local_enrollment: false,
            account_role_administration: false, authentication_policy_administration: false, registry_catalog_key: None,
            registry_uninstall_target: None, registry_package_admission: false, controller_input_key: None, certificates_expire_at: None }
    }

    fn request(handle: &str, body: Body) -> Request {
        Request::builder().method("PUT").uri("/api/v1/plugins/org.example.files/upload").header("origin", ORIGIN)
            .header("x-fp-organization", "one").header("cookie", format!("__Host-fp_session={handle}")).body(body).unwrap()
    }

    /// A world with one member for each seed below COUNT, and the Gateway in front of it.
    async fn members(count: u8) -> (Arc<World>, Arc<App>) {
        let world = Arc::new(World::default());
        for seed in 0..count { world.accounts.lock().unwrap().insert(handle(seed), Uuid::new_v4()); }
        let app = Arc::new(app(world.clone()).await);
        (world, app)
    }

    /// COUNT parts of SIZE bytes, one after each PAUSE, and then the end or, with STALL, silence.
    fn parts(count: usize, size: usize, pause: Duration, stall: bool) -> Body {
        Body::from_stream(stream::unfold(0, move |sent| async move {
            if sent == count {
                if stall { std::future::pending::<()>().await; }
                return None;
            }
            tokio::time::sleep(pause).await;
            Some((Ok::<_, io::Error>(Bytes::from(vec![7; size])), sent + 1))
        }))
    }

    async fn answer(app: &Arc<App>, seed: u8, body: Body) -> (StatusCode, Value) {
        let response = proxy(State(app.clone()), request(&handle(seed), body)).await;
        let status = response.status();
        (status, serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap())
    }

    /// Real sockets need real time, so the limits are shorter here.
    const TEST: Pace = Pace { unknown: PACE.unknown, idle: Duration::from_secs(1), total: Duration::from_secs(4),
        held: PACE.held, answer: Duration::from_secs(4) };
    const TICK: Duration = Duration::from_millis(100);
    /// What Files sends for one part of a file.
    const PART: usize = 4_128_768;

    #[tokio::test]
    async fn a_slow_but_steady_upload_arrives_with_a_proof_made_after_its_last_byte() {
        let (world, app) = members(1).await;
        let start = Instant::now();
        // Longer than the limit for silence, in 28 parts.
        let sending = tokio::spawn({ let app = app.clone(); async move { answer(&app, 0, parts(28, PART / 28, TICK, false)).await } });
        tokio::time::sleep(TICK * 20).await;
        let before = world.proofs.load(Ordering::Acquire);
        let (status, reply) = sending.await.unwrap();
        assert_eq!((status, &reply["size"]), (StatusCode::OK, &json!(PART)));
        assert!(start.elapsed() > TEST.idle * 2);
        assert_eq!((before, &reply["proof"]), (1, &json!(2)));
        tokio::time::sleep(TICK).await;
        assert_eq!((app.places.free(), app.uploads.all.available_permits()), ((64, STRANGERS), UPLOADS.all));
    }

    #[tokio::test]
    async fn without_the_right_no_answer_tells_which_plugins_are_installed() {
        let (world, app) = members(1).await;
        let app = Arc::new(App { administration_only: true, registry_catalog_key: Some(signer()),
            ..Arc::into_inner(app).unwrap() });
        let ask = |plugin: &'static str| {
            let body = json!({"kind":"replaceActions","plugin":plugin,"candidate":"sha256:1"}).to_string();
            let request = Request::builder().method("PUT").uri("/api/v1/admin/application-actions")
                .header("host", "fuzzypeanut.example").header("origin", ORIGIN).header("x-fp-organization", "one")
                .header("if-match", "\"1\"").header("idempotency-key", Uuid::new_v4().to_string())
                .header("cookie", format!("__Host-fp_session={}", handle(0))).body(Body::from(body)).unwrap();
            browser::admin_policy(State(app.clone()), request)
        };
        world.withdrawn.store(true, Ordering::Release);
        for plugin in ["org.example.files", "org.example.absent"] {
            assert_eq!(ask(plugin).await.err(), Some(DENIED));
        }
        assert_eq!(world.served.load(Ordering::Acquire), 0, "nobody asked the Registry");
        // With the right, the Registry is asked. The one here names no release, so the answer is refused.
        world.withdrawn.store(false, Ordering::Release);
        assert_eq!(ask("org.example.files").await.err(), Some(StatusCode::CONFLICT));
        assert_eq!(world.served.load(Ordering::Acquire), 1);
    }

    fn access(app: &Arc<App>, seed: u8) -> Access {
        Access { app: app.clone(), org: "one".into(), method: axum::http::Method::GET, handle: handle(seed), capability: None,
            path: "/api/v1/plugins/org.example.files/x".into() }
    }

    #[tokio::test]
    async fn members_share_the_readiness_check_and_nothing_else() {
        let (world, app) = members(3).await;
        let checks = (0..30).map(|number| { let app = app.clone(); async move { access(&app, number % 3).check(&binding()).await.map(|_| ()) } });
        assert!(futures_util::future::join_all(checks).await.iter().all(Result::is_ok));
        assert_eq!((world.readiness.load(Ordering::Acquire), world.proofs.load(Ordering::Acquire)), (1, 30));
        // Neither a member without a session nor a withdrawn permission profits from it.
        assert_eq!(access(&app, 99).check(&binding()).await.err(), Some(DENIED));
        world.withdrawn.store(true, Ordering::Release);
        assert_eq!(access(&app, 0).check(&binding()).await.err(), Some(DENIED));
        world.withdrawn.store(false, Ordering::Release);
        // The connection test of an administrator makes its own check.
        assert_eq!(world.readiness.load(Ordering::Acquire), 1);
        assert_eq!(access(&app, 0).ready(&binding()).await, Ok(()));
        world.key_withdrawn.store(true, Ordering::Release);
        assert_eq!((access(&app, 0).ready(&binding()).await, world.readiness.load(Ordering::Acquire)), (Err(DENIED), 3));
    }

    #[tokio::test]
    async fn a_withdrawn_readiness_key_is_noticed_after_a_second() {
        let (world, app) = members(1).await;
        let start = Instant::now();
        assert!(access(&app, 0).check(&binding()).await.is_ok());
        world.key_withdrawn.store(true, Ordering::Release);
        tokio::time::sleep_until(start + Duration::from_millis(1100)).await;
        for _ in 0..2 { assert_eq!(access(&app, 0).check(&binding()).await.err(), Some(DENIED)); }
        world.key_withdrawn.store(false, Ordering::Release);
        assert!(access(&app, 0).check(&binding()).await.is_ok());
    }

    #[tokio::test]
    async fn a_transfer_ends_in_five_seconds_when_the_key_is_withdrawn_and_identity_stops() {
        let (world, app) = members(1).await;
        assert!(access(&app, 0).check(&binding()).await.is_ok());
        let withdrawn = Instant::now();
        world.key_withdrawn.store(true, Ordering::Release);
        // The transfer's last successful check uses the readiness from before the withdrawal, as late as it can.
        tokio::time::sleep(Duration::from_millis(800)).await;
        let (_, last) = access(&app, 0).check(&binding()).await.unwrap();
        assert!(last.since <= withdrawn && last.due > withdrawn + CHECK_INTERVAL);
        world.silent.store(true, Ordering::Release);
        tokio::time::sleep_until(last.due).await;
        let (access, binding) = (access(&app, 0), binding());
        assert_eq!(recheck(last, || access.check(&binding)).await.err(), Some(UNAVAILABLE));
        assert!(withdrawn.elapsed() < Duration::from_secs(5), "{:?}", withdrawn.elapsed());
        assert!(withdrawn.elapsed() > Duration::from_secs(4), "{:?}", withdrawn.elapsed());
    }

    #[tokio::test]
    async fn a_device_transfer_admitted_on_a_shared_check_ends_in_five_seconds_too() {
        use crate::carddav::{Dav, serve};
        let ended = |dav: Dav, path: &'static str| async move {
            let (world, app) = members(1).await;
            assert!(access(&app, 0).check(&binding()).await.is_ok());
            let withdrawn = Instant::now();
            world.key_withdrawn.store(true, Ordering::Release);
            tokio::time::sleep(Duration::from_millis(800)).await;
            let login = base64::engine::general_purpose::STANDARD.encode(format!("{}:{}", Uuid::new_v4(), handle(0)));
            let response = serve(app.clone(), dav, Request::builder().uri(path).header("authorization", format!("Basic {login}"))
                .body(Body::empty()).unwrap()).await.unwrap();
            assert_eq!((response.status(), world.readiness.load(Ordering::Acquire)), (StatusCode::OK, 1), "the shared check admitted it");
            world.silent.store(true, Ordering::Release);
            // A client that takes the answer too slowly to have it all before the end.
            let (mut body, mut size) = (response.into_body().into_data_stream(), 0);
            while let Some(Ok(piece)) = futures_util::StreamExt::next(&mut body).await {
                size += piece.len();
                tokio::time::sleep(TICK / 2).await;
            }
            assert!(size < EXPORT, "the whole answer arrived");
            withdrawn.elapsed()
        };
        // Files streams both ways from the start; Contacts takes the request first.
        let (files, contacts) = tokio::join!(ended(Dav::Files, "/dav/webdav/large"), ended(Dav::Contacts, "/dav/carddav/books/large"));
        for time in [files, contacts] { assert!((Duration::from_secs(4)..Duration::from_secs(5)).contains(&time), "{files:?} {contacts:?}"); }
    }

    #[tokio::test]
    async fn a_silent_upload_and_an_endless_one_are_stopped() {
        let (world, app) = members(1).await;
        // Silence after five parts, and a part of one byte each time just before the limit for silence.
        for (body, limit) in [(parts(5, 1000, TICK, true), TICK * 5 + TEST.idle), (parts(1000, 1, TEST.idle / 2, false), TEST.total)] {
            let start = Instant::now();
            assert_eq!(answer(&app, 0, body).await, (StatusCode::REQUEST_TIMEOUT, json!({"code":"OPERATION_NOT_DISPATCHED"})));
            assert!((limit..limit + TICK * 8).contains(&start.elapsed()), "{:?} for {limit:?}", start.elapsed());
        }
        assert_eq!((world.served.load(Ordering::Acquire), app.uploads.all.available_permits()), (0, UPLOADS.all));
        assert_eq!((PACE.idle.as_secs(), PACE.total.as_secs()), (30, 300));
    }

    #[tokio::test]
    async fn one_member_cannot_take_the_slots_of_others() {
        let (_, app) = members(2).await;
        let slow = |seed: u8| { let app = app.clone(); tokio::spawn(async move { answer(&app, seed, parts(25, 1000, TICK, false)).await }) };
        let held: Vec<_> = (0..UPLOADS.account).map(|_| slow(0)).collect();
        tokio::time::sleep(TICK * 6).await;
        assert_eq!((app.places.free(), app.uploads.all.available_permits()), ((64, STRANGERS), UPLOADS.all - UPLOADS.account));
        assert_eq!(slow(0).await.unwrap(), (StatusCode::SERVICE_UNAVAILABLE, json!({"code":"OPERATION_NOT_DISPATCHED"})));
        // The same member can still work, and another one can upload.
        assert_eq!(answer(&app, 0, Body::from("small")).await.0, StatusCode::OK);
        assert_eq!(slow(1).await.unwrap().0, StatusCode::OK);
        for upload in held { assert_eq!(upload.await.unwrap().0, StatusCode::OK); }
    }

    #[tokio::test]
    async fn an_upload_during_which_access_was_withdrawn_never_reaches_the_application() {
        let (world, app) = members(1).await;
        let sending = tokio::spawn({ let app = app.clone(); async move { answer(&app, 0, parts(20, 1000, TICK, false)).await } });
        tokio::time::sleep(TICK * 10).await;
        assert_eq!(app.uploads.all.available_permits(), UPLOADS.all - 1);
        world.withdrawn.store(true, Ordering::Release);
        assert_eq!(sending.await.unwrap(), (StatusCode::FORBIDDEN, json!({"code":"OPERATION_DENIED"})));
        assert_eq!(world.served.load(Ordering::Acquire), 0);
    }

    #[tokio::test]
    async fn a_client_without_a_session_holds_a_slot_only_for_a_moment() {
        let (world, app) = members(1).await;
        // A slow one, and one that sends a lot at once.
        for body in [parts(1000, 1, TICK, false), parts(1, PART, Duration::ZERO, true)] {
            let start = Instant::now();
            assert_eq!(answer(&app, 99, body).await, (StatusCode::FORBIDDEN, json!({"code":"OPERATION_DENIED"})));
            assert!(start.elapsed() < TEST.idle, "{:?}", start.elapsed());
        }
        assert_eq!((world.served.load(Ordering::Acquire), app.places.free(), app.uploads.all.available_permits()), (0, (64, STRANGERS), UPLOADS.all));
    }

    #[tokio::test]
    async fn a_large_or_slow_request_to_the_administration_needs_access_first() {
        let (world, _) = members(1).await;
        let mut app = app(world).await;
        app.administration_only = true;
        let app = Arc::new(app);
        let settings = |seed: u8, body: Body| {
            let request = Request::builder().method("PUT").uri("/api/v1/admin/application-settings/organization/org.example.files")
                .header("host", "fuzzypeanut.example").header("origin", ORIGIN).header("content-type", "application/json")
                .header("x-fp-organization", "one").header("cookie", format!("__Host-fp_session={}", handle(seed))).body(body).unwrap();
            crate::browser::settings::manage(State(app.clone()),
                axum::extract::Path(("organization".into(), "org.example.files".into())), request)
        };
        let admission = |seed: u8, body: Body| {
            let app = app.clone();
            async move { crate::browser::member_body(&app, &handle(seed), "one", body, 256 * 1024).await }
        };
        for body in [|| parts(1000, 1, TICK, false), || parts(1, 200 * 1024, Duration::ZERO, true)] {
            let start = Instant::now();
            assert_eq!(admission(99, body()).await.unwrap_err(), DENIED);
            assert!(start.elapsed() < TEST.idle, "{:?}", start.elapsed());
        }
        for body in [|| parts(1000, 1, TICK, false), || parts(1, PART, Duration::ZERO, true)] {
            let start = Instant::now();
            // Without a session, and with one that may not change settings.
            assert_eq!(settings(99, body()).await.status(), StatusCode::UNAUTHORIZED);
            assert_eq!(settings(0, body()).await.status(), DENIED);
            assert!(start.elapsed() < TEST.idle, "{:?}", start.elapsed());
        }
        assert_eq!((app.places.free(), app.uploads.all.available_permits()), ((64, STRANGERS), UPLOADS.all));
        // A member's slow request arrives, and holds a slot for uploads until it ends.
        let (data, slots) = admission(0, parts(20, 1000, TICK, false)).await.unwrap();
        assert_eq!((data.len(), app.uploads.all.available_permits()), (20_000, UPLOADS.all - 1));
        drop(slots);
        assert_eq!(admission(0, parts(1, 256 * 1024 + 1, Duration::ZERO, false)).await.unwrap_err(), INVALID);
        assert!(admission(99, Body::from("small")).await.unwrap().1.is_empty());
    }

    #[tokio::test]
    async fn a_contact_or_an_event_on_a_slow_line_arrives() {
        use crate::carddav::{Dav, serve};
        let (world, app) = members(1).await;
        let put = |dav: Dav, path: &str, seed: u8, body: Body| {
            let login = base64::engine::general_purpose::STANDARD.encode(format!("{}:{}", Uuid::new_v4(), handle(seed)));
            serve(app.clone(), dav, Request::builder().method("PUT").uri(path).header("authorization", format!("Basic {login}"))
                .body(body).unwrap())
        };
        let (contact, event) = ((Dav::Contacts, "/dav/carddav/books/personal/a.vcf"), (Dav::Calendar, "/dav/caldav/calendars/personal/a.ics"));
        for (dav, path) in [contact, event] {
            // As large as a contact with a photo may be, for longer than the services have for an answer.
            let first = world.proofs.load(Ordering::Acquire);
            let response = put(dav, path, 0, parts(25, 8192, TICK, false)).await.unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            let reply: Value = serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap();
            assert_eq!(reply, json!({"size":25 * 8192,"proof":first + 2}));
            // One that arrives at once needs one proof.
            assert_eq!(put(dav, path, 0, Body::from(vec![7; 200_000])).await.unwrap().status(), StatusCode::OK);
            assert_eq!(world.proofs.load(Ordering::Acquire), first + 3);
            assert_eq!(put(dav, path, 0, Body::from(vec![7; 256 * 1024 + 1])).await.unwrap_err(), StatusCode::PAYLOAD_TOO_LARGE);
            assert_eq!(put(dav, path, 0, parts(1, 1, TICK, true)).await.unwrap_err(), StatusCode::REQUEST_TIMEOUT);
            // Without a valid password nothing of the body is waited for.
            let start = Instant::now();
            assert_eq!(put(dav, path, 99, parts(1, 1, TICK, true)).await.unwrap().status(), StatusCode::UNAUTHORIZED);
            assert!(start.elapsed() < TICK * 2, "{:?}", start.elapsed());
        }
        let served = world.served.load(Ordering::Acquire);
        let sending = tokio::spawn(put(contact.0, contact.1, 0, parts(20, 1000, TICK, false)));
        tokio::time::sleep(TICK * 10).await;
        assert_eq!((app.places.free(), app.uploads.all.available_permits()), ((64, STRANGERS), UPLOADS.all - 1));
        world.withdrawn.store(true, Ordering::Release);
        assert_eq!(sending.await.unwrap().unwrap_err(), DENIED);
        assert_eq!((world.served.load(Ordering::Acquire), app.uploads.all.available_permits()), (served, UPLOADS.all));
    }

    #[tokio::test]
    async fn an_application_that_never_answers_loses_its_slot() {
        let (_, app) = members(1).await;
        let start = Instant::now();
        let mut silent = request(&handle(0), Body::empty());
        *silent.uri_mut() = "/api/v1/plugins/org.example.files/silent".parse().unwrap();
        assert_eq!(proxy(State(app.clone()), silent).await.status(), StatusCode::GATEWAY_TIMEOUT);
        assert!((TEST.answer..TEST.answer * 2).contains(&start.elapsed()), "{:?}", start.elapsed());
        assert_eq!(app.answers.all.available_permits(), ANSWERS.all);
    }

    #[tokio::test]
    async fn one_member_cannot_hold_every_answer() {
        let (world, app) = members(2).await;
        let mut open = Vec::new();
        for _ in 0..ANSWERS.account {
            let response = proxy(State(app.clone()), request(&handle(0), Body::from("small"))).await;
            assert_eq!(response.status(), StatusCode::OK);
            // Nobody reads it yet.
            open.push(response);
        }
        assert_eq!((app.places.free(), app.answers.all.available_permits()), ((64, STRANGERS), ANSWERS.all - ANSWERS.account));
        // Refused before the application gets the request.
        assert_eq!(answer(&app, 0, Body::from("small")).await, (StatusCode::SERVICE_UNAVAILABLE, json!({"code":"OPERATION_NOT_DISPATCHED"})));
        assert_eq!(answer(&app, 1, Body::from("small")).await.0, StatusCode::OK);
        // One that ends soon makes room for the next.
        let waiting = tokio::spawn({ let app = app.clone(); async move { answer(&app, 0, Body::from("small")).await } });
        tokio::time::sleep(TICK * 2).await;
        let before = world.proofs.load(Ordering::Acquire);
        open.pop();
        // The application gets a proof that was made after the wait.
        let (status, reply) = waiting.await.unwrap();
        assert_eq!(status, StatusCode::OK);
        // The checks of the open answers make proofs too, so it need not be the very next one.
        assert!(reply["proof"].as_u64().unwrap() > before as u64, "{reply} after {before}");
        open.clear();
        tokio::time::sleep(TICK).await;
        assert_eq!(answer(&app, 0, Body::from("small")).await.0, StatusCode::OK);
    }

    #[tokio::test]
    async fn clients_without_a_session_do_not_take_the_places_of_members() {
        let (world, app) = members(2).await;
        assert_eq!(answer(&app, 0, Body::from("small")).await.0, StatusCode::OK);
        assert_eq!(app.places.account(&handle(0)), world.accounts.lock().unwrap().get(&handle(0)).copied());
        // Each of them comes back at once, with a body that never ends.
        let flood: Vec<_> = (0..300).map(|_| tokio::spawn({ let app = app.clone(); async move {
            loop { answer(&app, 99, parts(1, 1, Duration::ZERO, true)).await; }
        } })).collect();
        tokio::time::sleep(TICK * 5).await;
        assert_eq!(app.places.free(), (64, 0));
        for _ in 0..20 { assert_eq!(answer(&app, 0, Body::from("small")).await.0, StatusCode::OK); }
        // One whom the Gateway does not know yet waits for a turn.
        assert_eq!(answer(&app, 1, Body::from("small")).await.0, StatusCode::OK);
        for client in flood { client.abort(); }
        // A session that ended is a stranger's again.
        let mut leaving = request(&handle(1), Body::empty());
        leaving.headers_mut().remove("x-fp-organization");
        assert!(app.places.account(&handle(1)).is_some());
        assert_eq!(crate::browser::logout(State(app.clone()), leaving).await.unwrap().status(), StatusCode::OK);
        assert_eq!(app.places.account(&handle(1)), None);
        // So is one that was refused.
        world.withdrawn.store(true, Ordering::Release);
        assert_eq!(answer(&app, 0, Body::from("small")).await.0, DENIED);
        assert_eq!(app.places.account(&handle(0)), None);
    }

    #[tokio::test]
    async fn an_ordinary_request_needs_one_proof_and_the_size_limit_holds() {
        let (_, app) = members(1).await;
        assert_eq!(answer(&app, 0, Body::from("small")).await, (StatusCode::OK, json!({"size":5,"proof":1})));
        assert_eq!(answer(&app, 0, parts(1, REQUEST_LIMIT, Duration::ZERO, false)).await.0, StatusCode::OK);
        assert_eq!(answer(&app, 0, parts(1, REQUEST_LIMIT + 1, Duration::ZERO, false)).await.0, StatusCode::PAYLOAD_TOO_LARGE);
    }

    async fn administration(count: u8, held: Duration) -> (Arc<World>, Arc<App>) {
        let (world, _) = members(count).await;
        let mut app = app(world.clone()).await;
        app.administration_only = true;
        app.pace.held = held;
        app.audit = Some((Peer { origin: app.registry.origin.clone(), client: app.registry.client.clone() }, signer()));
        (world, Arc::new(app))
    }

    async fn export(app: &Arc<App>, seed: u8) -> Response {
        let request = Request::builder().uri("/api/v1/admin/audit/export").header("x-fp-organization", "one")
            .header("cookie", format!("__Host-fp_session={}", handle(seed))).body(Body::empty()).unwrap();
        let page = axum::extract::Query::try_from_uri(request.uri()).unwrap();
        crate::browser::export_audit(State(app.clone()), page, request).await.into_response()
    }

    async fn refused(response: Response) {
        assert_eq!(response.status(), UNAVAILABLE);
        assert_eq!(to_bytes(response.into_body(), 100).await.unwrap(), r#"{"code":"EXPORT_LIMIT"}"#);
    }

    #[tokio::test]
    async fn an_export_keeps_its_place_until_the_browser_has_everything() {
        let (world, app) = administration(6, PACE.held).await;
        let free = || app.exports.all.available_permits();
        let first = export(&app, 0).await;
        assert_eq!((first.status(), free()), (StatusCode::OK, EXPORTS.all - 1));
        // The same administrator has to finish it first. Audit is not asked.
        refused(export(&app, 0).await).await;
        assert_eq!(world.served.load(Ordering::Acquire), 1);
        let mut others = Vec::new();
        for seed in 1..EXPORTS.all as u8 { others.push(export(&app, seed).await); }
        assert_eq!(free(), 0);
        refused(export(&app, 4).await).await;
        assert_eq!(world.served.load(Ordering::Acquire), EXPORTS.all as u64);
        assert_eq!(to_bytes(first.into_body(), EXPORT).await.unwrap().len(), EXPORT);
        tokio::time::sleep(TICK).await;
        assert_eq!(free(), 1);
        // A browser that goes away frees its place too, and Audit's own limit reads the same.
        others.pop();
        tokio::time::sleep(TICK).await;
        assert_eq!(free(), 2);
        world.full.store(true, Ordering::Release);
        refused(export(&app, 0).await).await;
        assert_eq!(free(), 2);
        // An administrator who may no longer read does not get the rest.
        world.withdrawn.store(true, Ordering::Release);
        tokio::time::sleep(CHECK_INTERVAL * 3 / 2).await;
        assert_eq!(free(), EXPORTS.all);
        assert!(to_bytes(others.pop().unwrap().into_body(), EXPORT).await.is_err());
    }

    #[tokio::test]
    async fn an_export_that_the_browser_stops_reading_ends_and_frees_its_place() {
        let (_, app) = administration(1, PACE.held).await;
        let start = Instant::now();
        let mut body = export(&app, 0).await.into_body().into_data_stream();
        assert!(futures_util::StreamExt::next(&mut body).await.unwrap().is_ok());
        tokio::time::sleep(IDLE_LIMIT - Duration::from_secs(1) - start.elapsed()).await;
        assert_eq!(app.exports.all.available_permits(), EXPORTS.all - 1);
        tokio::time::sleep(Duration::from_secs(2)).await;
        assert_eq!(app.exports.all.available_permits(), EXPORTS.all);
        assert!(futures_util::StreamExt::next(&mut body).await.unwrap().is_err());
        assert_eq!(export(&app, 0).await.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn an_export_that_the_browser_takes_very_slowly_ends_after_its_total_time() {
        let (_, app) = administration(1, Duration::from_secs(3)).await;
        let start = Instant::now();
        let mut body = export(&app, 0).await.into_body().into_data_stream();
        while futures_util::StreamExt::next(&mut body).await.unwrap().is_ok() { tokio::time::sleep(TICK * 2).await; }
        assert!((2..5).contains(&start.elapsed().as_secs()), "{:?}", start.elapsed());
        tokio::time::sleep(TICK).await;
        assert_eq!(app.exports.all.available_permits(), EXPORTS.all);
    }

    #[tokio::test]
    async fn an_answer_for_a_device_ends_after_its_total_time_or_a_withdrawal() {
        use crate::carddav::{Dav, serve};
        use futures_util::StreamExt;
        for withdrawn in [false, true] {
            let (world, _) = members(1).await;
            let mut app = app(world.clone()).await;
            if !withdrawn { app.pace.held = Duration::from_secs(3); }
            let app = Arc::new(app);
            let login = base64::engine::general_purpose::STANDARD.encode(format!("{}:{}", Uuid::new_v4(), handle(0)));
            let start = Instant::now();
            let response = serve(app.clone(), Dav::Contacts, Request::builder().method("REPORT").uri("/dav/carddav/books/large")
                .header("authorization", format!("Basic {login}")).body(Body::empty()).unwrap()).await.unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(app.answers.all.available_permits(), ANSWERS.all - 1);
            world.withdrawn.store(withdrawn, Ordering::Release);
            let mut body = response.into_body().into_data_stream();
            while body.next().await.unwrap().is_ok() { tokio::time::sleep(TICK).await; }
            let limit = if withdrawn { 0..3 } else { 2..5 };
            assert!(limit.contains(&start.elapsed().as_secs()), "{:?}", start.elapsed());
            tokio::time::sleep(TICK).await;
            assert_eq!(app.answers.all.available_permits(), ANSWERS.all);
        }
    }

    /// The whole answer that a transfer holds, and whether anything still refers to it.
    struct Whole(Vec<u8>, Arc<AtomicBool>);

    impl AsRef<[u8]> for Whole {
        fn as_ref(&self) -> &[u8] { &self.0 }
    }

    impl Drop for Whole {
        fn drop(&mut self) { self.1.store(true, Ordering::Release); }
    }

    /// ROUTER behind the limits for connections.
    fn listen(router: Router) -> SocketAddr {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        let mut server = axum_server::from_tcp(listener).unwrap().acceptor(connection::Connections::default());
        connection::limit(server.http_builder(), connection::KEPT_TIME);
        tokio::spawn(server.serve(router.into_make_service()));
        address
    }

    /// One frame of HTTP/2.
    fn frame(kind: u8, flags: u8, stream: u32, payload: &[u8]) -> Vec<u8> {
        let size = (payload.len() as u32).to_be_bytes();
        [&size[1..], &[kind, flags], &stream.to_be_bytes(), payload].concat()
    }

    /// The memory of this process, with the clients of the test, in MiB.
    fn resident() -> usize {
        std::fs::read_to_string("/proc/self/statm").unwrap().split(' ').nth(1).unwrap().parse::<usize>().unwrap() * 4 / 1024
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn clients_without_a_session_that_stop_reading_do_not_fill_the_memory() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        const PATH: &str = "/assets/index-a.js";
        let root = env::temp_dir().join(format!("fp-shell-pages-{}", std::process::id()));
        fs::create_dir_all(root.join("assets")).unwrap();
        fs::write(root.join("index.html"), "<!doctype html>").unwrap();
        // As large as the script of the Shell.
        fs::write(root.join(&PATH[1..]), vec![b'x'; 400_000]).unwrap();
        connection::raise_open_files();
        let http2 = {
            let head = [&[0x82, 0x87, 0x04, PATH.len() as u8], PATH.as_bytes(), &[0x41, 1, b'x']].concat();
            let requests: Vec<u8> = (0..16).flat_map(|stream| frame(1, 5, stream * 2 + 1, &head)).collect();
            [b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n".as_slice(), &frame(4, 0, 0, &[0, 4, 0, 0, 0, 0]), &requests].concat()
        };
        let http1 = format!("GET {PATH} HTTP/1.1\r\nHost: x\r\n\r\n").into_bytes();
        for administration_only in [false, true] {
            for request in [&http2, &http1] {
                let mut app = app(Arc::default()).await;
                app.administration_only = administration_only;
                app.pages = held::Pages::load(&root).unwrap();
                let address = listen(router(Arc::new(app)));
                let mut open = Vec::new();
                for _ in 0..connection::STRANGERS {
                    let mut client = tokio::net::TcpStream::connect(address).await.unwrap();
                    client.write_all(request).await.unwrap();
                    open.push(client);
                }
                tokio::time::sleep(Duration::from_secs(3)).await;
                let used = resident();
                println!("{used} MiB, administration {administration_only}, HTTP/{}", if request == &http1 { 1 } else { 2 });
                assert!(used < 256, "{used} MiB");
                // They all have their answer, and one more client gets the whole file.
                for client in &open { assert!(client.try_read(&mut [0; 1]).is_ok_and(|size| size == 1)); }
                let mut client = tokio::net::TcpStream::connect(address).await.unwrap();
                client.write_all(format!("GET {PATH} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n").as_bytes()).await.unwrap();
                let mut reply = Vec::new();
                client.read_to_end(&mut reply).await.unwrap();
                let end = reply.windows(4).position(|part| part == b"\r\n\r\n").unwrap() + 4;
                assert!(String::from_utf8_lossy(&reply[..end]).contains("content-length: 400000\r\n"));
                assert_eq!(reply.len() - end, 400_000);
            }
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn a_member_has_a_limited_number_of_whole_answers() {
        use tower::ServiceExt;
        let (_, app) = members(4).await;
        // Three browsers of one member, and another member.
        let member = Uuid::new_v4();
        for seed in 0..3 { app.places.note(&handle(seed), Some(member)); }
        app.places.note(&handle(3), Some(Uuid::new_v4()));
        let router = Router::new().route("/api/v1/admin/list", axum::routing::get(async || vec![7; 100_000]))
            .route("/api/v1/admin/small", axum::routing::get(async || "small"))
            .route_layer(axum::middleware::from_fn_with_state(app.clone(), held::bounded));
        let get = async |seed: u8, path: &str| router.clone().oneshot(Request::builder().uri(path)
            .header("cookie", format!("__Host-fp_session={}", handle(seed))).body(Body::empty()).unwrap()).await.unwrap();
        let mut open = Vec::new();
        for browser in 0..2 {
            for _ in 0..held::HELD.device {
                open.push(get(browser, "/api/v1/admin/small").await);
                open.push(get(browser, "/api/v1/admin/list").await);
            }
            assert_eq!(get(browser, "/api/v1/admin/list").await.status(), UNAVAILABLE);
        }
        assert!(open.iter().all(|response| response.status() == StatusCode::OK));
        assert_eq!(app.held.all.available_permits(), held::HELD.all - held::HELD.account);
        assert_eq!(get(2, "/api/v1/admin/list").await.status(), UNAVAILABLE);
        let other = get(3, "/api/v1/admin/list").await;
        assert_eq!(to_bytes(other.into_body(), 100_000).await.unwrap(), vec![7; 100_000]);
        open.clear();
        tokio::time::sleep(TICK).await;
        assert_eq!(app.held.all.available_permits(), held::HELD.all);
        assert_eq!(get(0, "/api/v1/admin/list").await.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn a_module_has_one_copy_while_clients_load_it() {
        let root = env::temp_dir().join(format!("fp-modules-{}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        let name = |data: &[u8]| digest(&SHA256, data).as_ref().iter().map(|byte| format!("{byte:02x}")).collect::<String>();
        let (module, changed) = (name(b"export {}"), name(b"other"));
        fs::write(root.join(&module), "export {}").unwrap();
        fs::write(root.join(&changed), "changed").unwrap();
        let modules = held::Modules::default();
        let (first, second) = (modules.get(&root, &module).await.unwrap(), modules.get(&root, &module).await.unwrap());
        assert_eq!((first.as_ref(), first.as_ptr()), (b"export {}".as_slice(), second.as_ptr()));
        assert_eq!(modules.get(&root, &changed).await.unwrap_err(), UNAVAILABLE);
        fs::remove_dir_all(&root).unwrap();
        // Read again only when nobody loads it any longer.
        assert!(modules.get(&root, &module).await.is_ok());
        drop((first, second));
        assert_eq!(modules.get(&root, &module).await.unwrap_err(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn a_page_with_every_application_and_a_phone_work_at_once() {
        use crate::carddav::{Dav, serve};
        let (_, app) = members(1).await;
        let login = base64::engine::general_purpose::STANDARD.encode(format!("{}:{}", Uuid::new_v4(), handle(0)));
        let mut open = Vec::new();
        // As many requests as one HTTP/2 connection of a browser and one of a phone carry. Nobody reads yet.
        for number in 0..16 {
            open.push(proxy(State(app.clone()), request(&handle(0), Body::from("small"))).await);
            let (dav, path) = if number % 2 == 0 { (Dav::Contacts, "/dav/carddav/books/personal/a.vcf") }
                else { (Dav::Calendar, "/dav/caldav/calendars/personal/a.ics") };
            open.push(serve(app.clone(), dav, Request::builder().method("PUT").uri(path)
                .header("authorization", format!("Basic {login}")).body(Body::from("small")).unwrap()).await.unwrap());
        }
        assert_eq!(app.answers.all.available_permits(), ANSWERS.all - 32);
        // The phone has its share, and the page would have too.
        let more = serve(app.clone(), Dav::Contacts, Request::builder().uri("/dav/carddav/books/personal/a.vcf")
            .header("authorization", format!("Basic {login}")).body(Body::empty()).unwrap()).await;
        assert_eq!(more.unwrap_err(), UNAVAILABLE);
        open.truncate(30);
        tokio::time::sleep(TICK).await;
        assert_eq!(proxy(State(app.clone()), request(&handle(0), Body::from("small"))).await.status(), StatusCode::OK);
        for response in open {
            assert_eq!(response.status(), StatusCode::OK);
            assert!(!to_bytes(response.into_body(), 4096).await.unwrap().is_empty());
        }
        tokio::time::sleep(TICK).await;
        assert_eq!((app.answers.all.available_permits(), app.places.free()), (ANSWERS.all, (64, STRANGERS)));
    }

    /// A connection keeps what it has queued for a client that stopped reading, also after the transfer ended.
    #[tokio::test]
    async fn nothing_of_a_whole_answer_stays_with_an_http2_client_that_stopped_reading() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (gone, slots) = (Arc::new(AtomicBool::new(false)), Arc::new(Semaphore::new(1)));
        let (watched, places) = (gone.clone(), slots.clone());
        let router = Router::new().fallback(move || {
            let (gone, slots) = (watched.clone(), places.clone());
            async move {
                stream_body(Transfer { authority: Authority::Fixture(Arc::new(AtomicBool::new(true))), binding: Value::Null,
                    upstream: axum::http::Response::new("").into(), confirmed: Confirmation::new(Instant::now()),
                    buffered: Bytes::from_owner(Whole(vec![7; EXPORT], gone)), refusal: None,
                    slots: vec![slots.try_acquire_owned().unwrap()] })
            }
        });
        let address = listen(router.layer(axum::middleware::from_fn(connection::bounded)));
        let mut client = tokio::net::TcpStream::connect(address).await.unwrap();
        // SETTINGS with a window of 1,000 bytes for a stream, then HEADERS for GET https://x/.
        client.write_all(&[b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n".as_slice(), &frame(4, 0, 0, &[0, 4, 0, 0, 3, 232]),
            &frame(1, 5, 1, &[0x82, 0x87, 0x84, 0x41, 1, b'x'])].concat()).await.unwrap();
        // It answers pings, so its connection stays open, but never asks for more of the answer.
        let received = Arc::new(AtomicU64::new(0));
        let counted = received.clone();
        let reading = tokio::spawn(async move {
            loop {
                let mut head = [0; 9];
                client.read_exact(&mut head).await.unwrap();
                let mut payload = vec![0; u32::from_be_bytes([0, head[0], head[1], head[2]]) as usize];
                client.read_exact(&mut payload).await.unwrap();
                match (head[3], head[4]) {
                    (0, _) => { counted.fetch_add(payload.len() as u64, Ordering::AcqRel); }
                    (6, 0) => client.write_all(&frame(6, 1, 0, &payload)).await.unwrap(),
                    _ => {}
                }
            }
        });
        tokio::time::sleep(IDLE_LIMIT - Duration::from_secs(1)).await;
        assert_eq!((received.load(Ordering::Acquire), slots.available_permits(), gone.load(Ordering::Acquire)), (1000, 0, false));
        tokio::time::sleep(Duration::from_secs(3)).await;
        // The answer is gone. Its slot stays for what the connection has queued, but not for longer than the same time again.
        assert_eq!((slots.available_permits(), gone.load(Ordering::Acquire)), (0, true));
        tokio::time::sleep(IDLE_LIMIT).await;
        assert_eq!(slots.available_permits(), 1);
        assert!(!reading.is_finished());
    }

    #[test]
    fn a_member_an_organization_and_everybody_have_their_limits() {
        let (uploads, member) = (Streams::new(UPLOADS), Uuid::new_v4());
        let mut held = Vec::new();
        for (organization, limit) in [("one", UPLOADS.organization), ("two", UPLOADS.all)] {
            while let Ok(slots) = uploads.open(None, member, "one") { held.push(slots); }
            assert!(held.len() >= UPLOADS.account);
            while let Ok(slots) = uploads.open(None, Uuid::new_v4(), organization) { held.push(slots); }
            assert_eq!(held.len(), limit);
        }
    }
}
