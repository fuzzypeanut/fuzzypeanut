use super::*;
use axum::{body::to_bytes, extract::State};
use base64::engine::general_purpose::STANDARD;
use futures_util::StreamExt;
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Dav {
    Contacts,
    Calendar,
    /// Files WebDAV (PRD 0048): the member's own files, with streamed bodies.
    Files,
}

impl Dav {
    fn request(path: &str) -> Self {
        if path == "/.well-known/caldav" || path == "/dav/caldav" || path.starts_with("/dav/caldav/") {
            Self::Calendar
        } else if path == "/dav/webdav" || path.starts_with("/dav/webdav/") {
            Self::Files
        } else {
            Self::Contacts
        }
    }

    fn protocol(self) -> &'static str {
        match self { Self::Contacts => "carddav", Self::Calendar => "caldav", Self::Files => "webdav" }
    }

    fn public(self) -> &'static str {
        match self { Self::Contacts => "/dav/carddav/", Self::Calendar => "/dav/caldav/", Self::Files => "/dav/webdav/" }
    }

    /// The collection list and device-scope check the provider serves below its route prefix, read when a
    /// connected device is issued (contracts/capabilities/dav-v1.md).
    fn issue_paths(self) -> (&'static str, &'static str) {
        match self {
            Self::Contacts => ("/books", "/device-books"),
            Self::Calendar => ("/calendars", "/device-calendars"),
            Self::Files => ("/usage", "/device-scope"),
        }
    }

    /// The path segment whose next segment names the book a request is scoped to. WebDAV credentials have one
    /// scope, the member's own files, so no request path names a book.
    fn collection(self) -> Option<&'static str> {
        match self { Self::Contacts => Some("books/"), Self::Calendar => Some("calendars/"), Self::Files => None }
    }

    /// Methods forwarded to the application. Contacts also receives the remaining WebDAV Class 1 methods, ACL, and
    /// the locking and collection methods it answers with 405 itself. Files receives WebDAV Class 1 and 2.
    fn allows(self, method: &str) -> bool {
        match self {
            Self::Files => matches!(method, "OPTIONS" | "PROPFIND" | "PROPPATCH" | "GET" | "HEAD" | "PUT" | "DELETE"
                | "MKCOL" | "COPY" | "MOVE" | "LOCK" | "UNLOCK"),
            _ => matches!(method, "OPTIONS" | "PROPFIND" | "REPORT" | "GET" | "HEAD" | "PUT" | "DELETE")
                || (self == Self::Contacts
                    && matches!(method, "PROPPATCH" | "COPY" | "MOVE" | "ACL" | "LOCK" | "UNLOCK" | "MKCOL")),
        }
    }

    /// Request headers forwarded to the application.
    fn headers(self) -> &'static [&'static str] {
        match self {
            Self::Contacts => &["depth", "content-type", "if-match", "if-none-match", "if", "destination", "overwrite", "accept"],
            Self::Calendar => &["depth", "content-type", "if-match", "if-none-match"],
            Self::Files => &["depth", "content-type", "content-length", "if", "if-match", "if-none-match", "destination",
                "overwrite", "timeout", "lock-token", "range"],
        }
    }

    /// Response headers returned to the device.
    fn reply_headers(self) -> &'static [&'static str] {
        match self {
            Self::Files => &["content-type", "content-length", "etag", "last-modified", "dav", "allow", "location",
                "lock-token", "content-range", "accept-ranges"],
            _ => &["content-type", "etag", "dav", "allow", "location"],
        }
    }

    /// A path below the DAV namespace, before any lookup.
    fn suffix(self, suffix: &str) -> bool {
        match self { Self::Files => webdav_suffix(suffix), _ => canonical_suffix(suffix) }
    }

    fn enabled(self, app: &App) -> bool {
        let key = match self { Self::Contacts => "FP_CARDDAV_ENABLED", Self::Calendar => "FP_CALDAV_ENABLED", Self::Files => "FP_WEBDAV_ENABLED" };
        !app.administration_only && env::var(key).as_deref() == Ok("1")
    }

    fn from_protocol(value: Option<&Value>) -> Result<Self> {
        match value {
            None => Ok(Self::Contacts),
            Some(protocol) if protocol == "carddav" => Ok(Self::Contacts),
            Some(protocol) if protocol == "caldav" => Ok(Self::Calendar),
            Some(protocol) if protocol == "webdav" => Ok(Self::Files),
            _ => Err(INVALID),
        }
    }
}
/// The application that provides a protocol in an organization: the one active application whose signed manifest
/// declares the capability `<its plugin ID>.carddav` or `.caldav`, version 1 (contracts/capabilities/dav-v1.md).
/// The Registry resolves it; no plugin ID is configured here.
struct Provider {
    plugin: String,
    candidate: String,
    prefix: String,
}

impl Provider {
    async fn resolve(app: &App, org: &str, dav: Dav) -> Result<Self> {
        let proof = app.registry_key.proof("fp.registry", "registry:resolve-capability",
            json!({"org":org,"request":"capability","fence":dav.protocol()}))?;
        let registry = &app.registry;
        let found = json_reply(registry.client.post(registry.url("/internal/v1/registry/capabilities/provider", None))
            .bearer_auth(proof).json(&json!({"organization":org,"name":dav.protocol(),"range":">=1.0.0 <2.0.0"}))).await?;
        Self::from_reply(&found)
    }

