use super::*;
use axum::extract::State;
use base64::engine::general_purpose::STANDARD;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Dav {
    Contacts,
    Calendar,
}

impl Dav {
    fn request(path: &str) -> Self {
        if path == "/.well-known/caldav" || path == "/dav/caldav" || path.starts_with("/dav/caldav/") {
            Self::Calendar
        } else {
            Self::Contacts
        }
    }

    fn protocol(self) -> &'static str {
        match self { Self::Contacts => "carddav", Self::Calendar => "caldav" }
    }

    fn public(self) -> &'static str {
        match self { Self::Contacts => "/dav/carddav/", Self::Calendar => "/dav/caldav/" }
    }

    fn private(self) -> &'static str {
        match self {
            Self::Contacts => "/api/v1/plugins/org.example.contacts/dav",
            Self::Calendar => "/api/v1/plugins/org.example.calendar/dav",
        }
    }

    fn collection(self) -> &'static str {
        match self { Self::Contacts => "books/", Self::Calendar => "calendars/" }
    }

    /// Methods forwarded to the application. Contacts also receives the remaining WebDAV Class 1 methods, ACL, and
    /// the locking and collection methods it answers with 405 itself.
    fn allows(self, method: &str) -> bool {
        matches!(method, "OPTIONS" | "PROPFIND" | "REPORT" | "GET" | "HEAD" | "PUT" | "DELETE")
            || (self == Self::Contacts
                && matches!(method, "PROPPATCH" | "COPY" | "MOVE" | "ACL" | "LOCK" | "UNLOCK" | "MKCOL"))
    }

    /// Request headers forwarded to the application.
    fn headers(self) -> &'static [&'static str] {
        match self {
            Self::Contacts => &["depth", "content-type", "if-match", "if-none-match", "if", "destination", "overwrite", "accept"],
            Self::Calendar => &["depth", "content-type", "if-match", "if-none-match"],
        }
    }

    fn enabled(self, app: &App) -> bool {
        let key = match self { Self::Contacts => "FP_CARDDAV_ENABLED", Self::Calendar => "FP_CALDAV_ENABLED" };
        !app.administration_only && env::var(key).as_deref() == Ok("1")
    }

    fn from_protocol(value: Option<&Value>) -> Result<Self> {
        match value {
            None => Ok(Self::Contacts),
            Some(protocol) if protocol == "carddav" => Ok(Self::Contacts),
            Some(protocol) if protocol == "caldav" => Ok(Self::Calendar),
            _ => Err(INVALID),
        }
    }
}

const BODY_LIMIT: usize = 256 * 1024;
const REPLY_LIMIT: usize = 4 * 1024 * 1024;

pub(crate) fn enabled(app: &App) -> bool {
    Dav::Contacts.enabled(app)
}

pub(crate) fn calendar_enabled(app: &App) -> bool { Dav::Calendar.enabled(app) }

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

fn reader(headers: &HeaderMap) -> Option<(Uuid, String)> {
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
            },
        )
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::empty())
        .expect("fixed response")
}

