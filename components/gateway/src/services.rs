//! Calls between applications (PRD 0100, contracts/services/v1.md), on a listener that only workloads can reach.
//!
//! Authorization says who calls, from the key that signed the request. Until then nothing of the body is read. The
//! Registry names the provider and its operations, and Authorization decides and issues the token. The Gateway carries
//! one request, holds the answer until it is complete and checked, and repeats nothing.
use super::*;
use axum::body::HttpBody;
use futures_util::{StreamExt, TryStreamExt};
use std::{borrow::Cow, net::IpAddr};

const PREFIX: &str = "/internal/v1/services/";
const BODY_LIMIT: usize = REQUEST_LIMIT;
const ANSWER_LIMIT: usize = 4 * 1024 * 1024;
const QUESTION_LIMIT: usize = 16 * 1024;
/// The path below the offered route with its query, as Authorization accepts it.
const OPERATION_LIMIT: usize = 2048;
const REPLY_LIMIT: usize = 1024 * 1024;
const GRANT_TIME: Duration = Duration::from_secs(20);
const MEMBER_TIME: Duration = Duration::from_secs(5);
/// Questions to the Registry at once for one question about many grants.
const LOOKUPS: usize = 8;

/// Memory of all calls, of all by grant, and of one calling application.
const BYTES: (usize, usize, usize) = (64 << 20, 48 << 20, 24 << 20);
/// Every call holds ANSWER_LIMIT at least, so these fit into BYTES. Calls at once: all and those by grant, in the process and in an organization.
const CALLS: (usize, usize) = (16, 12);
const ORGANIZATION: (usize, usize) = (12, 8);
/// Calls at once of one calling application, and to one provider.
const APPLICATION: usize = 6;
const PROVIDER: usize = 8;
/// Questions about providers and grants at once, apart from the calls: all, and of one application.
const QUESTIONS: (usize, usize) = (16, 8);
/// Requests whose sender is not known yet: all, and from one network address.
const UNVERIFIED: (usize, usize) = (64, 16);

/// An application in its organization.
type Party = (String, String);

#[derive(Default)]
struct Used {
    calls: usize,
    by_grant: usize,
    bytes: usize,
    grant_bytes: usize,
    organizations: BTreeMap<String, (usize, usize)>,
    callers: BTreeMap<Party, usize>,
    caller_bytes: BTreeMap<Party, usize>,
    providers: BTreeMap<Party, usize>,
    questions: BTreeMap<Party, usize>,
    unverified: BTreeMap<IpAddr, usize>,
}

/// Takes AMOUNT back, and the entry when nothing is left, so the maps stay as small as what is running.
fn release<K: Ord>(map: &mut BTreeMap<K, usize>, key: &K, amount: usize) {
    if let Some(used) = map.get_mut(key) {
        *used -= amount;
        if *used == 0 { map.remove(key); }
    }
}

/// What the calls of this process hold. Nobody waits for a place.
#[derive(Default)]
pub(crate) struct Budget(Mutex<Used>);

struct Call { budget: Arc<Budget>, caller: Party, provider: Party, by_grant: bool }
struct Room { budget: Arc<Budget>, caller: Party, by_grant: bool, size: usize }
struct Question { budget: Arc<Budget>, caller: Party }
struct Unverified { budget: Arc<Budget>, address: IpAddr }

impl Budget {
    fn used(&self) -> std::sync::MutexGuard<'_, Used> { self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner) }

    /// The place of a call, and the memory for its body and for its answer. All or nothing.
    fn call(self: &Arc<Self>, caller: &Party, provider: &str, by_grant: bool, body: usize) -> Option<(Call, Room, Room)> {
        let provider = (caller.0.clone(), provider.to_owned());
        let size = body + ANSWER_LIMIT;
        let mut used = self.used();
        let organization = used.organizations.get(&caller.0).copied().unwrap_or_default();
        let count = |map: &BTreeMap<Party, usize>, party: &Party| map.get(party).copied().unwrap_or_default();
        if used.calls >= CALLS.0 || organization.0 >= ORGANIZATION.0 || used.bytes + size > BYTES.0
            || by_grant && (used.by_grant >= CALLS.1 || organization.1 >= ORGANIZATION.1 || used.grant_bytes + size > BYTES.1)
            || count(&used.callers, caller) >= APPLICATION || count(&used.providers, &provider) >= PROVIDER
            || count(&used.caller_bytes, caller) + size > BYTES.2 { return None; }
        used.calls += 1;
        used.by_grant += usize::from(by_grant);
        used.bytes += size;
        used.grant_bytes += if by_grant { size } else { 0 };
        used.organizations.insert(caller.0.clone(), (organization.0 + 1, organization.1 + usize::from(by_grant)));
        *used.callers.entry(caller.clone()).or_default() += 1;
        *used.providers.entry(provider.clone()).or_default() += 1;
        *used.caller_bytes.entry(caller.clone()).or_default() += size;
        let bytes = |size| Room { budget: self.clone(), caller: caller.clone(), by_grant, size };
        Some((Call { budget: self.clone(), caller: caller.clone(), provider, by_grant }, bytes(body), bytes(ANSWER_LIMIT)))
    }

    fn question(self: &Arc<Self>, caller: &Party) -> Option<Question> {
        let mut used = self.used();
        if used.questions.values().sum::<usize>() >= QUESTIONS.0
            || used.questions.get(caller).is_some_and(|own| *own >= QUESTIONS.1) { return None; }
        *used.questions.entry(caller.clone()).or_default() += 1;
        Some(Question { budget: self.clone(), caller: caller.clone() })
    }

    fn unverified(self: &Arc<Self>, address: IpAddr) -> Option<Unverified> {
        let address = connection::network(address);
        let mut used = self.used();
        if used.unverified.values().sum::<usize>() >= UNVERIFIED.0
            || used.unverified.get(&address).is_some_and(|own| *own >= UNVERIFIED.1) { return None; }
        *used.unverified.entry(address).or_default() += 1;
        Some(Unverified { budget: self.clone(), address })
    }
}

impl Drop for Call {
    fn drop(&mut self) {
        let mut used = self.budget.used();
        used.calls -= 1;
        used.by_grant -= usize::from(self.by_grant);
        if let Some(own) = used.organizations.get_mut(&self.caller.0) {
            own.0 -= 1;
            own.1 -= usize::from(self.by_grant);
            if own.0 == 0 { used.organizations.remove(&self.caller.0); }
        }
        release(&mut used.callers, &self.caller, 1);
        release(&mut used.providers, &self.provider, 1);
    }
}

impl Drop for Room {
    fn drop(&mut self) {
        let mut used = self.budget.used();
        used.bytes -= self.size;
        if self.by_grant { used.grant_bytes -= self.size; }
        release(&mut used.caller_bytes, &self.caller, self.size);
    }
}

impl Drop for Question {
    fn drop(&mut self) { release(&mut self.budget.used().questions, &self.caller, 1); }
}

impl Drop for Unverified {
    fn drop(&mut self) { release(&mut self.budget.used().unverified, &self.address, 1); }
}

/// Data with everything that it occupies, until the last byte has left.
struct Occupied<T> { data: Vec<u8>, _held: T }

impl<T> AsRef<[u8]> for Occupied<T> {
    fn as_ref(&self) -> &[u8] { &self.data }
}

/// An answer of the platform instead of the provider's.
#[derive(Debug, PartialEq)]
pub(crate) struct Failure { pub(crate) code: Cow<'static, str>, late: bool, after: Option<u32> }

fn failed(code: &'static str) -> Failure { Failure { code: code.into(), late: false, after: None } }

/// Nothing was decided, and the provider did not get the request.
fn no_answer() -> Failure { failed("PLATFORM_UNAVAILABLE") }

fn full() -> Failure { Failure { after: Some(1), ..failed("CALL_LIMIT") } }

/// The provider may have acted.
fn lost(late: bool) -> Failure { Failure { late, ..failed("OUTCOME_UNKNOWN") } }

impl Failure {
    /// A decision of Authorization or Identity.
    fn decided(code: &str) -> Self {
        Self { after: (code == "CALL_LIMIT").then_some(15), ..Self { code: code.to_owned().into(), late: false, after: None } }
    }

    fn kind(&self) -> (&'static str, StatusCode) {
        match self.code.as_ref() {
            "PROOF_INVALID" => ("retry", StatusCode::UNAUTHORIZED),
            "PLATFORM_UNAVAILABLE" | "CALL_LIMIT" => ("retry", UNAVAILABLE),
            "PROOF_REPLAYED" => ("unknown", StatusCode::UNAUTHORIZED),
            "OUTCOME_UNKNOWN" if self.late => ("unknown", StatusCode::GATEWAY_TIMEOUT),
            "OUTCOME_UNKNOWN" => ("unknown", StatusCode::BAD_GATEWAY),
            "PROVIDER_UNAVAILABLE" | "CONSUMER_INACTIVE" | "PROVIDER_INACTIVE" | "INTERFACE_UNAVAILABLE"
                | "PROVIDER_NOT_SELECTED" | "SET_ASIDE" => ("unavailable", UNAVAILABLE),
            "INVALID_REQUEST" => ("refused", INVALID),
            "REQUEST_TOO_LARGE" => ("refused", StatusCode::PAYLOAD_TOO_LARGE),
            _ => ("refused", DENIED),
        }
    }

    /// For `recheck`, which repeats a check without an answer and ends at a refusal.
    fn status(&self) -> StatusCode {
        if self.code == "PLATFORM_UNAVAILABLE" { UNAVAILABLE } else { DENIED }
    }
}

impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        let (class, status) = self.kind();
        let mut body = json!({"class":class,"code":self.code});
        if let Some(after) = self.after { body["retryAfterSeconds"] = json!(after); }
        (status, [("x-fp-service-result", "platform"), ("cache-control", "no-store")], axum::Json(body)).into_response()
    }
}

