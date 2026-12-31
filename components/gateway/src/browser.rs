pub(crate) mod connections;
pub(crate) mod settings;
use crate::{connection::Refusal, upload::Upload};
use super::{App, Authority, CHECK_TIMEOUT, Confirmation, DENIED, INVALID, REQUEST_LIMIT, Result, Transfer, UNAVAILABLE, session,
    unique_header};
use axum::{body::{Body, to_bytes}, extract::{Request, State}, http::{StatusCode, header},
    response::{IntoResponse, Response}};
use serde_json::json;
use base64::{Engine, engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD}};
use std::{net::IpAddr, sync::Arc};
use tokio::time::{Instant, timeout};
use uuid::Uuid;

async fn lookup(app: &App, handle: &str, organization: Option<&str>) -> Result<Option<serde_json::Value>> {
    distinct_lookup(app, handle, organization).await.map_err(super::plain)
}

/// Like `lookup`, but BUSY when Identity had no free place.
async fn distinct_lookup(app: &App, handle: &str, organization: Option<&str>) -> Result<Option<serde_json::Value>> {
    let signer = app.session_key.as_ref().ok_or(UNAVAILABLE)?;
    let proof = signer.proof("fp.identity", "identity:inspect", json!({"jti":Uuid::new_v4().to_string()}))?;
    let authority = &app.identity;
    let upstream = authority.client.post(authority.url("/internal/v1/identity/sessions/lookup", None))
        .bearer_auth(proof).json(&json!({"handle":handle,"organization":organization}));
    match super::identity_reply(upstream).await {
        Ok(session) => {
            app.places.note(handle, session["actorId"].as_str().and_then(|id| Uuid::parse_str(id).ok()));
            Ok(Some(session))
        }
        Err(DENIED) => {
            app.places.note(handle, None);
            Ok(None)
        }
        Err(error) => Err(error),
    }
}

pub async fn current(State(app): State<Arc<App>>, request: Request) -> Result<Response> {
    let handle = session(request.headers()).ok_or(StatusCode::UNAUTHORIZED)?;
    let session = timeout(CHECK_TIMEOUT, lookup(&app, &handle, None)).await.map_err(|_| UNAVAILABLE)??
        .ok_or(StatusCode::UNAUTHORIZED)?;
    let actor = session["actorId"].as_str().filter(|actor| Uuid::parse_str(actor).is_ok()).ok_or(UNAVAILABLE)?;
    let expiry = session["expiresAt"].as_str().ok_or(UNAVAILABLE)?;
    let mut current = json!({"actorId":actor,"expiresAt":expiry});
    if let Some(name) = session["displayName"].as_str().filter(|name| !name.is_empty() && name.chars().count() <= 160) {
        current["displayName"] = json!(name);
    }
    Ok(([(header::CACHE_CONTROL, "no-store")], axum::Json(current)).into_response())
}

pub async fn organizations(State(app): State<Arc<App>>, request: Request) -> Result<Response> {
    let handle = session(request.headers()).ok_or(StatusCode::UNAUTHORIZED)?;
    let signer = app.membership_key.as_ref().ok_or(UNAVAILABLE)?;
    let session = timeout(CHECK_TIMEOUT, lookup(&app, &handle, None)).await.map_err(|_| UNAVAILABLE)??
        .ok_or(StatusCode::UNAUTHORIZED)?;
    let actor = session["actorId"].as_str().filter(|actor| Uuid::parse_str(actor).is_ok()).ok_or(UNAVAILABLE)?;
    let authority = &app.authorization;
    let proof = signer.proof("fp.authorization", "authorization:list-organizations",
        json!({"sub":actor,"jti":Uuid::new_v4().to_string()}))?;
    let memberships = timeout(CHECK_TIMEOUT, super::json_reply(authority.client
        .get(authority.url("/internal/v1/authorization/organizations", None)).bearer_auth(proof)))
        .await.map_err(|_| UNAVAILABLE)??;
    let organizations: Vec<String> = serde_json::from_value(memberships["organizations"].clone()).map_err(|_| UNAVAILABLE)?;
    if organizations.len() > 100 { return Err(UNAVAILABLE); }
    let actor = actor.to_owned();
    let checks = futures_util::stream::iter(organizations.into_iter().map(|org| {
        let app = app.clone();
        let handle = handle.clone();
        let actor = actor.clone();
        async move {
            if !super::identifier(&org) { return Err(UNAVAILABLE); }
            let current = timeout(CHECK_TIMEOUT, lookup(&app, &handle, Some(&org)))
                .await.map_err(|_| UNAVAILABLE)??;
            Ok::<_, StatusCode>(current.filter(|session| session["actorId"] == actor).map(|_| org))
        }
    }));
    use futures_util::{StreamExt, TryStreamExt};
    let allowed: Vec<Option<String>> = checks.buffered(8).try_collect().await?;
    let allowed: Vec<_> = allowed.into_iter().flatten().collect();
    let labels = allowed.iter().filter_map(|id| {
        memberships["organizationLabels"][id.as_str()].as_str().map(|label| (id,label))
    }).collect::<std::collections::BTreeMap<_,_>>();
    let mut result = json!({"organizations":allowed,"organizationLabels":labels});
    // Omit installation metadata on the member origin and when sign-in policy
    // has removed every membership. Older authorities may omit the hint.
    if app.administration_only && !allowed.is_empty() {
        if let Some(multiple) = memberships["multipleOrganizations"].as_bool() {
            result["multipleOrganizations"] = json!(multiple);
        }
    }
    Ok(([(header::CACHE_CONTROL, "no-store")], axum::Json(result)).into_response())
}

/// The provider reads and writes its database, hashes the password and creates the session at Identity. That can take
/// longer than an access check on a busy host, and a sign-in that is given up may have spent a single-use code. The return
/// from an external identity provider has as long: the adapter exchanges the code there and then asks Identity.
const SIGN_IN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
/// How long such a return waits for a place at the adapters before that. The start of a sign-in waits within its own time.
const ADAPTER_WAIT: std::time::Duration = std::time::Duration::from_secs(5);

/// Requests that sign in at the credential provider. Identity checks the provider's policy again for each session.
fn signs_in(path: &str) -> bool {
    matches!(path, "/api/v1/auth/local/login" | "/api/v1/auth/local/recover"
        | "/api/v1/auth/local/passkeys/begin" | "/api/v1/auth/local/passkeys/finish")
}

fn known_browser(headers: &axum::http::HeaderMap) -> Option<&str> {
    let mut values = headers.get_all(header::COOKIE).iter().filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';')).filter_map(|value| value.trim().strip_prefix("__Host-fp_browser="));
    let (Some(value), None) = (values.next(), values.next()) else { return None };
    (value.len() == 43 && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte))).then_some(value)
}

pub async fn local_auth(State(app): State<Arc<App>>, request: Request) -> Result<Response> {
    // PRD 0041: without a native provider every native-credential route is absent.
    if app.local_auth.is_none() { return Err(StatusCode::NOT_FOUND); }
    let (parts, body) = request.into_parts();
    let authenticator_reset = parts.uri.path() == "/api/v1/admin/accounts/authenticator-reset";
    let administrator_role = parts.uri.path() == "/api/v1/admin/accounts/administrators";
    if administrator_role && !app.account_role_administration { return Err(StatusCode::NOT_FOUND); }
    // A reset hands out an enrollment invitation, so it exists only where account administration and enrollment do.
    if authenticator_reset && (app.account_administration_key.is_none() || !app.local_enrollment) {
        return Err(StatusCode::NOT_FOUND);
    }
    if administrator_role || authenticator_reset {
        let host = parts.uri.authority().map(|value| value.as_str())
            .or_else(|| unique_header(&parts.headers,"host"));
        if host.and_then(|value| super::origin_url(&format!("https://{value}")).ok())
            .is_none_or(|url| url.origin().ascii_serialization()!=app.public_origin) { return Err(DENIED); }
    }
    if parts.uri.path().starts_with("/api/v1/auth/local/enrollment/") && !app.local_enrollment {
        return Err(StatusCode::NOT_FOUND);
    }
    if unique_header(&parts.headers, "origin") != Some(app.public_origin.as_str())
        || parts.uri.query().is_some() { return Err(DENIED); }
    // Do not send a password or consume a recovery code at a disabled provider.
    // Identity independently checks the current policy before issuing a session.
    if let Some(id) = &app.local_provider_id
        && signs_in(parts.uri.path())
        && !enabled_providers(&app).await.contains(id) {
        return Err(DENIED);
    }
    let local = app.local_auth.as_ref().ok_or(StatusCode::NOT_FOUND)?;
    let body = timeout(CHECK_TIMEOUT, to_bytes(body, REQUEST_LIMIT.min(4096)))
        .await.map_err(|_| INVALID)?.map_err(|_| INVALID)?;
    let mut outbound = local.client.post(local.url(parts.uri.path(), None))
        .header(header::ORIGIN, &app.public_origin).header(header::CONTENT_TYPE, "application/json").body(body);
    // Without it the provider would count the failed attempts of all clients together.
    if let Some(address) = parts.extensions.get::<Refusal>().and_then(Refusal::address) && let Some(signer) = &app.session_key {
        outbound = outbound.header("x-fp-client-address", signer.client_address(address)?);
    }
    // Tells the provider that the account has signed in on this browser before. It decides nothing but a limit, so a
    // value that cannot be right is left out and refuses nobody.
    if let Some(browser) = known_browser(&parts.headers) {
        outbound = outbound.header(header::COOKIE, format!("__Host-fp_browser={browser}"));
    }
    if administrator_role {
        let handle = session(&parts.headers).ok_or(StatusCode::UNAUTHORIZED)?;
        let revision = unique_header(&parts.headers,"if-match").ok_or(StatusCode::PRECONDITION_REQUIRED)?;
        let request_id = unique_header(&parts.headers,"idempotency-key").ok_or(INVALID)?;
        outbound = outbound.header(header::COOKIE,format!("__Host-fp_session={handle}"))
            .header(header::IF_MATCH,revision).header("idempotency-key",request_id);
    } else if authenticator_reset {
        let handle = session(&parts.headers).ok_or(StatusCode::UNAUTHORIZED)?;
        let request_id = unique_header(&parts.headers,"idempotency-key").ok_or(INVALID)?;
        outbound = outbound.header(header::COOKIE,format!("__Host-fp_session={handle}")).header("idempotency-key",request_id);
    } else if matches!(parts.uri.path(), "/api/v1/auth/local/devices" | "/api/v1/auth/local/recovery-codes/rotate" | "/api/v1/auth/local/password/change"
        | "/api/v1/auth/local/authenticator/replace" | "/api/v1/auth/local/authenticator/replace/confirm"
        | "/api/v1/auth/local/authenticator/replace/cancel" | "/api/v1/auth/local/passkeys/remove-all" | "/api/v1/auth/local/passkeys/list" | "/api/v1/auth/local/passkeys/remove") {
        let handle = session(&parts.headers).ok_or(StatusCode::UNAUTHORIZED)?;
        outbound = outbound.header(header::COOKIE, format!("__Host-fp_session={handle}"));
    } else if parts.uri.path().ends_with("/logout") && let Some(handle) = session(&parts.headers) {
        outbound = outbound.header(header::COOKIE, format!("__Host-fp_session={handle}"));
    } else if parts.uri.path().ends_with("/logout") && parts.headers.contains_key(header::COOKIE) {
        // Reject ambiguous or invalid platform session cookies.
        if parts.headers.get_all(header::COOKIE).iter().filter_map(|value| value.to_str().ok())
            .any(|value| value.split(';').any(|cookie| cookie.trim_start().starts_with("__Host-fp_session="))) {
            return Err(INVALID);
        }
    }
    if parts.uri.path().starts_with("/api/v1/auth/local/passkeys/") {
        let mut cookies = parts.headers.get_all(header::COOKIE).iter()
            .filter_map(|value| value.to_str().ok()).flat_map(|value| value.split(';'))
            .filter_map(|value| value.trim().strip_prefix("__Host-fp_passkey="));
        if let Some(cookie) = cookies.next() {
            if Uuid::parse_str(cookie).is_err() || cookies.next().is_some() { return Err(INVALID); }
            outbound = outbound.header(header::COOKIE, format!("__Host-fp_passkey={cookie}"));
        }
    }
    let limit = if signs_in(parts.uri.path()) { SIGN_IN_TIMEOUT } else { CHECK_TIMEOUT };
    let reply = provider_reply(outbound, limit).await?;
    if parts.uri.path().ends_with("/logout") && let Some(handle) = session(&parts.headers) { app.places.note(&handle, None); }
    Ok(reply)
}