pub(crate) async fn forward(State(app): State<Arc<App>>, request: Request) -> Result<Response> {
    let dav = Dav::request(request.uri().path());
    if !dav.enabled(&app) {
        return Err(StatusCode::NOT_FOUND);
    }
    let (parts, body) = request.into_parts();
    let suffix = parts.uri.path().strip_prefix(dav.public()).ok_or(INVALID)?;
    if parts.uri.query().is_some()
        || !matches_request_origin(&parts, &app.public_origin)
        || parts.headers.contains_key(header::COOKIE)
        || (parts.headers.contains_key(header::ORIGIN)
            && unique_header(&parts.headers, "origin") != Some(app.public_origin.as_str()))
        || !dav.allows(parts.method.as_str())
        || (!suffix.is_empty()
            && !canonical_path(&format!("{}/{}", dav.private(), suffix.trim_end_matches('/'))))
    {
        return Err(INVALID);
    }
    if dav == Dav::Contacts && let Some(value) = parts.headers.get("destination") {
        destination(value.to_str().map_err(|_| INVALID)?, &app.public_origin)?;
    }
    let book = suffix
        .strip_prefix(dav.collection())
        .and_then(|value| value.split('/').next())
        .filter(|value| !value.is_empty());
    let Some((id, password)) = reader(&parts.headers) else {
        return Ok(authenticate(dav));
    };
    let _permit = app
        .slots
        .clone()
        .try_acquire_owned()
        .map_err(|_| UNAVAILABLE)?;
    timeout(CHECK_TIMEOUT,async {
        let identity=&app.identity;
        let key=app.identity_key.proof("fp.identity","identity:device-access",json!({"jti":Uuid::new_v4().to_string()}))?;
        let mut command = json!({"id":id.to_string(),"password":password,"book":book});
        if dav == Dav::Calendar { command["protocol"] = json!(dav.protocol()); }
        let result=json_reply(identity.client.post(identity.url("/internal/v1/identity/devices/access",None))
            .bearer_auth(key).json(&command)).await;
        let credential=match result {
            Ok(value)=>value,
            Err(DENIED)=>return Ok(authenticate(dav)),
            Err(error)=>return Err(error),
        };
        let proof=credential["proof"].as_str().ok_or(UNAVAILABLE)?;
        let org=credential["organization"].as_str().filter(|value|identifier(value)).ok_or(UNAVAILABLE)?;
        let access=Access{app:app.clone(),org:org.into(),method:Method::GET,path:dav.private().into(),handle:String::new()};
        let binding=access.route().await?;
        access.check_delegation(&binding,proof).await?;
        let (workload,_)=access.peer(&binding)?;
        let peer=&workload.peer;
        let path=format!("{}/{suffix}",dav.private());
        let bytes=to_bytes(body,BODY_LIMIT).await.map_err(|_|StatusCode::PAYLOAD_TOO_LARGE)?;
        let mut outbound=peer.client.request(parts.method,peer.url(&path,None)).bearer_auth(proof).body(bytes);
        for &name in dav.headers() {
            if let Some(value)=unique_header(&parts.headers,name) {outbound=outbound.header(name,value);}
            else if parts.headers.contains_key(name) {return Err(INVALID);}
        }
        let mut upstream=outbound.send().await.map_err(|_|UNAVAILABLE)?;
        if upstream.status().is_redirection() && upstream.status()!=StatusCode::NOT_MODIFIED {return Err(UNAVAILABLE)}
        let mut response=Response::builder().status(upstream.status()).header(header::CACHE_CONTROL,"no-store")
            .header("x-content-type-options","nosniff").header("content-security-policy","default-src 'none'; sandbox");
        for name in ["content-type","etag","dav","allow","location"] {
            if let Some(value)=upstream.headers().get(name) {response=response.header(name,value);}
        }
        let mut data=Vec::new();
        while let Some(chunk)=upstream.chunk().await.map_err(|_|UNAVAILABLE)? {
            if data.len()+chunk.len()>REPLY_LIMIT {return Err(UNAVAILABLE)}
            data.extend_from_slice(&chunk);
        }
        response.body(Body::from(data)).map_err(|_|UNAVAILABLE)
    }).await.map_err(|_|UNAVAILABLE)?
}

/// A COPY or MOVE Destination must name this service's own CardDAV namespace (RFC 4918 §10.3). Another origin is
/// a different server (502); anything unparseable or outside the canonical path form is malformed (400).
fn destination(value: &str, public_origin: &str) -> Result<()> {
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
    let suffix = raw.strip_prefix(Dav::Contacts.public()).ok_or(StatusCode::BAD_GATEWAY)?;
    if !suffix.is_empty() && !canonical_path(&format!("{}/{}", Dav::Contacts.private(), suffix.trim_end_matches('/'))) {
        return Err(INVALID);
    }
    Ok(())
}