pub(crate) type Outcome<T> = std::result::Result<T, Failure>;

/// One question to a service of the platform. REFUSED are the statuses of a decision, which has a code.
async fn ask(peer: &Peer, path: &str, proof: Result<String>, body: Vec<u8>, refused: &[u16]) -> Outcome<Value> {
    let request = peer.client.post(peer.url(path, None)).bearer_auth(proof.map_err(|_| no_answer())?)
        .header(header::CONTENT_TYPE, "application/json").body(body);
    let mut call = UpstreamCall::new(&peer.url(path, None));
    let mut response = request.send().await.map_err(|_| { call.failed("could not be asked"); no_answer() })?;
    let status = response.status().as_u16();
    if status != 200 && !refused.contains(&status) {
        call.failed(&format!("answered {status}"));
        return Err(no_answer());
    }
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| { call.failed("ended its answer early"); no_answer() })? {
        if data.len() + chunk.len() > REPLY_LIMIT { call.failed("sent too long an answer"); return Err(no_answer()); }
        data.extend_from_slice(&chunk);
    }
    let value: Value = serde_json::from_slice(&data).map_err(|_| { call.failed("sent an answer that is not JSON"); no_answer() })?;
    call.answered = true;
    if status == 200 { return Ok(value); }
    Err(value["code"].as_str().map_or_else(no_answer, Failure::decided))
}

fn text<'a>(value: &'a Value, field: &str) -> Outcome<&'a str> { value[field].as_str().ok_or_else(no_answer) }

/// Checks before a call within the limit that every other request has.
async fn in_time<T>(checks: impl Future<Output = Outcome<T>>) -> Outcome<T> {
    timeout(CHECK_TIMEOUT, checks).await.unwrap_or_else(|_| {
        eprintln!("Gateway gave up a call between applications: its checks took longer than {} ms", CHECK_TIMEOUT.as_millis());
        Err(no_answer())
    })
}

impl App {
    /// Authorization answers only this scope of a principal that has no other.
    async fn authority(&self, question: &str, body: &Value) -> Outcome<Value> {
        let body = body.to_string().into_bytes();
        let signer = self.service_key.as_ref().ok_or_else(no_answer)?;
        let proof = signer.proof("fp.authorization", "authorization:service-gateway",
            json!({"jti":Uuid::new_v4().to_string(),"command_digest":content_digest(&body)}));
        ask(&self.authorization, &format!("/internal/v1/authorization/service-calls/{question}"), proof, body, &[409]).await
    }

    /// The consumer's use of an interface, and the providers that fit it now.
    pub(crate) async fn offers(&self, org: &str, consumer: &str, interface: &str, major: u32, provider: Option<&str>) -> Outcome<Value> {
        let mut query = json!({"organization":org,"consumer":consumer,"interface":interface,"major":major});
        if let Some(provider) = provider { query["provider"] = json!(provider); }
        let body = query.to_string().into_bytes();
        let hash: String = digest(&SHA256, &body).as_ref().iter().map(|byte| format!("{byte:02x}")).collect();
        let proof = self.registry_key.proof("fp.registry", "registry:resolve-service", json!({"org":org,"request":consumer,"fence":hash}));
        ask(&self.registry, "/internal/v1/registry/services/resolve", proof, body, &[]).await
    }

    /// Whether PLUGIN serves in the organization now, and its installation.
    async fn activity(&self, org: &str, plugin: &str) -> Outcome<(bool, Option<i64>)> {
        let answer = self.offers(org, plugin, plugin, 1, None).await?;
        Ok((answer["consumer"]["active"].as_bool().ok_or_else(no_answer)?, answer["consumer"]["installation"].as_i64()))
    }
}

fn content_digest(bytes: &[u8]) -> String { URL_SAFE_NO_PAD.encode(digest(&SHA256, bytes)) }

fn is_digest(value: &str) -> bool {
    value.len() == 43 && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Whether PATH below the offered route fits a TEMPLATE, in which a segment in braces stands for exactly one.
fn fits(template: &str, path: &str) -> bool {
    let (template, path): (Vec<_>, Vec<_>) = (template.split('/').collect(), path.split('/').collect());
    template.len() == path.len() && template.iter().zip(&path).all(|(one, other)|
        if one.starts_with('{') { !other.is_empty() } else { one == other })
}

/// Consumer, provider and interface of a call or a grant.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct Pair { pub(crate) consumer: String, pub(crate) provider: String, pub(crate) interface: String, pub(crate) major: u32 }

impl Pair {
    pub(crate) fn of(grant: &Value) -> Outcome<Self> {
        Ok(Self { consumer: text(grant, "consumer")?.into(), provider: text(grant, "provider")?.into(),
            interface: text(grant, "interface")?.into(),
            major: grant["major"].as_u64().and_then(|major| major.try_into().ok()).ok_or_else(no_answer)? })
    }
}

/// Both sides of a pair as the Registry sees them now.
pub(crate) struct Sides { pub(crate) consumer: Value, pub(crate) provider: Value, pub(crate) installations: (i64, i64) }

/// Why a grant or a call cannot work now, or both sides. EXPECTED are the installations of a grant.
pub(crate) async fn sides(app: &App, org: &str, pair: &Pair, expected: Option<(i64, i64)>) -> Outcome<Sides> {
    let mut found = app.offers(org, &pair.consumer, &pair.interface, pair.major, Some(&pair.provider)).await?;
    let consumer = found["consumer"].take();
    let mut offers = found["providers"].as_array_mut().map(std::mem::take).ok_or_else(no_answer)?;
    let active = consumer["active"].as_bool().ok_or_else(no_answer)?;
    let provider = offers.pop().filter(|offer| offers.is_empty() && offer["pluginId"] == pair.provider.as_str());
    let (serving, installation) = match &provider {
        Some(offer) => (true, offer["installation"].as_i64()),
        None => app.activity(org, &pair.provider).await?,
    };
    let now = (consumer["installation"].as_i64(), installation);
    // An application that was installed again has another number, whether it runs or not.
    if expected.is_some_and(|(consumer, provider)| now != (Some(consumer), Some(provider))) { return Err(failed("SET_ASIDE")); }
    if !active { return Err(failed("CONSUMER_INACTIVE")); }
    if !serving { return Err(failed("PROVIDER_INACTIVE")); }
    let (Some(provider), true) = (provider, consumer["use"].is_string()) else { return Err(failed("INTERFACE_UNAVAILABLE")) };
    if provider["selected"] != true { return Err(failed("PROVIDER_NOT_SELECTED")); }
    let (Some(first), Some(second)) = now else { return Err(no_answer()) };
    Ok(Sides { consumer, provider, installations: (first, second) })
}

#[derive(Clone, Copy, PartialEq)]
enum Kind { Member, Call, Return }

/// What a request asks for, from its path alone.
enum Target { Providers, States, Grant(Uuid, String), Member { provider: String, interface: String, major: u32, operation: String } }

impl Target {
    fn parse(path: &str) -> Option<Self> {
        let rest = path.strip_prefix(PREFIX)?;
        match rest {
            "providers" => return Some(Self::Providers),
            "grants/state" => return Some(Self::States),
            _ => {}
        }
        let below = |operation: &str| canonical_path(&format!("/api/v1/plugins/x/{operation}")).then(|| format!("/{operation}"));
        if let Some(rest) = rest.strip_prefix("grants/") {
            let (id, operation) = rest.split_once('/')?;
            let grant = Uuid::parse_str(id).ok().filter(|grant| grant.to_string() == id)?;
            return Some(Self::Grant(grant, below(operation)?));
        }
        let mut parts = rest.strip_prefix("member/")?.splitn(4, '/');
        let (provider, interface, major, operation) = (parts.next()?, parts.next()?, parts.next()?, parts.next()?);
        let digits = major.strip_prefix('v')?;
        let major = digits.parse().ok().filter(|major: &u32| (1..=9999).contains(major) && major.to_string() == digits)?;
        (identifier(provider) && identifier(interface)).then_some(())?;
        Some(Self::Member { provider: provider.into(), interface: interface.into(), major, operation: below(operation)? })
    }
}

/// An admitted call. Its end is reported whatever happens, also when the caller leaves.
struct Admitted { app: Arc<App>, id: Value, reason: Option<Cow<'static, str>> }

impl Drop for Admitted {
    fn drop(&mut self) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        let (app, body) = (self.app.clone(), json!({"callId":self.id,"code":self.reason}));
        runtime.spawn(async move {
            for pause in [0, 1] {
                tokio::time::sleep(Duration::from_secs(pause)).await;
                if in_time(app.authority("finish", &body)).await.is_ok() { return; }
            }
        });
    }
}

/// A request that has been admitted and may be sent.
struct Prepared {
    access: Access,
    binding: Value,
    pair: Pair,
    installations: (i64, i64),
    kind: Kind,
    operation: String,
}

impl Prepared {
    /// Everything that a call by grant rests on, read again. For `recheck`.
    async fn check(&self, call: &Value) -> Result<(String, Confirmation)> {
        let started = Instant::now();
        let (app, org) = (&self.access.app, &self.access.org);
        let question = json!({"callId":call});
        let checks = async {
            let (_, now, binding, ready) = tokio::try_join!(
                app.authority("check", &question),
                sides(app, org, &self.pair, Some(self.installations)),
                async { self.access.resolve().await.map_err(|status| if status == DENIED { failed("CALL_DENIED") } else { no_answer() }) },
                async { self.access.workload_ready(&self.binding, None).await.map_err(|status| if status == DENIED { failed("CALL_DENIED") } else { no_answer() }) },
            )?;
            if binding != self.binding || !serves(&now, self.kind, &self.access.method, &self.operation, &binding)? {
                return Err(failed("CALL_DENIED"));
            }
            Ok(ready)
        };
        in_time(checks).await.map(|ready| (String::new(), Confirmation::new(started).resting_on(ready)))
            .map_err(|failure| failure.status())
    }
}

/// The route and the operations of the side that is called.
fn offered(sides: &Sides, kind: Kind) -> Outcome<(&str, &Value)> {
    match kind {
        Kind::Return => Ok((sides.consumer["returnPath"].as_str().ok_or_else(|| failed("INTERFACE_UNAVAILABLE"))?,
            &sides.consumer["returnOperations"])),
        _ => Ok((text(&sides.provider, "path")?, &sides.provider["operations"])),
    }
}

/// Whether BINDING is the offered route itself, not one nested below it, and allows the operation for this kind of call.
fn serves(sides: &Sides, kind: Kind, method: &Method, operation: &str, binding: &Value) -> Outcome<bool> {
    let (path, _) = offered(sides, kind)?;
    let side = if kind == Kind::Return { &sides.consumer } else { &sides.provider };
    Ok(allowed(sides, kind, method, operation)? && binding["route"]["prefix"] == path && binding["destination"]["candidate"] == side["candidate"])
}

/// Whether a member's browser may call this operation of an offer.
pub(crate) fn browser_operation(offer: &Value, method: &str, operation: &str) -> bool {
    offer["operations"].as_array().into_iter().flatten().any(|known| known["kind"] == "browser" && known["method"] == method
        && known["path"].as_str().is_some_and(|template| fits(template, operation)))
}

fn allowed(sides: &Sides, kind: Kind, method: &Method, operation: &str) -> Outcome<bool> {
    let mark = match kind { Kind::Member => "member", Kind::Call => "call", Kind::Return => "return" };
    let (_, operations) = offered(sides, kind)?;
    Ok(operations.as_array().ok_or_else(no_answer)?.iter().any(|known| known["kind"] == mark && known["method"] == method.as_str()
        && known["path"].as_str().is_some_and(|template| fits(template, operation))))
}

/// The whole body within the time of the call. LIMIT is what was reserved for it.
async fn read(body: Body, limit: usize) -> Outcome<Vec<u8>> {
    let mut data = Vec::with_capacity(limit);
    let mut parts = body.into_data_stream();
    while let Some(part) = parts.next().await {
        let part = part.map_err(|_| failed("INVALID_REQUEST"))?;
        if data.len() + part.len() > limit { return Err(failed("REQUEST_TOO_LARGE")); }
        data.extend_from_slice(&part);
    }
    Ok(data)
}

fn one<'a>(headers: &'a HeaderMap, name: &str) -> Outcome<Option<&'a str>> {
    if !headers.contains_key(name) { return Ok(None); }
    unique_header(headers, name).map(Some).ok_or_else(|| failed("INVALID_REQUEST"))
}