    fn from_reply(found: &Value) -> Result<Self> {
        let plugin = found["pluginId"].as_str().filter(|plugin| identifier(plugin)).ok_or(UNAVAILABLE)?;
        let candidate = found["candidate"].as_str()
            .filter(|value| value.strip_prefix("sha256:").is_some_and(hex_digest)).ok_or(UNAVAILABLE)?;
        // The route prefix lies in the provider's own plugin namespace (manifest validation).
        let prefix = found["path"].as_str()
            .filter(|path| canonical_path(path) && path.split('/').nth(4) == Some(plugin)).ok_or(UNAVAILABLE)?;
        Ok(Self { plugin: plugin.into(), candidate: candidate.into(), prefix: prefix.into() })
    }

    /// The provider's DAV namespace, which its route serves.
    fn dav(&self) -> String {
        format!("{}/dav", self.prefix)
    }

    /// The Registry's binding for ACCESS, which must still be this provider's exact candidate.
    async fn route(&self, access: &Access) -> Result<Value> {
        let binding = access.route().await?;
        if binding["route"]["pluginId"] != self.plugin.as_str() || binding["destination"]["candidate"] != self.candidate.as_str() {
            return Err(DENIED);
        }
        Ok(binding)
    }
}

/// The route Identity binds a connected-device proof to: the resolved route's owner, permission and ID.
fn device_route(binding: &Value) -> Result<Value> {
    let route = &binding["route"];
    let (Some(owner), Some(action), Some(id)) =
        (route["pluginId"].as_str(), route["permission"].as_str(), route["routeId"].as_str()) else {
        return Err(UNAVAILABLE);
    };
    Ok(json!({"owner":owner,"action":action,"id":id}))
}

/// Identity's connected-device check. Without a route in COMMAND it returns only the credential's organization.
/// `None` means the credential was refused, BUSY that Identity had no free place.
async fn device(app: &App, command: &Value) -> Result<Option<Value>> {
    let identity = &app.identity;
    let key = app.identity_key.proof("fp.identity", "identity:device-access", json!({"jti":Uuid::new_v4().to_string()}))?;
    let mut request = identity.client.post(identity.url("/internal/v1/identity/devices/access", None)).bearer_auth(key);
    // Identity chooses the place for a request before it reads the body.
    if command["recheck"] == true { request = request.header("x-fp-recheck", "1"); }
    match identity_reply(request.json(command)).await {
        Ok(value) => Ok(Some(value)),
        Err(DENIED) => Ok(None),
        Err(error) => Err(error),
    }
}

/// A path below a DAV namespace is empty or canonical. The provider's own prefix comes from the Registry, so the
/// syntax is checked against a fixed stand-in prefix before any lookup.
fn canonical_suffix(suffix: &str) -> bool {
    suffix.is_empty() || canonical_path(&format!("/api/v1/plugins/dav/{}", suffix.trim_end_matches('/')))
}

/// A path below the WebDAV namespace: empty, or segments separated by `/` with an optional trailing `/`. Each segment
/// is percent-encoded UTF-8 that decodes to a valid Files name (no `/`, `\`, controls, `.` or `..`, at most 255
/// bytes). The suffix is forwarded as sent; the checks here keep dot segments and encoded separators out.
fn webdav_suffix(suffix: &str) -> bool {
    let trimmed = suffix.strip_suffix('/').unwrap_or(suffix);
    suffix.len() <= 4096 && (suffix.is_empty() || (!trimmed.is_empty() && trimmed.split('/').all(webdav_segment)))
}

fn webdav_segment(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        let byte = bytes[index];
        if byte == b'%' {
            let Some(value) = bytes.get(index + 1..index + 3).and_then(|hex| std::str::from_utf8(hex).ok())
                .filter(|hex| hex.bytes().all(|b| b.is_ascii_hexdigit())).and_then(|hex| u8::from_str_radix(hex, 16).ok()) else {
                return false;
            };
            decoded.push(value);
            index += 3;
        } else if byte.is_ascii_alphanumeric() || b"-._~!$&'()*+,;=:@".contains(&byte) {
            decoded.push(byte);
            index += 1;
        } else {
            return false;
        }
    }
    std::str::from_utf8(&decoded).is_ok_and(|name| !name.is_empty() && name.len() <= 255 && name != "." && name != ".."
        && !name.chars().any(|c| c == '/' || c == '\\' || c.is_control()))
}

/// Above what Contacts takes for one contact with its photo (200 KB) and Calendar for one request (64 KiB).
const BODY_LIMIT: usize = 256 * 1024;

pub(crate) fn enabled(app: &App) -> bool {
    Dav::Contacts.enabled(app)
}

pub(crate) fn calendar_enabled(app: &App) -> bool { Dav::Calendar.enabled(app) }

pub(crate) fn files_enabled(app: &App) -> bool { Dav::Files.enabled(app) }