async fn provider_reply(outbound: reqwest::RequestBuilder, limit: std::time::Duration) -> Result<Response> {
    timeout(limit, async {
        let mut upstream = outbound.send().await.map_err(|_| UNAVAILABLE)?;
        if upstream.status().is_redirection() { return Err(UNAVAILABLE); }
        let mut response = Response::builder().status(upstream.status())
            .header(header::CACHE_CONTROL, "no-store").header(header::CONTENT_TYPE, "application/json");
        for value in upstream.headers().get_all(header::SET_COOKIE) {
            response = response.header(header::SET_COOKIE, value);
        }
        if let Some(value) = upstream.headers().get(header::RETRY_AFTER) {
            response = response.header(header::RETRY_AFTER, value);
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = upstream.chunk().await.map_err(|_| UNAVAILABLE)? {
            if bytes.len() + chunk.len() > super::PROOF_REPLY_LIMIT { return Err(UNAVAILABLE); }
            bytes.extend_from_slice(&chunk);
        }
        response.body(Body::from(bytes)).map_err(|_| UNAVAILABLE)
    }).await.map_err(|_| UNAVAILABLE)?
}

pub async fn workspace(State(app): State<Arc<App>>) -> Result<Response> {
    if app.administration_only { return Err(StatusCode::NOT_FOUND); }
    page(&app.pages, "/index.html")
}

pub async fn shell(State(app): State<Arc<App>>, request: Request) -> Result<Response> {
    page(&app.pages, match request.uri().path() { "/" => "/index.html", path => path })
}

/// The Shell's Content Security Policy. `media-src 'self' blob:` lets application modules play audio and video they
/// fetched through their authenticated API as blob URLs (owner decision 2026-12-14, PRD 0047 R4-2).
pub(crate) const SHELL_CSP: &str =
    "default-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

fn page(pages: &super::held::Pages, path: &str) -> Result<Response> {
    let (mime, bytes) = pages.get(path).ok_or(StatusCode::NOT_FOUND)?;
    Response::builder().header(header::CONTENT_TYPE, mime)
        .header(header::CACHE_CONTROL, "no-store")
        .header("x-content-type-options", "nosniff")
        .header("referrer-policy", "no-referrer")
        .header("content-security-policy", SHELL_CSP)
        .extension(super::held::Shared)
        .body(Body::from(bytes)).map_err(|_| UNAVAILABLE)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct CandidateRoute {
    plugin_id: String,
    label: String,
    path: String,
    candidate: String,
    entry_digest: Option<String>,
    navigation: Option<Navigation>,
    #[serde(default)]
    has_settings: bool,
}

#[derive(serde::Deserialize)]
struct Navigation {
    version: String,
    parent: String,
}

fn navigation_parents(
    applications: &std::collections::BTreeMap<&str, Option<&Navigation>>,
) -> std::collections::BTreeMap<String, String> {
    let parents: std::collections::BTreeMap<_, _> = applications.iter().filter_map(|(&child, declaration)| {
        let navigation = declaration.as_ref()?;
        (navigation.version == "1.0.0" && navigation.parent != child
            && applications.contains_key(navigation.parent.as_str()))
            .then_some((child, navigation.parent.as_str()))
    }).collect();

    parents.iter().filter_map(|(&child, &parent)| {
        let mut visited = std::collections::BTreeSet::from([child]);
        let mut ancestor = parent;
        loop {
            if !visited.insert(ancestor) { return None; }
            match parents.get(ancestor) {
                Some(next) => ancestor = next,
                None => return Some((child.to_owned(), parent.to_owned())),
            }
        }
    }).collect()
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct OptionalRoute {
    consumer: String,
    consumer_candidate: String,
    capability: String,
    version: String,
    plugin_id: String,
    candidate: String,
    path: String,
}

type Applications = std::collections::BTreeMap<String, CandidateRoute>;
type OptionalCapabilities = std::collections::BTreeMap<String, std::collections::BTreeMap<String, String>>;

async fn authorized_optional(app: Arc<App>, handle: &str, organization: &str,
    visible: &Applications, claims: Vec<OptionalRoute>) -> OptionalCapabilities
{
    use futures_util::StreamExt;
    let until = tokio::time::Instant::now() + LINKED_ANSWER;
    let routes = claims.into_iter().filter(|route| visible.get(&route.consumer)
        .is_some_and(|consumer| consumer.candidate == route.consumer_candidate));
    let checks = futures_util::stream::iter(routes.map(|route| {
        let access = super::Access {app:app.clone(),org:organization.into(),handle:handle.into(),
            method:axum::http::Method::GET,path:route.path,capability:None};
        async move {
            if !super::identifier(&route.capability) || route.version.is_empty() || route.version.len() > 128
                || !super::canonical_path(&access.path) { return None; }
            let accepted = timeout(CHECK_TIMEOUT, async {
                let binding = access.route().await?;
                if binding["route"]["pluginId"] != route.plugin_id ||
                    binding["destination"]["candidate"] != route.candidate { return Err(DENIED); }
                access.authorize_by(&binding, Some(until)).await
            }).await;
            matches!(accepted, Ok(Ok(_))).then_some((route.consumer,route.capability,route.version))
        }
    })).buffered(8);
    let mut output = OptionalCapabilities::new();
    for (consumer, capability, version) in checks.collect::<Vec<_>>().await.into_iter().flatten() {
        output.entry(consumer).or_default().insert(capability,version);
    }
    output
}

/// A contribution the Registry serves for the organization (contextual actions 1.0.0). `path` is the provider route
/// that carries the contribution's permission.
#[derive(serde::Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct ActionOffer {
    id: String,
    host: String,
    host_candidate: String,
    point: String,
    point_version: String,
    provider: String,
    provider_candidate: String,
    label: String,
    order: i64,
    handler: String,
    context: Vec<String>,
    path: String,
}

/// Actions bound like optional capabilities: the whole check stops at `bound`, and an action whose check fails, times
/// out or is still running then is dropped. The catalog itself is never affected.
const ACTION_BOUND: std::time::Duration = std::time::Duration::from_millis(650);
const MAX_ACTIONS: usize = 64;
/// How long optional capabilities and actions wait for the answer of a provider's workload. The rest of the 650 ms is
/// for the other checks: one provider that hangs must not take the connections of the others with it.
const LINKED_ANSWER: std::time::Duration = std::time::Duration::from_millis(300);

/// The actions this member may see: host and provider are in the member's authorized catalog at the candidates the
/// Registry resolved, and `check` allows the provider route that carries the contribution's permission.
async fn bounded_actions<F, C>(visible: &Applications, offers: Vec<ActionOffer>, bound: std::time::Duration, check: C)
    -> Vec<ActionOffer>
where
    C: Fn(ActionOffer) -> F,
    F: std::future::Future<Output = (ActionOffer, bool)>,
{
    use futures_util::StreamExt;
    if offers.len() > MAX_ACTIONS { return Vec::new(); }
    let candidate = |plugin: &str, expected: &str| visible.get(plugin).is_some_and(|route| route.candidate == expected);
    let eligible: Vec<_> = offers.into_iter().filter(|offer| offer.host != offer.provider
        && candidate(&offer.host, &offer.host_candidate) && candidate(&offer.provider, &offer.provider_candidate)
        && offer.context.len() <= 16 && super::canonical_path(&offer.path)).collect();
    let mut kept = Vec::new();
    let mut checks = futures_util::stream::iter(eligible.into_iter().map(check)).buffer_unordered(8);
    let _ = timeout(bound, async {
        while let Some((offer, allowed)) = checks.next().await {
            if allowed { kept.push(offer); }
        }
    }).await;
    kept.sort_by(|a, b| a.id.cmp(&b.id));
    kept
}

async fn authorized_actions(app: Arc<App>, handle: &str, organization: &str, visible: &Applications,
    offers: Vec<ActionOffer>) -> Vec<ActionOffer>
{
    let until = tokio::time::Instant::now() + LINKED_ANSWER;
    bounded_actions(visible, offers, ACTION_BOUND, |offer| {
        let access = super::Access {app:app.clone(),org:organization.into(),handle:handle.into(),
            method:axum::http::Method::GET,path:offer.path.clone(),capability:None};
        async move {
            let allowed = timeout(CHECK_TIMEOUT, async {
                let binding = access.route().await?;
                if binding["route"]["pluginId"] != offer.provider ||
                    binding["destination"]["candidate"] != offer.provider_candidate { return Err(DENIED); }
                access.authorize_by(&binding, Some(until)).await
            }).await;
            let allowed = matches!(allowed, Ok(Ok(_)));
            (offer, allowed)
        }
    }).await
}

/// The outcome of one catalog route check. Only a completed allow is visible. A denial excludes the
/// route; a timeout or any other failure makes its application unavailable, never visible.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RouteCheck {
    Visible,
    Denied,
    Unavailable,
    /// Session, permission and route are confirmed, and only the application itself has not answered.
    Silent,
}

impl RouteCheck {
    /// `None` is a check that did not finish within its timeout.
    fn of(checked: Option<Result<()>>) -> Self {
        match checked {
            Some(Ok(())) => Self::Visible,
            Some(Err(DENIED)) => Self::Denied,
            _ => Self::Unavailable,
        }
    }
}

/// Builds the authorized catalog from its route checks. An application with any unavailable route is
/// left out whole and named in the returned set, so the healthy applications stay available. The catalog
/// is unavailable only when nothing is visible and some check failed, or when the one requested
/// application (`only_plugin`) could not be checked.
fn assemble_catalog(checked: Vec<(CandidateRoute, RouteCheck)>, only_plugin: Option<&str>)
    -> Result<(Applications, std::collections::BTreeSet<String>)>
{
    let degraded: std::collections::BTreeSet<String> = checked.iter()
        .filter(|(_, check)| matches!(check, RouteCheck::Unavailable | RouteCheck::Silent))
        .map(|(route, _)| route.plugin_id.clone()).collect();
    let visible_applications: Applications = checked.into_iter()
        .filter(|(route, check)| *check == RouteCheck::Visible && !degraded.contains(&route.plugin_id))
        .map(|(route, _)| (route.plugin_id.clone(), route)).collect();
    if !degraded.is_empty() && (only_plugin.is_some() || visible_applications.is_empty()) {
        return Err(UNAVAILABLE);
    }
    Ok((visible_applications, degraded))
}

/// The applications that are left out only because they hang, with the digest of their module. This member may still use
/// them, so the Shell need not load the page again to be rid of their code. A failure of anything else, also for another
/// route of the application, is no such case.
fn waiting_applications(checked: &[(CandidateRoute, RouteCheck)]) -> std::collections::BTreeMap<String, String> {
    let failed: std::collections::BTreeSet<&str> = checked.iter().filter(|(_, check)| *check == RouteCheck::Unavailable)
        .map(|(route, _)| route.plugin_id.as_str()).collect();
    checked.iter().filter(|(route, check)| *check == RouteCheck::Silent && !failed.contains(route.plugin_id.as_str()))
        .filter_map(|(route, _)| Some((route.plugin_id.clone(), route.entry_digest.clone()?))).collect()
}

/// Until when after its start a catalog check without an answer is asked again, and how long it waits for the
/// application's own answer. An application that is away or hangs must not hold up the catalog of the others: the Shell
/// waits 1.8 seconds for it.
const REPEAT_UNTIL: std::time::Duration = std::time::Duration::from_millis(800);

/// Asks CHECK once more when it got no answer, never after a refusal and never when Identity had no free place: more
/// questions would only keep it busy. The pause is random, so that checks which failed
/// together do not come back together. The caller's time limit covers all attempts. CHECK learns when REPEAT_UNTIL ends.
async fn repeated<T, F: Future<Output = Result<T>>>(check: impl Fn(tokio::time::Instant) -> F) -> Result<T> {
    let until = tokio::time::Instant::now() + REPEAT_UNTIL;
    match check(until).await {
        Err(UNAVAILABLE) if tokio::time::Instant::now() < until => {
            let random = u64::from(uuid::Uuid::new_v4().as_bytes()[0]);
            tokio::time::sleep(std::time::Duration::from_millis(50 + random / 2)).await;
            check(until).await
        }
        answer => answer,
    }.map_err(super::plain)
}

async fn catalog_routes(app: &App, handle: &str, organization: &str) -> Result<(Vec<CandidateRoute>, serde_json::Value)> {
    if timeout(CHECK_TIMEOUT, repeated(|_| distinct_lookup(app, handle, Some(organization))))
        .await.map_err(|_| UNAVAILABLE)??.is_none() {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let registry = &app.registry;
    let token = app.registry_key.proof("fp.registry", "registry:list-applications",
        json!({"org":organization,"request":"applications","fence":"v1"}))?;
    let catalog = timeout(CHECK_TIMEOUT, super::json_reply(registry.client
        .post(registry.url("/internal/v1/registry/applications", None)).bearer_auth(token)
        .json(&json!({"organization":organization})))).await.map_err(|_| UNAVAILABLE)??;
    let routes: Vec<CandidateRoute> = serde_json::from_value(catalog["routes"].clone()).map_err(|_| UNAVAILABLE)?;
    if routes.len() > 100 { return Err(UNAVAILABLE); }
    Ok((routes, catalog))
}

async fn authorized_catalog(app: Arc<App>, handle: &str, organization: &str,
    only_plugin: Option<&str>) -> Result<Catalog>
{
    let (routes, catalog) = catalog_routes(&app, handle, organization).await?;
    use futures_util::StreamExt;
    let checks = futures_util::stream::iter(routes.into_iter()
        .filter(|route| only_plugin.is_none_or(|plugin| plugin == route.plugin_id)).enumerate().map(|(place, route)| {
        let access = super::Access { app:app.clone(), org:organization.to_owned(), handle:handle.to_owned(),
            path:route.path.clone(), method:axum::http::Method::GET, capability:None };
        async move {
            if !super::canonical_path(&access.path) { return (place, route, RouteCheck::Unavailable); }
            let checked = timeout(CHECK_TIMEOUT, repeated(|until| { let (access, route) = (&access, &route); async move {
                let binding = access.route().await?;
                if binding["route"]["pluginId"] != route.plugin_id ||
                    binding["destination"]["candidate"] != route.candidate {
                    return Err(DENIED);
                }
                // Only the list of a page bridges a slow answer, never a request for one application.
                match access.authorize_by(&binding, only_plugin.is_none().then_some(until)).await {
                    // The route is confirmed after the wait, as it is after an answer.
                    Err(super::readiness::SILENT) if access.route().await? == binding => Ok(RouteCheck::Silent),
                    Err(super::readiness::SILENT) => Err(DENIED),
                    answer => answer.map(|_| RouteCheck::Visible),
                }
            }})).await.ok();
            let check = match checked {
                Some(Ok(check)) => check,
                refused => RouteCheck::of(refused.map(|answer| answer.map(|_| ()))),
            };
            (place, route, check)
        }
    }));
    let mut checked: Vec<_> = checks.buffer_unordered(8).collect().await;
    // The Registry's order decides which of two routes beside each other leads to an application, not their speed.
    checked.sort_by_key(|(place, ..)| *place);
    let checked: Vec<_> = checked.into_iter().map(|(_, route, check)| (route, check)).collect();
    let waiting = waiting_applications(&checked);
    let (visible, degraded) = assemble_catalog(checked, only_plugin)?;
    if !degraded.is_empty() {
        // One unavailable application is left out instead of hiding every other one (architecture gap D-4).
        eprintln!("Gateway catalog for {organization} omits unavailable applications: {}",
            degraded.into_iter().collect::<Vec<_>>().join(", "));
    }
    if only_plugin.is_some() {
        return Ok(Catalog { visible, optional: OptionalCapabilities::new(), actions: Vec::new(),
            points: serde_json::Map::new(), waiting });
    }
    let claims = serde_json::from_value::<Vec<OptionalRoute>>(catalog["optional"].clone()).unwrap_or_default();
    // A malformed action list from the Registry leaves out the actions, never the catalog.
    let offers = serde_json::from_value::<Vec<ActionOffer>>(catalog["actions"].clone()).unwrap_or_default();
    let points = catalog["points"].as_object().cloned().unwrap_or_default();
    let (optional, actions) = tokio::join!(
        async {
            if claims.len() > 32 { return OptionalCapabilities::new(); }
            timeout(std::time::Duration::from_millis(650),
                authorized_optional(app.clone(), handle, organization, &visible, claims)).await.unwrap_or_default()
        },
        authorized_actions(app.clone(), handle, organization, &visible, offers));
    Ok(Catalog { visible, optional, actions, points, waiting })
}

struct Catalog {
    visible: Applications,
    optional: OptionalCapabilities,
    actions: Vec<ActionOffer>,
    points: serde_json::Map<String, serde_json::Value>,
    waiting: std::collections::BTreeMap<String, String>,
}

/// The browser projection of the member's actions: both host and provider launchable, and each point's field
/// constraints for the served actions only.
fn browser_actions(actions: Vec<ActionOffer>, launchable: &std::collections::BTreeSet<&str>,
    points: &serde_json::Map<String, serde_json::Value>) -> (Vec<serde_json::Value>, serde_json::Value)
{
    let mut served = serde_json::Map::new();
    let actions = actions.into_iter().filter(|action| launchable.contains(action.host.as_str())
        && launchable.contains(action.provider.as_str()) && points.contains_key(&action.point)).map(|action| {
        served.insert(action.point.clone(), points[&action.point].clone());
        json!({"id":action.id,"host":action.host,"point":action.point,"pointVersion":action.point_version,
            "provider":action.provider,"label":action.label,"order":action.order,"handler":action.handler,
            "context":action.context})
    }).collect();
    (actions, serde_json::Value::Object(served))
}

pub async fn applications(State(app): State<Arc<App>>, request: Request) -> Result<Response> {
    if app.administration_only { return Err(StatusCode::NOT_FOUND); }
    let organization = unique_header(request.headers(), "x-fp-organization")
        .filter(|org| super::identifier(org)).ok_or(INVALID)?;
    let handle = session(request.headers()).ok_or(StatusCode::UNAUTHORIZED)?;
    let Catalog { visible: applications, mut optional, actions, points, waiting } =
        authorized_catalog(app, &handle, organization, None).await?;
    let available = std::env::var_os("FP_FRONTEND_BLOBS").is_some();
    let module = |digest: &str| available && digest.strip_prefix("sha256:").is_some_and(super::hex_digest);
    let launchable = |route: &CandidateRoute| route.entry_digest.as_deref().is_some_and(module);
    let waiting: Vec<_> = waiting.into_iter().filter(|(_, digest)| module(digest))
        .map(|(plugin, digest)| json!({"pluginId":plugin,"entryDigest":digest})).collect();
    let launchable_ids: std::collections::BTreeSet<&str> = applications.values().filter(|route| launchable(route))
        .map(|route| route.plugin_id.as_str()).collect();
    let (actions, points) = browser_actions(actions, &launchable_ids, &points);
    let mut parents = navigation_parents(&applications.values().filter(|route| launchable(route))
        .map(|route| (route.plugin_id.as_str(), route.navigation.as_ref())).collect());
    let summary: Vec<_> = applications.into_values().map(|route| {
        let entry = launchable(&route).then_some(route.entry_digest).flatten();
        let capabilities = optional.remove(&route.plugin_id).unwrap_or_default();
        let parent = parents.remove(&route.plugin_id);
        let mut item = json!({"pluginId":route.plugin_id,"label":route.label,"entryDigest":entry,
            "optionalCapabilities":capabilities});
        if route.has_settings { item["hasSettings"] = json!(true); }
        if let Some(parent) = parent { item["navigationParent"] = json!(parent); }
        item
    }).collect();
    Ok(([(header::CACHE_CONTROL, "no-store")],
        axum::Json(json!({"applications":summary,"actions":actions,"points":points,"waiting":waiting}))).into_response())
}

async fn declarations(app: &App, organization: &str, route: &CandidateRoute) -> Result<Vec<serde_json::Value>> {
    let plugin = &route.plugin_id;
    let registry = &app.registry;
    let proof = app.registry_key.proof("fp.registry", "registry:list-applications",
        json!({"org":organization,"request":plugin,"fence":route.candidate}))?;
    let mut reply = timeout(CHECK_TIMEOUT, super::bounded_json_reply(registry.client
        .post(registry.url("/internal/v1/registry/application-settings",None)).bearer_auth(proof)
        .json(&json!({"organization":organization,"plugin":plugin,"candidate":route.candidate})),REQUEST_LIMIT))
        .await.map_err(|_| UNAVAILABLE)??;
    match reply["settings"].take() {
        serde_json::Value::Array(items) if !items.is_empty() => Ok(items),
        _ => Err(UNAVAILABLE),
    }
}

/// Look up a signed declaration only when requested. Declarations are public metadata,
/// but visibility of an installation and access to its settings are member-scoped.
pub async fn application_settings(State(app): State<Arc<App>>,
    axum::extract::Path(plugin): axum::extract::Path<String>, request: Request) -> Result<Response>
{
    if app.administration_only { return Err(StatusCode::NOT_FOUND); }
    if !super::identifier(&plugin) || request.uri().query().is_some() || request.uri().path().contains('%') {
        return Err(INVALID);
    }
    let organization = unique_header(request.headers(), "x-fp-organization")
        .filter(|org| super::identifier(org)).ok_or(INVALID)?;
    let handle = session(request.headers()).ok_or(StatusCode::UNAUTHORIZED)?;
    let mut catalog = authorized_catalog(app.clone(), &handle, organization, Some(&plugin)).await?;
    let route = catalog.visible.remove(&plugin).filter(|r| r.has_settings).ok_or(DENIED)?;
    let path = format!("{}/settings",route.path);
    // A nested effective route can have a different permission from the application root.
    let access = super::Access { app:app.clone(), org:organization.to_owned(), handle,
        path:format!("{path}/effective"), method:axum::http::Method::GET, capability:None };
    if !super::canonical_path(&access.path) { return Err(DENIED); }
    let binding = timeout(CHECK_TIMEOUT, access.route()).await.map_err(|_| UNAVAILABLE)??;
    if binding["route"]["pluginId"] != plugin || binding["destination"]["candidate"] != route.candidate {
        return Err(DENIED);
    }
    let settings = declarations(&app, organization, &route).await?;
    // Recheck current eligibility, permission, workload and exact binding before disclosure.
    access.check(&binding).await?;
    Ok(([(header::CACHE_CONTROL,"no-store")],
        axum::Json(json!({"path":path,"settings":settings}))).into_response())
}

pub async fn module_asset(State(app): State<Arc<App>>,
    axum::extract::Path((org, plugin, hash)): axum::extract::Path<(String, String, String)>,
    request: Request) -> Result<Response>
{
    if app.administration_only { return Err(StatusCode::NOT_FOUND); }
    if !super::identifier(&org) || !super::identifier(&plugin) || !super::hex_digest(&hash)
        || request.uri().query().is_some() { return Err(INVALID); }
    let handle = session(request.headers()).ok_or(StatusCode::UNAUTHORIZED)?;
    let expected = format!("sha256:{hash}");
    let visible = authorized_catalog(app.clone(), &handle, &org, Some(&plugin)).await?.visible;
    if visible.get(&plugin).and_then(|route| route.entry_digest.as_deref()) != Some(&expected) {
        return Err(StatusCode::NOT_FOUND);
    }
    let root = std::env::var("FP_FRONTEND_BLOBS").map_err(|_| StatusCode::NOT_FOUND)?;
    let bytes = app.modules.get(root.as_ref(), &hash).await?;
    let current = authorized_catalog(app, &handle, &org, Some(&plugin)).await?.visible;
    if current.get(&plugin).and_then(|route| route.entry_digest.as_deref()) != Some(&expected) {
        return Err(StatusCode::NOT_FOUND);
    }
    Response::builder().header(header::CONTENT_TYPE, "text/javascript; charset=utf-8")
        .header("cross-origin-resource-policy", "same-origin")
        .header(header::CACHE_CONTROL, "no-store").header("x-content-type-options", "nosniff")
        .extension(super::held::Shared).body(Body::from(bytes)).map_err(|_| UNAVAILABLE)
}

/// Enabled provider IDs from Identity. The sign-in page offers only configured adapters whose provider is enabled;
/// when Identity cannot answer, it offers none.
async fn enabled_providers(app: &App) -> Vec<String> {
    let Some(signer) = app.session_key.as_ref() else { return Vec::new() };
    let Ok(proof) = signer.proof("fp.identity", "identity:inspect", json!({"jti":Uuid::new_v4().to_string()})) else {
        return Vec::new();
    };
    let request = app.identity.client.post(app.identity.url("/internal/v1/identity/providers/enabled", None)).bearer_auth(proof);
    let Ok(Ok(reply)) = timeout(CHECK_TIMEOUT, super::json_reply(request)).await else { return Vec::new() };
    reply["providers"].as_array().into_iter().flatten().filter_map(|id| id.as_str())
        .map(str::to_owned).collect()
}

pub async fn authentication_methods(State(app): State<Arc<App>>) -> Response {
    let mut providers = if app.federation.is_empty() && app.local_provider_id.is_none() { Vec::new() }
        else { enabled_providers(&app).await };
    let local = app.local_auth.is_some() && app.local_provider_id.as_ref().is_none_or(|id| providers.contains(id));
    providers.retain(|id| app.federation.contains_key(id));
    let mut body = json!({"local": local, "federated": !app.federation.is_empty(),
        "providers": providers,
        "carddav":super::carddav::enabled(&app),
        "caldav":super::carddav::calendar_enabled(&app),
        "webdav":super::carddav::files_enabled(&app),
        "administration":app.administration_only,"accountAdministration":app.account_administration_key.is_some(),
        "federatedAccountLinking":app.federated_account_linking,
        "federatedAccountUnlinking":app.federated_account_unlinking,
        "federatedAccountMigration":app.federated_account_migration,
        "localEnrollment":app.local_enrollment && app.local_auth.is_some(),
        // PRD 0041: invitations exist with either provider kind; without fp_auth they are accepted at the OIDC
        // provider, administrator changes step up there, and connected-device passwords are unavailable.
        "invitations":app.local_enrollment && (app.local_auth.is_some() || !app.federation.is_empty()),
        "federatedInvitations":app.local_enrollment && app.local_auth.is_none() && !app.federation.is_empty(),
        "administratorStepUp":if app.local_auth.is_some() {"local"} else {"provider"},
        "deviceCredentials":app.local_auth.is_some(),
        "accountRoleAdministration":app.account_role_administration,
        "authenticationPolicyAdministration":app.authentication_policy_administration,
        "providerAdministration":app.provider_administration,
        "pluginAdministration":app.registry_catalog_key.is_some(),
        "pluginAdmission":app.registry_package_admission,
        "pluginUninstall":app.registry_uninstall_target.is_some()});
    if let Some(end) = &app.certificates_expire_at { body["certificatesExpireAt"] = json!(end); }
    ([(header::CACHE_CONTROL, "no-store")], axum::Json(body)).into_response()
}

fn link_session_digest(handle: &str) -> String {
    ring::digest::digest(&ring::digest::SHA256,handle.as_bytes()).as_ref().iter()
        .map(|byte| format!("{byte:02x}")).collect()
}

fn client_address(extensions: &axum::http::Extensions) -> Option<IpAddr> { extensions.get::<Refusal>()?.address() }

/// Names the adapter that owns the pending browser flow, so the fixed callback reaches the same adapter.
const PROVIDER_COOKIE: &str = "__Host-fp_oidc_provider";
const CLEAR_FLOW: &str = "__Host-fp_oidc=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0";
const CLEAR_PROVIDER: &str = "__Host-fp_oidc_provider=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0";

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ProviderChoice {
    provider_id: String,
}

/// The configured adapter the browser selected by ID. An empty body selects the only configured adapter.
fn chosen_provider<'a, T>(federation: &'a std::collections::BTreeMap<String, T>, body: &[u8]) -> Result<(&'a str, &'a T)> {
    if body.is_empty() {
        let mut only = federation.iter();
        return match (only.next(), only.next()) {
            (Some((id, adapter)), None) => Ok((id.as_str(), adapter)),
            (None, _) => Err(StatusCode::NOT_FOUND),
            _ => Err(INVALID),
        };
    }
    let choice: ProviderChoice = serde_json::from_slice(body).map_err(|_| INVALID)?;
    federation.get_key_value(&choice.provider_id).map(|(id, adapter)| (id.as_str(), adapter))
        .ok_or(StatusCode::NOT_FOUND)
}

pub async fn begin_federation(State(app): State<Arc<App>>, request: Request) -> Result<Response> {
    if unique_header(request.headers(), "origin") != Some(app.public_origin.as_str())
        || request.uri().query().is_some() {
        return Err(DENIED);
    }
    if app.federation.is_empty() { return Err(StatusCode::NOT_FOUND); }
    let binding_path = match request.uri().path() {
        "/api/v1/auth/oidc/link" if app.federated_account_linking => Some("/internal/v1/oidc/link/begin"),
        "/api/v1/auth/oidc/unlink" if app.federated_account_unlinking => Some("/internal/v1/oidc/unlink/begin"),
        "/api/v1/auth/oidc/migrate" if app.federated_account_migration => Some("/internal/v1/oidc/migrate/begin"),
        "/api/v1/auth/oidc/link" | "/api/v1/auth/oidc/unlink" | "/api/v1/auth/oidc/migrate" => return Err(StatusCode::NOT_FOUND),
        _ => None,
    };
    let link_handle = if binding_path.is_some() { Some(session(request.headers()).ok_or(StatusCode::UNAUTHORIZED)?) } else { None };
    let address = client_address(request.extensions());
    let body = timeout(CHECK_TIMEOUT, to_bytes(request.into_body(), 256)).await.map_err(|_| INVALID)?.map_err(|_| INVALID)?;
    let (id, (peer, approved)) = chosen_provider(&app.federation, &body)?;
    let begin = match link_handle.zip(binding_path) { Some((handle,path)) => Begin::Bound(handle,path), None => Begin::SignIn };
    forward_federation_begin(&app,address,id,peer,approved,begin).await
}


#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct InvitationChoice {
    token: String,
    provider_id: Option<String>,
}