pub(crate) async fn handle(State(app): State<Arc<App>>, request: Request) -> Response {
    if !request.uri().path().starts_with(PREFIX) { return StatusCode::NOT_FOUND.into_response(); }
    run(app, request).await.unwrap_or_else(Failure::into_response)
}

async fn run(app: Arc<App>, request: Request) -> Outcome<Response> {
    let started = Instant::now();
    let (parts, body) = request.into_parts();
    let headers = &parts.headers;
    let target = Target::parse(parts.uri.path()).ok_or_else(|| failed("INVALID_REQUEST"))?;
    let question = matches!(target, Target::Providers | Target::States);
    if !matches!(parts.method, Method::GET | Method::POST | Method::PUT | Method::PATCH | Method::DELETE)
        || question && (parts.method != Method::POST || parts.uri.query().is_some()) || headers.contains_key(header::UPGRADE)
    {
        return Err(failed("INVALID_REQUEST"));
    }
    let full_target = parts.uri.path_and_query().ok_or_else(|| failed("INVALID_REQUEST"))?.as_str();
    let stated = one(headers, "x-fp-content-digest")?.filter(|value| is_digest(value)).ok_or_else(|| failed("INVALID_REQUEST"))?;
    let delegation = one(headers, "x-fp-delegation")?;
    let parent = one(headers, "x-fp-parent-call")?;
    if delegation.is_some() != matches!(target, Target::Member { .. }) { return Err(failed("INVALID_REQUEST")); }
    // Authorization refuses these as well, but its answer would read here like a fault that passes.
    if parent.is_some_and(|id| Uuid::parse_str(id).is_err()) { return Err(failed("INVALID_REQUEST")); }
    if let Target::Grant(_, operation) | Target::Member { operation, .. } = &target
        && query(operation, parts.uri.query()).len() > OPERATION_LIMIT { return Err(failed("INVALID_REQUEST")); }
    let proof = one(headers, "authorization")?.and_then(|value| value.strip_prefix("Bearer "))
        .filter(|proof| proof.len() <= 4096).ok_or_else(|| failed("PROOF_INVALID"))?;
    let limit = if question { QUESTION_LIMIT } else { BODY_LIMIT };
    // Without a stated length the whole limit is reserved.
    let size = usize::try_from(body.size_hint().upper().unwrap_or(limit as u64)).unwrap_or(usize::MAX);
    if size > limit { return Err(failed("REQUEST_TOO_LARGE")); }

    let refusal = parts.extensions.get::<connection::Refusal>().cloned();
    let address = refusal.as_ref().and_then(connection::Refusal::address).unwrap_or(std::net::Ipv4Addr::UNSPECIFIED.into());
    let unverified = app.calls.unverified(address).ok_or_else(full)?;
    let mut admission = json!({"proof":proof,"method":parts.method.as_str(),"target":full_target,"contentDigest":stated});
    if let Some(delegation) = delegation { admission["delegationDigest"] = json!(content_digest(delegation.as_bytes())); }
    if let Some(parent) = parent { admission["parentCall"] = json!(parent); }
    if let Target::Grant(grant, _) = &target { admission["grantId"] = json!(grant.to_string()); }
    let admission = in_time(app.authority("admit", &admission)).await?;
    drop(unverified);
    let mut call = Admitted { app: app.clone(), id: admission["callId"].clone(), reason: Some("PLATFORM_UNAVAILABLE".into()) };
    let caller = (text(&admission, "organizationId")?.to_owned(), text(&admission, "callerPluginId")?.to_owned());

    let result = if question {
        answer(&app, &caller, &call, target, body, size, stated).await
    } else {
        let deadline = started + if delegation.is_some() { MEMBER_TIME } else { GRANT_TIME };
        carry(&app, &caller, &mut call, &admission, target, &parts, body, size, deadline, refusal).await
    };
    call.reason = result.as_ref().err().map(|failure| failure.code.clone());
    result
}

/// The questions about providers and grants.
async fn answer(app: &Arc<App>, caller: &Party, call: &Admitted, target: Target, body: Body, size: usize, stated: &str) -> Outcome<Response> {
    let _place = app.calls.question(caller).ok_or_else(full)?;
    let data = in_time(read(body, size)).await?;
    if content_digest(&data) != stated { return Err(failed("INVALID_REQUEST")); }
    let value = match target {
        Target::Providers => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Query { interface: String, major: u32 }
            let query = serde_json::from_slice::<Query>(&data).ok()
                .filter(|query| identifier(&query.interface) && (1..=9999).contains(&query.major)).ok_or_else(|| failed("INVALID_REQUEST"))?;
            let found = in_time(app.offers(&caller.0, &caller.1, &query.interface, query.major, None)).await?;
            if found["consumer"]["active"] != true { return Err(failed("CONSUMER_INACTIVE")); }
            if !found["consumer"]["use"].is_string() { return Err(failed("INTERFACE_UNAVAILABLE")); }
            let providers: Vec<_> = found["providers"].as_array().ok_or_else(no_answer)?.iter().filter(|offer| offer["selected"] == true)
                .map(|offer| json!({"pluginId":offer["pluginId"],"name":offer["name"],"version":offer["version"]})).collect();
            json!({"providers":providers})
        }
        _ => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields, rename_all = "camelCase")]
            struct Query { grant_ids: Vec<String> }
            let query = serde_json::from_slice::<Query>(&data).ok().filter(|query| query.grant_ids.len() <= 100)
                .ok_or_else(|| failed("INVALID_REQUEST"))?;
            let ids: std::collections::BTreeSet<_> = query.grant_ids.iter().filter_map(|id| Uuid::parse_str(id).ok()).collect();
            if ids.len() != query.grant_ids.len() { return Err(failed("INVALID_REQUEST")); }
            in_time(async {
                let question = json!({"callId":call.id,"grantIds":query.grant_ids});
                let (mut found, (active, _)) = tokio::try_join!(app.authority("grants", &question), app.activity(&caller.0, &caller.1))?;
                let grants = found["grants"].as_array_mut().map(std::mem::take).ok_or_else(no_answer)?;
                Ok(json!({"applicationActive":active,"grants":states(app, &caller.0, grants).await?}))
            }).await?
        }
    };
    Ok(([("x-fp-service-result", "platform"), ("cache-control", "no-store")], axum::Json(value)).into_response())
}