pub(crate) async fn discover(State(app): State<Arc<App>>, request: Request) -> Result<Response> {
    let dav = Dav::request(request.uri().path());
    if !dav.enabled(&app) {
        return Err(StatusCode::NOT_FOUND);
    }
    if request.uri().query().is_some()
        || !matches!(
            request.method().as_str(),
            "GET" | "HEAD" | "PROPFIND" | "OPTIONS"
        )
    {
        return Err(INVALID);
    }
    Response::builder()
        .status(StatusCode::PERMANENT_REDIRECT)
        .header(header::LOCATION, dav.public())
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::empty())
        .map_err(|_| UNAVAILABLE)
}

pub(crate) fn reader(headers: &HeaderMap) -> Option<(Uuid, String)> {
    let raw = unique_header(headers, "authorization")?;
    let (scheme, value) = raw.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("basic") || value.len() > 128 {
        return None;
    }
    let bytes = STANDARD.decode(value).ok()?;
    let login = std::str::from_utf8(&bytes).ok()?;
    let (id, password) = login.split_once(':')?;
    if password.len() != 43 {
        return None;
    }
    Some((Uuid::parse_str(id).ok()?, password.into()))
}

fn authenticate(dav: Dav) -> Response {
    Response::builder()
        .status(StatusCode::UNAUTHORIZED)
        .header(
            header::WWW_AUTHENTICATE,
            match dav {
                Dav::Contacts => r#"Basic realm="FuzzyPeanut Contacts", charset="UTF-8""#,
                Dav::Calendar => r#"Basic realm="FuzzyPeanut Calendar", charset="UTF-8""#,
                Dav::Files => r#"Basic realm="FuzzyPeanut Files", charset="UTF-8""#,
            },
        )
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::empty())
        .expect("fixed response")
}

/// An admitted device: Identity's device-access command, with the route, and the access it was admitted to.
pub(crate) struct Admission {
    access: Access,
    command: Value,
    /// When the answer must have ended. None for Files, whose downloads may be large.
    until: Option<Instant>,
}

impl Admission {
    /// The credential, the member's policy and the provider's exact route again, for a transfer that is still open.
    async fn check(&self, binding: &Value) -> Result<(String, Confirmation)> {
        self.distinct_check(binding).await.map_err(plain)
    }

    /// Like `check`, but BUSY when Identity had no free place. For `recheck`.
    pub(crate) async fn distinct_check(&self, binding: &Value) -> Result<(String, Confirmation)> {
        let started = Instant::now();
        if self.until.is_some_and(|until| started >= until) { return Err(StatusCode::REQUEST_TIMEOUT); }
        let (proof, ready) = within_limit(self.authorize(binding)).await?;
        Ok((proof, Confirmation::new(started).resting_on(ready)))
    }

    async fn authorize(&self, binding: &Value) -> Result<(String, Instant)> {
        // Identity records its own refusal of the credential.
        let credential = device(&self.access.app, &self.command).await?.ok_or(DENIED)?;
        if credential["organization"] != self.access.org.as_str() { return Err(DENIED) }
        let proof = credential["proof"].as_str().ok_or(UNAVAILABLE)?;
        let checked = self.access.check_delegation(binding, proof, None).await;
        if checked == Err(DENIED) { self.record_refusal(); }
        Ok((proof.to_owned(), checked?))
    }

    /// Policy or the route ended the transfer while the credential is still valid, so Identity cannot know. The
    /// transfer does not wait for the record.
    fn record_refusal(&self) {
        let (app, mut command) = (self.access.app.clone(), self.command.clone());
        command["refused"] = json!(true);
        tokio::spawn(async move {
            if !matches!(timeout(CHECK_TIMEOUT, device(&app, &command)).await, Ok(Ok(_))) {
                eprintln!("Identity did not record the refusal that ended a device transfer");
            }
        });
    }
}

/// The device's body for the provider. It fails, and sets STALLED, when the device sends nothing for IDLE_LIMIT. Time
/// in which the provider does not take data does not count.
fn upload(body: Body, stalled: Arc<AtomicBool>) -> reqwest::Body {
    reqwest::Body::wrap_stream(stream::unfold(Some(body.into_data_stream()), move |state| {
        let stalled = stalled.clone();
        async move {
            let mut body = state?;
            match timeout(IDLE_LIMIT, body.next()).await {
                Ok(Some(Ok(chunk))) => Some((Ok(chunk), Some(body))),
                Ok(Some(Err(error))) => Some((Err(io::Error::other(error)), None)),
                Ok(None) => None,
                Err(_) => {
                    stalled.store(true, Ordering::Release);
                    Some((Err(io::ErrorKind::TimedOut.into()), None))
                }
            }
        }
    }))
}

/// Sends the request, with the device's body if it has one, and checks the authority until the provider answers.
/// Returning early drops the request, which closes the upload before its end, so Files stores nothing of it.
async fn dispatch<F: Future<Output = Result<(String, Confirmation)>>>(mut request: reqwest::RequestBuilder, body: Option<Body>,
        mut confirmed: Confirmation, check: impl Fn() -> F) -> Result<(reqwest::Response, Confirmation)> {
    let stalled = Arc::new(AtomicBool::new(false));
    if let Some(body) = body { request = request.body(upload(body, stalled.clone())); }
    let started = Instant::now();
    let mut in_flight = Box::pin(request.send());
    // Without the path, which names the member's files.
    let ended = |why: &str| eprintln!("Gateway request of a device ended after {} ms: {why}", started.elapsed().as_millis());
    loop {
        tokio::select! {
            biased;
            _ = tokio::time::sleep_until(confirmed.due) => confirmed = recheck(confirmed, &check).await?,
            result = &mut in_flight => return match result {
                Ok(upstream) => Ok((upstream, confirmed)),
                Err(_) if stalled.load(Ordering::Acquire) => {
                    ended("the device sent nothing more");
                    Err(StatusCode::REQUEST_TIMEOUT)
                }
                Err(error) => {
                    ended(if error.is_connect() { "the application could not be reached" }
                        else { "the application or the device closed the connection" });
                    Err(UNAVAILABLE)
                }
            },
        }
    }
}

