//! Grants for calls between applications, for the people who give them (PRD 0100): request, confirm, list and withdraw.
//!
//! Authorization decides about the permission and keeps the grants. This Gateway adds what only it can know: whether the
//! two applications fit now, and whether this member may open the destination at the provider. A page of an application
//! can request and withdraw. Only the administrative Gateway, which runs no module of an application, can confirm.
use super::*;
use crate::{Access, canonical_path, identifier, matches_request_origin, services::{self, Failure, Pair, Sides}};
use axum::{extract::{Path, Query, rejection::QueryRejection}, http::Method};
use futures_util::{StreamExt, stream};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::Value;
use std::{collections::{BTreeMap, BTreeSet}, time::Duration};
use tokio::time::{Instant, timeout_at};

const MANAGE: &str = "platform.connections.manage";
const GRANTS: &str = "/internal/v1/authorization/service-grants";
/// For a whole request. After a change without an answer a repeat tells what happened.
const TIME: Duration = Duration::from_secs(8);
/// For the labels of all destinations together. They are a help for the reader and stop nothing.
const LABEL_TIME: Duration = Duration::from_secs(3);
const AT_ONCE: usize = 8;
const COMMAND_LIMIT: usize = 4096;
/// At most 550 grants of less than 1.5 KiB.
const LIST_LIMIT: usize = 1024 * 1024;
const DESTINATION_LIMIT: usize = 16 * 1024;
const MAX_SAFE: i64 = 9_007_199_254_740_991;

enum Refused {
    Status(StatusCode),
    /// A decision with its reason.
    Conflict(String),
}

type Answer<T> = std::result::Result<T, Refused>;

impl From<StatusCode> for Refused {
    fn from(status: StatusCode) -> Self { Self::Status(status) }
}

impl From<Failure> for Refused {
    fn from(failure: Failure) -> Self {
        if failure.code == "PLATFORM_UNAVAILABLE" { Self::Status(UNAVAILABLE) } else { Self::Conflict(failure.code.into_owned()) }
    }
}

fn conflict(code: &str) -> Refused { Refused::Conflict(code.into()) }

fn reply(answer: Answer<Value>) -> Response {
    let (status, body) = match answer {
        Ok(value) => (StatusCode::OK, value),
        Err(Refused::Conflict(code)) => (StatusCode::CONFLICT, json!({"code":code})),
        Err(Refused::Status(status)) => return (status, [(header::CACHE_CONTROL, "no-store")]).into_response(),
    };
    (status, [(header::CACHE_CONTROL, "no-store"), (header::X_CONTENT_TYPE_OPTIONS, "nosniff")], axum::Json(body)).into_response()
}

async fn in_time(work: impl Future<Output = Answer<Value>>) -> Response {
    reply(timeout(TIME, work).await.unwrap_or(Err(Refused::Status(UNAVAILABLE))))
}

/// The name of an application, or its ID if the name could deceive the reader.
fn shown_name<'a>(name: &'a Value, id: &'a str) -> &'a str { plain_text(name, 100).unwrap_or(id) }

/// Text of an application that is shown to people: no control characters and none that change its direction.
fn plain_text(value: &Value, most: usize) -> Option<&str> {
    value.as_str().filter(|text| !text.trim().is_empty() && text.chars().count() <= most && !text.chars().any(|c| c.is_control()
        || matches!(c as u32, 0x061C | 0x200E | 0x200F | 0x2028..=0x202E | 0x2066..=0x2069)))
}

/// A canonical UUID, so that one grant has one address.
fn grant_id(value: &str) -> Result<String> {
    Uuid::parse_str(value).ok().map(|id| id.to_string()).filter(|id| id == value).ok_or(INVALID)
}

struct Person { app: Arc<App>, organization: String, handle: String }