/// What decides whether an active grant works now.
fn sides_of(grant: &Value) -> Result<(Pair, (i64, i64))> {
    let number = |field: &str| grant[field].as_i64().ok_or(UNAVAILABLE);
    Ok((Pair::of(grant).map_err(|_| UNAVAILABLE)?, (number("consumerInstallation")?, number("providerInstallation")?)))
}

type Reason = Option<Cow<'static, str>>;

/// Why each grant does not work now, from its stored state and from what the Registry says about its two sides.
pub(crate) async fn usable(app: &App, org: &str, grants: &[Value]) -> Result<Vec<Reason>> {
    let wanted = grants.iter().filter(|grant| grant["state"] == "active").map(sides_of)
        .collect::<Result<std::collections::BTreeSet<_>>>()?;
    let answers: BTreeMap<(Pair, (i64, i64)), Reason> = stream::iter(wanted).map(|key| async move {
        match sides(app, org, &key.0, Some(key.1)).await {
            Ok(_) => Ok((key, None)),
            Err(failure) if failure.code == "PLATFORM_UNAVAILABLE" => Err(UNAVAILABLE),
            Err(failure) => Ok((key, Some(failure.code))),
        }
    }).buffer_unordered(LOOKUPS).try_collect().await?;
    grants.iter().map(|grant| Ok(match grant["state"].as_str().ok_or(UNAVAILABLE)? {
        "active" => answers.get(&sides_of(grant)?).cloned().ok_or(UNAVAILABLE)?,
        "requested" => Some("NOT_CONFIRMED".into()),
        "setAside" => Some("SET_ASIDE".into()),
        "withdrawn" => Some("GRANT_WITHDRAWN".into()),
        "unknown" => Some("GRANT_UNKNOWN".into()),
        _ => return Err(UNAVAILABLE),
    })).collect()
}

/// The state that the contract names for a stored state and a reason.
pub(crate) fn state(stored: &Value, reason: Option<&str>) -> &'static str {
    match (stored.as_str(), reason) {
        (Some("requested"), _) => "requested",
        (Some("withdrawn"), _) => "withdrawn",
        (Some("active"), None) => "valid",
        (Some("active" | "setAside"), _) => "paused",
        _ => "unknown",
    }
}

async fn states(app: &App, org: &str, grants: Vec<Value>) -> Outcome<Vec<Value>> {
    let reasons = usable(app, org, &grants).await.map_err(|_| no_answer())?;
    Ok(grants.iter().zip(reasons).map(|(grant, reason)| {
        let state = state(&grant["state"], reason.as_deref());
        let mut answer = json!({"grantId":grant["grantId"],"state":state});
        if let Some(reason) = reason { answer["reason"] = json!(reason); }
        if state != "unknown" {
            for field in ["revision", "consumer", "provider", "interface", "major", "destinationId", "directions"] {
                answer[field] = grant[field].clone();
            }
        }
        answer
    }).collect())
}

/// One call: a place, the body, the provider, the token, and then the request itself.
#[allow(clippy::too_many_arguments)]
async fn carry(app: &Arc<App>, caller: &Party, call: &mut Admitted, admission: &Value, target: Target, parts: &axum::http::request::Parts,
    body: Body, size: usize, deadline: Instant, refusal: Option<connection::Refusal>) -> Outcome<Response> {
    let (pair, kind, operation) = match target {
        Target::Member { provider, interface, major, operation } =>
            (Pair { consumer: caller.1.clone(), provider, interface, major }, Kind::Member, operation),
        Target::Grant(_, operation) => {
            let kind = match text(admission, "direction")? { "call" => Kind::Call, "return" => Kind::Return, _ => return Err(no_answer()) };
            (Pair::of(&admission["grant"])?, kind, operation)
        }
        Target::Providers | Target::States => return Err(failed("INVALID_REQUEST")),
    };
    let callee = if kind == Kind::Return { pair.consumer.clone() } else { pair.provider.clone() };
    let (place, sent, held) = app.calls.call(caller, &callee, kind != Kind::Member, size).ok_or_else(full)?;
    let data = timeout_at(deadline, read(body, size)).await.map_err(|_| no_answer())??;
    if Some(content_digest(&data).as_str()) != unique_header(&parts.headers, "x-fp-content-digest") { return Err(failed("INVALID_REQUEST")); }

    let query = parts.uri.query();
    let (prepared, delegated, token, mut confirmed) = in_time(prepare(app, caller, call, admission, pair, kind, callee, operation, parts)).await?;
    let (workload, _) = prepared.access.peer(&prepared.binding).map_err(|_| failed("PROVIDER_UNAVAILABLE"))?;
    let url = workload.peer.url(&prepared.access.path, query);
    // Another spelling of the query would not be what the caller signed and the provider verifies.
    if url.query() != query || url.path() != prepared.access.path { return Err(failed("INVALID_REQUEST")); }
    let mut upstream = workload.peer.client.request(parts.method.clone(), url).header("x-fp-service-call", token)
        .body(Bytes::from_owner(Occupied { data, _held: sent }));
    if let Some(delegated) = delegated { upstream = upstream.bearer_auth(delegated); }
    for name in ["accept", "content-type", "idempotency-key"] {
        if let Some(value) = one(&parts.headers, name)? { upstream = upstream.header(name, value); }
    }

    call.reason = Some("OUTCOME_UNKNOWN".into());
    let (status, headers, data) = {
        let mut exchange = Box::pin(exchange(upstream));
        let late = tokio::time::sleep_until(deadline);
        tokio::pin!(late);
        loop {
            tokio::select! {
                biased;
                _ = &mut late => return Err(lost(true)),
                // A member's call ends within five seconds of its check in any case.
                _ = tokio::time::sleep_until(confirmed.due), if kind != Kind::Member => {
                    confirmed = timeout_at(deadline, recheck(confirmed, || prepared.check(&call.id))).await
                        .map_err(|_| lost(true))?.map_err(|_| lost(false))?;
                }
                result = &mut exchange => break result?,
            }
        }
    };
    if kind != Kind::Member {
        confirmed = timeout_at(deadline, recheck(confirmed, || prepared.check(&call.id))).await
            .map_err(|_| lost(true))?.map_err(|_| lost(false))?;
    }
    // A caller that takes the answer slowly loses it when the check behind it is no longer current.
    let until = if kind == Kind::Member { deadline } else { deadline.min(confirmed.since + CONFIRMATION_LIMIT) };
    let (taken, waiting) = mpsc::channel::<()>(1);
    let answer = Bytes::from_owner(Occupied { data, _held: (held, place, taken) });
    tokio::spawn(async move {
        let mut waiting = waiting;
        if timeout_at(until, waiting.recv()).await.is_err() && let Some(refusal) = refusal { refusal.reset(); }
    });
    let mut response = Response::builder().status(status).header("x-fp-service-result", "provider").header(header::CACHE_CONTROL, "no-store");
    for name in [header::CONTENT_TYPE, header::CONTENT_RANGE, header::RETRY_AFTER] {
        if let Some(value) = headers.get(&name) { response = response.header(name, value); }
    }
    response.body(Body::from(answer)).map_err(|_| lost(false))
}