/// What `admit` established for one device request.
struct Admitted {
    proof: String,
    workload: Arc<Workload>,
    namespace: String,
    admission: Admission,
    binding: Value,
    /// When the readiness check of the workload began.
    ready: Instant,
}

/// Identity's check of the device credential, the provider the Registry resolves in the credential's organization,
/// and the delegated proof bound to that provider's route: the proof, the provider's workload and its DAV namespace.
/// `None` means the credential was refused.
async fn admit(app: &Arc<App>, dav: Dav, id: Uuid, password: &str, book: Option<&str>) -> Result<Option<Admitted>> {
    // The credential names its organization, in which the Registry then resolves the protocol's provider.
    let mut command = json!({"id":id.to_string(),"password":password,"book":book});
    if dav != Dav::Contacts { command["protocol"] = json!(dav.protocol()); }
    let Some(found) = device(app, &command).await.map_err(plain)? else { return Ok(None) };
    let org = found["organization"].as_str().filter(|value| identifier(value)).ok_or(UNAVAILABLE)?;
    let provider = Provider::resolve(app, org, dav).await?;
    let access = Access { app: app.clone(), org: org.into(), method: Method::GET, path: provider.dav(), handle: String::new(), capability: None };
    let binding = provider.route(&access).await?;
    command["route"] = device_route(&binding)?;
    let Some(credential) = device(app, &command).await.map_err(plain)? else { return Ok(None) };
    if credential["organization"] != org { return Err(UNAVAILABLE) }
    let proof = credential["proof"].as_str().ok_or(UNAVAILABLE)?.to_owned();
    app.places.note(&crate::places::device(id, password), account(&proof));
    let ready = access.check_delegation(&binding, &proof, None).await.map_err(plain)?;
    let (workload, _) = access.peer(&binding)?;
    let namespace = provider.dav();
    // From here on Identity records only a refusal, not another use of the credential.
    command["recheck"] = json!(true);
    Ok(Some(Admitted { proof, workload, namespace, admission: Admission { access, command, until: None }, binding, ready }))
}

/// The request to the provider with the protocol's forwarded headers. A repeated header is refused.
fn outbound(workload: &Workload, parts: &axum::http::request::Parts, dav: Dav, path: &str, proof: &str) -> Result<reqwest::RequestBuilder> {
    let peer = &workload.peer;
    let mut outbound = peer.client.request(parts.method.clone(), peer.url(path, None)).bearer_auth(proof);
    for &name in dav.headers() {
        if let Some(value) = unique_header(&parts.headers, name) { outbound = outbound.header(name, value); }
        else if parts.headers.contains_key(name) { return Err(INVALID); }
    }
    Ok(outbound)
}

/// The device's response head: the provider's status and the protocol's reply headers. Redirects are refused.
fn reply(upstream: &reqwest::Response, dav: Dav) -> Result<axum::http::response::Builder> {
    if upstream.status().is_redirection() && upstream.status() != StatusCode::NOT_MODIFIED { return Err(UNAVAILABLE) }
    let mut response = Response::builder().status(upstream.status()).header(header::CACHE_CONTROL, "no-store")
        .header("x-content-type-options", "nosniff").header("content-security-policy", "default-src 'none'; sandbox");
    for &name in dav.reply_headers() {
        if let Some(value) = upstream.headers().get(name) { response = response.header(name, value); }
    }
    Ok(response)
}

pub(crate) async fn forward(State(app): State<Arc<App>>, request: Request) -> Result<Response> {
    let dav = Dav::request(request.uri().path());
    if !dav.enabled(&app) {
        return Err(StatusCode::NOT_FOUND);
    }
    serve(app, dav, request).await
}