/// PRD 0041: with no native provider, an invitation is accepted by signing in at the installation's OIDC provider.
/// The callback binds the verified identity to the invited account and signs it in.
pub async fn begin_federated_invitation(State(app): State<Arc<App>>, request: Request) -> Result<Response> {
    if unique_header(request.headers(), "origin") != Some(app.public_origin.as_str())
        || request.uri().query().is_some() {
        return Err(DENIED);
    }
    if app.federation.is_empty() || app.local_auth.is_some() || !app.local_enrollment { return Err(StatusCode::NOT_FOUND); }
    let address = client_address(request.extensions());
    let body = timeout(CHECK_TIMEOUT, to_bytes(request.into_body(), 512)).await.map_err(|_| INVALID)?.map_err(|_| INVALID)?;
    let choice: InvitationChoice = serde_json::from_slice(&body).map_err(|_| INVALID)?;
    if choice.token.len() != 43 || !choice.token.bytes().all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b)) {
        return Err(INVALID);
    }
    let selection = match &choice.provider_id {
        Some(id) => serde_json::to_vec(&json!({"providerId":id})).map_err(|_| UNAVAILABLE)?,
        None => Vec::new(),
    };
    let (id, (peer, approved)) = chosen_provider(&app.federation, &selection)?;
    forward_federation_begin(&app,address,id,peer,approved,Begin::Invitation(choice.token)).await
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct AdministratorStepUp {
    account_id: String,
    assigned: bool,
}

/// PRD 0041: with no native provider, appointing or removing an account administrator starts a fresh sign-in at the
/// installation's OIDC provider (`prompt=login`, `max_age`). The adapter applies the change at the callback only when
/// the ID token's `auth_time` is recent; Identity checks it again.
pub async fn begin_administrator_step_up(State(app): State<Arc<App>>, request: Request) -> Result<Response> {
    if !app.account_role_administration || app.local_auth.is_some() { return Err(StatusCode::NOT_FOUND); }
    let (parts, body) = request.into_parts();
    let host = parts.uri.authority().map(|value| value.as_str()).or_else(|| unique_header(&parts.headers,"host"));
    if unique_header(&parts.headers, "origin") != Some(app.public_origin.as_str()) || parts.uri.query().is_some()
        || host.and_then(|value| super::origin_url(&format!("https://{value}")).ok())
            .is_none_or(|url| url.origin().ascii_serialization()!=app.public_origin) { return Err(DENIED); }
    let handle = session(&parts.headers).ok_or(StatusCode::UNAUTHORIZED)?;
    let revision = unique_header(&parts.headers,"if-match").ok_or(StatusCode::PRECONDITION_REQUIRED)?
        .strip_prefix('"').and_then(|value| value.strip_suffix('"'))
        .and_then(|value| value.parse::<i64>().ok()).filter(|value| *value >= 1).ok_or(INVALID)?;
    let request_id = unique_header(&parts.headers,"idempotency-key")
        .and_then(|value| Uuid::parse_str(value).ok()).ok_or(INVALID)?;
    let body = timeout(CHECK_TIMEOUT, to_bytes(body, 256)).await.map_err(|_| INVALID)?.map_err(|_| INVALID)?;
    let change: AdministratorStepUp = serde_json::from_slice(&body).map_err(|_| INVALID)?;
    let account = Uuid::parse_str(&change.account_id).map_err(|_| INVALID)?;
    let command = serde_json::to_vec(&json!({"accountId":account.to_string(),"assigned":change.assigned,
        "revision":revision,"requestId":request_id.to_string()})).map_err(|_| UNAVAILABLE)?;
    let (id, (peer, approved)) = chosen_provider(&app.federation, &[])?;
    forward_federation_begin(&app,client_address(&parts.extensions),id,peer,approved,Begin::StepUp(handle,command)).await
}

/// What the adapter is asked to start.
enum Begin<'a> {
    /// An ordinary sign-in.
    SignIn,
    /// A flow bound to the current platform session at an adapter path (linking, unlinking, migration, provider test).
    Bound(String, &'a str),
    /// PRD 0041: a sign-in that accepts the invitation with this token.
    Invitation(String),
    /// PRD 0041: an administrator step-up for the current session, carrying the exact change.
    StepUp(String, Vec<u8>),
}

async fn forward_federation_begin(app: &App, address: Option<IpAddr>, provider: &str, peer: &super::Peer,
    approved: &reqwest::Url, begin: Begin<'_>) -> Result<Response> {
    timeout(CHECK_TIMEOUT, async {
        let _place = app.adapters.open(address, CHECK_TIMEOUT).await?;
        let upstream = match begin {
            Begin::Bound(handle, path) => {
                if lookup(app,&handle,None).await?.is_none() { return Err(StatusCode::UNAUTHORIZED); }
                peer.client.post(peer.url(path,None)).header("x-fp-link-session",link_session_digest(&handle))
            }
            Begin::StepUp(handle, command) => {
                if lookup(app,&handle,None).await?.is_none() { return Err(StatusCode::UNAUTHORIZED); }
                peer.client.post(peer.url("/internal/v1/oidc/step-up/begin",None))
                    .header("x-fp-link-session",link_session_digest(&handle))
                    .header(header::CONTENT_TYPE,"application/json").body(command)
            }
            Begin::Invitation(token) => peer.client.post(peer.url("/internal/v1/oidc/invitation/begin",None))
                .header("x-fp-invitation",token),
            Begin::SignIn => peer.client.post(peer.url("/api/v1/auth/oidc/begin",None)),
        };
        let mut upstream = upstream.header(header::ORIGIN, &app.public_origin).send().await.map_err(|_| UNAVAILABLE)?;
        if !upstream.status().is_success() { return Err(UNAVAILABLE); }
        let cookies = upstream.headers().get_all(header::SET_COOKIE).iter().cloned().collect::<Vec<_>>();
        let mut data = Vec::new();
        while let Some(chunk) = upstream.chunk().await.map_err(|_| UNAVAILABLE)? {
            if data.len() + chunk.len() > super::PROOF_REPLY_LIMIT { return Err(UNAVAILABLE); }
            data.extend_from_slice(&chunk);
        }
        if cookies.len() != 1 || !cookies[0].as_bytes().starts_with(b"__Host-fp_oidc=") { return Err(UNAVAILABLE); }
        let data: serde_json::Value = serde_json::from_slice(&data).map_err(|_| UNAVAILABLE)?;
        let url = data["authorizationUrl"].as_str().and_then(|url| reqwest::Url::parse(url).ok())
            .filter(|url| url.origin() == approved.origin() && url.username().is_empty() &&
                url.password().is_none() && url.fragment().is_none()).ok_or(UNAVAILABLE)?;
        let selected = header::HeaderValue::from_str(&format!(
            "{PROVIDER_COOKIE}={provider}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=300")).map_err(|_| UNAVAILABLE)?;
        let mut response = ([(header::CACHE_CONTROL, header::HeaderValue::from_static("no-store"))],
            axum::Json(json!({"authorizationUrl":url.as_str()}))).into_response();
        response.headers_mut().append(header::SET_COOKIE, cookies[0].clone());
        response.headers_mut().append(header::SET_COOKIE, selected);
        Ok(response)
    }).await.map_err(|_| UNAVAILABLE)?
}

/// The single value of browser cookie NAME, when it is present exactly once.
fn single_cookie<'a>(headers: &'a axum::http::HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers.get_all(header::COOKIE).iter()
        .filter_map(|value| value.to_str().ok()).flat_map(|value| value.split(';'))
        .filter_map(|value| value.trim().split_once('=')).filter(|(key, _)| *key == name).map(|(_, value)| value);
    let value = values.next()?;
    values.next().is_none().then_some(value)
}

/// The adapter named by the flow's provider cookie. A tampered name selects at most another configured adapter,
/// which holds no matching flow state and rejects the callback.
fn callback_adapter<'a>(app: &'a App, headers: &axum::http::HeaderMap) -> Result<&'a super::Peer> {
    let provider = single_cookie(headers, PROVIDER_COOKIE).ok_or(DENIED)?;
    app.federation.get(provider).map(|(peer, _)| peer).ok_or(DENIED)
}

pub async fn complete_federation(State(app): State<Arc<App>>, request: Request) -> Result<Response> {
    if app.federation.is_empty() { return Err(StatusCode::NOT_FOUND); }
    let query = request.uri().query().filter(|query| query.len() <= 8192).ok_or(INVALID)?;
    let cookie = single_cookie(request.headers(), "__Host-fp_oidc").filter(|value| (22..=128).contains(&value.len()) &&
        value.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte))).ok_or(DENIED)?;
    let peer = callback_adapter(&app, request.headers())?;
    let binding_management = app.federated_account_linking || app.federated_account_unlinking
        || app.federated_account_migration;
    let current_handle = session(request.headers());
    let step_up = app.account_role_administration && app.local_auth.is_none();
    let link_digest = if binding_management || step_up
        || (app.administration_only && app.authentication_policy_administration) {
        current_handle.as_deref().map(link_session_digest)
    } else { None };
    let address = client_address(request.extensions());
    // The browser shows the answer as a page, so also a failure leads to one of the Shell, which starts a new sign-in.
    let ended = |result: &str| Response::builder().status(StatusCode::SEE_OTHER).header(header::CACHE_CONTROL, "no-store")
        .header(header::REFERRER_POLICY, "no-referrer").header(header::LOCATION, format!("/?auth={result}"))
        .header(header::SET_COOKIE, CLEAR_PROVIDER).header(header::SET_COOKIE, CLEAR_FLOW)
        .body(Body::empty()).map_err(|_| UNAVAILABLE);
    let Ok(_place) = app.adapters.open(address, ADAPTER_WAIT).await else { return ended("busy") };
    let answer = timeout(SIGN_IN_TIMEOUT, async {
        let mut request_to_adapter = peer.client.get(peer.url("/api/v1/auth/oidc/callback", Some(query)))
            .header(header::COOKIE, format!("__Host-fp_oidc={cookie}"));
        if let Some(hash) = link_digest {
            request_to_adapter = request_to_adapter.header("x-fp-link-session",hash);
        }
        let upstream = request_to_adapter.send().await.map_err(|_| UNAVAILABLE)?;
        let response = Response::builder().status(StatusCode::SEE_OTHER)
            .header(header::CACHE_CONTROL, "no-store").header(header::REFERRER_POLICY, "no-referrer")
            .header(header::SET_COOKIE, CLEAR_PROVIDER);
        let result = unique_header(upstream.headers(),"x-fp-binding-result");
        // PRD 0041 outcomes: an administrator step-up and a federated invitation acceptance.
        let stepped = step_up.then(|| unique_header(upstream.headers(),"x-fp-step-up-result")).flatten();
        let invitation = unique_header(upstream.headers(),"x-fp-invitation-result");
        if !upstream.status().is_success() {
            let destination = if binding_management && upstream.status()==StatusCode::CONFLICT {
                match result {
                    Some("unlinked") => "/?auth=unlink-failed",
                    Some("migrated") => "/?auth=migrate-failed",
                    _ => "/?auth=link-failed",
                }
            } else if upstream.status()==StatusCode::GATEWAY_TIMEOUT { "/?auth=provider-slow" }
            // The adapter got no answer from Identity, or this browser did not get the answer to the same return.
            else if upstream.status()==StatusCode::BAD_GATEWAY
                || unique_header(upstream.headers(),"x-fp-flow-result")==Some("used") { "/?auth=unconfirmed" }
            else if stepped == Some("conflict") { "/?auth=administrator-conflict" }
            else if stepped == Some("refused") { "/?auth=step-up-required" }
            else if invitation == Some("refused") { "/?auth=invitation-failed" }
            else { "/?auth=failed" };
            return response.header(header::LOCATION, destination).header(header::SET_COOKIE,CLEAR_FLOW)
                .body(Body::empty()).map_err(|_| UNAVAILABLE);
        }
        if upstream.status()==StatusCode::NO_CONTENT
            && unique_header(upstream.headers(),"x-fp-provider-test")==Some("passed") {
            let handle = current_handle.as_deref().ok_or(DENIED)?;
            if !app.administration_only || !app.authentication_policy_administration
                || lookup(&app,handle,None).await?.is_none() { return Err(DENIED); }
            return response.header(header::LOCATION,"/?auth=provider-tested").header(header::SET_COOKIE,CLEAR_FLOW)
                .body(Body::empty()).map_err(|_| UNAVAILABLE);
        }
        if upstream.status()==StatusCode::NO_CONTENT && stepped == Some("saved") {
            // The administrative Shell warns when the IdP did not report multi-factor authentication.
            let destination = if unique_header(upstream.headers(),"x-fp-mfa") == Some("reported") {
                "/?auth=administrator-saved" } else { "/?auth=administrator-saved-mfa-unreported" };
            return response.header(header::LOCATION,destination).header(header::SET_COOKIE,CLEAR_FLOW)
                .body(Body::empty()).map_err(|_| UNAVAILABLE);
        }
        if upstream.status()==StatusCode::NO_CONTENT && binding_management {
            let destination = match result {
                Some("unlinked") => "/?auth=unlinked",
                Some("migrated") => "/?auth=migrated",
                _ => "/?auth=linked",
            };
            return response.header(header::LOCATION,destination).header(header::SET_COOKIE,CLEAR_FLOW)
                .body(Body::empty()).map_err(|_| UNAVAILABLE);
        }
        let cookies = upstream.headers().get_all(header::SET_COOKIE);
        if !cookies.iter().any(|value| value.as_bytes().starts_with(b"__Host-fp_session=")) {
            return Err(UNAVAILABLE);
        }
        let mut response = response;
        for value in cookies { response = response.header(header::SET_COOKIE, value); }
        response.header(header::LOCATION, "/").body(Body::empty()).map_err(|_| UNAVAILABLE)
    }).await.unwrap_or(Err(UNAVAILABLE));
    // Whether the sign-in or the change took effect is not known here.
    if answer.as_ref().err() == Some(&UNAVAILABLE) { ended("unconfirmed") } else { answer }
}

pub async fn logout(State(app): State<Arc<App>>, request: Request) -> Result<Response> {
    let Some(signer) = &app.session_revocation_key else { return local_auth(State(app), request).await; };
    if unique_header(request.headers(), "origin") != Some(app.public_origin.as_str())
        || request.uri().query().is_some() {
        return Err(DENIED);
    }
    if let Some(handle) = session(request.headers()) {
        let proof = signer.proof("fp.identity", "identity:revoke", json!({"jti":Uuid::new_v4().to_string()}))?;
        let authority = &app.identity;
        let response = timeout(CHECK_TIMEOUT, authority.client
            .post(authority.url("/internal/v1/identity/sessions/revoke", None)).bearer_auth(proof)
            .json(&json!({"handle":handle})).send()).await.map_err(|_| UNAVAILABLE)?.map_err(|_| UNAVAILABLE)?;
        if response.status() != StatusCode::NO_CONTENT { return Err(UNAVAILABLE); }
        app.places.note(&handle, None);
    } else if request.headers().get_all(header::COOKIE).iter().any(|value| {
        value.to_str().is_ok_and(|value| value.split(';').any(|cookie|
            cookie.trim_start().starts_with("__Host-fp_session=")))
    }) {
        return Err(INVALID);
    }
    Ok(([(header::CACHE_CONTROL, "no-store"), (header::SET_COOKIE,
        "__Host-fp_session=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0")],
        axum::Json(json!({"status":"signed_out"}))).into_response())
}