/// Everything between the body and the request: the two sides, the operation, the route, the member's right, and the
/// token, whose five seconds begin last.
#[allow(clippy::too_many_arguments)]
async fn prepare(app: &Arc<App>, caller: &Party, call: &Admitted, admission: &Value, pair: Pair, kind: Kind, callee: String,
    operation: String, parts: &axum::http::request::Parts) -> Outcome<(Prepared, Option<String>, String, Confirmation)> {
    let started = Instant::now();
    let grant = &admission["grant"];
    let expected = if kind == Kind::Member { None } else {
        Some((grant["consumerInstallation"].as_i64().ok_or_else(no_answer)?, grant["providerInstallation"].as_i64().ok_or_else(no_answer)?))
    };
    let sides = sides(app, &caller.0, &pair, expected).await?;
    if !allowed(&sides, kind, &parts.method, &operation)? { return Err(failed("OPERATION_UNKNOWN")); }
    let path = format!("{}{operation}", offered(&sides, kind)?.0);
    if !canonical_path(&path) { return Err(failed("INVALID_REQUEST")); }
    let access = Access { app: app.clone(), org: caller.0.clone(), method: parts.method.clone(), path, handle: String::new(), capability: None };
    let binding = access.resolve().await.map_err(|status| if status == DENIED { failed("PROVIDER_UNAVAILABLE") } else { no_answer() })?;
    // A route nested below the offered one has its own permission and is not offered.
    if binding["route"]["pluginId"] != callee.as_str() || !serves(&sides, kind, &parts.method, &operation, &binding)? {
        return Err(failed("OPERATION_UNKNOWN"));
    }
    let mut request = json!({"callId":call.id,"provider":callee,"interface":pair.interface,"major":pair.major,
        "operation":query(&operation, parts.uri.query()),"consumerInstallation":sides.installations.0,"providerInstallation":sides.installations.1});
    let mut delegated = None;
    if kind == Kind::Member {
        let given = one(&parts.headers, "x-fp-delegation")?.ok_or_else(|| failed("INVALID_REQUEST"))?;
        let route = &binding["route"];
        let body = json!({"delegation":given,"action":text(route, "permission")?,"resourceOwner":callee,
            "resourceId":text(route, "routeId")?,"capabilityVersion":"1.0.0"}).to_string().into_bytes();
        let proof = app.identity_key.proof("fp.identity", "identity:delegate-on-behalf",
            json!({"jti":Uuid::new_v4().to_string(),"account_command_digest":content_digest(&body)}));
        let answer = ask(&app.identity, "/internal/v1/identity/delegations/on-behalf", proof, body, &[403]).await.map_err(|failure|
            if failure.code == "DELEGATION_REFUSED" { failed("CALL_DENIED") } else { failure })?;
        // The member's request must have reached this very caller.
        if answer["organizationId"] != caller.0.as_str() || answer["onBehalfOf"] != caller.1.as_str() { return Err(failed("CALL_DENIED")); }
        let proof = text(&answer, "proof")?.to_owned();
        access.permitted(&binding, &proof).await.map_err(|status| if status == DENIED { failed("CALL_DENIED") } else { no_answer() })?;
        request["memberId"] = answer["actorId"].clone();
        request["depth"] = answer["depth"].clone();
        delegated = Some(proof);
    }
    let ready = access.workload_ready(&binding, None).await.map_err(|_| failed("PROVIDER_UNAVAILABLE"))?;
    let issued = app.authority("issue", &request).await?;
    let token = text(&issued, "token")?.to_owned();
    let installations = sides.installations;
    Ok((Prepared { access, binding, pair, installations, kind, operation }, delegated, token, Confirmation::new(started).resting_on(ready)))
}

fn query(operation: &str, query: Option<&str>) -> String {
    query.map_or_else(|| operation.to_owned(), |query| format!("{operation}?{query}"))
}