pub(crate) async fn serve(app: Arc<App>, dav: Dav, request: Request) -> Result<Response> {
    let (parts, body) = request.into_parts();
    let suffix = parts.uri.path().strip_prefix(dav.public()).ok_or(INVALID)?;
    if parts.uri.query().is_some()
        || !matches_request_origin(&parts, &app.public_origin)
        || parts.headers.contains_key(header::COOKIE)
        || (parts.headers.contains_key(header::ORIGIN)
            && unique_header(&parts.headers, "origin") != Some(app.public_origin.as_str()))
        || !dav.allows(parts.method.as_str())
        || !dav.suffix(suffix)
    {
        return Err(INVALID);
    }
    if dav.headers().contains(&"destination") && let Some(value) = parts.headers.get("destination") {
        destination(value.to_str().map_err(|_| INVALID)?, &app.public_origin, dav)?;
    }
    let book = dav.collection()
        .and_then(|collection| suffix.strip_prefix(collection))
        .and_then(|value| value.split('/').next())
        .filter(|value| !value.is_empty());
    let Some((id, password)) = reader(&parts.headers) else {
        return Ok(authenticate(dav));
    };
    let secret = crate::places::device(id, &password);
    let place = app.places.open(&secret).await?;
    let mut confirmed = Confirmation::new(Instant::now());
    if dav == Dav::Files {
        // Files content streams in both directions: only admission is bounded by the check timeout, and the bodies
        // are never buffered here. Files bounds each request by the member's quota and its own size limits. While
        // either body is open the device's authority is checked again every interval. An admitted request leaves the
        // shared slot for one of the streams, whose number is limited for each device, account and organization.
        let admitted = within_limit(admit(&app, dav, id, &password, None)).await?;
        let Some(Admitted { proof, workload, namespace, admission, binding, ready }) = admitted else { return Ok(authenticate(dav)) };
        confirmed = confirmed.resting_on(ready);
        let slots = app.streams.open(Some(id), account(&proof).ok_or(UNAVAILABLE)?, &admission.access.org)?;
        drop(place);
        app.places.recognize(&secret, parts.extensions.get());
        let outbound = outbound(&workload, &parts, dav, &format!("{namespace}/{suffix}"), &proof)?;
        let body = (parts.headers.contains_key(header::CONTENT_LENGTH) || parts.headers.contains_key(header::TRANSFER_ENCODING))
            .then_some(body);
        let (upstream, confirmed) = dispatch(outbound, body, confirmed, || admission.distinct_check(&binding)).await?;
        let response = reply(&upstream, dav)?;
        return response.body(stream_body(Transfer { authority: Authority::Device(admission), binding, upstream, confirmed,
            buffered: Bytes::new(), refusal: crate::refusal(&parts), slots })).map_err(|_| UNAVAILABLE);
    }
    let admitted = within_limit(admit(&app, dav, id, &password, book)).await?;
    let Some(Admitted { mut proof, workload, namespace, mut admission, binding, ready }) = admitted else { return Ok(authenticate(dav)) };
    confirmed = confirmed.resting_on(ready);
    let mut slots = place;
    let mut upload = Upload::new(body, app.pace, BODY_LIMIT);
    let small = upload.small().await?;
    if !small {
        // Like an upload from an application in the browser: in a slot of its own, and checked again after the last byte.
        slots = app.uploads.open(None, account(&proof).ok_or(UNAVAILABLE)?, &admission.access.org)?;
        upload.rest().await?;
        (proof, confirmed) = admission.check(&binding).await?;
    }
    // Like an answer for the browser: in a slot of its own, taken before the application gets the request, and passed on
    // as the device takes it.
    let waiting = Instant::now();
    let answer = app.answers.wait(Some(id), account(&proof).ok_or(UNAVAILABLE)?, &admission.access.org).await?;
    if waiting.elapsed() > Duration::from_millis(100) { (proof, confirmed) = admission.check(&binding).await?; }
    if small { slots.clear(); }
    slots.extend(answer);
    let outbound = outbound(&workload, &parts, dav, &format!("{namespace}/{suffix}"), &proof)?.body(upload.into_data());
    let (upstream, confirmed) = timeout(CHECK_TIMEOUT, dispatch(outbound, None, confirmed, || admission.distinct_check(&binding))).await
        .unwrap_or_else(|_| {
            eprintln!("Gateway gave up a request of a device: the application did not answer within {} ms", CHECK_TIMEOUT.as_millis());
            Err(UNAVAILABLE)
        })?;
    let mut response = reply(&upstream, dav)?;
    admission.until = Some(Instant::now() + app.pace.held);
    if let Some(size) = upstream.content_length().filter(|size| *size > 0) { response = response.header(header::CONTENT_LENGTH, size); }
    response.body(stream_body(Transfer { authority: Authority::Device(admission), binding, upstream, confirmed,
        buffered: Bytes::new(), refusal: crate::refusal(&parts), slots })).map_err(|_| UNAVAILABLE)
}

/// A COPY or MOVE Destination must name this service's own namespace of the same protocol (RFC 4918 §10.3). Another
/// origin or namespace is a different server (502); anything unparseable or outside the protocol's path form is
/// malformed (400).
fn destination(value: &str, public_origin: &str, dav: Dav) -> Result<()> {
    let base = Url::parse(public_origin).map_err(|_| UNAVAILABLE)?;
    // The origin comes from the parsed URL; the path is checked as sent, before any dot-segment resolution.
    let (url, raw) = if value.starts_with('/') && !value.starts_with("//") {
        (base.join(value), value)
    } else {
        let raw = value.split_once("://").and_then(|(_, rest)| rest.find('/').map(|index| &rest[index..])).unwrap_or("/");
        (Url::parse(value), raw)
    };
    let url = url.map_err(|_| INVALID)?;
    if url.query().is_some() || url.fragment().is_some() || !url.username().is_empty() || url.password().is_some() {
        return Err(INVALID);
    }
    if url.origin().ascii_serialization() != base.origin().ascii_serialization() {
        return Err(StatusCode::BAD_GATEWAY);
    }
    let suffix = raw.strip_prefix(dav.public()).ok_or(StatusCode::BAD_GATEWAY)?;
    if !dav.suffix(suffix) {
        return Err(INVALID);
    }
    Ok(())
}