impl Person {
    /// The usual same-origin request with the session of this listener. ADMINISTRATIVE names the listener it belongs to.
    fn new(app: Arc<App>, administrative: bool, parts: &axum::http::request::Parts) -> Result<Self> {
        if app.administration_only != administrative { return Err(StatusCode::NOT_FOUND); }
        let headers = &parts.headers;
        if administrative {
            let host = parts.uri.authority().map(|host| host.as_str()).or_else(|| unique_header(headers, "host"));
            if host.and_then(|host| crate::origin_url(&format!("https://{host}")).ok())
                .is_none_or(|url| url.origin().ascii_serialization() != app.public_origin) { return Err(DENIED); }
        } else if !matches_request_origin(parts, &app.public_origin) { return Err(INVALID); }
        if (parts.method != Method::GET || headers.contains_key(header::ORIGIN))
            && unique_header(headers, "origin") != Some(app.public_origin.as_str()) { return Err(DENIED); }
        if parts.uri.path().contains('%') { return Err(INVALID); }
        let organization = unique_header(headers, "x-fp-organization").filter(|id| identifier(id)).ok_or(INVALID)?.to_owned();
        let handle = session(headers).ok_or(StatusCode::UNAUTHORIZED)?;
        Ok(Self { app, organization, handle })
    }

    /// The body of a change, read before it takes one of the shared places.
    async fn command<T: DeserializeOwned>(&self, body: Body) -> Result<T> {
        let (bytes, _slots) = member_body(&self.app, &self.handle, &self.organization, body, COMMAND_LIMIT).await?;
        serde_json::from_slice(&bytes).map_err(|_| INVALID)
    }

    /// Identity's proof that this member asks, for Authorization alone and for exactly this command.
    async fn delegation(&self, command: Option<&[u8]>) -> Result<String> {
        let proof = self.app.identity_key.proof("fp.identity", "identity:delegate", json!({"jti":Uuid::new_v4().to_string()}))?;
        let mut wanted = json!({"handle":self.handle,"organizationId":self.organization,"action":MANAGE,"resourceOwner":"fp.authorization",
            "resourceType":"platform.organization","resourceId":self.organization,"capabilityVersion":"1.0.0"});
        if let Some(command) = command {
            wanted["commandDigest"] = json!(URL_SAFE_NO_PAD.encode(ring::digest::digest(&ring::digest::SHA256, command)));
        }
        let identity = &self.app.identity;
        let answer = crate::json_reply(identity.client.post(identity.url("/internal/v1/identity/delegations", None))
            .bearer_auth(proof).json(&wanted)).await?;
        answer["proof"].as_str().map(str::to_owned).ok_or(UNAVAILABLE)
    }

    /// The grants of the organization that are not withdrawn. Needs the permission, so it also answers whether they have it.
    async fn grants(&self, consumer: Option<&str>) -> Result<Vec<Value>> {
        Ok(self.listed(consumer.map(|id| format!("consumer={id}")).as_deref()).await?.0)
    }

    /// With the names of the members that asked for them. Authorization gives those to the administrative Gateway alone.
    async fn grants_and_names(&self) -> Result<(Vec<Value>, Value)> { self.listed(Some("names=true")).await }

    async fn listed(&self, query: Option<&str>) -> Result<(Vec<Value>, Value)> {
        let proof = self.delegation(None).await?;
        let authority = &self.app.authorization;
        let mut answer = crate::bounded_json_reply(authority.client.get(authority.url(GRANTS, query)).bearer_auth(proof),
            LIST_LIMIT).await?;
        match answer["grants"].take() { Value::Array(grants) => Ok((grants, answer["names"].take())), _ => Err(UNAVAILABLE) }
    }

    /// One change at Authorization, which checks the permission again in its transaction.
    async fn decide(&self, operation: &str, command: Value) -> Answer<Value> {
        let bytes = command.to_string().into_bytes();
        let proof = self.delegation(Some(&bytes)).await?;
        let authority = &self.app.authorization;
        let mut answer = authority.client.post(authority.url(&format!("{GRANTS}{operation}"), None)).bearer_auth(proof)
            .header(header::CONTENT_TYPE, "application/json").body(bytes).send().await.map_err(|_| UNAVAILABLE)?;
        let status = answer.status();
        let mut data = Vec::new();
        while let Some(chunk) = answer.chunk().await.map_err(|_| UNAVAILABLE)? {
            if data.len() + chunk.len() > DESTINATION_LIMIT { return Err(UNAVAILABLE.into()); }
            data.extend_from_slice(&chunk);
        }
        match status {
            StatusCode::OK | StatusCode::CONFLICT => {
                let mut value: Value = serde_json::from_slice(&data).map_err(|_| UNAVAILABLE)?;
                if status == StatusCode::OK && value["grant"].is_object() { return Ok(value["grant"].take()); }
                Err(value["code"].as_str().filter(|_| status == StatusCode::CONFLICT).map_or(Refused::Status(UNAVAILABLE), conflict))
            }
            INVALID | DENIED | StatusCode::NOT_FOUND => Err(status.into()),
            _ => Err(UNAVAILABLE.into()),
        }
    }