/// The request, and the whole answer.
async fn exchange(request: reqwest::RequestBuilder) -> Outcome<(StatusCode, HeaderMap, Vec<u8>)> {
    let mut response = request.send().await.map_err(|error| if error.is_connect() { failed("PROVIDER_UNAVAILABLE") } else { lost(false) })?;
    let size = response.content_length().unwrap_or(0);
    if size > ANSWER_LIMIT as u64 { return Err(lost(false)); }
    let mut data = Vec::with_capacity(if response.content_length().is_some() { size as usize } else { ANSWER_LIMIT });
    while let Some(part) = response.chunk().await.map_err(|_| lost(false))? {
        if data.len() + part.len() > ANSWER_LIMIT { return Err(lost(false)); }
        data.extend_from_slice(&part);
    }
    Ok((response.status(), std::mem::take(response.headers_mut()), data))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Json, body::to_bytes};
    use std::sync::atomic::{AtomicBool, Ordering};

    const GRANT: &str = "6f1c2b9e-0c55-4e0e-9a5e-2f0b8d6c4a11";
    const MAIL: &str = "org.example.mail";
    const TRACKER: &str = "org.example.tracker";
    const ROUTE: &str = "/api/v1/plugins/org.example.tracker/mail";

    /// The services and the provider, in one server.
    struct World {
        admission: Mutex<Value>,
        sides: Mutex<Value>,
        /// For the plugin's own state, when it has no offer.
        serving: AtomicBool,
        grants: Mutex<Value>,
        behalf: Mutex<Value>,
        withdrawn: AtomicBool,
        silent: AtomicBool,
        denied: AtomicBool,
        asked: Mutex<Vec<(String, Value)>>,
        received: Mutex<Vec<(String, HeaderMap, Bytes)>>,
    }

    fn hash() -> String { "a".repeat(64) }

    fn grant() -> Value {
        json!({"grantId":GRANT,"revision":2,"consumer":MAIL,"provider":TRACKER,"interface":"fp.mail.receiver","major":1,
            "destinationId":"queue-1","directions":["call","return"],"state":"active","consumerInstallation":1,"providerInstallation":3})
    }

    impl World {
        fn new() -> Arc<Self> {
            let candidate = format!("sha256:{}", hash());
            let operation = |method: &str, path: &str, kind: &str| json!({"method":method,"path":path,"kind":kind});
            Arc::new(Self {
                admission: Mutex::new(json!({"callId":"0b9f5a52-7a0e-4a53-8d0c-3e1f4f6a9c21","organizationId":"one","callerPluginId":MAIL,
                    "depth":1,"direction":"call","grant":grant()})),
                sides: Mutex::new(json!({"consumer":{"active":true,"installation":1,"use":"many","candidate":candidate,
                        "returnPath":"/api/v1/plugins/org.example.mail/routing","returnOperations":[operation("GET", "/deliveries/{id}/state", "return")]},
                    "providers":[{"pluginId":TRACKER,"name":"Tracker","installation":3,"candidate":candidate,"version":"1.0.0","path":ROUTE,
                        "selected":true,"operations":[operation("POST", "/deliveries", "call"), operation("GET", "/deliveries/{id}", "call"),
                            operation("GET", "/nested/one", "call"), operation("GET", "/items/{id}", "member"), operation("GET", "/destinations", "browser")]}]})),
                serving: AtomicBool::new(true),
                grants: Mutex::new(json!([])),
                behalf: Mutex::new(json!({"proof":"e30.e30.c2ln","organizationId":"one","onBehalfOf":MAIL,"actorId":Uuid::from_u128(7).to_string(),"depth":1})),
                withdrawn: AtomicBool::default(), silent: AtomicBool::default(), denied: AtomicBool::default(),
                asked: Mutex::default(), received: Mutex::default(),
            })
        }

        async fn serve(self: Arc<Self>, request: Request) -> Response {
            let (parts, body) = request.into_parts();
            let body = to_bytes(body, usize::MAX).await.unwrap();
            let path = parts.uri.path().to_owned();
            if path.starts_with("/api/v1/plugins/") {
                self.received.lock().unwrap().push((parts.uri.to_string(), parts.headers.clone(), body.clone()));
                return match path.rsplit('/').next().unwrap() {
                    "never" => std::future::pending().await,
                    "large" => vec![b'x'; ANSWER_LIMIT + 1].into_response(),
                    "full" => vec![b'x'; ANSWER_LIMIT].into_response(),
                    "conflict" => (StatusCode::CONFLICT, [("content-type", "application/problem+json"), ("retry-after", "7"),
                        ("x-fp-service-result", "platform"), ("set-cookie", "a=b")], "no").into_response(),
                    _ => body.into_response(),
                };
            }
            let input: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
            self.asked.lock().unwrap().push((path.clone(), input.clone()));
            let refused = |code: &str| (StatusCode::CONFLICT, Json(json!({"code":code}))).into_response();
            match path.strip_prefix("/internal/v1/authorization/service-calls/").unwrap_or(&path) {
                "admit" => match self.admission.lock().unwrap().clone() {
                    Value::String(code) => refused(&code),
                    answer => Json(answer).into_response(),
                },
                "issue" => Json(json!({"callId":input["callId"],"token":"t".repeat(43)})).into_response(),
                "check" if self.silent.load(Ordering::Acquire) => std::future::pending().await,
                "check" if self.withdrawn.load(Ordering::Acquire) => refused("GRANT_WITHDRAWN"),
                "check" | "finish" => Json(json!({"callId":input["callId"]})).into_response(),
                "grants" => Json(json!({"grants":*self.grants.lock().unwrap()})).into_response(),
                "/internal/v1/registry/services/resolve" => {
                    if input["interface"] == input["consumer"] {
                        let active = input["consumer"] != TRACKER || self.serving.load(Ordering::Acquire);
                        return Json(json!({"consumer":{"active":active,"installation":if input["consumer"] == TRACKER { 3 } else { 1 }},"providers":[]})).into_response();
                    }
                    Json(self.sides.lock().unwrap().clone()).into_response()
                }
                "/internal/v1/registry/routes/resolve" => {
                    let asked = input["path"].as_str().unwrap();
                    let (plugin, prefix) = if asked.starts_with(ROUTE) {
                        (TRACKER, if asked.contains("/nested") { format!("{ROUTE}/nested") } else { ROUTE.to_owned() })
                    } else { (MAIL, "/api/v1/plugins/org.example.mail/routing".to_owned()) };
                    Json(json!({"route":{"pluginId":plugin,"routeId":"mail","permission":format!("{plugin}.use"),"prefix":prefix},
                        "destination":{"workloadIdentity":format!("fp.workload.{}", hash()),"candidate":format!("sha256:{}", hash()),
                            "image":format!("tracker@sha256:{}", hash())}})).into_response()
                }
                "/internal/v1/identity/delegations/on-behalf" => match self.behalf.lock().unwrap().clone() {
                    Value::String(code) => (DENIED, Json(json!({"code":code}))).into_response(),
                    answer => Json(answer).into_response(),
                },
                "/api/v1/authorization/check" =>
                    Json(json!({"decision":if self.denied.load(Ordering::Acquire) { "deny" } else { "allow" }})).into_response(),
                "/.well-known/fp/readiness" => Json(json!({"proof":"ready"})).into_response(),
                "/internal/v1/identity/workloads/readiness-proof" => Json(input).into_response(),
                _ => StatusCode::NOT_FOUND.into_response(),
            }
        }

        fn count(&self, question: &str) -> usize {
            self.asked.lock().unwrap().iter().filter(|(path, _)| path.ends_with(question)).count()
        }

        fn last(&self, question: &str) -> Value {
            self.asked.lock().unwrap().iter().rev().find(|(path, _)| path.ends_with(question)).map(|(_, input)| input.clone()).unwrap_or_default()
        }

        /// The end of a call is reported after its answer.
        async fn finished(&self) -> Value {
            for _ in 0..200 {
                if self.count("/finish") > 0 { return self.last("/finish")["code"].clone(); }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            panic!("the end of the call was not reported");
        }
    }

    async fn start(world: &Arc<World>) -> Arc<App> {
        let serving = world.clone();
        let router = Router::new().fallback(move |request: Request| serving.clone().serve(request)).layer(axum::extract::DefaultBodyLimit::disable());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin: Url = format!("http://{}/", listener.local_addr().unwrap()).parse().unwrap();
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let peer = || Peer { origin: origin.clone(), client: Client::builder().no_proxy().build().unwrap() };
        let workload = Workload { peer: peer(), candidate: format!("sha256:{}", hash()), image: format!("tracker@sha256:{}", hash()) };
        Arc::new(App { registry: peer(), identity: peer(), authorization: peer(),
            workloads: BTreeMap::from([(format!("fp.workload.{}", hash()), Arc::new(workload))]),
            ..upload::tests::with_provider(Router::new()).await })
    }

    fn request(method: &str, path: &str, body: impl Into<Bytes>) -> axum::http::request::Builder {
        Request::builder().method(method).uri(format!("{PREFIX}{path}")).header("authorization", "Bearer proof")
            .header("x-fp-content-digest", content_digest(&body.into()))
    }

    fn by_grant(method: &str, operation: &str, body: &'static [u8]) -> Request {
        request(method, &format!("grants/{GRANT}{operation}"), body).body(Body::from(body)).unwrap()
    }

    fn for_member(operation: &str) -> Request {
        request("GET", &format!("member/{TRACKER}/fp.mail.receiver/v1{operation}"), "").header("x-fp-delegation", "a.b.c").body(Body::empty()).unwrap()
    }

    /// Status, whose answer it is, and the body as JSON or null.
    async fn send(app: &Arc<App>, request: Request) -> (u16, String, Value) {
        let response = handle(State(app.clone()), request).await;
        let status = response.status().as_u16();
        let result = response.headers().get("x-fp-service-result").map(|value| value.to_str().unwrap().to_owned()).unwrap_or_default();
        (status, result, serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap_or_default())
    }

    async fn refused(app: &Arc<App>, request: Request) -> (u16, String, String) {
        let (status, result, body) = send(app, request).await;
        assert_eq!(result, "platform", "{body}");
        (status, body["class"].as_str().unwrap().into(), body["code"].as_str().unwrap().into())
    }

    fn is(status: u16, class: &str, code: &str) -> (u16, String, String) { (status, class.into(), code.into()) }

    fn empty(app: &App) -> bool {
        let used = app.calls.used();
        used.calls == 0 && used.by_grant == 0 && used.bytes == 0 && used.grant_bytes == 0 && used.organizations.is_empty() && used.callers.is_empty()
            && used.caller_bytes.is_empty() && used.providers.is_empty() && used.questions.is_empty() && used.unverified.is_empty()
    }

    #[test]
    fn paths_name_a_question_a_grant_or_a_member_call_and_nothing_else() {
        assert!(matches!(Target::parse("/internal/v1/services/providers"), Some(Target::Providers)));
        assert!(matches!(Target::parse("/internal/v1/services/grants/state"), Some(Target::States)));
        assert!(matches!(Target::parse(&format!("{PREFIX}grants/{GRANT}/a/b")), Some(Target::Grant(_, operation)) if operation == "/a/b"));
        assert!(matches!(Target::parse(&format!("{PREFIX}member/{TRACKER}/fp.x/v2/a")), Some(Target::Member { major: 2, operation, .. }) if operation == "/a"));
        for path in ["", "grants", "other", &format!("grants/{GRANT}"), &format!("grants/{GRANT}/"), &format!("grants/{}/a", GRANT.to_uppercase()),
            &format!("grants/{GRANT}/a/../b"), &format!("grants/{GRANT}/a//b"), &format!("grants/{GRANT}/%61"), "grants/state/a", "member/a/b/v1",
            "member/a/b/1/x", "member/a/b/v01/x", "member/a/b/v0/x", "member/a/b/v10000/x", "member/a b/c/v1/x"] {
            assert!(Target::parse(&format!("{PREFIX}{path}")).is_none(), "{path}");
        }
    }

    #[test]
    fn a_parameter_is_one_whole_segment() {
        assert!(fits("/a/{id}", "/a/b") && fits("/a", "/a") && fits("/{x}/b", "/a/b"));
        assert!(!fits("/a/{id}", "/a/b/c") && !fits("/a/{id}", "/a") && !fits("/a", "/b") && !fits("/a/{id}", "/a/") && !fits("/a", "/a/b"));
    }

    #[test]
    fn places_and_memory_have_the_limits_of_the_contract_and_come_back() {
        let budget = Arc::new(Budget::default());
        let party = |organization: usize, plugin: usize| (organization.to_string(), format!("plugin-{plugin}"));
        // How many calls fit, when each application has at most six and each provider at most eight.
        let most = |organizations: usize, by_grant: bool, body: usize| {
            let held: Vec<_> = (0..64).filter_map(|number|
                budget.call(&party(number % organizations, number / 4), &format!("p{number}"), by_grant, body)).collect();
            held.len()
        };
        assert_eq!((most(1, true, 0), most(1, false, 0), most(4, true, 0), most(4, false, 0)), (8, 12, 12, 16));
        assert_eq!((most(4, true, BODY_LIMIT), most(4, false, BODY_LIMIT)), (6, 8), "with the largest bodies");
        let one = |caller, provider: &str, body| budget.call(&party(0, caller), provider, false, body);
        let held: Vec<_> = (0..6).map(|_| one(0, "p", 0)).collect::<Option<_>>().expect("six of one application");
        assert!(one(0, "q", 0).is_none());
        let others: Vec<_> = (0..2).map(|_| one(1, "p", 0)).collect::<Option<_>>().expect("eight to one provider");
        assert!(one(2, "p", 0).is_none() && one(2, "q", 0).is_some());
        drop((held, others));
        let held: Vec<_> = (0..3).map(|_| one(0, "p", BODY_LIMIT)).collect::<Option<_>>().expect("24 MiB");
        assert!(one(0, "p", 0).is_none() && one(1, "p", 0).is_some());
        drop(held);
        // Members have room when calls by grant have taken all they can.
        let granted: Vec<_> = (0..64).filter_map(|number| budget.call(&party(number % 4, number / 4), &format!("p{number}"), true, 0)).collect();
        assert!(granted.len() == 12 && budget.call(&party(5, 0), "p", false, 0).is_some());
        // The body's memory comes back before the call ends.
        let (_call, body, _answer) = budget.call(&party(6, 0), "p", false, BODY_LIMIT).unwrap();
        let before = budget.used().bytes;
        drop(body);
        assert_eq!(before - budget.used().bytes, BODY_LIMIT);
        let questions: Vec<_> = (0..64).filter_map(|number| budget.question(&party(0, number / 16))).collect();
        assert_eq!(questions.len(), 16);
        assert_eq!(questions.iter().filter(|question| question.caller == party(0, 0)).count(), 8);
        let address = |last: u8| IpAddr::from([10, 0, 0, last]);
        assert_eq!((0..99).filter_map(|_| budget.unverified(address(1))).collect::<Vec<_>>().len(), 16);
        assert_eq!((0..99).filter_map(|number| budget.unverified(address(number))).collect::<Vec<_>>().len(), 64);
    }

    #[test]
    fn a_code_has_one_class_and_status() {
        for (code, class, status) in [("PLATFORM_UNAVAILABLE", "retry", 503), ("CALL_LIMIT", "retry", 503), ("PROOF_INVALID", "retry", 401),
            ("PROVIDER_UNAVAILABLE", "unavailable", 503), ("SET_ASIDE", "unavailable", 503), ("PROVIDER_NOT_SELECTED", "unavailable", 503),
            ("INVALID_REQUEST", "refused", 400), ("CALL_DENIED", "refused", 403), ("OPERATION_UNKNOWN", "refused", 403), ("NOT_CONFIRMED", "refused", 403),
            ("GRANT_WITHDRAWN", "refused", 403), ("GRANT_UNKNOWN", "refused", 403), ("LOOP_LIMIT", "refused", 403), ("REQUEST_TOO_LARGE", "refused", 413),
            ("OUTCOME_UNKNOWN", "unknown", 502), ("PROOF_REPLAYED", "unknown", 401)] {
            assert_eq!(Failure::decided(code).kind(), (class, StatusCode::from_u16(status).unwrap()), "{code}");
        }
        assert_eq!(lost(true).kind().1, 504);
    }

    #[tokio::test]
    async fn a_call_by_grant_reaches_the_offered_route_with_a_token_and_without_a_member() {
        let world = World::new();
        let app = start(&world).await;
        let mut request = by_grant("POST", "/deliveries?part=1", b"{\"id\":1}");
        for (name, value) in [("content-type", "application/json"), ("idempotency-key", "k"), ("accept", "text/plain"), ("cookie", "s=1"),
            ("x-fp-service-call", "forged"), ("x-fp-service-result", "forged"), ("x-fp-organization", "two"), ("x-forwarded-for", "1.2.3.4")] {
            request.headers_mut().insert(name, value.parse().unwrap());
        }
        assert_eq!(send(&app, request).await, (200, "provider".into(), json!({"id":1})));
        let (uri, headers, body) = world.received.lock().unwrap().pop().unwrap();
        assert_eq!((uri.as_str(), body.as_ref()), (format!("{ROUTE}/deliveries?part=1").as_str(), b"{\"id\":1}".as_slice()));
        assert_eq!(unique_header(&headers, "x-fp-service-call"), Some("t".repeat(43).as_str()));
        assert_eq!((unique_header(&headers, "content-type"), unique_header(&headers, "idempotency-key"), unique_header(&headers, "accept")),
            (Some("application/json"), Some("k"), Some("text/plain")));
        for name in ["authorization", "cookie", "x-fp-service-result", "x-fp-organization", "x-forwarded-for", "x-fp-content-digest", "x-fp-parent-call"] {
            assert!(!headers.contains_key(name), "{name}");
        }
        let admission = world.last("/admit");
        assert_eq!((&admission["target"], &admission["grantId"], &admission["proof"], &admission["delegationDigest"]),
            (&json!(format!("{PREFIX}grants/{GRANT}/deliveries?part=1")), &json!(GRANT), &json!("proof"), &Value::Null));
        let issue = world.last("/issue");
        assert_eq!((&issue["provider"], &issue["operation"], &issue["consumerInstallation"], &issue["providerInstallation"], &issue["memberId"]),
            (&json!(TRACKER), &json!("/deliveries?part=1"), &json!(1), &json!(3), &Value::Null));
        assert_eq!(world.finished().await, Value::Null);
        assert!(empty(&app));
    }

    #[tokio::test]
    async fn the_provider_calls_back_only_the_return_operations() {
        let world = World::new();
        let app = start(&world).await;
        {
            let mut admission = world.admission.lock().unwrap();
            admission["callerPluginId"] = json!(TRACKER);
            admission["direction"] = json!("return");
        }
        assert_eq!(send(&app, by_grant("GET", "/deliveries/7/state", b"")).await.0, 200);
        assert_eq!(world.received.lock().unwrap()[0].0, "/api/v1/plugins/org.example.mail/routing/deliveries/7/state");
        assert_eq!(world.last("/issue")["provider"], MAIL);
        assert_eq!(refused(&app, by_grant("GET", "/deliveries/7", b"")).await, is(403, "refused", "OPERATION_UNKNOWN"));
        world.sides.lock().unwrap()["consumer"].as_object_mut().unwrap().remove("returnPath");
        assert_eq!(refused(&app, by_grant("GET", "/deliveries/7/state", b"")).await, is(503, "unavailable", "INTERFACE_UNAVAILABLE"));
    }

    #[tokio::test]
    async fn a_call_for_a_member_carries_the_delegation_that_identity_made() {
        let world = World::new();
        let app = start(&world).await;
        assert_eq!(send(&app, for_member("/items/4")).await.0, 200);
        let headers = world.received.lock().unwrap().pop().unwrap().1;
        assert_eq!(unique_header(&headers, "authorization"), Some("Bearer e30.e30.c2ln"));
        assert!(!headers.contains_key("x-fp-delegation"));
        let asked = world.last("/on-behalf");
        assert_eq!((&asked["delegation"], &asked["resourceOwner"], &asked["action"]), (&json!("a.b.c"), &json!(TRACKER), &json!("org.example.tracker.use")));
        assert_eq!((&world.last("/issue")["memberId"], &world.last("/issue")["depth"]), (&json!(Uuid::from_u128(7).to_string()), &json!(1)));
        for operation in ["/deliveries/4", "/destinations", "/items/4/x"] {
            assert_eq!(refused(&app, for_member(operation)).await, is(403, "refused", "OPERATION_UNKNOWN"), "{operation}");
        }
        let issued = world.count("/issue");
        world.denied.store(true, Ordering::Release);
        assert_eq!(refused(&app, for_member("/items/4")).await, is(403, "refused", "CALL_DENIED"), "the member may not use the provider");
        world.denied.store(false, Ordering::Release);
        for (field, value) in [("organizationId", "two"), ("onBehalfOf", "org.example.other")] {
            let mut answer = world.behalf.lock().unwrap().clone();
            let right = std::mem::replace(&mut *world.behalf.lock().unwrap(), { answer[field] = json!(value); answer });
            assert_eq!(refused(&app, for_member("/items/4")).await, is(403, "refused", "CALL_DENIED"), "{field}");
            *world.behalf.lock().unwrap() = right;
        }
        for (code, told) in [("DELEGATION_REFUSED", "CALL_DENIED"), ("LOOP_LIMIT", "LOOP_LIMIT")] {
            *world.behalf.lock().unwrap() = json!(code);
            assert_eq!(refused(&app, for_member("/items/4")).await, is(403, "refused", told));
        }
        assert_eq!((world.count("/issue"), world.received.lock().unwrap().len()), (issued, 0));
        // A member and a grant do not go together.
        let mut both = by_grant("POST", "/deliveries", b"");
        both.headers_mut().insert("x-fp-delegation", "a.b.c".parse().unwrap());
        assert_eq!(refused(&app, both).await, is(400, "refused", "INVALID_REQUEST"));
        // What Authorization would refuse must not look like a fault that passes.
        let mut parent = by_grant("POST", "/deliveries", b"");
        parent.headers_mut().insert("x-fp-parent-call", "other".parse().unwrap());
        assert_eq!(refused(&app, parent).await, is(400, "refused", "INVALID_REQUEST"));
        let long = |length: usize| format!("/deliveries?{}", "a".repeat(length - 12));
        assert_eq!(refused(&app, by_grant("POST", &long(2049), b"")).await, is(400, "refused", "INVALID_REQUEST"));
        assert_eq!(handle(State(app.clone()), by_grant("POST", &long(2048), b"")).await.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn nothing_but_an_operation_for_this_kind_of_call_reaches_the_provider() {
        let world = World::new();
        let app = start(&world).await;
        for (method, operation) in [("GET", "/deliveries"), ("POST", "/deliveries/1"), ("GET", "/destinations"), ("GET", "/items/1"),
            ("GET", "/deliveries/1/2"), ("GET", "/nested/one"), ("GET", "/nested/two")] {
            assert_eq!(refused(&app, by_grant(method, operation, b"")).await, is(403, "refused", "OPERATION_UNKNOWN"), "{method} {operation}");
        }
        assert!(world.received.lock().unwrap().is_empty() && world.count("/issue") == 0);
        assert_eq!(world.finished().await, "OPERATION_UNKNOWN");
        let private = Request::builder().uri("/api/v1/plugins/org.example.tracker/mail").body(Body::empty()).unwrap();
        assert_eq!(handle(State(app.clone()), private).await.status(), 404);
    }

    #[tokio::test]
    async fn the_public_listener_has_no_calls_between_applications() {
        use tower::ServiceExt;
        let app = start(&World::new()).await;
        for path in ["providers", "grants/state", &format!("grants/{GRANT}/deliveries")] {
            let response = router(app.clone()).oneshot(request("POST", path, "").body(Body::empty()).unwrap()).await.unwrap();
            assert_eq!(response.status(), 404, "{path}");
        }
    }

    #[tokio::test]
    async fn the_body_is_read_only_for_an_admitted_caller_and_must_be_the_signed_one() {
        let world = World::new();
        let app = start(&world).await;
        let read = Arc::new(AtomicBool::default());
        let body = |read: &Arc<AtomicBool>| {
            let read = read.clone();
            Body::from_stream(stream::once(async move { read.store(true, Ordering::Release); Ok::<_, io::Error>(Bytes::from_static(b"x")) }))
        };
        let admission = std::mem::replace(&mut *world.admission.lock().unwrap(), json!("PROOF_INVALID"));
        let path = format!("grants/{GRANT}/deliveries");
        assert_eq!(refused(&app, request("POST", &path, "x").body(body(&read)).unwrap()).await, is(401, "retry", "PROOF_INVALID"));
        for (code, answer) in [("PROOF_REPLAYED", is(401, "unknown", "PROOF_REPLAYED")), ("GRANT_WITHDRAWN", is(403, "refused", "GRANT_WITHDRAWN")),
            ("CALL_LIMIT", is(503, "retry", "CALL_LIMIT"))] {
            *world.admission.lock().unwrap() = json!(code);
            assert_eq!(refused(&app, request("POST", &path, "x").body(body(&read)).unwrap()).await, answer);
        }
        assert!(!read.load(Ordering::Acquire));
        *world.admission.lock().unwrap() = admission;
        assert_eq!(refused(&app, request("POST", &path, "y").body(body(&read)).unwrap()).await, is(400, "refused", "INVALID_REQUEST"));
        assert!(read.load(Ordering::Acquire) && world.count("services/resolve") == 0 && world.received.lock().unwrap().is_empty());
        let large = vec![0; BODY_LIMIT + 1];
        assert_eq!(refused(&app, request("POST", &path, large.clone()).body(Body::from(large.clone())).unwrap()).await, is(413, "refused", "REQUEST_TOO_LARGE"));
        let parts = Body::from_stream(stream::iter(large.chunks(65536).map(|part| Ok::<_, io::Error>(Bytes::copy_from_slice(part))).collect::<Vec<_>>()));
        assert_eq!(refused(&app, request("POST", &path, large).body(parts).unwrap()).await, is(413, "refused", "REQUEST_TOO_LARGE"));
        let mut bare = by_grant("POST", "/deliveries", b"");
        bare.headers_mut().remove("authorization");
        assert_eq!(refused(&app, bare).await, is(401, "retry", "PROOF_INVALID"));
        assert!(empty(&app));
    }

    #[tokio::test]
    async fn a_side_that_is_not_ready_is_unavailable_and_says_why() {
        let world = World::new();
        let app = start(&world).await;
        let right = world.sides.lock().unwrap().clone();
        let case = async |change: &dyn Fn(&mut Value), code: &str| {
            let mut sides = right.clone();
            change(&mut sides);
            *world.sides.lock().unwrap() = sides;
            assert_eq!(refused(&app, by_grant("POST", "/deliveries", b"")).await, is(503, "unavailable", code));
        };
        case(&|sides| sides["consumer"]["active"] = json!(false), "CONSUMER_INACTIVE").await;
        case(&|sides| sides["providers"] = json!([]), "INTERFACE_UNAVAILABLE").await;
        case(&|sides| { sides["consumer"].as_object_mut().unwrap().remove("use"); }, "INTERFACE_UNAVAILABLE").await;
        case(&|sides| sides["providers"][0]["selected"] = json!(false), "PROVIDER_NOT_SELECTED").await;
        case(&|sides| sides["providers"][0]["installation"] = json!(4), "SET_ASIDE").await;
        case(&|sides| sides["consumer"]["installation"] = json!(2), "SET_ASIDE").await;
        world.serving.store(false, Ordering::Release);
        case(&|sides| sides["providers"] = json!([]), "PROVIDER_INACTIVE").await;
        assert!(world.received.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn an_answer_of_the_provider_keeps_its_status_and_loses_the_marks_of_the_platform() {
        let world = World::new();
        world.sides.lock().unwrap()["providers"][0]["operations"] = json!([{"method":"GET","path":"/{x}","kind":"call"}]);
        let app = start(&world).await;
        let response = handle(State(app.clone()), by_grant("GET", "/conflict", b"")).await;
        assert_eq!(response.status(), 409);
        let headers = response.headers();
        assert_eq!((unique_header(headers, "x-fp-service-result"), unique_header(headers, "retry-after"), unique_header(headers, "content-type")),
            (Some("provider"), Some("7"), Some("application/problem+json")));
        assert!(!headers.contains_key("set-cookie"));
        let response = handle(State(app.clone()), by_grant("GET", "/full", b"")).await;
        // The answer keeps its place and memory until it is gone.
        let used = { let used = app.calls.used(); (used.calls, used.bytes) };
        assert_eq!(used, (2, 2 * ANSWER_LIMIT));
        assert_eq!(to_bytes(response.into_body(), usize::MAX).await.unwrap().len(), ANSWER_LIMIT);
        assert_eq!(refused(&app, by_grant("GET", "/large", b"")).await, is(502, "unknown", "OUTCOME_UNKNOWN"));
    }

    #[tokio::test]
    async fn a_withdrawal_ends_a_running_call_and_its_outcome_is_unknown() {
        let world = World::new();
        world.sides.lock().unwrap()["providers"][0]["operations"] = json!([{"method":"GET","path":"/{x}","kind":"call"}]);
        let app = start(&world).await;
        let running = tokio::spawn({ let app = app.clone(); async move { refused(&app, by_grant("GET", "/never", b"")).await } });
        while world.received.lock().unwrap().is_empty() { tokio::time::sleep(Duration::from_millis(10)).await; }
        tokio::time::sleep(Duration::from_millis(1500)).await;
        assert!(!running.is_finished() && world.count("/check") > 0);
        let withdrawn = Instant::now();
        world.withdrawn.store(true, Ordering::Release);
        assert_eq!(running.await.unwrap(), is(502, "unknown", "OUTCOME_UNKNOWN"));
        assert!(withdrawn.elapsed() < Duration::from_secs(2), "{:?}", withdrawn.elapsed());
        assert_eq!(world.finished().await, "OUTCOME_UNKNOWN");
        assert!(empty(&app));
    }

    #[tokio::test]
    async fn a_call_ends_in_five_seconds_when_authorization_falls_silent() {
        let world = World::new();
        world.sides.lock().unwrap()["providers"][0]["operations"] = json!([{"method":"GET","path":"/{x}","kind":"call"}]);
        let app = start(&world).await;
        world.silent.store(true, Ordering::Release);
        let start = Instant::now();
        assert_eq!(refused(&app, by_grant("GET", "/never", b"")).await, is(502, "unknown", "OUTCOME_UNKNOWN"));
        assert!((Duration::from_secs(4)..Duration::from_secs(5)).contains(&start.elapsed()), "{:?}", start.elapsed());
    }

    #[tokio::test]
    async fn a_member_call_has_five_seconds_and_a_caller_who_leaves_frees_everything() {
        let world = World::new();
        world.sides.lock().unwrap()["providers"][0]["operations"] = json!([{"method":"GET","path":"/{x}","kind":"member"}]);
        let app = start(&world).await;
        let start = Instant::now();
        assert_eq!(refused(&app, for_member("/never")).await, is(504, "unknown", "OUTCOME_UNKNOWN"));
        assert!((Duration::from_millis(4900)..Duration::from_millis(5500)).contains(&start.elapsed()), "{:?}", start.elapsed());
        world.asked.lock().unwrap().clear();
        assert!(timeout(Duration::from_millis(500), handle(State(app.clone()), for_member("/never"))).await.is_err());
        assert!(empty(&app));
        assert_eq!(world.finished().await, "OUTCOME_UNKNOWN");
    }

    #[tokio::test]
    async fn the_state_of_a_grant_names_its_target_and_unites_both_services() {
        let world = World::new();
        let app = start(&world).await;
        let with = |state: &str, provider: i64| { let mut grant = grant(); grant["state"] = json!(state); grant["providerInstallation"] = json!(provider); grant };
        *world.grants.lock().unwrap() = json!([with("active", 3), with("active", 2), with("setAside", 3), with("requested", 3), with("withdrawn", 3),
            {"grantId":GRANT,"state":"unknown"}]);
        let body = json!({"grantIds":[GRANT]}).to_string();
        let question = || request("POST", "grants/state", body.clone()).body(Body::from(body.clone())).unwrap();
        let (status, result, answer) = send(&app, question()).await;
        assert_eq!((status, result.as_str(), &answer["applicationActive"]), (200, "platform", &json!(true)));
        let states: Vec<_> = answer["grants"].as_array().unwrap().iter().map(|grant| (grant["state"].as_str().unwrap(), grant["reason"].as_str())).collect();
        assert_eq!(states, [("valid", None), ("paused", Some("SET_ASIDE")), ("paused", Some("SET_ASIDE")), ("requested", Some("NOT_CONFIRMED")),
            ("withdrawn", Some("GRANT_WITHDRAWN")), ("unknown", Some("GRANT_UNKNOWN"))]);
        assert_eq!((&answer["grants"][0]["destinationId"], &answer["grants"][0]["directions"]), (&json!("queue-1"), &json!(["call", "return"])));
        assert_eq!(answer["grants"][5], json!({"grantId":GRANT,"state":"unknown","reason":"GRANT_UNKNOWN"}));
        assert!(answer["grants"][0].get("consumerInstallation").is_none());
        for invalid in [json!({"grantIds":[GRANT, GRANT]}), json!({"grantIds":["x"]}), json!({"grantIds":[GRANT],"organizationId":"two"}),
            json!({"grantIds":(0..101).map(|number| Uuid::from_u128(number).to_string()).collect::<Vec<_>>()})] {
            let body = invalid.to_string();
            assert_eq!(refused(&app, request("POST", "grants/state", body.clone()).body(Body::from(body)).unwrap()).await, is(400, "refused", "INVALID_REQUEST"));
        }
        assert!(empty(&app));
    }

    #[tokio::test]
    async fn an_application_learns_the_providers_of_what_its_manifest_uses() {
        let world = World::new();
        let app = start(&world).await;
        let body = json!({"interface":"fp.mail.receiver","major":1}).to_string();
        let question = || request("POST", "providers", body.clone()).body(Body::from(body.clone())).unwrap();
        assert_eq!(send(&app, question()).await.2, json!({"providers":[{"pluginId":TRACKER,"name":"Tracker","version":"1.0.0"}]}));
        assert_eq!(world.last("services/resolve")["consumer"], MAIL);
        world.sides.lock().unwrap()["consumer"].as_object_mut().unwrap().remove("use");
        assert_eq!(refused(&app, question()).await, is(503, "unavailable", "INTERFACE_UNAVAILABLE"));
    }
}