const AUDIT_READ: &str = "platform.audit.read";

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct AccountLookup {
    account_id: String,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct AccountStatus {
    account_id: String,
    enabled: bool,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct CreateAccount {
    display_name: String,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct AccountInvitation {
    account_id: String,
    token: String,
    organization_id: Option<String>,
}

const ADD_MEMBER: &str = "platform.organizations.members.add";

/// An organization invitation adds the account to the organization when enrollment completes, so only an
/// administrator who may add members to that organization can issue one. Authorization checks it again at admission.
async fn may_add_members(app: &App, handle: &str, organization: &str) -> Result<()> {
    let proof = app.identity_key.proof("fp.identity", "identity:delegate", json!({"jti":Uuid::new_v4().to_string()}))?;
    let delegated = super::json_reply(app.identity.client.post(app.identity.url("/internal/v1/identity/delegations", None))
        .bearer_auth(proof).json(&json!({"handle":handle,"organizationId":organization,"action":ADD_MEMBER,
            "resourceOwner":"fp.authorization","resourceType":"platform.organization","resourceId":organization,
            "capabilityVersion":"1.0.0"}))).await?;
    let token = delegated["proof"].as_str().ok_or(UNAVAILABLE)?;
    let peer = &app.authorization;
    super::json_reply(peer.client.get(peer.url("/internal/v1/authorization/organization-members/addition", None))
        .bearer_auth(token)).await?;
    Ok(())
}

pub async fn admin_account(State(app): State<Arc<App>>, request: Request) -> Result<Response> {
    let signer = app.account_administration_key.as_ref().ok_or(StatusCode::NOT_FOUND)?;
    let (parts, body) = request.into_parts();
    let host = parts.uri.authority().map(|value| value.as_str())
        .or_else(|| unique_header(&parts.headers, "host"));
    if unique_header(&parts.headers, "origin") != Some(app.public_origin.as_str())
        || host.and_then(|value| super::origin_url(&format!("https://{value}")).ok())
            .is_none_or(|url| url.origin().ascii_serialization() != app.public_origin)
        || parts.uri.query().is_some()
    { return Err(DENIED); }
    let handle = session(&parts.headers).ok_or(StatusCode::UNAUTHORIZED)?;
    timeout(CHECK_TIMEOUT, async {
        let input = to_bytes(body, 1024).await.map_err(|_| INVALID)?;
        let (path, command) = if parts.uri.path() == "/api/v1/admin/accounts/invitations" {
            if !app.local_enrollment { return Err(StatusCode::NOT_FOUND); }
            let invite: AccountInvitation = serde_json::from_slice(&input).map_err(|_| INVALID)?;
            let request_id = unique_header(&parts.headers, "idempotency-key")
                .and_then(|value| Uuid::parse_str(value).ok()).ok_or(INVALID)?;
            let account_id = Uuid::parse_str(&invite.account_id).map_err(|_| INVALID)?;
            let mut command = json!({"handle":handle,"accountId":account_id.to_string(),
                "token":invite.token,"requestId":request_id.to_string()});
            if let Some(organization) = invite.organization_id {
                if !super::identifier(&organization) { return Err(INVALID); }
                may_add_members(&app, &handle, &organization).await?;
                command["organizationId"] = json!(organization);
            }
            ("/internal/v1/identity/accounts/invitations", command)
        } else if parts.uri.path() == "/api/v1/admin/accounts" {
            let input: CreateAccount = serde_json::from_slice(&input).map_err(|_| INVALID)?;
            let request_id = unique_header(&parts.headers, "idempotency-key")
                .and_then(|value| Uuid::parse_str(value).ok()).ok_or(INVALID)?;
            ("/internal/v1/identity/accounts/creation",
                json!({"handle":handle,"displayName":input.display_name,"requestId":request_id.to_string()}))
        } else if parts.method == axum::http::Method::PUT {
            let status: AccountStatus = serde_json::from_slice(&input).map_err(|_| INVALID)?;
            let revision = unique_header(&parts.headers, "if-match")
                .ok_or(StatusCode::PRECONDITION_REQUIRED)?
                .strip_prefix('"').and_then(|value| value.strip_suffix('"'))
                .and_then(|value| value.parse::<i64>().ok()).ok_or(INVALID)?;
            let request_id = unique_header(&parts.headers, "idempotency-key")
                .and_then(|value| Uuid::parse_str(value).ok()).ok_or(INVALID)?;
            let account_id = Uuid::parse_str(&status.account_id).map_err(|_| INVALID)?;
            ("/internal/v1/identity/accounts/administration",json!({"handle":handle,"accountId":account_id.to_string(),
                "change":{"enabled":status.enabled,"revision":revision,"requestId":request_id.to_string()}}))
        } else {
            let lookup: AccountLookup = serde_json::from_slice(&input).map_err(|_| INVALID)?;
            let account_id = Uuid::parse_str(&lookup.account_id).map_err(|_| INVALID)?;
            ("/internal/v1/identity/accounts/administration",json!({"handle":handle,"accountId":account_id.to_string()}))
        };
        let body = serde_json::to_vec(&command).map_err(|_| UNAVAILABLE)?;
        let digest = URL_SAFE_NO_PAD.encode(ring::digest::digest(&ring::digest::SHA256, &body));
        let proof = signer.proof("fp.identity", "identity:administer-accounts",
            json!({"jti":Uuid::new_v4().to_string(),"account_command_digest":digest}))?;
        let authority = &app.identity;
        let mut upstream = authority.client.post(authority.url(path, None))
            .bearer_auth(proof).header(header::CONTENT_TYPE,"application/json")
            .body(body).send().await.map_err(|_| UNAVAILABLE)?;
        let status = upstream.status();
        if !matches!(status.as_u16(), 200 | 400 | 403 | 404 | 409 | 503) { return Err(UNAVAILABLE); }
        let mut bytes = Vec::new();
        while let Some(chunk) = upstream.chunk().await.map_err(|_| UNAVAILABLE)? {
            if bytes.len() + chunk.len() > 1024 { return Err(UNAVAILABLE); }
            bytes.extend_from_slice(&chunk);
        }
        Response::builder().status(status).header(header::CONTENT_TYPE,"application/json")
            .header(header::CACHE_CONTROL,"no-store").body(Body::from(bytes)).map_err(|_| UNAVAILABLE)
    }).await.map_err(|_| UNAVAILABLE)?
}

async fn audit_actor(app: &App, handle: &str, organization: &str) -> Result<String> {
    let current = lookup(app, handle, Some(organization)).await?.ok_or(StatusCode::UNAUTHORIZED)?;
    let actor = current["actorId"].as_str().filter(|value| Uuid::parse_str(value).is_ok()).ok_or(UNAVAILABLE)?;
    let resource = json!({"organizationId":organization,"owner":"fp.audit","type":"platform.audit",
        "id":"records","capabilityVersion":"1.0.0"});
    let delegate = app.identity_key.proof("fp.identity", "identity:delegate",
        json!({"jti":Uuid::new_v4().to_string()}))?;
    let delegated = super::json_reply(app.identity.client.post(app.identity.url("/internal/v1/identity/delegations", None))
        .bearer_auth(delegate).json(&json!({"handle":handle,"organizationId":organization,"action":AUDIT_READ,
            "resourceOwner":resource["owner"],"resourceType":resource["type"],"resourceId":resource["id"],
            "capabilityVersion":resource["capabilityVersion"]}))).await?;
    let proof = delegated["proof"].as_str().ok_or(UNAVAILABLE)?;
    let authorization = &app.authorization;
    let decision = super::json_reply(authorization.client.post(authorization.url("/api/v1/authorization/check", None))
        .bearer_auth(proof).json(&json!({"organizationId":organization,"action":AUDIT_READ,"resource":resource}))).await?;
    if decision["decision"] != "allow" { return Err(DENIED); }
    Ok(actor.to_owned())
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct AuditPage {
    #[serde(default)]
    after: u64,
    actor_id: Option<String>,
    action: Option<String>,
    since: Option<String>,
    until: Option<String>,
}

/// Largest scoped Audit export the Gateway relays. A larger upstream body fails rather than truncating.
const AUDIT_EXPORT_LIMIT: usize = 8 * 1024 * 1024;
const AUDIT_EXPORT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

impl AuditPage {
    /// Upstream query parameters. Identifiers are checked here; Audit validates RFC 3339 instants and order.
    fn query(&self, organization: &str) -> Result<Vec<(&'static str, String)>> {
        let instant = |value: &str| value.len() <= 64
            && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || b":.+-".contains(&byte));
        if self.after > 9_007_199_254_740_991
            || [&self.actor_id, &self.action].into_iter().flatten().any(|value| !super::identifier(value))
            || [&self.since, &self.until].into_iter().flatten().any(|value| !instant(value)) {
            return Err(INVALID);
        }
        let mut query = vec![("organizationId", organization.to_owned()), ("after", self.after.to_string())];
        for (name, value) in [("actorId", &self.actor_id), ("action", &self.action), ("since", &self.since),
            ("until", &self.until)] {
            if let Some(value) = value { query.push((name, value.clone())); }
        }
        Ok(query)
    }
}

/// The session behind an open export. Its permission is checked until the browser has the whole export.
pub(super) struct AuditReader { app: Arc<App>, handle: String, organization: String, actor: String, until: Instant }

impl AuditReader {
    pub(super) async fn check(&self) -> Result<(String, Confirmation)> {
        let started = Instant::now();
        // A browser that takes a little now and then would keep the place for hours.
        if started >= self.until { return Err(StatusCode::REQUEST_TIMEOUT); }
        let actor = timeout(CHECK_TIMEOUT, audit_actor(&self.app, &self.handle, &self.organization)).await.map_err(|_| UNAVAILABLE)??;
        if actor != self.actor { return Err(DENIED); }
        Ok((String::new(), Confirmation::new(started)))
    }
}

/// Too many exports are open. The page tells this apart from a failure.
fn export_limit() -> Response {
    (UNAVAILABLE, [(header::CACHE_CONTROL, "no-store")], axum::Json(json!({"code":"EXPORT_LIMIT"}))).into_response()
}

/// Reads one Audit reply of at most `limit` bytes. Audit's validation failures stay client errors, and so does its limit
/// on exports.
async fn audit_reply(request: reqwest::RequestBuilder, limit: usize) -> Result<(reqwest::Response, Vec<u8>)> {
    let mut response = request.send().await.map_err(|_| UNAVAILABLE)?;
    match response.status().as_u16() {
        200 => {}
        400 => return Err(INVALID),
        401 | 403 | 404 | 409 => return Err(DENIED),
        429 => return Err(StatusCode::TOO_MANY_REQUESTS),
        _ => return Err(UNAVAILABLE),
    }
    let size = response.content_length().unwrap_or(0);
    if size > limit as u64 { return Err(UNAVAILABLE); }
    let mut body = Vec::with_capacity(size as usize);
    while let Some(chunk) = response.chunk().await.map_err(|_| UNAVAILABLE)? {
        if body.len() + chunk.len() > limit { return Err(UNAVAILABLE); }
        body.extend_from_slice(&chunk);
    }
    Ok((response, body))
}

pub async fn audit_access(State(app): State<Arc<App>>, request: Request) -> Result<Response> {
    if !app.administration_only || app.audit.is_none() { return Err(StatusCode::NOT_FOUND); }
    let handle = session(request.headers()).ok_or(StatusCode::UNAUTHORIZED)?;
    let organization = unique_header(request.headers(), "x-fp-organization").filter(|org| super::identifier(org))
        .ok_or(INVALID)?;
    timeout(CHECK_TIMEOUT, audit_actor(&app, &handle, organization)).await.map_err(|_| UNAVAILABLE)??;
    Ok(([(header::CACHE_CONTROL, "no-store")], axum::Json(json!({"allowed":true}))).into_response())
}

pub async fn read_audit(State(app): State<Arc<App>>, axum::extract::Query(page): axum::extract::Query<AuditPage>,
    request: Request) -> Result<Response>
{
    if !app.administration_only { return Err(StatusCode::NOT_FOUND); }
    let (peer, signer) = app.audit.as_ref().ok_or(StatusCode::NOT_FOUND)?;
    let handle = session(request.headers()).ok_or(StatusCode::UNAUTHORIZED)?;
    let organization = unique_header(request.headers(), "x-fp-organization").filter(|org| super::identifier(org))
        .ok_or(INVALID)?;
    let mut query = page.query(organization)?;
    query.push(("limit", "10".into()));
    timeout(CHECK_TIMEOUT, async {
        let actor = audit_actor(&app, &handle, organization).await?;
        let proof = signer.proof("fp.audit", "audit:read",
            json!({"jti":Uuid::new_v4().to_string(),"sub":actor,"organization_id":organization}))?;
        let upstream = peer.client.get(peer.url("/api/v1/audit/records", None)).bearer_auth(proof).query(&query);
        let (_, body) = audit_reply(upstream, super::PROOF_REPLY_LIMIT).await?;
        let audit: serde_json::Value = serde_json::from_slice(&body).map_err(|_| UNAVAILABLE)?;
        if audit_actor(&app, &handle, organization).await? != actor { return Err(DENIED); }
        Ok(([(header::CACHE_CONTROL, "no-store")], axum::Json(audit)).into_response())
    }).await.map_err(|_| UNAVAILABLE)?
}

/// Scoped JSON Lines download on the administrative origin only. Authorization is checked before and after
/// the upstream read and until the browser has everything, and the record cursor to resume from is relayed when Audit
/// capped the export. An export keeps its place until then. It ends when the browser takes nothing for IDLE_LIMIT, or
/// after the total time for an export.
pub async fn export_audit(State(app): State<Arc<App>>, axum::extract::Query(page): axum::extract::Query<AuditPage>,
    request: Request) -> Result<Response>
{
    if !app.administration_only { return Err(StatusCode::NOT_FOUND); }
    let (peer, signer) = app.audit.as_ref().ok_or(StatusCode::NOT_FOUND)?;
    let (parts, _) = request.into_parts();
    if !super::matches_request_origin(&parts, &app.public_origin)
        || unique_header(&parts.headers, "origin").is_some_and(|origin| origin != app.public_origin) {
        return Err(DENIED);
    }
    let handle = session(&parts.headers).ok_or(StatusCode::UNAUTHORIZED)?;
    let organization = unique_header(&parts.headers, "x-fp-organization").filter(|org| super::identifier(org))
        .ok_or(INVALID)?;
    let query = page.query(organization)?;
    timeout(AUDIT_EXPORT_TIMEOUT, async {
        let actor = audit_actor(&app, &handle, organization).await?;
        let account = Uuid::parse_str(&actor).map_err(|_| UNAVAILABLE)?;
        let Ok(slots) = app.exports.open(None, account, organization) else { return Ok(export_limit()) };
        let proof = signer.proof("fp.audit", "audit:read",
            json!({"jti":Uuid::new_v4().to_string(),"sub":actor,"organization_id":organization}))?;
        let upstream = peer.client.get(peer.url("/api/v1/audit/records/export", None)).bearer_auth(proof).query(&query);
        let (upstream, body) = match audit_reply(upstream, AUDIT_EXPORT_LIMIT).await {
            Err(StatusCode::TOO_MANY_REQUESTS) => return Ok(export_limit()),
            reply => reply?,
        };
        let next = match upstream.headers().get("fp-audit-next-sequence") {
            None => None,
            Some(value) => Some(value.to_str().ok().and_then(|text| text.parse::<u64>().ok())
                .filter(|sequence| *sequence <= 9_007_199_254_740_991).ok_or(UNAVAILABLE)?),
        };
        let until = Instant::now() + app.pace.held;
        let reader = AuditReader { app: app.clone(), handle, organization: organization.to_owned(), actor, until };
        let (_, confirmed) = reader.check().await?;
        let mut reply = Response::builder()
            .header(header::CONTENT_TYPE, "application/x-ndjson")
            .header(header::CONTENT_DISPOSITION, format!("attachment; filename=\"audit-{organization}.jsonl\""))
            .header(header::CACHE_CONTROL, "no-store")
            .header("x-content-type-options", "nosniff");
        if let Some(sequence) = next { reply = reply.header("fp-audit-next-sequence", sequence); }
        // The upstream reply has ended; what is left of the export is in BODY.
        reply.body(super::stream_body(Transfer { authority: Authority::Audit(reader), binding: serde_json::Value::Null, upstream,
            confirmed, buffered: body.into(), refusal: super::refusal(&parts), slots })).map_err(|_| UNAVAILABLE)
    }).await.map_err(|_| UNAVAILABLE)?
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields,rename_all = "camelCase")]
struct GroupInput {
    group_id: String,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct MembershipInput {
    group_id: String,
    member_id: String,
    assigned: bool,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ProfileInput {
    display_name: String,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct MemberInput {
    member_id: String,
}

const STAGE_PROVIDER: &str = "platform.authentication.providers.configure";
const ACTIVATE_PROVIDER: &str = "platform.authentication.providers.activate";
const MANAGE_SERVER_SETTINGS: &str = "platform.settings.server.manage";
const MANAGE_PROVIDER_POLICY: &str = "platform.organizations.authentication.manage";
const DISABLE_PLUGIN: &str = "platform.plugins.disable";
const PURGE_PLUGIN: &str = "platform.plugins.purge";
const UNINSTALL_PLUGIN: &str = "platform.plugins.uninstall";
const ADMIT_PLUGIN: &str = "platform.plugins.admit";
const INSTALL_PLUGIN: &str = "platform.plugins.install";
const UPGRADE_PLUGIN: &str = "platform.plugins.upgrade";
const ROLLBACK_PLUGIN: &str = "platform.plugins.rollback";
const ENABLE_PLUGIN: &str = "platform.plugins.enable";
/// Sources and publisher trust are installation-wide (PRD 0031 D-2): only an administrator the operator granted this
/// action, which no other permission implies, may change them.
const MANAGE_SOURCES: &str = "platform.sources.manage";
const SOURCES: &str = "/api/v1/admin/sources";
const PUBLISHERS: &str = "/api/v1/admin/publishers";
/// Testing and selecting the provider of a capability for one organization (PRD 0054). No other permission implies it.
const MANAGE_PROVIDERS: &str = "platform.providers.manage";
pub(crate) const CAPABILITY_PROVIDERS: &str = "/api/v1/admin/capability-providers";
/// One-click installation from configured sources (PRD 0031 increment 6): the Available view, its refresh, review and
/// install under `platform.plugins.install`, and upgrades under `platform.plugins.upgrade`.
const AVAILABLE: &str = "/api/v1/admin/plugins/available";
const AVAILABLE_UPGRADE: &str = "/api/v1/admin/plugins/available/upgrade";
/// Letting members open an installed plugin's pages: admitted actions and their group route entitlements.
const APPLICATION_ACTIONS: &str = "/api/v1/admin/application-actions";
/// Most plaintext bytes of administrator-entered secrets in one request; sealed, they stay within the Registry's 64 KiB.
const MAX_SECRET_BYTES: usize = 60 * 1024;

fn release_operation(action: &str) -> Option<&'static str> {
    match action {
        INSTALL_PLUGIN => Some("install"),
        UPGRADE_PLUGIN => Some("upgrade"),
        ROLLBACK_PLUGIN => Some("rollback"),
        ENABLE_PLUGIN => Some("enable"),
        _ => None,
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct InstallPluginInput {
    candidate: String,
    architecture: String,
    grants: Vec<String>,
    frontend: bool,
    #[serde(rename="approvedInputs")]
    approved_inputs: Option<Vec<String>>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
struct AvailableInput {
    operation: String,
    source: Option<String>,
    plugin_id: Option<String>,
    version: Option<String>,
    architecture: Option<String>,
    manifest_digest: Option<String>,
    grants: Option<Vec<String>>,
    frontend: Option<bool>,
    #[serde(default)]
    egress: std::collections::BTreeMap<String, String>,
    #[serde(default)]
    secrets: std::collections::BTreeMap<String, String>,
    /// Administrator-entered secret values by reference. They never leave the Gateway unsealed.
    #[serde(default)]
    values: std::collections::BTreeMap<String, String>,
}

/// The Registry change for an Available-view write, with every administrator-entered value sealed to the deployment
/// controller and bound to this organization, plugin, reference and request.
fn available_change(input: AvailableInput, upgrade: bool, organization: &str, request_id: &str, revision: i64,
    controller_key: Option<&[u8]>) -> Result<serde_json::Value>
{
    let allowed = if upgrade { input.operation == "upgrade" }
        else { matches!(input.operation.as_str(), "refresh" | "review" | "install") };
    if !allowed { return Err(INVALID); }
    let mut sealed = Vec::with_capacity(input.values.len());
    if !input.values.is_empty() {
        let plugin = input.plugin_id.as_deref().filter(|id| super::identifier(id)).ok_or(INVALID)?;
        if !matches!(input.operation.as_str(), "install" | "upgrade")
            || input.values.values().map(String::len).sum::<usize>() > MAX_SECRET_BYTES
            || input.values.keys().any(|reference| input.secrets.get(reference).map(String::as_str) != Some("administrator"))
        { return Err(INVALID); }
        let key = controller_key.ok_or(UNAVAILABLE)?;
        for (reference, value) in &input.values {
            let aad = crate::sealed::binding(organization, plugin, reference, request_id).ok_or(INVALID)?;
            let (encapsulated, ciphertext) = crate::sealed::seal(key, &aad, value.as_bytes()).ok_or(UNAVAILABLE)?;
            sealed.push(json!({"reference":reference,"encapsulated":STANDARD.encode(encapsulated),
                "ciphertext":STANDARD.encode(ciphertext)}));
        }
    }
    let mut change = json!({"operation":input.operation,"revision":revision,"requestId":request_id});
    for (name, field) in [("source",input.source),("pluginId",input.plugin_id),("version",input.version),
        ("architecture",input.architecture),("manifestDigest",input.manifest_digest)] {
        if let Some(field) = field { change[name] = json!(field); }
    }
    if let Some(grants) = input.grants { change["grants"] = json!(grants); }
    if let Some(frontend) = input.frontend { change["frontend"] = json!(frontend); }
    if !input.egress.is_empty() { change["egress"] = json!(input.egress); }
    if !input.secrets.is_empty() { change["secrets"] = json!(input.secrets); }
    if !sealed.is_empty() { change["sealed"] = json!(sealed); }
    Ok(change)
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
struct SourceInput {
    operation: Option<String>,
    name: String,
    fingerprint: String,
    url: Option<String>,
    private_network: Option<bool>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
struct PublisherInput {
    operation: String,
    key_id: String,
    fingerprint: String,
    publisher: Option<String>,
    namespace: Option<String>,
    public_key: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
struct DisablePluginInput {
    plugin_id: String,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
struct AuthenticationPolicyInput {
    restricted: bool,
    allowed_providers: Vec<String>,
    confirmation: Option<String>,
}

/// The permissions of the installed plugins, for each page that shows them (PRD 0102).
const ACCESS_PERMISSIONS: &str = "/api/v1/admin/application-access/permissions";
const GROUP_PERMISSION_CATALOG: &str = "/api/v1/admin/group-permissions/catalog";
const PERMISSION_CATALOG: &str = "/internal/v1/registry/catalog/permissions";
const SERVER_SIGN_IN: &str = "/api/v1/admin/server-authentication-policy";
const PROVIDERS: &str = "/api/v1/admin/authentication-providers";
const PROVIDER: &str = "/api/v1/admin/authentication-providers/{provider}";
const PROVIDER_ACTIVATE: &str = "/api/v1/admin/authentication-providers/{provider}/activate";
const PROVIDER_TEST_SIGN_IN: &str = "/api/v1/admin/authentication-providers/{provider}/test-sign-in";
const PROVIDER_TEST_DISCOVERY: &str = "/api/v1/admin/authentication-providers/{provider}/test-discovery";

/// The route template of PATH and the provider ID it names. Only configured provider IDs are accepted.
fn provider_route<'a, T>(federation: &std::collections::BTreeMap<String, T>, path: &'a str) -> Result<(&'a str, Option<&'a str>)> {
    let Some(rest) = path.strip_prefix("/api/v1/admin/authentication-providers/") else { return Ok((path, None)) };
    let (id, action) = rest.split_once('/').unwrap_or((rest, ""));
    let route = match action {
        "" => PROVIDER,
        "activate" => PROVIDER_ACTIVATE,
        "test-sign-in" => PROVIDER_TEST_SIGN_IN,
        "test-discovery" => PROVIDER_TEST_DISCOVERY,
        _ => return Err(StatusCode::NOT_FOUND),
    };
    if !federation.contains_key(id) { return Err(StatusCode::NOT_FOUND); }
    Ok((route, Some(id)))
}

/// Reads the body of an administrator's request. One that is large or slow needs a current session of a member of the
/// organization, and has a slot for uploads until the request ends. What the member may do is checked after that.
pub(crate) async fn member_body(app: &App, handle: &str, organization: &str, body: Body, limit: usize)
    -> Result<(Vec<u8>, Vec<tokio::sync::OwnedSemaphorePermit>)>
{
    let mut upload = Upload::new(body, app.pace, limit).uncounted();
    let mut slots = Vec::new();
    let read = async {
        if !upload.small().await? {
            let member = timeout(CHECK_TIMEOUT, lookup(app, handle, Some(organization))).await.map_err(|_| UNAVAILABLE)??
                .ok_or(DENIED)?;
            let account = member["actorId"].as_str().and_then(|id| Uuid::parse_str(id).ok()).ok_or(UNAVAILABLE)?;
            slots = app.uploads.open(None, account, organization)?;
            upload.rest().await?;
        }
        Ok(())
    }.await;
    match read {
        Err(StatusCode::PAYLOAD_TOO_LARGE) => Err(INVALID),
        Err(error) => Err(error),
        Ok(()) => Ok((upload.into_data(), slots)),
    }
}

/// A request to the Registry in the administrator's name, signed for exactly this command.
fn registry_admin(app: &App, organization: &str, path: &str, kind: &str, command: &serde_json::Value)
    -> Result<reqwest::RequestBuilder> {
    let signer = app.registry_catalog_key.as_ref().ok_or(UNAVAILABLE)?;
    let body = serde_json::to_vec(command).map_err(|_| UNAVAILABLE)?;
    let hash: String = ring::digest::digest(&ring::digest::SHA256,&body).as_ref().iter()
        .map(|byte| format!("{byte:02x}")).collect();
    let scoped = signer.proof("fp.registry","registry:catalog-admin",
        json!({"org":organization,"request":kind,"fence":hash}))?;
    Ok(app.registry.client.post(app.registry.url(path,None)).bearer_auth(scoped)
        .header(header::CONTENT_TYPE,"application/json").body(body))
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields, tag = "kind", rename_all = "camelCase")]
enum ReleasePermissions {
    DecideSetAside { plugin: String, candidate: String, restore: bool },
    ReplaceActions { plugin: String, candidate: String, #[serde(default)] decline: bool },
}

impl ReleasePermissions {
    fn plugin(&self) -> &str {
        let (Self::DecideSetAside {plugin, ..} | Self::ReplaceActions {plugin, ..}) = self;
        plugin
    }

    /// The command for Authorization. The administrator answered about the release that the page showed: if another one
    /// is confirmed now, the answer is refused.
    fn complete(self, release: &serde_json::Value) -> Result<serde_json::Value> {
        let (Self::DecideSetAside {candidate, ..} | Self::ReplaceActions {candidate, ..}) = &self;
        // An event that Authorization has yet to learn could undo the answer.
        if release["candidate"] != json!(candidate) || release["reported"] != json!(true) { return Err(StatusCode::CONFLICT); }
        Ok(match self {
            Self::DecideSetAside {plugin, restore, ..} =>
                json!({"kind":"decideSetAside","plugin":plugin,"actions":release["defined"],"restore":restore}),
            // A release without replacements has nothing to change.
            Self::ReplaceActions {..} if release["replacements"] == json!([]) => return Err(StatusCode::CONFLICT),
            Self::ReplaceActions {plugin, decline, ..} =>
                json!({"kind":"replaceActions","plugin":plugin,"replacements":release["replacements"],"decline":decline}),
        })
    }
}

/// Whether the member may do this for the organization now.
async fn permitted(app: &App, handle: &str, organization: &str, action: &str) -> Result<()> {
    let proof = app.identity_key.proof("fp.identity", "identity:delegate", json!({"jti":Uuid::new_v4().to_string()}))?;
    let delegated = super::json_reply(app.identity.client.post(app.identity.url("/internal/v1/identity/delegations", None))
        .bearer_auth(proof).json(&json!({"handle":handle,"organizationId":organization,"action":action,
            "resourceOwner":"fp.authorization","resourceType":"platform.organization","resourceId":organization,
            "capabilityVersion":"1.0.0"}))).await?;
    let decision = super::json_reply(app.authorization.client.post(app.authorization.url("/api/v1/authorization/check", None))
        .bearer_auth(delegated["proof"].as_str().ok_or(UNAVAILABLE)?)
        .json(&json!({"organizationId":organization,"action":action,"resource":{"organizationId":organization,
            "owner":"fp.authorization","type":"platform.organization","id":organization,"capabilityVersion":"1.0.0"}}))).await?;
    if decision["decision"] == "allow" { Ok(()) } else { Err(DENIED) }
}

/// Completes the command with the permissions of the release that the organization confirmed. They come from its signed
/// package through the Registry, never from the browser: Authorization cannot tell which permission replaces which.
async fn release_permissions(app: &App, handle: &str, organization: &str, action: &str, change: serde_json::Value) -> Result<serde_json::Value> {
    let change: ReleasePermissions = serde_json::from_value(change).map_err(|_| INVALID)?;
    let plugin = change.plugin();
    if !super::identifier(plugin) { return Err(INVALID); }
    // Without the right, the answer must not tell which plugins the organization has.
    permitted(app, handle, organization, action).await?;
    let current = lookup(app, handle, Some(organization)).await?.ok_or(DENIED)?;
    let actor = current["actorId"].as_str().filter(|id| Uuid::parse_str(id).is_ok()).ok_or(UNAVAILABLE)?;
    let release = registry_admin(app, organization, PERMISSION_CATALOG, "permission-catalog",
        &json!({"organization":organization,"actor":actor,"release":plugin}))?
        .send().await.map_err(|_| UNAVAILABLE)?;
    if release.status() == StatusCode::NOT_FOUND { return Err(StatusCode::CONFLICT); }
    if release.status() != StatusCode::OK || release.content_length().is_none_or(|length| length > 64 * 1024) {
        return Err(UNAVAILABLE);
    }
    let release: serde_json::Value = serde_json::from_slice(&release.bytes().await.map_err(|_| UNAVAILABLE)?)
        .map_err(|_| UNAVAILABLE)?;
    change.complete(&release)
}

pub async fn admin_policy(State(app): State<Arc<App>>, request: Request) -> Result<Response> {
    if !app.administration_only { return Err(StatusCode::NOT_FOUND); }
    let (parts, body) = request.into_parts();
    let query = parts.uri.query();
    let (route, provider) = provider_route(&app.federation, parts.uri.path())?;
    let group_permissions = route == "/api/v1/admin/group-permissions";
    let discovery = route == PROVIDER_TEST_DISCOVERY;
    let test_sign_in = route == PROVIDER_TEST_SIGN_IN;
    let server_policy = route == SERVER_SIGN_IN;
    let authority = reqwest::Url::parse(&app.public_origin).map_err(|_| UNAVAILABLE)?;
    let actual_host = parts.uri.authority().map(|host| host.as_str())
        .or_else(|| unique_header(&parts.headers, "host"));
    if actual_host.and_then(|host| super::origin_url(&format!("https://{host}")).ok())
        .is_none_or(|host| host.origin() != authority.origin())
        || query.is_some_and(|value| !group_permissions || value.len() > 400)
    { return Err(DENIED); }
    use axum::http::Method;
    let (path, action) = match (route, parts.method.as_str()) {
        ("/api/v1/admin/group-permissions", "GET") =>
            ("/internal/v1/authorization/group-permissions", "platform.groups.permissions.read"),
        (ACCESS_PERMISSIONS, "GET") if app.registry_catalog_key.is_some() =>
            (PERMISSION_CATALOG, "platform.application-access.manage"),
        (GROUP_PERMISSION_CATALOG, "GET") if app.registry_catalog_key.is_some() =>
            (PERMISSION_CATALOG, "platform.groups.permissions.read"),
        (ACCESS_PERMISSIONS | GROUP_PERMISSION_CATALOG, _) => return Err(StatusCode::NOT_FOUND),
        ("/api/v1/admin/application-access", "GET" | "PUT") =>
            ("/internal/v1/authorization/application-access", "platform.application-access.manage"),
        (PROVIDERS, "GET") | (PROVIDER, "PUT") if app.provider_administration =>
            ("/internal/v1/identity/provider-administration", STAGE_PROVIDER),
        (PROVIDER_ACTIVATE, "PUT") if app.provider_administration =>
            ("/internal/v1/identity/provider-administration", ACTIVATE_PROVIDER),
        (PROVIDERS | PROVIDER | PROVIDER_ACTIVATE, _) => return Err(StatusCode::NOT_FOUND),
        (SERVER_SIGN_IN, "GET" | "PUT") if app.authentication_policy_administration =>
            ("/internal/v1/identity/server-authentication", MANAGE_SERVER_SETTINGS),
        (SERVER_SIGN_IN, _) => return Err(StatusCode::NOT_FOUND),
        ("/api/v1/admin/authentication-policy", "GET" | "PUT") if app.authentication_policy_administration =>
            ("/internal/v1/identity/organization-authentication", MANAGE_PROVIDER_POLICY),
        (PROVIDER_TEST_DISCOVERY | PROVIDER_TEST_SIGN_IN, "POST") if app.authentication_policy_administration =>
            ("/internal/v1/identity/organization-authentication", MANAGE_PROVIDER_POLICY),
        (PROVIDER_TEST_DISCOVERY | PROVIDER_TEST_SIGN_IN, _) => return Err(StatusCode::NOT_FOUND),
        ("/api/v1/admin/authentication-policy", _) => return Err(StatusCode::NOT_FOUND),
        ("/api/v1/admin/plugins", "GET" | "PUT") if app.registry_catalog_key.is_some() =>
            ("/internal/v1/registry/catalog/administration", DISABLE_PLUGIN),
        ("/api/v1/admin/plugins", _) => return Err(StatusCode::NOT_FOUND),
        ("/api/v1/admin/plugins/uninstall", "GET" | "PUT") if app.registry_uninstall_target.is_some() =>
            ("/internal/v1/registry/catalog/administration", UNINSTALL_PLUGIN),
        ("/api/v1/admin/plugins/uninstall", _) => return Err(StatusCode::NOT_FOUND),
        ("/api/v1/admin/plugins/purge", "GET" | "PUT") if app.registry_catalog_key.is_some() =>
            ("/internal/v1/registry/catalog/purge", PURGE_PLUGIN),
        ("/api/v1/admin/plugins/purge", _) => return Err(StatusCode::NOT_FOUND),
        ("/api/v1/admin/plugins/admission", "POST") if app.registry_package_admission =>
            ("/internal/v1/registry/catalog/admission", ADMIT_PLUGIN),
        ("/api/v1/admin/plugins/admission", _) => return Err(StatusCode::NOT_FOUND),
        (AVAILABLE, "GET" | "PUT") if app.registry_package_admission =>
            ("/internal/v1/registry/sources/install", INSTALL_PLUGIN),
        (AVAILABLE_UPGRADE, "PUT") if app.registry_package_admission =>
            ("/internal/v1/registry/sources/install", UPGRADE_PLUGIN),
        (AVAILABLE | AVAILABLE_UPGRADE, _) => return Err(StatusCode::NOT_FOUND),
        (APPLICATION_ACTIONS, "GET" | "PUT") =>
            ("/internal/v1/authorization/application-actions", INSTALL_PLUGIN),
        ("/api/v1/admin/plugins/install", "GET" | "PUT") if app.registry_package_admission =>
            ("/internal/v1/registry/catalog/install", INSTALL_PLUGIN),
        ("/api/v1/admin/plugins/upgrade", "GET" | "PUT") if app.registry_package_admission =>
            ("/internal/v1/registry/catalog/install", UPGRADE_PLUGIN),
        ("/api/v1/admin/plugins/rollback", "GET" | "PUT") if app.registry_package_admission =>
            ("/internal/v1/registry/catalog/install", ROLLBACK_PLUGIN),
        ("/api/v1/admin/plugins/enable", "GET" | "PUT") if app.registry_package_admission =>
            ("/internal/v1/registry/catalog/install", ENABLE_PLUGIN),
        ("/api/v1/admin/plugins/install" | "/api/v1/admin/plugins/upgrade" | "/api/v1/admin/plugins/rollback"
            | "/api/v1/admin/plugins/enable", _) => return Err(StatusCode::NOT_FOUND),
        (SOURCES, "GET" | "PUT" | "DELETE") if app.registry_catalog_key.is_some() =>
            ("/internal/v1/registry/sources/administration", MANAGE_SOURCES),
        (PUBLISHERS, "GET" | "PUT") if app.registry_catalog_key.is_some() =>
            ("/internal/v1/registry/publishers/administration", MANAGE_SOURCES),
        (SOURCES | PUBLISHERS, _) => return Err(StatusCode::NOT_FOUND),
        (CAPABILITY_PROVIDERS, "GET" | "PUT") if app.registry_catalog_key.is_some() =>
            ("/internal/v1/registry/providers/administration", MANAGE_PROVIDERS),
        (CAPABILITY_PROVIDERS, _) => return Err(StatusCode::NOT_FOUND),
        ("/api/v1/admin/server-appearance", "GET" | "PUT") =>
            ("/internal/v1/authorization/server-appearance", MANAGE_SERVER_SETTINGS),
        ("/api/v1/admin/organization-appearance", "GET" | "PUT") =>
            ("/internal/v1/authorization/organization-appearance", "platform.organizations.profile.manage"),
        ("/api/v1/admin/organization-profile", "GET" | "PUT") =>
            ("/internal/v1/authorization/organization-profile", "platform.organizations.profile.manage"),
        ("/api/v1/admin/organization-members/addition", "GET" | "POST") =>
            ("/internal/v1/authorization/organization-members/addition", "platform.organizations.members.add"),
        ("/api/v1/admin/organization-members", "GET" | "DELETE") =>
            ("/internal/v1/authorization/organization-members", "platform.organizations.members.remove"),
        ("/api/v1/admin/groups", method) => {
            let action = match method {
                "PUT" => "platform.groups.members.manage",
                "DELETE" => "platform.groups.remove",
                "GET" | "POST" => "platform.groups.create",
                _ => return Err(StatusCode::METHOD_NOT_ALLOWED),
            };
            ("/internal/v1/authorization/groups", action)
        }
        _ => return Err(StatusCode::METHOD_NOT_ALLOWED),
    };
    let writing = parts.method != Method::GET;
    if writing && unique_header(&parts.headers, "origin") != Some(app.public_origin.as_str()) {
        return Err(DENIED);
    }
    let organization = unique_header(&parts.headers, "x-fp-organization")
        .filter(|org| super::identifier(org)).ok_or(INVALID)?;
    let handle = session(&parts.headers).ok_or(StatusCode::UNAUTHORIZED)?;
    let available = matches!(route, AVAILABLE | AVAILABLE_UPGRADE);
    let permission_catalog = path == PERMISSION_CATALOG;
    let access = route == APPLICATION_ACTIONS || action == "platform.application-access.manage";
    let release = if available || route == APPLICATION_ACTIONS { None } else { release_operation(action) };
    let peer_timeout = if action==ADMIT_PLUGIN || release.is_some() || available { std::time::Duration::from_secs(30) }
        else if discovery || test_sign_in || matches!(route, PROVIDERS | CAPABILITY_PROVIDERS) { std::time::Duration::from_secs(8) } else { CHECK_TIMEOUT };
    let limit = if discovery || test_sign_in { 0 } else if action==ADMIT_PLUGIN { 256*1024 } else if available { 80*1024 } else if release.is_some() { 72*1024 } else if action==MANAGE_PROVIDER_POLICY || server_policy { 24*1024 } else if action==PURGE_PLUGIN { 3072 } else if action==MANAGE_SOURCES { 2048 } else if access { 7*1024 } else { 1024 };
    let (input, _slots) = if writing { member_body(&app, &handle, organization, body, limit).await? } else { Default::default() };
    timeout(peer_timeout, async {
        let mutation = if discovery || test_sign_in {
            None
        } else if action==ADMIT_PLUGIN {
            Some(json!(std::str::from_utf8(&input).map_err(|_| INVALID)?))
        } else if writing {
            let revision = unique_header(&parts.headers, "if-match")
                .ok_or(StatusCode::PRECONDITION_REQUIRED)?
                .strip_prefix('"').and_then(|value| value.strip_suffix('"'))
                .and_then(|value| value.parse::<i64>().ok()).ok_or(INVALID)?;
            let request_id = unique_header(&parts.headers, "idempotency-key")
                .and_then(|value| Uuid::parse_str(value).ok()).ok_or(INVALID)?;
            if matches!(action,STAGE_PROVIDER | ACTIVATE_PROVIDER) {
                if !input.is_empty() { return Err(INVALID); }
                let operation = if action==STAGE_PROVIDER { "stage-oidc-provider" } else { "activate-oidc-provider" };
                Some(json!({"operation":operation,"generation":revision,"requestId":request_id.to_string()}))
            } else if action==MANAGE_PROVIDER_POLICY || server_policy {
                let value: AuthenticationPolicyInput = serde_json::from_slice(&input).map_err(|_| INVALID)?;
                if server_policy && value.restricted && app.local_auth.is_some() && app.local_provider_id.is_none() {
                    return Err(UNAVAILABLE);
                }
                let mut change = json!({"restricted":value.restricted,"allowedProviders":value.allowed_providers,
                    "revision":revision,"requestId":request_id.to_string()});
                if let Some(confirmation) = value.confirmation {
                    if !server_policy { return Err(INVALID); }
                    change["confirmation"] = json!(confirmation);
                }
                Some(change)
            } else if available {
                let value: AvailableInput = serde_json::from_slice(&input).map_err(|_| INVALID)?;
                Some(available_change(value, route == AVAILABLE_UPGRADE, organization, &request_id.to_string(), revision,
                    app.controller_input_key.as_deref())?)
            } else if release.is_some() {
                let value: InstallPluginInput = serde_json::from_slice(&input).map_err(|_| INVALID)?;
                let mut change = json!({"candidate":value.candidate,"architecture":value.architecture,"grants":value.grants,
                    "frontend":value.frontend,"generation":revision,"requestId":request_id.to_string()});
                if let Some(inputs) = value.approved_inputs { change["approvedInputs"] = json!(inputs); }
                Some(change)
            } else if action==PURGE_PLUGIN {
                let mut command: serde_json::Value = serde_json::from_slice(&input).map_err(|_| INVALID)?;
                let object = command.as_object_mut().ok_or(INVALID)?;
                object.insert("generation".into(),json!(revision));
                object.insert("requestId".into(),json!(request_id.to_string()));
                Some(command)
            } else if action==MANAGE_SOURCES && route==SOURCES {
                let value: SourceInput = serde_json::from_slice(&input).map_err(|_| INVALID)?;
                // DELETE removes the named source; PUT adds, enables, disables or refreshes one. A refresh is only a
                // request: the fetcher refreshes the index, never the serving Registry.
                let operation = match (parts.method.as_str(), value.operation.as_deref()) {
                    ("DELETE", None) if value.url.is_none() && value.private_network.is_none() => "remove",
                    ("PUT", Some(operation @ ("add" | "enable" | "disable" | "refresh"))) => operation,
                    _ => return Err(INVALID),
                };
                let mut change = json!({"operation":operation,"name":value.name,"fingerprint":value.fingerprint,
                    "revision":revision,"requestId":request_id.to_string()});
                if let Some(url) = value.url { change["url"] = json!(url); }
                if let Some(private) = value.private_network { change["privateNetwork"] = json!(private); }
                Some(change)
            } else if action==MANAGE_SOURCES {
                let value: PublisherInput = serde_json::from_slice(&input).map_err(|_| INVALID)?;
                let mut change = json!({"operation":value.operation,"keyId":value.key_id,"fingerprint":value.fingerprint,
                    "revision":revision,"requestId":request_id.to_string()});
                for (name, field) in [("publisher",value.publisher),("namespace",value.namespace),("publicKey",value.public_key)] {
                    if let Some(field) = field { change[name] = json!(field); }
                }
                Some(change)
            } else if action==MANAGE_PROVIDERS {
                Some(super::capability::change(&input, revision, &request_id.to_string())?)
            } else if matches!(action, DISABLE_PLUGIN | UNINSTALL_PLUGIN) {
                let plugin: DisablePluginInput = serde_json::from_slice(&input).map_err(|_| INVALID)?;
                if !super::identifier(&plugin.plugin_id) { return Err(INVALID); }
                Some(json!({"plugin":plugin.plugin_id,"generation":revision,"requestId":request_id.to_string()}))
            } else {
            let mut command = if action == "platform.application-access.manage" || route == APPLICATION_ACTIONS {
                let mut change: serde_json::Value = serde_json::from_slice(&input).map_err(|_| INVALID)?;
                if route == APPLICATION_ACTIONS && change["kind"] != "admitActions" {
                    change = release_permissions(&app, &handle, organization, action, change).await?;
                }
                json!({"change":change})
            } else if action == MANAGE_SERVER_SETTINGS || path.ends_with("/organization-appearance") {
                let policy: serde_json::Value = serde_json::from_slice(&input).map_err(|_| INVALID)?;
                json!({"appearance":policy})
            } else if action == "platform.organizations.profile.manage" {
                let input: ProfileInput = serde_json::from_slice(&input).map_err(|_| INVALID)?;
                json!({"displayName":input.display_name})
            } else if matches!(action, "platform.organizations.members.remove" | "platform.organizations.members.add") {
                let input: MemberInput = serde_json::from_slice(&input).map_err(|_| INVALID)?;
                json!({"memberId":Uuid::parse_str(&input.member_id).map_err(|_| INVALID)?.to_string()})
            } else if parts.method == Method::PUT {
                let input: MembershipInput = serde_json::from_slice(&input).map_err(|_| INVALID)?;
                json!({"groupId":input.group_id,"memberId":Uuid::parse_str(&input.member_id).map_err(|_| INVALID)?.to_string(),"assigned":input.assigned})
            } else {
                let input: GroupInput = serde_json::from_slice(&input).map_err(|_| INVALID)?;
                json!({"groupId":input.group_id})
            };
            if action != MANAGE_SERVER_SETTINGS {
                command["organizationId"] = json!(organization);
            }
            command["requestId"] = json!(request_id.to_string());
            command["revision"] = json!(revision);
            Some(command)
            }
        } else { None };
        let proof = app.identity_key.proof("fp.identity", "identity:delegate",
            json!({"jti":Uuid::new_v4().to_string()}))?;
        let peer = &app.identity;
        let mut delegation = json!({"handle":handle,"organizationId":organization,
            "action":action,"resourceOwner":"fp.authorization",
            "resourceType":"platform.organization","resourceId":organization,"capabilityVersion":"1.0.0"});
        // Bind the proof to the exact bytes Authorization will receive.
        let server_command = if action == MANAGE_SERVER_SETTINGS && let Some(command) = &mutation {
            let bytes = serde_json::to_vec(command).map_err(|_| INVALID)?;
            delegation["commandDigest"] = json!(URL_SAFE_NO_PAD.encode(
                ring::digest::digest(&ring::digest::SHA256, &bytes)));
            Some(bytes)
        } else { None };
        if action == "platform.organizations.members.add" && let Some(command) = &mutation {
            delegation["membership"] = json!({"accountId":command["memberId"], "revision":command["revision"],
                "requestId":command["requestId"]});
        }
        let delegated = super::json_reply(peer.client.post(peer.url("/internal/v1/identity/delegations", None))
            .bearer_auth(proof).json(&delegation)).await?;
        let token = delegated["proof"].as_str().ok_or(UNAVAILABLE)?;
        let peer = &app.authorization;
        let upstream = if server_policy || matches!(action,MANAGE_PROVIDER_POLICY | STAGE_PROVIDER | ACTIVATE_PROVIDER | DISABLE_PLUGIN | UNINSTALL_PLUGIN | PURGE_PLUGIN | ADMIT_PLUGIN | MANAGE_SOURCES | MANAGE_PROVIDERS) || release.is_some() || available || permission_catalog {
            let decision = if server_policy {
                // An ordinary organization permission check does not establish server authority.
                super::json_reply(peer.client.post(peer.url("/internal/v1/authorization/server-sign-in-access",None))
                    .bearer_auth(token).body(server_command.unwrap_or_default())).await?
            } else {
                let resource = json!({"organizationId":organization,"owner":"fp.authorization","type":"platform.organization",
                    "id":organization,"capabilityVersion":"1.0.0"});
                super::json_reply(peer.client.post(peer.url("/api/v1/authorization/check",None))
                    .bearer_auth(token).json(&json!({"organizationId":organization,"action":action,"resource":resource}))).await?
            };
            if decision["decision"]!="allow" { return Err(DENIED); }
            if matches!(action,STAGE_PROVIDER | ACTIVATE_PROVIDER) {
                // A change reaches only the named adapter; the review lists every configured adapter's profile.
                let adapters: Vec<&super::Peer> = match provider {
                    Some(id) => vec![&app.federation.get(id).ok_or(StatusCode::NOT_FOUND)?.0],
                    None => app.federation.values().map(|(peer, _)| peer).collect(),
                };
                let mut profiles = Vec::with_capacity(adapters.len());
                for adapter in adapters {
                    let profile = super::json_reply(adapter.client.get(
                        adapter.url("/internal/v1/oidc/administration-profile",None))).await
                        .map_err(|_| UNAVAILABLE)?;
                    if provider.is_some_and(|id| profile["providerId"] != id) { return Err(UNAVAILABLE); }
                    profiles.push(profile);
                }
                let signer = app.account_administration_key.as_ref().ok_or(UNAVAILABLE)?;
                let body = serde_json::to_vec(&json!({"handle":handle,"organizationId":organization,
                    "profiles":profiles,"change":mutation})).map_err(|_| UNAVAILABLE)?;
                let digest = URL_SAFE_NO_PAD.encode(ring::digest::digest(&ring::digest::SHA256,&body));
                let scoped = signer.proof("fp.identity","identity:activate-provider",
                    json!({"jti":Uuid::new_v4().to_string(),"account_command_digest":digest}))?;
                app.identity.client.post(app.identity.url(path,None)).bearer_auth(scoped)
                    .header(header::CONTENT_TYPE,"application/json").body(body)
            } else if action==MANAGE_PROVIDER_POLICY || server_policy {
                let signer = app.account_administration_key.as_ref().ok_or(UNAVAILABLE)?;
                let body = serde_json::to_vec(&json!({"handle":handle,"organizationId":organization,"change":mutation}))
                    .map_err(|_| UNAVAILABLE)?;
                let digest = URL_SAFE_NO_PAD.encode(ring::digest::digest(&ring::digest::SHA256,&body));
                let scope = if server_policy { "identity:administer-server-provider-policy" }
                    else { "identity:administer-provider-policy" };
                let scoped = signer.proof("fp.identity",scope,
                    json!({"jti":Uuid::new_v4().to_string(),"account_command_digest":digest}))?;
                app.identity.client.post(app.identity.url(path,None)).bearer_auth(scoped)
                    .header(header::CONTENT_TYPE,"application/json").body(body)
            } else {
                let current = lookup(&app,&handle,Some(organization)).await?.ok_or(DENIED)?;
                let actor = current["actorId"].as_str().filter(|id| Uuid::parse_str(id).is_ok()).ok_or(UNAVAILABLE)?;
                let mutation = match mutation {
                    Some(change) if action==MANAGE_PROVIDERS =>
                        Some(super::capability::tested(&app, organization, actor, change).await?),
                    other => other,
                };
                let command = if action==ADMIT_PLUGIN {
                    json!({"organization":organization,"actor":actor,"manifest":mutation})
                } else if let Some(operation) = release {
                    json!({"organization":organization,"actor":actor,"operation":operation,"change":mutation})
                } else if matches!(action,PURGE_PLUGIN | MANAGE_SOURCES | MANAGE_PROVIDERS) || available {
                    json!({"organization":organization,"actor":actor,"change":mutation})
                } else if permission_catalog {
                    json!({"organization":organization,"actor":actor})
                } else if action==UNINSTALL_PLUGIN {
                    json!({"organization":organization,"actor":actor,"uninstall":{
                        "target":app.registry_uninstall_target.as_deref().ok_or(UNAVAILABLE)?,"change":mutation}})
                } else {
                    json!({"organization":organization,"actor":actor,"disable":mutation})
                };
                registry_admin(&app, organization, path, match action {
                        _ if available => "source-install",
                        _ if permission_catalog => "permission-catalog",
                        ADMIT_PLUGIN => "catalog-admission",
                        PURGE_PLUGIN => "catalog-purge",
                        MANAGE_SOURCES if route==SOURCES => "source-admin",
                        MANAGE_SOURCES => "publisher-admin",
                        MANAGE_PROVIDERS => "provider-admin",
                        INSTALL_PLUGIN | UPGRADE_PLUGIN | ROLLBACK_PLUGIN | ENABLE_PLUGIN => "catalog-install",
                        _ => "catalog-admin"
                    }, &command)?
            }
        } else {
            let url = peer.url(path, query);
            match (server_command, mutation) {
                (Some(bytes), _) => peer.client.request(parts.method, url)
                    .header(header::CONTENT_TYPE, "application/json").body(bytes),
                (_, Some(value)) => peer.client.request(parts.method, url).json(&value),
                (_, None) => peer.client.get(url),
            }.bearer_auth(token)
        };
        let mut result = upstream.send().await.map_err(|_| UNAVAILABLE)?;
        let status = result.status();
        if test_sign_in && status == StatusCode::OK {
            let id = provider.ok_or(UNAVAILABLE)?;
            let (adapter, approved) = app.federation.get(id).ok_or(UNAVAILABLE)?;
            return forward_federation_begin(&app,client_address(&parts.extensions),id,adapter,approved,
                Begin::Bound(handle,"/internal/v1/oidc/test-sign-in/begin")).await;
        }
        if discovery && status == StatusCode::OK {
            let (adapter, _) = app.federation.get(provider.ok_or(UNAVAILABLE)?).ok_or(UNAVAILABLE)?;
            let tested = super::json_reply(adapter.client.post(adapter.url("/internal/v1/oidc/validate-configuration",None))
                .header(header::ORIGIN,&app.public_origin)).await.map_err(|_| UNAVAILABLE)?;
            if tested != json!({"discovery":"passed"}) { return Err(UNAVAILABLE); }
            return Ok(([(header::CACHE_CONTROL,"no-store")],
                axum::Json(json!({"discovery":"passed"}))).into_response());
        }
        if !matches!(status.as_u16(), 200 | 400 | 403 | 404 | 409 | 503) { return Err(UNAVAILABLE); }
        // The Available view lists every plugin of every enabled source.
        let response_limit = if group_permissions { 280 * 1024 } else if available || access || permission_catalog { 1024 * 1024 } else { 200 * 1024 };
        let mut bytes = Vec::new();
        while let Some(chunk) = result.chunk().await.map_err(|_| UNAVAILABLE)? {
            if bytes.len() + chunk.len() > response_limit { return Err(UNAVAILABLE); }
            bytes.extend_from_slice(&chunk);
        }
        let mut response = Response::builder().status(status)
            .header(header::CONTENT_TYPE, "application/json").header(header::CACHE_CONTROL, "no-store");
        if status == StatusCode::OK && let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes)
            && let Some(revision) = value["revision"].as_i64() {
            response = response.header(header::ETAG, format!("\"{revision}\""));
        }
        response.body(Body::from(bytes)).map_err(|_| UNAVAILABLE)
    }).await.map_err(|_| UNAVAILABLE)?
}

pub async fn appearance(State(app): State<Arc<App>>, request: Request) -> Result<Response> {
    if app.administration_only || request.uri().query().is_some() { return Err(StatusCode::NOT_FOUND); }
    let (parts, body) = request.into_parts();
    let handle = session(&parts.headers).ok_or(StatusCode::UNAUTHORIZED)?;
    let scoped = parts.uri.path() == "/api/v1/session/personal-appearance";
    let limit = if scoped { 20*1024 } else { 4096 };
    let change = if parts.method == axum::http::Method::PUT {
        if unique_header(&parts.headers, "origin") != Some(app.public_origin.as_str()) { return Err(DENIED); }
        let data = timeout(CHECK_TIMEOUT, to_bytes(body, limit)).await.map_err(|_| INVALID)?.map_err(|_| INVALID)?;
        let value = serde_json::from_slice::<serde_json::Value>(&data).map_err(|_| INVALID)?;
        if !value.is_object() { return Err(INVALID); }
        Some(value)
    } else { None };
    let mut command = json!({"handle":handle,"change":change});
    if scoped {
        let organization = unique_header(&parts.headers, "x-fp-organization")
            .filter(|org| super::identifier(org)).ok_or(INVALID)?;
        let request_id = if change.is_some() {
            Some(unique_header(&parts.headers, "idempotency-key")
                .and_then(|key| Uuid::parse_str(key).ok()).ok_or(INVALID)?.to_string())
        } else { None };
        // Authorization confirms current membership. Only the effective policy may
        // supply the lock. Bind it and the exact organization into the signed command.
        let policy = effective_appearance(&app, &handle, organization, false).await?;
        let allowed = policy["allowOverrides"].as_bool().ok_or(UNAVAILABLE)?;
        command["member"] = json!({"organization":organization,"allowOverrides":allowed,"requestId":request_id});
    }
    let command = serde_json::to_vec(&command).map_err(|_| INVALID)?;
    let digest = URL_SAFE_NO_PAD.encode(ring::digest::digest(&ring::digest::SHA256,&command));
    let proof = app.session_key.as_ref().ok_or(UNAVAILABLE)?.proof("fp.identity","identity:appearance",
        json!({"jti":Uuid::new_v4().to_string(),"account_command_digest":digest}))?;
    let peer = &app.identity;
    let reply = timeout(CHECK_TIMEOUT, peer.client.post(peer.url("/internal/v1/identity/appearance", None))
        .bearer_auth(proof).header(header::CONTENT_TYPE, "application/json").body(command).send())
        .await.map_err(|_| UNAVAILABLE)?.map_err(|_| UNAVAILABLE)?;
    let status = match reply.status().as_u16() {
        200 => StatusCode::OK, 400 => INVALID, 401 => StatusCode::UNAUTHORIZED,
        403 => DENIED, 409 => StatusCode::CONFLICT, _ => return Err(UNAVAILABLE),
    };
    let body = timeout(CHECK_TIMEOUT, reply.bytes()).await.map_err(|_| UNAVAILABLE)?.map_err(|_| UNAVAILABLE)?;
    if body.len() > limit { return Err(UNAVAILABLE); }
    Ok((status, [(header::CACHE_CONTROL, "no-store"), (header::CONTENT_TYPE, "application/json")], body).into_response())
}

pub async fn organization_appearance(State(app): State<Arc<App>>, request: Request) -> Result<Response> {
    let handle = session(request.headers()).ok_or(StatusCode::UNAUTHORIZED)?;
    let sources = match request.uri().query() {
        None | Some("") => false,
        Some("view=sources") => true,
        _ => return Err(INVALID),
    };
    let organization = unique_header(request.headers(), "x-fp-organization")
        .filter(|org| super::identifier(org)).ok_or(INVALID)?;
    let output = effective_appearance(&app, &handle, organization, sources).await?;
    Ok(([(header::CACHE_CONTROL, "no-store")], axum::Json(output)).into_response())
}

async fn effective_appearance(app: &App, handle: &str, organization: &str, sources: bool) -> Result<serde_json::Value> {
    let signer = app.membership_key.as_ref().ok_or(UNAVAILABLE)?;
    timeout(CHECK_TIMEOUT, async {
        let current = lookup(app, handle, Some(organization)).await?.ok_or(DENIED)?;
        let actor = current["actorId"].as_str().filter(|actor| Uuid::parse_str(actor).is_ok()).ok_or(UNAVAILABLE)?;
        let proof = signer.proof("fp.authorization", "authorization:list-organizations",
            json!({"sub":actor,"jti":Uuid::new_v4().to_string()}))?;
        let peer = &app.authorization;
        let mut read = peer.client.get(peer.url("/internal/v1/authorization/appearance",None))
            .bearer_auth(proof).query(&[("organization",organization)]);
        if sources { read = read.query(&[("view", "sources")]); }
        super::json_reply(read).await
    }).await.map_err(|_| UNAVAILABLE)?
}

#[cfg(test)]
mod navigation_tests {
    use super::*;

    #[test]
    fn hierarchy_uses_only_visible_parents_and_drops_cyclic_paths() {
        let parent = |parent: &str| Navigation {version: "1.0.0".into(), parent: parent.into()};
        let files = parent("files");
        let documents = parent("documents");
        let a = parent("a");
        let b = parent("b");
        let denied = parent("unavailable");
        let old = Navigation {version: "2.0.0".into(), parent: "files".into()};
        let self_parent = parent("self-parent");
        let applications = [
            ("files", None), ("documents", Some(&files)), ("slides", Some(&documents)),
            ("a", Some(&b)), ("b", Some(&a)), ("outside-cycle", Some(&a)),
            ("no-parent", Some(&denied)), ("old", Some(&old)), ("self-parent", Some(&self_parent)),
        ].into_iter().collect();
        let accepted = navigation_parents(&applications);
        assert_eq!(accepted, [("documents".into(),"files".into()), ("slides".into(),"documents".into())].into_iter().collect());
    }
}

#[cfg(test)]
mod audit_tests {
    use super::*;

    fn page(value: serde_json::Value) -> AuditPage { serde_json::from_value(value).unwrap() }

    #[test]
    fn audit_filters_are_validated_and_forwarded_by_name() {
        assert_eq!(page(json!({"after":3,"actorId":"8f9e3c0c-8a29-4d39-9a8e-111111111111","action":"fixture.verified",
            "since":"2026-01-01T00:00:00Z","until":"2026-01-02T00:00:00.5+01:00"})).query("org-household").unwrap(),
            vec![("organizationId","org-household".into()),("after","3".into()),
                 ("actorId","8f9e3c0c-8a29-4d39-9a8e-111111111111".into()),("action","fixture.verified".into()),
                 ("since","2026-01-01T00:00:00Z".into()),("until","2026-01-02T00:00:00.5+01:00".into())]);
        assert_eq!(page(json!({})).query("org").unwrap(), vec![("organizationId","org".into()),("after","0".into())]);
        for invalid in [json!({"actorId":""}), json!({"action":"a b"}), json!({"action":"x".repeat(129)}),
                        json!({"since":"2026-01-01 00:00:00Z"}), json!({"until":"2".repeat(65)}),
                        json!({"after":9_007_199_254_740_992u64})] {
            assert_eq!(page(invalid).query("org").unwrap_err(), INVALID);
        }
        assert!(serde_json::from_value::<AuditPage>(json!({"limit":5})).is_err());
    }

    /// Serves one plain HTTP reply on a loopback port and returns its URL.
    fn upstream(status: &'static str, body: Vec<u8>) -> String {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 4096];
            let _ = stream.read(&mut request);
            let head = format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
            let _ = stream.write_all(head.as_bytes());
            let _ = stream.write_all(&body);
        });
        format!("http://{address}/")
    }

    #[tokio::test]
    async fn audit_replies_over_the_limit_fail_instead_of_truncating() {
        let client = reqwest::Client::new();
        let exact = audit_reply(client.get(upstream("200 OK", vec![b'x'; 4096])), 4096).await.unwrap();
        assert_eq!(exact.1.len(), 4096);
        let over = audit_reply(client.get(upstream("200 OK", vec![b'x'; 4097])), 4096).await;
        assert_eq!(over.unwrap_err(), UNAVAILABLE);
        let invalid = audit_reply(client.get(upstream("400 Bad Request", b"{}".to_vec())), 4096).await;
        assert_eq!(invalid.unwrap_err(), INVALID);
        let denied = audit_reply(client.get(upstream("403 Forbidden", b"{}".to_vec())), 4096).await;
        assert_eq!(denied.unwrap_err(), DENIED);
        let failed = audit_reply(client.get(upstream("500 Internal Server Error", Vec::new())), 4096).await;
        assert_eq!(failed.unwrap_err(), UNAVAILABLE);
    }
}

#[cfg(test)]
mod provider_tests {
    use super::*;
    use std::collections::BTreeMap;

    fn configured(ids: &[&str]) -> BTreeMap<String, ()> {
        ids.iter().map(|id| (id.to_string(), ())).collect()
    }

    #[test]
    fn browser_selects_only_configured_providers_by_id() {
        let two = configured(&["corporate", "household"]);
        assert_eq!(chosen_provider(&two, br#"{"providerId":"household"}"#).unwrap().0, "household");
        assert_eq!(chosen_provider(&two, br#"{"providerId":"unknown"}"#).unwrap_err(), StatusCode::NOT_FOUND);
        assert_eq!(chosen_provider(&two, b"").unwrap_err(), INVALID);
        assert_eq!(chosen_provider(&configured(&["only"]), b"").unwrap().0, "only");
        assert_eq!(chosen_provider(&configured(&[]), b"").unwrap_err(), StatusCode::NOT_FOUND);
        for forbidden in [r#"{"providerId":"household","issuer":"https://evil.example"}"#,
                          r#"{"providerId":"household","url":"https://evil.example"}"#,
                          r#"{"providerId":"household","address":"192.0.2.1"}"#,
                          r#"{"providerId":"household","clientId":"x"}"#,
                          r#"{"providerId":"household","secret":"x"}"#, r#"{"issuer":"https://evil.example"}"#, "[]"] {
            assert_eq!(chosen_provider(&two, forbidden.as_bytes()).unwrap_err(), INVALID, "{forbidden}");
        }
    }

    #[test]
    fn administrative_provider_routes_name_a_configured_provider() {
        let two = configured(&["corporate", "household"]);
        assert_eq!(provider_route(&two, PROVIDERS).unwrap(), (PROVIDERS, None));
        assert_eq!(provider_route(&two, "/api/v1/admin/authentication-providers/household").unwrap(),
            (PROVIDER, Some("household")));
        assert_eq!(provider_route(&two, "/api/v1/admin/authentication-providers/corporate/activate").unwrap(),
            (PROVIDER_ACTIVATE, Some("corporate")));
        assert_eq!(provider_route(&two, "/api/v1/admin/authentication-providers/corporate/test-sign-in").unwrap(),
            (PROVIDER_TEST_SIGN_IN, Some("corporate")));
        assert_eq!(provider_route(&two, "/api/v1/admin/authentication-providers/corporate/test-discovery").unwrap(),
            (PROVIDER_TEST_DISCOVERY, Some("corporate")));
        for unknown in ["/api/v1/admin/authentication-providers/unknown", "/api/v1/admin/authentication-providers/",
                        "/api/v1/admin/authentication-providers/household/delete",
                        "/api/v1/admin/authentication-providers/house%68old/activate"] {
            assert_eq!(provider_route(&two, unknown).unwrap_err(), StatusCode::NOT_FOUND, "{unknown}");
        }
    }

    #[test]
    fn callback_cookies_must_be_unique() {
        let mut headers = axum::http::HeaderMap::new();
        headers.append(header::COOKIE, "__Host-fp_oidc_provider=household; __Host-fp_oidc=state".parse().unwrap());
        assert_eq!(single_cookie(&headers, PROVIDER_COOKIE), Some("household"));
        assert_eq!(single_cookie(&headers, "__Host-fp_oidc"), Some("state"));
        headers.append(header::COOKIE, "__Host-fp_oidc_provider=corporate".parse().unwrap());
        assert_eq!(single_cookie(&headers, PROVIDER_COOKIE), None);
    }
}

#[cfg(test)]
mod release_permission_tests {
    use super::*;

    #[test]
    fn a_browser_names_only_the_plugin_the_release_and_the_answer() {
        let read = |body| serde_json::from_value::<ReleasePermissions>(body).is_ok();
        assert!(read(json!({"kind":"decideSetAside","plugin":"org.example.notes","candidate":"sha256:1","restore":true})));
        assert!(read(json!({"kind":"replaceActions","plugin":"org.example.notes","candidate":"sha256:1"})));
        assert!(!read(json!({"kind":"decideSetAside","plugin":"org.example.notes","candidate":"sha256:1","restore":true,
            "actions":["org.example.notes.read"]})));
        assert!(!read(json!({"kind":"replaceActions","plugin":"org.example.notes","candidate":"sha256:1",
            "replacements":[{"from":"org.example.notes.use","action":"org.example.notes.read","routeId":"notes"}]})));
        assert!(!read(json!({"kind":"decideSetAside","plugin":"org.example.notes","candidate":"sha256:1"})));
        assert!(!read(json!({"kind":"decideSetAside","plugin":"org.example.notes","restore":true})));
        assert!(!read(json!({"kind":"replaceActions","plugin":"org.example.notes"})));
        assert!(!read(json!({"kind":"other","plugin":"org.example.notes","candidate":"sha256:1"})));
    }

    #[test]
    fn an_answer_counts_only_for_the_release_that_was_reviewed() {
        let answer = |body, release: &serde_json::Value| serde_json::from_value::<ReleasePermissions>(body).unwrap().complete(release);
        let replacements = json!([{"from":"org.example.notes.use","action":"org.example.notes.read","routeId":"notes"}]);
        let reviewed = json!({"candidate":"sha256:1","reported":true,"defined":["org.example.notes.read"],"replacements":replacements});
        let decide = json!({"kind":"decideSetAside","plugin":"org.example.notes","candidate":"sha256:1","restore":true});
        let replace = json!({"kind":"replaceActions","plugin":"org.example.notes","candidate":"sha256:1"});
        assert_eq!(answer(decide.clone(), &reviewed), Ok(json!({"kind":"decideSetAside","plugin":"org.example.notes",
            "actions":["org.example.notes.read"],"restore":true})));
        assert_eq!(answer(replace.clone(), &reviewed), Ok(json!({"kind":"replaceActions","plugin":"org.example.notes",
            "replacements":replacements,"decline":false})));
        let mut declined = replace.clone();
        declined["decline"] = json!(true);
        assert_eq!(answer(declined, &reviewed).unwrap()["decline"], true);
        let mut other = reviewed.clone();
        other["candidate"] = json!("sha256:2");
        let mut unnamed = reviewed.clone();
        unnamed.as_object_mut().unwrap().remove("candidate");
        let mut waiting = reviewed.clone();
        waiting["reported"] = json!(false);
        for release in [other, unnamed, waiting] {
            assert_eq!(answer(decide.clone(), &release), Err(StatusCode::CONFLICT));
            assert_eq!(answer(replace.clone(), &release), Err(StatusCode::CONFLICT));
        }
        let plain = json!({"candidate":"sha256:1","reported":true,"defined":["org.example.notes.read"],"replacements":[]});
        assert_eq!(answer(replace, &plain), Err(StatusCode::CONFLICT));
    }
}

#[cfg(test)]
mod available_tests {
    use super::*;

    fn input(body: serde_json::Value) -> AvailableInput {
        serde_json::from_value(body).unwrap()
    }

    #[test]
    fn administrator_secrets_reach_the_registry_only_sealed() {
        let (_, public) = <hpke::kem::X25519HkdfSha256 as hpke::Kem>::gen_keypair();
        let key = hpke::Serializable::to_bytes(&public).to_vec();
        let body = json!({"operation":"install","source":"household","pluginId":"org.example.notes","version":"1.0.0",
            "architecture":"amd64","manifestDigest":"sha256:00","grants":["org.example.notes.read"],"frontend":true,
            "egress":{"mail":"mail"},"secrets":{"api-token":"administrator","key":"generated"},
            "values":{"api-token":"correct horse"}});
        let change = available_change(input(body.clone()), false, "org-household", "req-1", 7, Some(&key)).unwrap();
        assert!(!change.to_string().contains("correct horse"));
        assert_eq!(change["sealed"][0]["reference"], "api-token");
        assert_eq!(STANDARD.decode(change["sealed"][0]["encapsulated"].as_str().unwrap()).unwrap().len(), 32);
        assert_eq!((change["revision"].clone(), change["requestId"].clone()), (json!(7), json!("req-1")));
        assert_eq!(change["secrets"], body["secrets"]);
        // A value for a reference not entered by the administrator, or without the controller key, is refused.
        let mut generated = body.clone();
        generated["values"] = json!({"key":"x"});
        assert_eq!(available_change(input(generated), false, "o", "r", 1, Some(&key)).err(), Some(INVALID));
        assert_eq!(available_change(input(body.clone()), false, "o", "r", 1, None).err(), Some(UNAVAILABLE));
        let mut large = body.clone();
        large["values"] = json!({"api-token":"x".repeat(MAX_SECRET_BYTES + 1)});
        assert_eq!(available_change(input(large), false, "o", "r", 1, Some(&key)).err(), Some(INVALID));
        // Upgrades go only through the upgrade route, and review carries no values.
        assert_eq!(available_change(input(body.clone()), true, "o", "r", 1, Some(&key)).err(), Some(INVALID));
        let mut review = body;
        review["operation"] = json!("review");
        assert_eq!(available_change(input(review), false, "o", "r", 1, Some(&key)).err(), Some(INVALID));
        let refresh = available_change(input(json!({"operation":"refresh"})), false, "o", "r", 3, None).unwrap();
        assert_eq!(refresh, json!({"operation":"refresh","revision":3,"requestId":"r"}));
    }
}

#[cfg(test)]
mod sign_in_tests {
    use super::*;

    #[test]
    fn only_sign_in_requests_get_the_longer_limit() {
        for path in ["login", "recover", "passkeys/begin", "passkeys/finish"] {
            assert!(signs_in(&format!("/api/v1/auth/local/{path}")), "{path}");
        }
        for path in ["logout", "devices", "password/change", "recovery-codes/rotate", "authenticator/replace",
            "authenticator/replace/confirm", "passkeys/list", "passkeys/remove", "passkeys/enroll", "login/", "enrollment/finish"] {
            assert!(!signs_in(&format!("/api/v1/auth/local/{path}")), "{path}");
        }
        assert!(!signs_in("/api/v1/admin/accounts/administrators"));
    }

    /// The credential provider limits failed attempts for each client, so it needs the client's address and not that of
    /// the Gateway. What the client itself says does not count.
    #[tokio::test]
    async fn the_credential_provider_learns_the_address_of_the_connection() {
        let received = Arc::new(std::sync::Mutex::new(Vec::new()));
        let recorded = received.clone();
        let provider = axum::Router::new().fallback(move |request: Request| async move {
            recorded.lock().unwrap().extend(request.headers().get_all("x-fp-client-address").iter()
                .map(|proof| proof.to_str().unwrap().to_owned()));
            "{}"
        });
        let app = Arc::new(crate::upload::tests::with_provider(provider).await);
        let gateway = axum::Router::new().fallback(local_auth).with_state(app.clone());
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let url = format!("http://{}/api/v1/auth/local/login", listener.local_addr().unwrap());
        tokio::spawn(axum_server::from_tcp(listener).unwrap().acceptor(crate::connection::Connections::default())
            .serve(gateway.into_make_service()));
        let reply = reqwest::Client::builder().no_proxy().build().unwrap().post(url).header("origin", &app.public_origin)
            .header("x-fp-client-address", "192.0.2.1").header("x-forwarded-for", "192.0.2.1").body("{}").send().await.unwrap();
        assert_eq!(reply.status(), StatusCode::OK);
        let received = received.lock().unwrap();
        let [proof] = received.as_slice() else { panic!("{received:?}") };
        let part = |number: usize| -> serde_json::Value {
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(proof.split('.').nth(number).unwrap()).unwrap()).unwrap()
        };
        assert_eq!(part(0)["typ"], "fp-client-address+jwt");
        assert_eq!((&part(1)["aud"], &part(1)["scope"]), (&json!("fp.auth"), &json!("auth:client-address")));
        assert_eq!(part(1)["address"], "127.0.0.1");
    }

    /// fp_auth keeps a limit of its own for a browser that an account has signed in on.
    #[tokio::test]
    async fn the_credential_provider_recognizes_the_browser() {
        let token = "b".repeat(43);
        let set = [format!("__Host-fp_session={}", "s".repeat(43)), format!("__Host-fp_browser={token}")];
        let answered = set.clone();
        let provider = axum::Router::new().fallback(move |request: Request| async move {
            let received: Vec<_> = request.headers().get_all(header::COOKIE).iter().map(|value| value.to_str().unwrap().to_owned()).collect();
            (axum::response::AppendHeaders(answered.map(|cookie| (header::SET_COOKIE, cookie))), axum::Json(json!(received)))
        });
        let app = Arc::new(crate::upload::tests::with_provider(provider).await);
        for (cookies, expected) in [
            (format!("other=1; __Host-fp_browser={token}"), vec![format!("__Host-fp_browser={token}")]),
            // Never a reason to refuse a sign-in.
            (format!("__Host-fp_browser={token}; __Host-fp_browser={token}"), vec![]),
            ("__Host-fp_browser=short".into(), vec![]),
        ] {
            let request = Request::post("/api/v1/auth/local/login").header("origin", &app.public_origin)
                .header(header::COOKIE, cookies).body(Body::from("{}")).unwrap();
            let reply = local_auth(State(app.clone()), request).await.unwrap();
            assert!(reply.headers().get_all(header::SET_COOKIE).iter().eq(&set));
            let received: Vec<String> = serde_json::from_slice(&to_bytes(reply.into_body(), 4096).await.unwrap()).unwrap();
            assert_eq!(received, expected);
        }
    }

    /// The browser shows what the return from the identity provider answers, so it is always a page of the Shell.
    #[tokio::test]
    async fn the_return_from_a_slow_identity_provider_ends_at_the_shell() {
        let adapter = axum::Router::new().fallback(|request: Request| async move {
            match request.uri().query() {
                Some("slow") => {
                    tokio::time::sleep(CHECK_TIMEOUT + std::time::Duration::from_secs(1)).await;
                    ([(header::SET_COOKIE, "__Host-fp_session=fixture")], "{}").into_response()
                }
                Some("too-slow") => StatusCode::GATEWAY_TIMEOUT.into_response(),
                Some("refused") => StatusCode::UNAUTHORIZED.into_response(),
                Some("no-session") => StatusCode::SERVICE_UNAVAILABLE.into_response(),
                Some("no-identity") => StatusCode::BAD_GATEWAY.into_response(),
                Some("again") => (StatusCode::UNAUTHORIZED, [("x-fp-flow-result", "used")]).into_response(),
                Some("failed") => StatusCode::OK.into_response(),
                _ => std::future::pending().await,
            }
        });
        let mut app = crate::upload::tests::with_provider(adapter).await;
        let peer = app.local_auth.take().unwrap();
        app.federation.insert("fixture".into(), (peer, "https://provider.invalid".parse().unwrap()));
        let app = Arc::new(app);
        let back = |query: &str| {
            let request = Request::get(format!("/api/v1/auth/oidc/callback?{query}"))
                .header(header::COOKIE, format!("__Host-fp_oidc={}; __Host-fp_oidc_provider=fixture", "s".repeat(43)));
            complete_federation(State(app.clone()), request.body(Body::empty()).unwrap())
        };
        let began = Instant::now();
        let (slow, too_slow, refused, no_session, no_identity, again, failed, silent) = tokio::join!(back("slow"),
            back("too-slow"), back("refused"), back("no-session"), back("no-identity"), back("again"), back("failed"),
            back("silent"));
        assert!(began.elapsed() < SIGN_IN_TIMEOUT + std::time::Duration::from_secs(2));
        for (answer, destination, cookies) in [
            (slow, "/", vec![CLEAR_PROVIDER, "__Host-fp_session=fixture"]),
            (too_slow, "/?auth=provider-slow", vec![CLEAR_PROVIDER, CLEAR_FLOW]),
            (refused, "/?auth=failed", vec![CLEAR_PROVIDER, CLEAR_FLOW]),
            (no_session, "/?auth=failed", vec![CLEAR_PROVIDER, CLEAR_FLOW]),
            (no_identity, "/?auth=unconfirmed", vec![CLEAR_PROVIDER, CLEAR_FLOW]),
            (again, "/?auth=unconfirmed", vec![CLEAR_PROVIDER, CLEAR_FLOW]),
            (failed, "/?auth=unconfirmed", vec![CLEAR_PROVIDER, CLEAR_FLOW]),
            (silent, "/?auth=unconfirmed", vec![CLEAR_PROVIDER, CLEAR_FLOW]),
        ] {
            let answer = answer.unwrap();
            assert_eq!((answer.status(), answer.headers()[header::LOCATION].to_str().unwrap()), (StatusCode::SEE_OTHER, destination));
            assert_eq!(answer.headers().get_all(header::SET_COOKIE).iter().collect::<Vec<_>>(), cookies);
        }

        // Without a place it does not reach the adapter, and says so.
        let limit = std::time::Duration::from_secs(60);
        let mut held = Vec::new();
        while let Ok(Ok(place)) = timeout(std::time::Duration::from_millis(50), app.adapters.open(None, limit)).await { held.push(place); }
        let began = Instant::now();
        let answer = back("refused").await.unwrap();
        assert_eq!(answer.headers()[header::LOCATION], "/?auth=busy");
        assert!(began.elapsed() < ADAPTER_WAIT + std::time::Duration::from_secs(1));
        drop(held);
        assert_eq!(back("refused").await.unwrap().headers()[header::LOCATION], "/?auth=failed");
    }

    #[tokio::test]
    async fn a_sign_in_slower_than_a_check_still_gets_its_session() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let router = axum::Router::new().fallback(|| async {
            tokio::time::sleep(CHECK_TIMEOUT + std::time::Duration::from_millis(500)).await;
            ([(header::SET_COOKIE, "__Host-fp_session=fixture")], "{}")
        });
        tokio::spawn(async move { axum::serve(listener, router).await });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let (slow, given_up) = tokio::join!(provider_reply(client.post(&url), SIGN_IN_TIMEOUT),
            provider_reply(client.post(&url), CHECK_TIMEOUT));
        let slow = slow.unwrap();
        assert_eq!(slow.status(), StatusCode::OK);
        assert_eq!(slow.headers()[header::SET_COOKIE], "__Host-fp_session=fixture");
        assert_eq!(given_up.err(), Some(UNAVAILABLE));
    }
}

#[cfg(test)]
mod hanging_tests {
    use super::*;
    use std::{collections::BTreeSet, sync::Mutex, time::Duration};
    use axum::{Json, routing::post};

    /// What the services and the applications answer now.
    #[derive(Default)]
    struct World {
        /// Applications whose server takes the question and never answers.
        hanging: Mutex<BTreeSet<String>>,
        failing: Mutex<BTreeSet<String>>,
        /// Applications whose permission the member does not have.
        denied: Mutex<BTreeSet<String>>,
        /// Applications that the Registry still lists but no longer routes.
        withdrawn: Mutex<BTreeSet<String>>,
        /// Applications whose route already leads to their next version, which hangs too.
        upgraded: Mutex<BTreeSet<String>>,
        /// Applications at the image of their next version.
        replaced: Mutex<BTreeSet<String>>,
        /// Applications for which Identity takes the readiness proof and never answers.
        unproven: Mutex<BTreeSet<String>>,
        /// Applications that answer with the proof of another workload, which Identity refuses.
        imposter: Mutex<BTreeSet<String>>,
        /// Applications for which the Registry takes the question for the route and never answers.
        unrouted: Mutex<BTreeSet<String>>,
        /// Applications whose first route is answered later than the second.
        first_is_slow: Mutex<BTreeSet<String>>,
    }

    fn has(set: &Mutex<BTreeSet<String>>, name: &str) -> bool { set.lock().unwrap().contains(name) }
    fn put(set: &Mutex<BTreeSet<String>>, name: &str) { set.lock().unwrap().insert(name.into()); }

    fn workload(name: &str) -> String {
        format!("fp.workload.{}", ring::digest::digest(&ring::digest::SHA256, name.as_bytes()).as_ref().iter()
            .map(|byte| format!("{byte:02x}")).collect::<String>())
    }

    async fn serve(router: axum::Router) -> crate::Peer {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}/", listener.local_addr().unwrap()).parse().unwrap();
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        crate::Peer { origin, client: reqwest::Client::builder().no_proxy().build().unwrap() }
    }

    /// The Gateway in front of the applications NAMES. The first one uses the last one as an optional capability.
    async fn gateway(names: &'static [&'static str]) -> (Arc<World>, Arc<App>) {
        type Input = Json<serde_json::Value>;
        let world = Arc::new(World::default());
        let (listing, routing, checking, proving) = (world.clone(), world.clone(), world.clone(), world.clone());
        let path = |name: &str| format!("/api/v1/plugins/{name}");
        let services = axum::Router::new()
            .route("/internal/v1/identity/sessions/lookup", post(|| async { Json(json!({"actorId":uuid::Uuid::nil().to_string()})) }))
            .route("/internal/v1/registry/applications", post(move || async move {
                let last = names[names.len() - 1];
                let mut routes: Vec<_> = names.iter().map(|name| json!({"pluginId":name,"label":name,"path":path(name),
                    "candidate":"one","entryDigest":digest(name)})).collect();
                for name in listing.first_is_slow.lock().unwrap().iter() {
                    routes.push(json!({"pluginId":name,"label":name,"path":format!("{}/second", path(name)),"candidate":"one"}));
                }
                Json(json!({"routes":routes, "optional":[{"consumer":names[0],"consumerCandidate":"one",
                    "capability":"linked","version":"1.0.0","pluginId":last,"candidate":"one","path":path(last)}]}))
            }))
            .route("/internal/v1/registry/routes/resolve", post(move |Json(input): Input| async move {
                let route = input["path"].as_str().unwrap();
                let name = route.split('/').nth(4).unwrap();
                if has(&routing.first_is_slow, name) && !route.ends_with("/second") { tokio::time::sleep(Duration::from_millis(200)).await; }
                if has(&routing.unrouted, name) { std::future::pending::<()>().await; }
                if has(&routing.withdrawn, name) { return Err(StatusCode::NOT_FOUND); }
                let image = if has(&routing.replaced, name) { "two" } else { "one" };
                let candidate = if has(&routing.upgraded, name) { "two" } else { "one" };
                Ok(Json(json!({"route":{"pluginId":name,"routeId":"main","permission":"open","prefix":input["path"]},
                    "destination":{"workloadIdentity":workload(&format!("{name}{image}")),"candidate":candidate,"image":image}})))
            }))
            .route("/internal/v1/identity/delegations", post(|| async { Json(json!({"proof":"member"})) }))
            .route("/api/v1/authorization/check", post(move |Json(input): Input| async move {
                let denied = has(&checking.denied, input["resource"]["owner"].as_str().unwrap());
                Json(json!({"decision":if denied { "deny" } else { "allow" }}))
            }))
            .route("/internal/v1/identity/workloads/readiness-proof", post(move |input: Input| async move {
                if names.iter().any(|name| has(&proving.unproven, name) && input["workload"] == workload(&format!("{name}one")).as_str()) {
                    std::future::pending::<()>().await;
                }
                if names.iter().any(|name| has(&proving.imposter, name) && input["workload"] == workload(&format!("{name}one")).as_str()) {
                    return Err(DENIED);
                }
                Ok(input)
            }));
        let mut app = crate::upload::tests::with_provider(axum::Router::new()).await;
        app.registry = serve(services).await;
        let same = |peer: &crate::Peer| crate::Peer { origin: peer.origin.clone(), client: peer.client.clone() };
        (app.identity, app.authorization) = (same(&app.registry), same(&app.registry));
        for name in names {
            for image in ["one", "two"] {
                let world = world.clone();
                let peer = serve(axum::Router::new().route("/.well-known/fp/readiness", post(move || async move {
                    if has(&world.hanging, name) { std::future::pending::<()>().await; }
                    if has(&world.failing, name) { return Err(StatusCode::INTERNAL_SERVER_ERROR); }
                    Ok(Json(json!({"proof":"ready"})))
                }))).await;
                app.workloads.insert(workload(&format!("{name}{image}")),
                    Arc::new(crate::Workload { peer, candidate: "one".into(), image: image.into() }));
            }
        }
        (world, Arc::new(app))
    }

    fn digest(name: &str) -> String { workload(name).replace("fp.workload.", "sha256:") }

    /// The applications that the answer names as waiting.
    async fn waiting(app: &Arc<App>) -> Vec<String> {
        let catalog = authorized_catalog(app.clone(), "member", "one", None).await.unwrap();
        for (name, module) in &catalog.waiting {
            assert_eq!(module, &digest(name));
            assert!(!catalog.visible.contains_key(name));
        }
        catalog.waiting.into_keys().collect()
    }

    /// The applications in the list, whether the optional capability is there, and how long the answer took.
    async fn catalog(app: &Arc<App>) -> (Vec<String>, bool, Duration) {
        let started = std::time::Instant::now();
        let catalog = authorized_catalog(app.clone(), "member", "one", None).await.unwrap();
        (catalog.visible.into_keys().collect(), !catalog.optional.is_empty(), started.elapsed())
    }

    /// Clearly less than the 1.8 seconds after which the Shell gives up.
    const SOON: Duration = Duration::from_millis(1500);
    const NINE: &[&str] = &["a", "b", "c", "d", "e", "f", "g", "h", "i"];

    #[tokio::test]
    async fn one_application_that_hangs_never_holds_up_the_others() {
        // The first of nine, so that it was asked before the ninth.
        let (world, app) = gateway(NINE).await;
        assert_eq!(catalog(&app).await.0, NINE);
        put(&world.hanging, "a");
        let hangs = std::time::Instant::now();
        let mut left = None;
        while hangs.elapsed() < Duration::from_secs(9) {
            tokio::time::sleep(Duration::from_millis(500)).await;
            let (listed, _, took) = catalog(&app).await;
            assert!(took < SOON, "{took:?}");
            assert!(listed.ends_with(&NINE[1..].iter().map(|name| name.to_string()).collect::<Vec<_>>()), "{listed:?}");
            if listed.len() < NINE.len() { left.get_or_insert(hangs.elapsed()); }
            else { assert!(left.is_none(), "it came back without an answer"); }
        }
        assert!(left.unwrap() < Duration::from_secs(6), "{left:?}");
        world.hanging.lock().unwrap().clear();
        // A check that began during the hang is shared for a second at most.
        tokio::time::sleep(Duration::from_millis(1100)).await;
        assert_eq!(catalog(&app).await.0, NINE);
    }

    #[tokio::test]
    async fn a_provider_that_hangs_costs_the_others_neither_time_nor_their_connections() {
        let (world, app) = gateway(&["a", "b", "c"]).await;
        assert!(catalog(&app).await.1);
        put(&world.hanging, "c");
        for _ in 0..5 {
            tokio::time::sleep(Duration::from_millis(1100)).await;
            let (listed, _, took) = catalog(&app).await;
            assert!(took < SOON && listed.starts_with(&["a".into(), "b".into()]), "{listed:?} {took:?}");
        }
        assert!(!catalog(&app).await.1);
    }

    #[tokio::test]
    async fn a_withdrawal_acts_at_once_also_while_the_application_hangs() {
        for (withdraw, name) in [((|world| put(&world.denied, "a")) as fn(&World), "permission"),
            (|world| put(&world.withdrawn, "a"), "route"), (|world| put(&world.replaced, "a"), "server")]
        {
            let (world, app) = gateway(&["a", "b"]).await;
            assert_eq!(catalog(&app).await.0, ["a", "b"]);
            put(&world.hanging, "a");
            tokio::time::sleep(Duration::from_millis(1100)).await;
            assert_eq!(catalog(&app).await.0, ["a", "b"], "the last answer still counts");
            withdraw(&world);
            assert_eq!(catalog(&app).await.0, ["b"], "{name}");
        }
        // Nor does the last answer cover a server that answers with a failure.
        let (world, app) = gateway(&["a", "b"]).await;
        assert_eq!(catalog(&app).await.0, ["a", "b"]);
        tokio::time::sleep(Duration::from_millis(1100)).await;
        put(&world.failing, "a");
        assert_eq!(catalog(&app).await.0, ["b"]);
    }

    #[tokio::test]
    async fn an_application_that_hangs_is_named_as_waiting_until_it_is_withdrawn() {
        for (withdraw, name) in [((|world| put(&world.denied, "a")) as fn(&World), "permission"),
            (|world| put(&world.withdrawn, "a"), "route"), (|world| put(&world.upgraded, "a"), "new version"),
            (|world| put(&world.unrouted, "a"), "the Registry does not answer")]
        {
            let (world, app) = gateway(&["a", "b"]).await;
            assert!(waiting(&app).await.is_empty());
            put(&world.hanging, "a");
            tokio::time::sleep(Duration::from_millis(5100)).await;
            assert_eq!(waiting(&app).await, ["a"], "{name}");
            withdraw(&world);
            assert!(waiting(&app).await.is_empty(), "{name}");
        }
    }

    #[tokio::test]
    async fn a_failure_of_anything_else_is_not_waiting() {
        for (fail, name) in [((|world| put(&world.failing, "a")) as fn(&World), "the application refuses"),
            (|world| put(&world.imposter, "a"), "another identity"), (|world| put(&world.unproven, "a"), "Identity does not answer")]
        {
            let (world, app) = gateway(&["a", "b"]).await;
            fail(&world);
            let catalog = authorized_catalog(app.clone(), "member", "one", None).await.unwrap();
            assert_eq!((catalog.visible.into_keys().collect::<Vec<_>>(), catalog.waiting.len()), (vec!["b".to_owned()], 0), "{name}");
        }
        // A route that is withdrawn during the wait.
        let (world, app) = gateway(&["a", "b"]).await;
        put(&world.hanging, "a");
        let asked = tokio::spawn({ let app = app.clone(); async move { waiting(&app).await } });
        tokio::time::sleep(Duration::from_millis(400)).await;
        put(&world.withdrawn, "a");
        assert!(asked.await.unwrap().is_empty());
        // A question for one application says only that it is unavailable.
        world.withdrawn.lock().unwrap().clear();
        assert_eq!(authorized_catalog(app, "member", "one", Some("a")).await.err(), Some(UNAVAILABLE));
    }

    #[tokio::test]
    async fn the_order_of_the_registry_and_not_the_speed_decides_the_route_of_an_application() {
        let (world, app) = gateway(&["a", "b"]).await;
        put(&world.first_is_slow, "a");
        for only in [None, Some("a")] {
            let catalog = authorized_catalog(app.clone(), "member", "one", only).await.unwrap();
            assert_eq!(catalog.visible["a"].path, "/api/v1/plugins/a/second");
        }
    }

    #[tokio::test]
    async fn a_request_for_one_application_does_not_use_the_last_answer() {
        let (world, app) = gateway(&["a", "b"]).await;
        assert_eq!(catalog(&app).await.0, ["a", "b"]);
        tokio::time::sleep(Duration::from_millis(1100)).await;
        put(&world.hanging, "a");
        assert!(authorized_catalog(app.clone(), "member", "one", Some("a")).await.is_err());
        assert!(authorized_catalog(app, "member", "one", Some("b")).await.is_ok());
    }
}

#[cfg(test)]
mod catalog_tests {
    use super::*;

    fn route(plugin: &str, second: bool) -> CandidateRoute {
        let path = format!("/api/v1/plugins/{plugin}/{}", if second { "other" } else { "main" });
        CandidateRoute { plugin_id: plugin.into(), label: plugin.into(), path, candidate: format!("sha256:{plugin}"),
            entry_digest: None, navigation: None, has_settings: false }
    }

    fn plugins(applications: &Applications) -> Vec<&str> { applications.keys().map(String::as_str).collect() }

    fn offer(id: &str, provider: &str) -> ActionOffer {
        ActionOffer { id: format!("{provider}/{id}"), host: "contacts".into(), host_candidate: "sha256:contacts".into(),
            point: "contacts.contact-actions".into(), point_version: "1.0.0".into(), provider: provider.into(),
            provider_candidate: format!("sha256:{provider}"), label: id.into(), order: 100, handler: id.into(),
            context: vec!["email".into()], path: format!("/api/v1/plugins/{provider}") }
    }

    fn visible(ids: &[&str]) -> Applications {
        ids.iter().map(|id| (id.to_string(), route(id, false))).collect()
    }

    #[tokio::test]
    async fn actions_need_a_visible_host_and_provider_at_the_resolved_candidates_and_an_allowed_check() {
        let catalog = visible(&["contacts", "calendar", "mail"]);
        let mut stale = offer("stale", "mail");
        stale.provider_candidate = "sha256:previous".into();
        let mut odd = offer("odd", "mail");
        odd.path = "/api/v1/plugins/mail/../calendar".into();
        let offers = vec![offer("create-meeting", "calendar"), offer("compose-email", "mail"), offer("files", "files"),
            stale, odd, offer("denied", "calendar")];
        let kept = bounded_actions(&catalog, offers, ACTION_BOUND,
            |offer| async move { let allowed = offer.handler != "denied"; (offer, allowed) }).await;
        assert_eq!(kept.iter().map(|action| action.id.as_str()).collect::<Vec<_>>(),
            ["calendar/create-meeting", "mail/compose-email"]);
        // A host the member cannot open shows no actions at all.
        let without_host = visible(&["calendar", "mail"]);
        assert!(bounded_actions(&without_host, vec![offer("create-meeting", "calendar")], ACTION_BOUND,
            |offer| async move { (offer, true) }).await.is_empty());
    }

    #[tokio::test]
    async fn a_stalled_or_failed_action_check_drops_only_that_action() {
        let catalog = visible(&["contacts", "calendar", "mail"]);
        let started = std::time::Instant::now();
        let kept = bounded_actions(&catalog, vec![offer("create-meeting", "calendar"), offer("compose-email", "mail")],
            std::time::Duration::from_millis(200), |offer| async move {
                if offer.provider == "calendar" { std::future::pending::<()>().await; }
                (offer, true)
            }).await;
        assert!(started.elapsed() < std::time::Duration::from_secs(2), "a stalled check held the catalog");
        assert_eq!(kept, vec![offer("compose-email", "mail")]);
        // The applications are assembled before and apart from the actions: every application stays visible.
        assert_eq!(plugins(&catalog), ["calendar", "contacts", "mail"]);
    }

    #[test]
    fn the_browser_sees_only_launchable_pairs_and_their_points() {
        let points = json!({"contacts.contact-actions":{"fields":{"email":{"maxLength":254,"format":"email"}}},
            "other.point":{"fields":{}}});
        let points = points.as_object().unwrap();
        let launchable = std::collections::BTreeSet::from(["contacts", "calendar"]);
        let (actions, served) = browser_actions(vec![offer("create-meeting", "calendar"), offer("compose-email", "mail")],
            &launchable, points);
        assert_eq!(actions, vec![json!({"id":"calendar/create-meeting","host":"contacts",
            "point":"contacts.contact-actions","pointVersion":"1.0.0","provider":"calendar","label":"create-meeting",
            "order":100,"handler":"create-meeting","context":["email"]})]);
        assert_eq!(served, json!({"contacts.contact-actions":{"fields":{"email":{"maxLength":254,"format":"email"}}}}));
    }

    #[tokio::test]
    async fn a_catalog_check_is_repeated_without_an_answer_and_never_after_a_refusal() {
        use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
        let asked = AtomicUsize::new(0);
        let ask = |answers: &'static [Result<()>]| {
            asked.store(0, Relaxed);
            repeated(|_| async { answers[asked.fetch_add(1, Relaxed).min(answers.len() - 1)] })
        };
        assert_eq!(ask(&[Err(UNAVAILABLE), Ok(())]).await, Ok(()));
        assert_eq!(asked.load(Relaxed), 2);
        assert_eq!(ask(&[Err(DENIED), Ok(())]).await, Err(DENIED));
        assert_eq!(asked.load(Relaxed), 1, "a refusal is final");
        assert_eq!(ask(&[Err(UNAVAILABLE), Err(DENIED), Ok(())]).await, Err(DENIED));
        assert_eq!(asked.load(Relaxed), 2, "a refusal ends the repetition");

        // An application that is away stays unavailable, and soon enough for the rest of the catalog.
        let started = tokio::time::Instant::now();
        assert_eq!(ask(&[Err(UNAVAILABLE)]).await, Err(UNAVAILABLE));
        assert_eq!(asked.load(Relaxed), 2, "once more only");
        assert_eq!(ask(&[Err(crate::BUSY), Ok(())]).await, Err(UNAVAILABLE));
        assert_eq!(asked.load(Relaxed), 1, "Identity had no free place");
        assert!(started.elapsed() < std::time::Duration::from_millis(1000));
        // A check that failed late is not asked again.
        asked.store(0, Relaxed);
        let late = repeated(|_| async {
            asked.fetch_add(1, Relaxed);
            tokio::time::sleep(REPEAT_UNTIL).await;
            Err::<(), _>(UNAVAILABLE)
        });
        assert_eq!(late.await, Err(UNAVAILABLE));
        assert_eq!(asked.load(Relaxed), 1);
    }

    #[test]
    fn only_a_completed_allow_is_visible() {
        assert_eq!(RouteCheck::of(Some(Ok(()))), RouteCheck::Visible);
        assert_eq!(RouteCheck::of(Some(Err(DENIED))), RouteCheck::Denied);
        assert_eq!(RouteCheck::of(Some(Err(UNAVAILABLE))), RouteCheck::Unavailable);
        assert_eq!(RouteCheck::of(Some(Err(INVALID))), RouteCheck::Unavailable);
        assert_eq!(RouteCheck::of(None), RouteCheck::Unavailable);
    }

    #[test]
    fn one_unavailable_application_leaves_the_others_available() {
        let (visible, degraded) = assemble_catalog(vec![
            (route("calendar", false), RouteCheck::Visible),
            (route("mail", false), RouteCheck::Unavailable),
            (route("files", false), RouteCheck::Visible),
            (route("files", true), RouteCheck::Visible),
        ], None).unwrap();
        assert_eq!(plugins(&visible), ["calendar", "files"]);
        assert_eq!(degraded.into_iter().collect::<Vec<_>>(), ["mail"]);
    }

    #[test]
    fn an_application_with_any_unavailable_route_is_left_out_whole() {
        let (visible, degraded) = assemble_catalog(vec![
            (route("calendar", false), RouteCheck::Visible),
            (route("files", false), RouteCheck::Visible),
            (route("files", true), RouteCheck::Unavailable),
            (route("ledger", true), RouteCheck::Visible),
            (route("ledger", false), RouteCheck::Unavailable),
        ], None).unwrap();
        assert_eq!(plugins(&visible), ["calendar"]);
        assert_eq!(degraded.into_iter().collect::<Vec<_>>(), ["files", "ledger"]);
    }

    #[test]
    fn only_an_application_that_is_silent_and_nothing_else_is_waiting() {
        let with = |plugin: &str, second, check| {
            let mut route = route(plugin, second);
            route.entry_digest = Some(format!("sha256:{plugin}"));
            (route, check)
        };
        let checked = || vec![with("calendar", false, RouteCheck::Visible), with("mail", false, RouteCheck::Silent),
            with("files", false, RouteCheck::Silent), with("files", true, RouteCheck::Unavailable),
            with("ledger", false, RouteCheck::Visible), with("ledger", true, RouteCheck::Silent),
            with("contacts", false, RouteCheck::Denied), (route("plain", false), RouteCheck::Silent)];
        assert_eq!(waiting_applications(&checked()).into_iter().collect::<Vec<_>>(),
            [("ledger", "sha256:ledger"), ("mail", "sha256:mail")].map(|(a, b)| (a.to_owned(), b.to_owned())));
        let (visible, degraded) = assemble_catalog(checked(), None).unwrap();
        assert_eq!(plugins(&visible), ["calendar"]);
        assert_eq!(degraded.into_iter().collect::<Vec<_>>(), ["files", "ledger", "mail", "plain"]);
        assert_eq!(assemble_catalog(vec![with("mail", false, RouteCheck::Silent)], None).err(), Some(UNAVAILABLE));
    }

    #[test]
    fn a_denial_still_excludes_the_application() {
        let (visible, degraded) = assemble_catalog(vec![
            (route("calendar", false), RouteCheck::Visible),
            (route("mail", false), RouteCheck::Denied),
            (route("files", false), RouteCheck::Visible),
            (route("files", true), RouteCheck::Denied),
            (route("contacts", false), RouteCheck::Unavailable),
        ], None).unwrap();
        assert_eq!(plugins(&visible), ["calendar", "files"]);
        assert_eq!(visible["files"].path, "/api/v1/plugins/files/main");
        assert_eq!(degraded.into_iter().collect::<Vec<_>>(), ["contacts"]);
        let (visible, degraded) = assemble_catalog(vec![(route("mail", false), RouteCheck::Denied)], None).unwrap();
        assert!(visible.is_empty() && degraded.is_empty());
    }

    #[test]
    fn the_catalog_is_unavailable_when_every_application_is() {
        let every = || vec![(route("calendar", false), RouteCheck::Unavailable),
            (route("mail", false), RouteCheck::Unavailable)];
        assert_eq!(assemble_catalog(every(), None).err(), Some(UNAVAILABLE));
        let mut denied_and_unavailable = every();
        denied_and_unavailable.push((route("files", false), RouteCheck::Denied));
        assert_eq!(assemble_catalog(denied_and_unavailable, None).err(), Some(UNAVAILABLE));
        assert!(assemble_catalog(Vec::new(), None).unwrap().0.is_empty());
    }

    #[test]
    fn a_requested_application_that_cannot_be_checked_is_unavailable() {
        assert_eq!(assemble_catalog(vec![(route("mail", false), RouteCheck::Unavailable)], Some("mail")).err(),
            Some(UNAVAILABLE));
        let (visible, _) = assemble_catalog(vec![(route("mail", false), RouteCheck::Visible)], Some("mail")).unwrap();
        assert_eq!(plugins(&visible), ["mail"]);
        let (visible, _) = assemble_catalog(vec![(route("mail", false), RouteCheck::Denied)], Some("mail")).unwrap();
        assert!(visible.is_empty());
    }
}

#[cfg(test)]
mod shell_csp_tests {
    use super::*;

    #[test]
    fn the_shell_and_its_assets_carry_the_exact_policy() {
        let root = std::env::temp_dir().join(format!("fp-shell-csp-{}", std::process::id()));
        std::fs::create_dir_all(root.join("assets")).unwrap();
        std::fs::write(root.join("index.html"), "<!doctype html>").unwrap();
        std::fs::write(root.join("assets/app.js"), "export {}").unwrap();
        std::fs::write(root.join("assets/notes.txt"), "not a file of the Shell").unwrap();
        let pages = crate::held::Pages::load(&root).unwrap();
        assert_eq!(page(&pages, "/assets/notes.txt").unwrap_err(), StatusCode::NOT_FOUND);
        for path in ["/index.html", "/assets/app.js"] {
            let response = page(&pages, path).unwrap();
            assert_eq!(response.headers()["content-security-policy"],
                "default-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
                "{path}");
        }
        std::fs::remove_dir_all(root).unwrap();
    }
}