    /// The grants as the contract shows them, with what the Registry says about their two sides now.
    async fn shown(&self, grants: Vec<Value>) -> Result<Vec<Value>> {
        let reasons = services::usable(&self.app, &self.organization, &grants).await?;
        Ok(grants.into_iter().zip(reasons).map(|(mut grant, reason)| {
            grant["state"] = json!(services::state(&grant["state"], reason.as_deref()));
            if let Some(reason) = reason { grant["reason"] = json!(reason); }
            if let Some(fields) = grant.as_object_mut() {
                fields.remove("consumerInstallation");
                fields.remove("providerInstallation");
            }
            grant
        }).collect())
    }

    async fn one(&self, grant: Value) -> Answer<Value> { self.shown(vec![grant]).await?.pop().ok_or(Refused::Status(UNAVAILABLE)) }

    /// Consumer and provider as they are now, if the two can be connected in these directions.
    async fn sides(&self, pair: &Pair, directions: &[Value]) -> Answer<Sides> {
        let sides = services::sides(&self.app, &self.organization, pair, None).await?;
        if directions.iter().any(|direction| direction == "return") && !sides.consumer["returnPath"].is_string() {
            return Err(conflict("INTERFACE_UNAVAILABLE"));
        }
        Ok(sides)
    }

    /// The destination as the provider answers this member, with the member's own access to the offered route. An absent
    /// one and one that they may not open to an application are both DENIED.
    async fn destination(&self, sides: &Sides, id: &str) -> Answer<Value> {
        let offer = &sides.provider;
        let prefix = offer["path"].as_str().ok_or(UNAVAILABLE)?;
        let operation = format!("/destinations/{id}");
        if !services::browser_operation(offer, "GET", &operation) { return Err(conflict("INTERFACE_UNAVAILABLE")); }
        let path = format!("{prefix}{operation}");
        if !canonical_path(&path) { return Err(INVALID.into()); }
        let access = Access { app: self.app.clone(), org: self.organization.clone(), method: Method::GET, path, handle: self.handle.clone(),
            capability: None };
        let binding = crate::within_limit(access.route()).await?;
        if !offers_route(offer, &binding) { return Err(conflict("INTERFACE_UNAVAILABLE")); }
        // The person asks about a destination and does not use the provider, so it gets nothing to act for them with.
        let (proof, _) = crate::within_limit(access.delegated(&binding, false, None)).await.map_err(crate::plain)?;
        let (workload, _) = access.peer(&binding)?;
        let request = workload.peer.client.get(workload.peer.url(&access.path, None)).bearer_auth(proof)
            .header(header::ACCEPT, "application/json");
        let answer = crate::within_limit(async {
            let mut answer = request.send().await.map_err(|_| UNAVAILABLE)?;
            match answer.status() {
                StatusCode::OK => {}
                DENIED | StatusCode::UNAUTHORIZED | StatusCode::NOT_FOUND => return Err(DENIED),
                _ => return Err(UNAVAILABLE),
            }
            let mut data = Vec::new();
            while let Some(chunk) = answer.chunk().await.map_err(|_| UNAVAILABLE)? {
                if data.len() + chunk.len() > DESTINATION_LIMIT { return Err(UNAVAILABLE); }
                data.extend_from_slice(&chunk);
            }
            serde_json::from_slice::<Value>(&data).map_err(|_| UNAVAILABLE)
        }).await?;
        // Another ID or a text that could deceive the reader is a fault of the provider.
        if answer["destinationId"] != id || plain_text(&answer["label"], 200).is_none()
            || !matches!(answer["availability"].as_str(), Some("available" | "unavailable")) { return Err(UNAVAILABLE.into()); }
        Ok(answer)
    }