pub(crate) async fn issue(State(app): State<Arc<App>>, request: Request) -> Result<Response> {
    let (parts, body) = request.into_parts();
    if unique_header(&parts.headers, "origin") != Some(app.public_origin.as_str()) {
        return Err(DENIED);
    }
    // PRD 0041: connected-device passwords are fp_auth credentials; an installation without it refuses them.
    if app.local_auth.is_none() {
        return Ok((StatusCode::CONFLICT, [(axum::http::header::CACHE_CONTROL, "no-store")], axum::Json(json!({
            "code":"DEVICE_CREDENTIALS_UNAVAILABLE",
            "message":"This installation's identity provider does not support connected-device passwords",
            "requestId":uuid::Uuid::new_v4().to_string()}))).into_response());
    }
    let handle = session(&parts.headers).ok_or(StatusCode::UNAUTHORIZED)?;
    let bytes = timeout(CHECK_TIMEOUT, to_bytes(body, 4096)).await.map_err(|_| INVALID)?.map_err(|_| INVALID)?;
    let input: Value = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
    let dav = Dav::from_protocol(input.get("protocol"))?;
    if !dav.enabled(&app) { return Err(StatusCode::NOT_FOUND) }
    let (collection, check) = dav.issue_paths();
    let org = input["organization"]
        .as_str()
        .filter(|value| identifier(value))
        .ok_or(INVALID)?;
    let books = input["books"]
        .as_array()
        .filter(|books| (1..=32).contains(&books.len()))
        .ok_or(INVALID)?;
    timeout(CHECK_TIMEOUT, async {
        let provider = Provider::resolve(&app, org, dav).await?;
        let access = Access {
            app: app.clone(),
            org: org.into(),
            method: Method::GET,
            path: format!("{}{collection}", provider.prefix),
            handle,
            capability: None,
        };
        let binding = provider.route(&access).await?;
        let (proof, _) = access.authorize(&binding).await.map_err(plain)?;
        let (workload, _) = access.peer(&binding)?;
        let peer = &workload.peer;
        let available = json_reply(
            peer.client
                .post(peer.url(&format!("{}{check}", provider.prefix), None))
                .bearer_auth(proof)
                .json(&json!({"books":books})),
        )
        .await?;
        if available["allowed"] != true {
            return Err(DENIED);
        }
        super::browser::local_auth(State(app), Request::from_parts(parts, Body::from(bytes))).await
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}

pub(crate) async fn manage(State(app): State<Arc<App>>, request: Request) -> Result<Response> {
    let (parts, body) = request.into_parts();
    if unique_header(&parts.headers, "origin") != Some(app.public_origin.as_str()) {
        return Err(DENIED);
    }
    let handle = session(&parts.headers).ok_or(StatusCode::UNAUTHORIZED)?;
    let bytes = timeout(CHECK_TIMEOUT, to_bytes(body, 2048)).await.map_err(|_| INVALID)?.map_err(|_| INVALID)?;
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct BodyInput {
        organization: String,
        revoke: Option<String>,
        protocol: Option<Value>,
    }
    let input: BodyInput = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
    let dav = Dav::from_protocol(input.protocol.as_ref())?;
    if !dav.enabled(&app) { return Err(StatusCode::NOT_FOUND) }
    let identity = &app.identity;
    let key = app.identity_key.proof(
        "fp.identity",
        "identity:manage-devices",
        json!({"jti":Uuid::new_v4().to_string()}),
    )?;
    let mut command = json!({"handle":handle,"organization":input.organization,"revoke":input.revoke});
    if dav != Dav::Contacts { command["protocol"] = json!(dav.protocol()); }
    let output=timeout(CHECK_TIMEOUT,json_reply(identity.client.post(identity.url("/internal/v1/identity/devices/manage",None))
        .bearer_auth(key).json(&command)))
        .await.map_err(|_|UNAVAILABLE)??;
    Ok(([(header::CACHE_CONTROL, "no-store")], axum::Json(output)).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    const ORIGIN: &str = "https://fuzzypeanut.example";

    /// Uploads one chunk after each pause, then ends the body or, with STALL, sends nothing more. The provider answers
    /// with the size it received.
    async fn uploaded(pauses: u32, stall: bool) -> Result<String> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/file", listener.local_addr().unwrap());
        let provider = axum::Router::new().route("/file", axum::routing::put(|body: Bytes| async move { body.len().to_string() }));
        let provider = tokio::spawn(async move { axum::serve(listener, provider).await.unwrap() });
        let body = Body::from_stream(stream::unfold(0, move |sent| async move {
            if sent == pauses {
                if stall { std::future::pending::<()>().await; }
                return None;
            }
            tokio::time::sleep(IDLE_LIMIT * 2 / 3).await;
            Some((Ok::<_, io::Error>(Bytes::from_static(&[7; 1024])), sent + 1))
        }));
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let sent = dispatch(client.put(url), Some(body), Confirmation::new(Instant::now()),
            || async { Ok((String::new(), Confirmation::new(Instant::now()))) }).await;
        let received = match sent { Ok((upstream, _)) => Ok(upstream.text().await.unwrap()), Err(status) => Err(status) };
        provider.abort();
        received
    }

    #[tokio::test(start_paused = true)]
    async fn a_stalled_upload_loses_its_slots_and_a_slow_one_does_not() {
        let streams = Arc::new(Streams::new(WEBDAV));
        let (device, account) = (Some(Uuid::new_v4()), Uuid::new_v4());
        let slots = streams.open(device, account, "one").unwrap();
        let started = Instant::now();
        let stalled = tokio::spawn(async move { let _slots = slots; uploaded(1, true).await });
        tokio::time::sleep(IDLE_LIMIT).await;
        assert_eq!(streams.all.available_permits(), WEBDAV.all - 1);
        assert!(streams.open(Some(Uuid::new_v4()), Uuid::new_v4(), "two").is_ok());
        assert_eq!(stalled.await.unwrap(), Err(StatusCode::REQUEST_TIMEOUT));
        assert!((IDLE_LIMIT * 5 / 3..IDLE_LIMIT * 2).contains(&started.elapsed()), "{:?}", started.elapsed());
        assert_eq!(streams.all.available_permits(), WEBDAV.all);
        // Much longer than the limit in all, but never without data for that long.
        assert_eq!(uploaded(6, false).await, Ok("6144".into()));
    }

    #[test]
    fn the_account_comes_from_identitys_proof() {
        let id = Uuid::new_v4();
        let proof = |claims: Value| format!("e30.{}.c2ln", URL_SAFE_NO_PAD.encode(claims.to_string()));
        assert_eq!(account(&proof(json!({"sub":id.to_string()}))), Some(id));
        assert_eq!(account(&proof(json!({"sub":"other"}))), None);
        assert_eq!(account("opaque"), None);
    }

    #[test]
    fn methods_contacts_receive_webdav_methods_calendar_unchanged() {
        for method in ["OPTIONS", "PROPFIND", "REPORT", "GET", "HEAD", "PUT", "DELETE"] {
            assert!(Dav::Contacts.allows(method) && Dav::Calendar.allows(method), "{method}");
        }
        for method in ["PROPPATCH", "COPY", "MOVE", "ACL", "LOCK", "UNLOCK", "MKCOL"] {
            assert!(Dav::Contacts.allows(method) && !Dav::Calendar.allows(method), "{method}");
        }
        for method in ["POST", "PATCH", "TRACE", "CONNECT", "SEARCH", "BIND"] {
            assert!(!Dav::Contacts.allows(method) && !Dav::Calendar.allows(method), "{method}");
        }
    }

    #[test]
    fn methods_headers_are_scoped_to_contacts() {
        for name in ["if", "destination", "overwrite"] {
            assert!(Dav::Contacts.headers().contains(&name) && !Dav::Calendar.headers().contains(&name));
        }
        assert_eq!(Dav::Calendar.headers(), ["depth", "content-type", "if-match", "if-none-match"]);
    }

    fn reply(plugin: &str) -> Value {
        json!({"pluginId":plugin,"candidate":format!("sha256:{}", "b".repeat(64)),"version":"1.0.0",
            "path":format!("/api/v1/plugins/{plugin}")})
    }

    #[test]
    fn dav_targets_follow_the_resolved_provider_whatever_its_plugin_id() {
        for (plugin, dav) in [("org.fuzzypeanut.contacts", Dav::Contacts), ("net.household.diary", Dav::Calendar)] {
            let provider = Provider::from_reply(&reply(plugin)).unwrap();
            assert_eq!(provider.dav(), format!("/api/v1/plugins/{plugin}/dav"));
            let (collection, check) = dav.issue_paths();
            assert!(canonical_path(&format!("{}{collection}", provider.prefix)));
            assert!(canonical_path(&format!("{}{check}", provider.prefix)));
            let binding = json!({"route":{"pluginId":plugin,"routeId":"personal","permission":format!("{plugin}.personal")}});
            assert_eq!(device_route(&binding).unwrap(),
                json!({"owner":plugin,"action":format!("{plugin}.personal"),"id":"personal"}));
        }
    }

    #[test]
    fn a_provider_reply_outside_its_own_namespace_is_refused() {
        let mut foreign = reply("org.fuzzypeanut.contacts");
        foreign["path"] = json!("/api/v1/plugins/org.fuzzypeanut.mail");
        for bad in [foreign, json!({"pluginId":"org.fuzzypeanut.contacts","candidate":"latest",
                "path":"/api/v1/plugins/org.fuzzypeanut.contacts"}),
            json!({"pluginId":"org.a.contacts","candidate":format!("sha256:{}", "b".repeat(64)),
                "path":"/api/v1/plugins/org.a.contacts/../org.b.contacts"}), json!({})] {
            assert!(Provider::from_reply(&bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn no_application_id_is_named_by_the_dav_routes() {
        let source = include_str!("carddav.rs");
        let production = source.split("#[cfg(test)]").next().unwrap();
        assert!(!production.contains("org.example") && !production.contains("org.fuzzypeanut")
            && !production.contains("/api/v1/plugins/org."));
    }

    #[test]
    fn destination_same_origin_canonical_path() {
        assert_eq!(destination("https://fuzzypeanut.example/dav/carddav/books/personal/a.vcf", ORIGIN, Dav::Contacts), Ok(()));
        assert_eq!(destination("/dav/carddav/books/personal/a.vcf", ORIGIN, Dav::Contacts), Ok(()));
        assert_eq!(destination("https://fuzzypeanut.example:443/dav/carddav/books/personal/a.vcf", ORIGIN, Dav::Contacts), Ok(()));
    }

    #[test]
    fn destination_foreign_is_bad_gateway() {
        for value in ["https://other.example/dav/carddav/books/personal/a.vcf", "http://fuzzypeanut.example/dav/carddav/books/personal/a.vcf",
            "https://fuzzypeanut.example:8443/dav/carddav/books/personal/a.vcf", "https://fuzzypeanut.example/dav/caldav/calendars/a/b.ics",
            "/api/v1/plugins/org.fuzzypeanut.contacts/contacts"] {
            assert_eq!(destination(value, ORIGIN, Dav::Contacts), Err(StatusCode::BAD_GATEWAY), "{value}");
        }
    }

    #[test]
    fn destination_malformed_is_invalid() {
        for value in ["not a url", "/dav/carddav/books/personal/a.vcf?x=1", "/dav/carddav/books/personal/a.vcf#f",
            "https://user@fuzzypeanut.example/dav/carddav/books/personal/a.vcf", "/dav/carddav/books/%2e%2e/a.vcf",
            "/dav/carddav/books//a.vcf", "/dav/carddav/books/personal/a%20b.vcf"] {
            assert_eq!(destination(value, ORIGIN, Dav::Contacts), Err(INVALID), "{value}");
        }
    }

    #[test]
    fn webdav_requests_are_files_and_use_their_own_credentials_and_paths() {
        for path in ["/dav/webdav", "/dav/webdav/", "/dav/webdav/Documents/a.txt"] {
            assert_eq!(Dav::request(path), Dav::Files, "{path}");
        }
        assert_eq!(Dav::request("/dav/webdavx/"), Dav::Contacts);
        assert_eq!(Dav::Files.protocol(), "webdav");
        assert_eq!(Dav::from_protocol(Some(&json!("webdav"))), Ok(Dav::Files));
        assert_eq!(Dav::Files.collection(), None, "a WebDAV request names no book");
        let (collection, check) = Dav::Files.issue_paths();
        let provider = Provider::from_reply(&reply("net.household.drive")).unwrap();
        assert!(canonical_path(&format!("{}{collection}", provider.prefix)) && canonical_path(&format!("{}{check}", provider.prefix)));
    }

    #[test]
    fn webdav_methods_and_headers() {
        for method in ["OPTIONS", "PROPFIND", "PROPPATCH", "GET", "HEAD", "PUT", "DELETE", "MKCOL", "COPY", "MOVE", "LOCK", "UNLOCK"] {
            assert!(Dav::Files.allows(method), "{method}");
        }
        for method in ["REPORT", "ACL", "POST", "PATCH", "TRACE", "CONNECT", "SEARCH", "BIND"] {
            assert!(!Dav::Files.allows(method), "{method}");
        }
        for name in ["content-length", "range", "lock-token", "timeout", "destination", "overwrite", "if"] {
            assert!(Dav::Files.headers().contains(&name), "{name}");
        }
        for name in ["cookie", "authorization", "origin", "x-fp-organization", "transfer-encoding"] {
            assert!(!Dav::Files.headers().contains(&name), "{name}");
        }
        for name in ["content-length", "content-range", "accept-ranges", "lock-token", "last-modified"] {
            assert!(Dav::Files.reply_headers().contains(&name) && !Dav::Contacts.reply_headers().contains(&name), "{name}");
        }
    }

    #[test]
    fn webdav_paths_are_encoded_valid_names() {
        for suffix in ["", "a.txt", "Documents/", "Documents/Report%202026.pdf", "caf%C3%A9/na%C3%AFve.txt", "100%25",
            "(draft)%20v1~.md", "a/b/c/"] {
            assert!(webdav_suffix(suffix), "{suffix}");
        }
        for suffix in ["/", "a//b", "//a", ".", "..", "a/./b", "a/../b", "%2e%2e", "%2E", "a%2Fb", "a%5Cb", "a%00b", "a%0Ab",
            "a%zz", "a%2", "a b", "a?b", "a#b", "%C3", "a\\b", &"x".repeat(256), &format!("{}/", "a/".repeat(2100))] {
            assert!(!webdav_suffix(suffix), "{suffix}");
        }
    }

    #[test]
    fn webdav_destination_stays_in_the_files_namespace() {
        assert_eq!(destination("https://fuzzypeanut.example/dav/webdav/Docs/a%20b.txt", ORIGIN, Dav::Files), Ok(()));
        assert_eq!(destination("/dav/webdav/Docs/", ORIGIN, Dav::Files), Ok(()));
        for value in ["https://other.example/dav/webdav/a.txt", "/dav/carddav/books/personal/a.vcf", "/api/v1/plugins/x/dav/a"] {
            assert_eq!(destination(value, ORIGIN, Dav::Files), Err(StatusCode::BAD_GATEWAY), "{value}");
        }
        for value in ["/dav/webdav/a/../b", "/dav/webdav/%2e%2e/b", "/dav/webdav/a%2Fb", "/dav/webdav/a?x=1", "/dav/webdav//a"] {
            assert_eq!(destination(value, ORIGIN, Dav::Files), Err(INVALID), "{value}");
        }
    }
}