pub(crate) async fn issue(State(app): State<Arc<App>>, request: Request) -> Result<Response> {
    let (parts, body) = request.into_parts();
    if unique_header(&parts.headers, "origin") != Some(app.public_origin.as_str()) {
        return Err(DENIED);
    }
    let handle = session(&parts.headers).ok_or(StatusCode::UNAUTHORIZED)?;
    let bytes = to_bytes(body, 4096).await.map_err(|_| INVALID)?;
    let input: Value = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
    let dav = Dav::from_protocol(input.get("protocol"))?;
    if !dav.enabled(&app) { return Err(StatusCode::NOT_FOUND) }
    let (collection, check) = match dav {
        Dav::Contacts => ("/api/v1/plugins/org.example.contacts/books","/api/v1/plugins/org.example.contacts/device-books"),
        Dav::Calendar => ("/api/v1/plugins/org.example.calendar/calendars","/api/v1/plugins/org.example.calendar/device-calendars"),
    };
    let org = input["organization"]
        .as_str()
        .filter(|value| identifier(value))
        .ok_or(INVALID)?;
    let books = input["books"]
        .as_array()
        .filter(|books| (1..=32).contains(&books.len()))
        .ok_or(INVALID)?;
    timeout(CHECK_TIMEOUT, async {
        let access = Access {
            app: app.clone(),
            org: org.into(),
            method: Method::GET,
            path: collection.into(),
            handle,
        };
        let binding = access.route().await?;
        let proof = access.authorize(&binding).await?;
        let (workload, _) = access.peer(&binding)?;
        let peer = &workload.peer;
        let available = json_reply(
            peer.client
                .post(peer.url(check, None))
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
    let bytes = to_bytes(body, 2048).await.map_err(|_| INVALID)?;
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
    if dav == Dav::Calendar { command["protocol"] = json!(dav.protocol()); }
    let output=timeout(CHECK_TIMEOUT,json_reply(identity.client.post(identity.url("/internal/v1/identity/devices/manage",None))
        .bearer_auth(key).json(&command)))
        .await.map_err(|_|UNAVAILABLE)??;
    Ok(([(header::CACHE_CONTROL, "no-store")], axum::Json(output)).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    const ORIGIN: &str = "https://fuzzypeanut.example";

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

    #[test]
    fn destination_same_origin_canonical_path() {
        assert_eq!(destination("https://fuzzypeanut.example/dav/carddav/books/personal/a.vcf", ORIGIN), Ok(()));
        assert_eq!(destination("/dav/carddav/books/personal/a.vcf", ORIGIN), Ok(()));
        assert_eq!(destination("https://fuzzypeanut.example:443/dav/carddav/books/personal/a.vcf", ORIGIN), Ok(()));
    }

    #[test]
    fn destination_foreign_is_bad_gateway() {
        for value in ["https://other.example/dav/carddav/books/personal/a.vcf", "http://fuzzypeanut.example/dav/carddav/books/personal/a.vcf",
            "https://fuzzypeanut.example:8443/dav/carddav/books/personal/a.vcf", "https://fuzzypeanut.example/dav/caldav/calendars/a/b.ics",
            "/api/v1/plugins/org.example.contacts/contacts"] {
            assert_eq!(destination(value, ORIGIN), Err(StatusCode::BAD_GATEWAY), "{value}");
        }
    }

    #[test]
    fn destination_malformed_is_invalid() {
        for value in ["not a url", "/dav/carddav/books/personal/a.vcf?x=1", "/dav/carddav/books/personal/a.vcf#f",
            "https://user@fuzzypeanut.example/dav/carddav/books/personal/a.vcf", "/dav/carddav/books/%2e%2e/a.vcf",
            "/dav/carddav/books//a.vcf", "/dav/carddav/books/personal/a%20b.vcf"] {
            assert_eq!(destination(value, ORIGIN), Err(INVALID), "{value}");
        }
    }
}