    /// The installations of both sides, once this member has read the destination as available.
    async fn may_open(&self, pair: &Pair, directions: &[Value], destination: &str) -> Answer<(i64, i64)> {
        let sides = self.sides(pair, directions).await?;
        if self.destination(&sides, destination).await?["availability"] != "available" { return Err(conflict("DESTINATION_UNAVAILABLE")); }
        Ok(sides.installations)
    }

    async fn withdraw(&self, id: &str, revision: i64) -> Answer<Value> {
        let grant = self.decide("/withdraw", json!({"grantId":id,"revision":revision})).await?;
        self.one(grant).await
    }
}

/// Whether BINDING is the offered route itself in the offered release, not one that is nested below it.
fn offers_route(offer: &Value, binding: &Value) -> bool {
    binding["route"]["pluginId"] == offer["pluginId"] && binding["route"]["prefix"] == offer["path"]
        && binding["destination"]["candidate"] == offer["candidate"]
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Filter { consumer: Option<String> }

pub(crate) async fn list(State(app): State<Arc<App>>, query: std::result::Result<Query<Filter>, QueryRejection>, request: Request) -> Response {
    let (parts, _) = request.into_parts();
    in_time(async {
        let person = Person::new(app, false, &parts)?;
        let Query(query) = query.map_err(|_| INVALID)?;
        if query.consumer.as_deref().is_some_and(|id| !identifier(id)) { return Err(INVALID.into()); }
        let _place = person.app.places.open(&person.handle).await?;
        let grants = person.grants(query.consumer.as_deref()).await?;
        Ok(json!({"grants":person.shown(grants).await?}))
    }).await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Creation {
    request_id: String,
    consumer: String,
    provider: String,
    interface: String,
    major: u32,
    destination_id: String,
    directions: Vec<String>,
}

pub(crate) async fn create(State(app): State<Arc<App>>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let person = match Person::new(app, false, &parts) { Ok(person) => person, Err(status) => return reply(Err(status.into())) };
    if parts.uri.query().is_some() { return reply(Err(INVALID.into())); }
    let wanted: Creation = match person.command(body).await { Ok(wanted) => wanted, Err(status) => return reply(Err(status.into())) };
    in_time(async {
        let directions: Vec<_> = wanted.directions.iter().map(String::as_str).collect();
        if grant_id(&wanted.request_id).is_err() || wanted.consumer == wanted.provider || !(1..=9999).contains(&wanted.major)
            || ![&wanted.consumer, &wanted.provider, &wanted.interface, &wanted.destination_id].into_iter().all(|id| identifier(id))
            || !matches!(directions.as_slice(), ["call"] | ["call", "return"] | ["return", "call"]) { return Err(INVALID.into()); }
        let _place = person.app.places.open(&person.handle).await?;
        // Before the Registry or the provider is asked for somebody who may not connect applications.
        person.grants(Some(&wanted.consumer)).await?;
        let pair = Pair { consumer: wanted.consumer.clone(), provider: wanted.provider.clone(), interface: wanted.interface.clone(),
            major: wanted.major };
        let directions: Vec<Value> = directions.into_iter().map(Value::from).collect();
        let (consumer, provider) = person.may_open(&pair, &directions, &wanted.destination_id).await?;
        let grant = person.decide("", json!({"requestId":wanted.request_id,"consumer":wanted.consumer,"provider":wanted.provider,
            "interface":wanted.interface,"major":wanted.major,"destinationId":wanted.destination_id,"directions":directions,
            "consumerInstallation":consumer,"providerInstallation":provider})).await?;
        person.one(grant).await
    }).await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Revision { revision: i64 }

impl Revision {
    fn number(&self) -> Result<i64> { if (1..=MAX_SAFE).contains(&self.revision) { Ok(self.revision) } else { Err(INVALID) } }
}

async fn end(app: Arc<App>, administrative: bool, id: String, query: std::result::Result<Query<Revision>, QueryRejection>, request: Request)
    -> Response
{
    let (parts, _) = request.into_parts();
    in_time(async {
        let person = Person::new(app, administrative, &parts)?;
        let (id, revision) = (grant_id(&id)?, query.map_err(|_| INVALID)?.number()?);
        let _place = person.app.places.open(&person.handle).await?;
        person.withdraw(&id, revision).await
    }).await
}

pub(crate) async fn withdraw(State(app): State<Arc<App>>, Path(id): Path<String>,
    query: std::result::Result<Query<Revision>, QueryRejection>, request: Request) -> Response { end(app, false, id, query, request).await }

pub(crate) async fn admin_withdraw(State(app): State<Arc<App>>, Path(id): Path<String>,
    query: std::result::Result<Query<Revision>, QueryRejection>, request: Request) -> Response { end(app, true, id, query, request).await }

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Browse { consumer: String, interface: String, major: u32 }

/// The providers whose offered route this member may use. It needs no permission to connect applications, because it names
/// nothing that the member could not open already.
pub(crate) async fn providers(State(app): State<Arc<App>>, query: std::result::Result<Query<Browse>, QueryRejection>, request: Request)
    -> Response
{
    let (parts, _) = request.into_parts();
    in_time(async {
        let person = Person::new(app, false, &parts)?;
        let Query(query) = query.map_err(|_| INVALID)?;
        if !identifier(&query.consumer) || !identifier(&query.interface) || !(1..=9999).contains(&query.major) { return Err(INVALID.into()); }
        let (app, organization) = (&person.app, &person.organization);
        let _place = app.places.open(&person.handle).await?;
        if authorized_catalog(app.clone(), &person.handle, organization, Some(&query.consumer)).await?.visible.is_empty() {
            return Err(DENIED.into());
        }
        let mut found = app.offers(organization, &query.consumer, &query.interface, query.major, None).await?;
        if found["consumer"]["active"] != true || !found["consumer"]["use"].is_string() { return Err(DENIED.into()); }
        let offers = found["providers"].as_array_mut().map(std::mem::take).ok_or(UNAVAILABLE)?;
        let checks = stream::iter(offers.into_iter().filter(|offer| offer["selected"] == true)).map(|offer| {
            let person = &person;
            async move {
                let path = offer["path"].as_str().filter(|path| canonical_path(path)).ok_or(UNAVAILABLE)?.to_owned();
                let access = Access { app: person.app.clone(), org: person.organization.clone(), method: Method::GET, path,
                    handle: person.handle.clone(), capability: None };
                let checked = timeout(CHECK_TIMEOUT, repeated(|_| async {
                    let binding = access.route().await?;
                    if !offers_route(&offer, &binding) { return Err(DENIED); }
                    access.authorize(&binding).await.map(|_| ())
                })).await.unwrap_or(Err(UNAVAILABLE));
                checked.map(|()| offer)
            }
        });
        let checked: Vec<Result<Value>> = checks.buffered(AT_ONCE).collect().await;
        // One provider without an answer is left out instead of hiding the others.
        let missing = checked.iter().any(|offer| matches!(offer, Err(status) if *status != DENIED));
        let shown: Vec<_> = checked.into_iter().flatten().map(|offer| {
            let operations: Vec<_> = offer["operations"].as_array().into_iter().flatten().filter(|operation| operation["kind"] == "browser")
                .map(|operation| json!({"method":operation["method"],"path":operation["path"]})).collect();
            let name = shown_name(&offer["name"], offer["pluginId"].as_str().unwrap_or_default());
            json!({"pluginId":offer["pluginId"],"name":name,"version":offer["version"],"path":offer["path"],"operations":operations})
        }).collect();
        if shown.is_empty() && missing { return Err(UNAVAILABLE.into()); }
        Ok(json!({"providers":shown}))
    }).await
}

/// Requests and grants for the Administrative Shell, with names and, where this administrator has access, the label of the
/// destination.
pub(crate) async fn admin_list(State(app): State<Arc<App>>, request: Request) -> Response {
    let (parts, _) = request.into_parts();
    in_time(async {
        let person = Person::new(app, true, &parts)?;
        if parts.uri.query().is_some() { return Err(INVALID.into()); }
        let _place = person.app.places.open(&person.handle).await?;
        let (grants, people) = person.grants_and_names().await?;
        let grants = person.shown(grants).await?;
        let (routes, _) = catalog_routes(&person.app, &person.handle, &person.organization).await?;
        let names: BTreeMap<_, _> = routes.into_iter()
            .map(|route| { let name = shown_name(&json!(route.label), &route.plugin_id).to_owned(); (route.plugin_id, name) }).collect();
        let labels = person.labels(&grants).await;
        // An application that does not run now has no name in the catalog. Its ID says enough for a withdrawal.
        let name = |id: &Value| id.as_str().map(|id| names.get(id).map_or(id, String::as_str).to_owned());
        Ok(json!({"connections":grants.into_iter().map(|grant| {
            let mut item = json!({"consumerName":name(&grant["consumer"]),"providerName":name(&grant["provider"])});
            if let Some(label) = place(&grant).ok().and_then(|place| labels.get(&place)) { item["destinationLabel"] = json!(label); }
            if let Some(name) = grant["createdBy"].as_str().and_then(|id| plain_text(&people[id], 160)) { item["requesterName"] = json!(name); }
            item["grant"] = grant;
            item
        }).collect::<Vec<_>>()}))
    }).await
}

type Place = (Pair, String);

fn place(grant: &Value) -> Answer<Place> {
    Ok((Pair::of(grant)?, grant["destinationId"].as_str().ok_or(UNAVAILABLE)?.to_owned()))
}

impl Person {
    /// The labels that arrive in time. Requests come first, because somebody has to decide about them.
    async fn labels(&self, grants: &[Value]) -> BTreeMap<Place, String> {
        let (mut wanted, mut seen) = (Vec::new(), BTreeSet::new());
        for state in ["requested", "valid"] {
            for place in grants.iter().filter(|grant| grant["state"] == state).filter_map(|grant| place(grant).ok()) {
                if seen.insert(place.clone()) { wanted.push(place); }
            }
        }
        let mut answers = std::pin::pin!(stream::iter(wanted).map(|place| async move {
            let label = async {
                let sides = self.sides(&place.0, &[]).await?;
                self.destination(&sides, &place.1).await
            }.await.ok().and_then(|found| found["label"].as_str().map(str::to_owned));
            (place, label)
        }).buffer_unordered(AT_ONCE));
        let (mut labels, deadline) = (BTreeMap::new(), Instant::now() + LABEL_TIME);
        while let Ok(Some((place, label))) = timeout_at(deadline, answers.next()).await {
            if let Some(label) = label { labels.insert(place, label); }
        }
        labels
    }
}

pub(crate) async fn confirm(State(app): State<Arc<App>>, Path(id): Path<String>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let person = match Person::new(app, true, &parts) { Ok(person) => person, Err(status) => return reply(Err(status.into())) };
    if parts.uri.query().is_some() { return reply(Err(INVALID.into())); }
    let shown: Revision = match person.command(body).await { Ok(shown) => shown, Err(status) => return reply(Err(status.into())) };
    in_time(async {
        let (id, revision) = (grant_id(&id)?, shown.number()?);
        let _place = person.app.places.open(&person.handle).await?;
        let grant = person.grants(None).await?.into_iter().find(|grant| grant["grantId"] == id.as_str()).ok_or(StatusCode::NOT_FOUND)?;
        let (consumer, provider) = if grant["state"] == "requested" {
            if grant["revision"] != revision { return Err(conflict("REVISION_CONFLICT")); }
            let (pair, destination) = place(&grant)?;
            person.may_open(&pair, grant["directions"].as_array().ok_or(UNAVAILABLE)?, &destination).await?
        } else {
            // Nothing can become active here. Authorization returns the first result for a repeat, and a conflict otherwise.
            let number = |field: &str| grant[field].as_i64().ok_or(UNAVAILABLE);
            (number("consumerInstallation")?, number("providerInstallation")?)
        };
        let grant = person.decide("/confirm", json!({"grantId":id,"revision":revision,"consumerInstallation":consumer,
            "providerInstallation":provider})).await?;
        person.one(grant).await
    }).await
}

#[cfg(test)]
mod tests;
