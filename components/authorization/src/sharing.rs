use std::{collections::{HashMap, HashSet}, sync::Mutex, time::Instant};

use axum::body::Bytes;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use jsonwebtoken::{Algorithm, EncodingKey, Header, encode};
use ring::hmac;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::*;

use crate::trust::{Enrolled, SHARING_SCOPE as SCOPE};
const PAGE_SIZE: usize = 10;
const MAX_RESULTS: usize = 50;

pub(crate) struct Broker {
    identity: reqwest::Client,
    identity_endpoint: reqwest::Url,
    issuer_key: EncodingKey,
    cursor_key: hmac::Key,
    admission: std::path::PathBuf,
    requests: Mutex<HashMap<(String, Uuid), (Instant, usize)>>,
}

impl Broker {
    pub(crate) fn configured() -> Result<Option<Self>> {
        let Some(admission) = env::var_os("FP_SHARING_DIRECTORY_ADMISSION_FILE") else {
            return Ok(None);
        };
        let mut origin = reqwest::Url::parse(&env::var("FP_SHARING_IDENTITY_ORIGIN")?)?;
        ensure!(origin.scheme() == "https" && origin.host().is_some() && origin.path() == "/"
            && origin.username().is_empty() && origin.password().is_none()
            && origin.query().is_none() && origin.fragment().is_none(), "invalid sharing Identity origin");
        origin.set_path("/internal/v1/identity/sharing/account-names");
        let raw = fs::read(env::var("FP_SHARING_IDENTITY_KEY_FILE")?)?;
        let issuer_key = EncodingKey::from_ed_pem(&raw)?;
        let cursor_secret = fs::read(env::var("FP_SHARING_CURSOR_KEY_FILE")?)?;
        ensure!(cursor_secret.len() == 32, "sharing cursor key must be 32 bytes");
        let identity = reqwest::Client::builder().https_only(true).tls_built_in_root_certs(false)
            .add_root_certificate(reqwest::Certificate::from_pem(&fs::read(env::var("FP_SHARING_IDENTITY_CA_FILE")?)?)?)
            .no_proxy().redirect(reqwest::redirect::Policy::none()).timeout(Duration::from_secs(2)).build()?;
        Ok(Some(Self { identity, identity_endpoint: origin, issuer_key,
            cursor_key: hmac::Key::new(hmac::HMAC_SHA256, &cursor_secret),
            admission: admission.into(), requests: Mutex::new(HashMap::new()) }))
    }

    fn permit_request(&self, org: &str, actor: Uuid) -> bool {
        let Ok(mut requests) = self.requests.lock() else { return false };
        let now = Instant::now();
        requests.retain(|_, (start, _)| now.duration_since(*start) < Duration::from_secs(60));
        let key = (org.to_owned(), actor);
        if requests.len() >= 4096 && !requests.contains_key(&key) { return false; }
        let (_, count) = requests.entry(key).or_insert((now, 0));
        if *count >= 60 { return false; }
        *count += 1;
        true
    }

    fn admissions(&self) -> Result<Vec<Admission>> {
        let mut bytes = Vec::new();
        fs::File::open(&self.admission)?.take(128 * 1024 + 1).read_to_end(&mut bytes)?;
        ensure!(bytes.len() <= 128 * 1024, "sharing admission exceeds limit");
        Ok(serde_json::from_slice(&bytes)?)
    }

    /// The plugin that an operator-pinned principal speaks for on this route: the owner in the entry that names it.
    pub(crate) fn pinned_owner(&self, issuer: &str, organization: &str, route: &str, action: &str) -> Result<Option<String>> {
        Ok(self.admissions()?.into_iter().find(|entry| entry.admits(issuer, None) && entry.route.id == route
            && entry.route.organization_id == organization && entry.action == action).map(|entry| entry.route.owner))
    }

    /// Which of these accounts are enabled.
    pub(crate) async fn enabled(&self, ids: &[Uuid]) -> Result<HashSet<Uuid>> {
        Ok(self.accounts(ids, None, false, false, false).await?.into_iter().map(|entry| entry.id).collect())
    }

    /// The display names of those that are enabled, and nothing else about them.
    pub(crate) async fn display_names(&self, ids: &[Uuid]) -> Result<HashMap<Uuid, String>> {
        Ok(self.accounts(ids, None, false, false, false).await?.into_iter().map(|entry| (entry.id, entry.display_name)).collect())
    }

    /// Those that are enabled, with how often each was disabled before.
    pub(crate) async fn disabled_counts(&self, ids: &[Uuid]) -> Result<HashMap<Uuid, i64>> {
        self.accounts(ids, None, false, false, true).await?.into_iter()
            .map(|entry| Ok((entry.id, entry.disabled_count.context("Identity gave no number")?))).collect()
    }

    /// The display names of these accounts, as far as Identity gives them within its time limit.
    pub(crate) async fn member_names(&self, ids: &[Uuid]) -> HashMap<Uuid, String> {
        let mut names = HashMap::new();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(1);
        for part in ids.chunks(100) {
            let Ok(Ok(accounts)) = tokio::time::timeout_at(deadline, self.accounts(part, None, false, false, false)).await
                else { break };
            names.extend(accounts.into_iter().map(|entry| (entry.id, entry.display_name)));
        }
        names
    }

    async fn accounts(&self, ids: &[Uuid], query: Option<&str>, email: bool, username: bool, disabled_count: bool)
        -> Result<Vec<AccountName>> {
        if ids.is_empty() { return Ok(Vec::new()); }
        let mut body = json!({"accountIds":ids,"query":query,"email":email,"username":username});
        // An Identity from before this field refuses it, so only the questions that need it send it.
        if disabled_count { body["disabledCount"] = json!(true); }
        let bytes = serde_json::to_vec(&body)?;
        let now = Utc::now().timestamp();
        let proof = encode(&Header::new(Algorithm::EdDSA), &json!({
            "iss":"fp.authorization","sub":"fp.authorization","aud":"fp.identity",
            "iat":now,"nbf":now,"exp":now+5,"jti":Uuid::new_v4(),
            "scope":"identity:project-sharing-account-names",
            "account_command_digest":URL_SAFE_NO_PAD.encode(Sha256::digest(&bytes))
        }), &self.issuer_key)?;
        let response = self.identity.post(self.identity_endpoint.clone()).bearer_auth(proof)
            .header(header::CONTENT_TYPE, "application/json").body(bytes).send().await?.error_for_status()?;
        let body: AccountNames = response.json().await?;
        let allowed: HashSet<_> = ids.iter().collect();
        ensure!(body.accounts.len() <= ids.len() && body.accounts.iter().all(|row| allowed.contains(&row.id)),
            "invalid Identity projection");
        Ok(body.accounts)
    }

    async fn names(&self, ids: &[Uuid], query: Option<&str>, directory: &policy::SharingDirectory) -> Result<Vec<Recipient>> {
        let accounts = self.accounts(ids, query, directory.show_email, directory.show_username, false).await?;
        Ok(accounts.into_iter().map(|entry| Recipient {
            kind: Kind::Account, id: entry.id.to_string(), display_name: entry.display_name,
            disambiguator: Some(if directory.show_username { entry.username } else { None }
                .or(if directory.show_email { entry.email } else { None })
                .unwrap_or_else(|| format!("Account ending {}", &entry.id.simple().to_string()[24..]))),
        }).collect())
    }
}

#[derive(Deserialize)]
struct AccountNames { accounts: Vec<AccountName> }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountName {
    id: Uuid, display_name: String, email: Option<String>, username: Option<String>, disabled_count: Option<i64>,
}

/// One application's admission to the directory for one route and resource type. With `issuer`, it names one
/// operator-pinned workload principal. Without it, it admits every current workload the deployment controller enrolled
/// for the plugin that owns the route, in the route's organization, so it holds across re-enables and upgrades.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Admission {
    issuer: Option<String>,
    route: policy::Resource,
    action: String,
    resource_type: String,
    #[serde(default)]
    group_ids: HashSet<String>,
}

impl Admission {
    /// Whether this entry admits the proof's signer: the pinned principal it names, or else a controller-enrolled
    /// workload of the plugin that owns the route, in the route's organization.
    fn admits(&self, issuer: &str, enrolled: Option<&Enrolled>) -> bool {
        match (&self.issuer, enrolled) {
            (Some(pinned), None) => pinned == issuer,
            (None, Some(workload)) => workload.plugin_id == self.route.owner
                && workload.organization_id == self.route.organization_id,
            _ => false,
        }
    }
}

#[derive(Clone, Copy, Deserialize, Serialize, Eq, PartialEq, Hash, Ord, PartialOrd)]
#[serde(rename_all = "lowercase")]
enum Kind { Account, Group }

#[derive(Clone, Deserialize, Eq, PartialEq, Hash)]
#[serde(deny_unknown_fields)]
struct Target { kind: Kind, id: String }

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Recipient {
    kind: Kind, id: String, display_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    disambiguator: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Request {
    delegation: String,
    check: Check,
    resource_type: String,
    resource_id: String,
    operation: Operation,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
enum Operation {
    Search { query: String, cursor: Option<String> },
    Resolve { recipients: Vec<Target> },
    Validate { recipient: Target },
}

#[derive(Serialize, Deserialize)]
struct Cursor { context: String, offset: usize, expires: i64 }

fn cursor_offset(key: &hmac::Key, context: &str, cursor: &str) -> Option<usize> {
    if cursor.len() > 512 { return None; }
    let (value, tag) = cursor.split_once('.')?;
    let body = URL_SAFE_NO_PAD.decode(value).ok()?;
    hmac::verify(key, &body, &URL_SAFE_NO_PAD.decode(tag).ok()?).ok()?;
    let state: Cursor = serde_json::from_slice(&body).ok()?;
    (state.context == context && state.expires > Utc::now().timestamp()
        && (PAGE_SIZE..MAX_RESULTS).contains(&state.offset) && state.offset.is_multiple_of(PAGE_SIZE))
        .then_some(state.offset)
}

fn make_cursor(key: &hmac::Key, context: String, offset: usize) -> Result<String> {
    let bytes = serde_json::to_vec(&Cursor { context, offset, expires: Utc::now().timestamp() + 120 })?;
    Ok(format!("{}.{}", URL_SAFE_NO_PAD.encode(&bytes), URL_SAFE_NO_PAD.encode(hmac::sign(key, &bytes))))
}

fn visible_group<'a>(policy: &'a Policy, admission: &Admission, id: &str) -> Option<&'a str> {
    admission.group_ids.contains(id).then(|| policy.sharing_group_name(id)).flatten()
}

async fn resolve(broker: &Broker, policy: &Policy, admission: &Admission, actor: Uuid, targets: Vec<Target>)
    -> Result<Vec<Recipient>>
{
    let mut accounts = Vec::new();
    let mut groups = Vec::new();
    for target in targets {
        match target.kind {
            Kind::Account => if let Ok(id) = Uuid::parse_str(&target.id) {
                if policy.sharing_account_visible(actor, id) { accounts.push(id); }
            },
            Kind::Group => if let Some(name) = visible_group(policy, admission, &target.id) {
                groups.push(Recipient { kind: Kind::Group, id: target.id, display_name: name.to_owned(), disambiguator: None });
            },
        }
    }
    let directory = policy.sharing_directory.as_ref().context("missing sharing directory")?;
    groups.extend(broker.names(&accounts, None, directory).await?);
    Ok(groups)
}

pub(super) async fn discover(State(app): State<Arc<App>>, headers: HeaderMap, bytes: Bytes) -> Response {
    let denied = || failure(StatusCode::FORBIDDEN, "ACCESS_DENIED");
    let invalid = || failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST");
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let Some(broker) = &app.sharing_broker else { return denied() };
    let (endorsement, enrolled) = match app.trust.verify_enrolled(&app.db, &headers, SCOPE).await {
        Ok(Some((claims, enrolled))) if claims.iss == claims.sub => (claims, enrolled),
        Ok(_) => return denied(),
        Err(_) => return unavailable(),
    };
    if endorsement.command_digest.as_deref() != Some(URL_SAFE_NO_PAD.encode(Sha256::digest(&bytes)).as_str()) {
        return denied();
    }
    let Ok(request) = serde_json::from_slice::<Request>(&bytes) else { return invalid() };
    let mut delegated_headers = HeaderMap::new();
    let Ok(delegation) = format!("Bearer {}", request.delegation).parse() else { return denied() };
    delegated_headers.insert(header::AUTHORIZATION, delegation);
    let delegated = match app.trust.verify(&app.db, &delegated_headers, "authorization:check").await {
        Ok(Some(claims)) => claims,
        Ok(None) => return denied(),
        Err(_) => return unavailable(),
    };
    if delegated.device_protocol.is_some() || delegated.device_books.is_some() { return denied(); }
    let Ok(actor) = Uuid::parse_str(&delegated.sub) else { return denied() };
    let check = &request.check;
    let route = &check.resource;
    if !check.valid() || !policy::bounded(&request.resource_id, 256)
        || !identifier(&request.resource_type) { return invalid(); }
    if delegated.organization_id != check.organization_id || route.organization_id != check.organization_id
        || delegated.action != check.action || delegated.resource_owner != route.owner
        || delegated.resource_type != "platform.route" || delegated.resource_type != route.r#type
        || delegated.resource_id != route.id || delegated.capability_version != route.capability_version
        || endorsement.delegation_id.as_deref() != Some(delegated.jti.as_str())
    { return denied(); }
    let Ok(admissions) = broker.admissions() else { return unavailable(); };
    let Some(admission) = admissions.iter().find(|item| item.admits(&endorsement.iss, enrolled.as_ref())
        && item.route == *route && item.action == check.action && item.resource_type == request.resource_type)
    else { return denied() };
    if !broker.permit_request(&check.organization_id, actor) {
        return failure(StatusCode::TOO_MANY_REQUESTS, "DIRECTORY_RATE_LIMITED");
    }
    let snapshot = sqlx::query_as::<_, (i64, DbJson<Policy>)>(
        "SELECT revision,snapshot FROM organization_policy WHERE organization_id=$1 AND NOT pg_is_in_recovery()",
    ).bind(&check.organization_id).fetch_optional(&app.db).await;
    let (revision, policy) = match snapshot {
        Ok(Some((revision, DbJson(policy)))) if policy.valid(&check.organization_id) => (revision, policy),
        Ok(None) => return denied(),
        _ => return unavailable(),
    };
    if !policy.permits(actor, check, &app.ceiling) { return denied(); }
    let Some(directory) = &policy.sharing_directory else { return denied() };
    let output = match request.operation {
        Operation::Search { query, cursor } => {
            let query = query.trim().to_lowercase();
            if !(2..=128).contains(&query.chars().count()) || query.chars().any(char::is_control) { return invalid(); }
            let context = URL_SAFE_NO_PAD.encode(Sha256::digest(serde_json::to_vec(&json!([
                actor, endorsement.iss, route.organization_id, route.owner, route.id, check.action,
                request.resource_type, request.resource_id, revision, query
            ])).expect("serializable cursor context")));
            let offset = match cursor {
                Some(cursor) => match cursor_offset(&broker.cursor_key, &context, &cursor) {
                    Some(offset) => offset,
                    None => return invalid(),
                },
                None => 0,
            };
            let accounts = policy.sharing_accounts(actor);
            let Ok(mut items) = broker.names(&accounts, Some(&query), directory).await else { return unavailable() };
            items.extend(directory.visible_groups.keys().filter_map(|id| {
                let name = visible_group(&policy, admission, id)?;
                name.to_lowercase().contains(&query).then(|| Recipient {
                    kind: Kind::Group, id: id.clone(), display_name: name.to_owned(), disambiguator: None,
                })
            }));
            items.sort_unstable_by_key(|row| (row.display_name.to_lowercase(), row.kind, row.id.clone()));
            items.truncate(MAX_RESULTS);
            let next = offset + PAGE_SIZE;
            let next_cursor = if next < items.len() {
                let Ok(cursor) = make_cursor(&broker.cursor_key, context, next) else { return unavailable(); };
                Some(cursor)
            } else { None };
            let mut output = json!({"items":items.into_iter().skip(offset).take(PAGE_SIZE).collect::<Vec<_>>()});
            if let Some(cursor) = next_cursor { output["nextCursor"] = json!(cursor); }
            output
        },
        Operation::Resolve { recipients } => {
            if recipients.len() > 25 || recipients.iter().collect::<HashSet<_>>().len() != recipients.len() {
                return invalid();
            }
            let Ok(items) = resolve(broker, &policy, admission, actor, recipients).await else { return unavailable() };
            json!({"items":items})
        },
        Operation::Validate { recipient } => {
            let Ok(items) = resolve(broker, &policy, admission, actor, vec![recipient]).await else { return unavailable() };
            json!({"eligible":!items.is_empty()})
        },
    };
    if Utc::now().timestamp() >= delegated.exp.min(endorsement.exp) { return denied(); }
    response(StatusCode::OK, output)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cursors_are_bound_to_the_original_context_and_position() {
        let key = hmac::Key::new(hmac::HMAC_SHA256, &[3; 32]);
        let cursor = make_cursor(&key, "original".into(), 10).unwrap();
        assert_eq!(cursor_offset(&key, "original", &cursor), Some(10));
        assert_eq!(cursor_offset(&key, "other-resource", &cursor), None);
        assert_eq!(cursor_offset(&key, "original", &format!("{cursor}x")), None);
        let cursor = make_cursor(&key, "original".into(), 50).unwrap();
        assert_eq!(cursor_offset(&key, "original", &cursor), None);
    }

    #[test]
    fn admissions_bind_a_pinned_principal_or_the_enrolled_workloads_of_the_route_owner() {
        let entry = |issuer: Option<&str>| -> Admission { serde_json::from_value(json!({
            "issuer": issuer, "action": "org.fuzzypeanut.calendar.personal", "resourceType": "calendar",
            "route": {"organizationId": "household", "owner": "org.fuzzypeanut.calendar", "type": "platform.route",
                      "id": "personal", "capabilityVersion": "1.0.0"}})).unwrap() };
        let enrolled = |organization: &str, plugin: &str| Enrolled {
            organization_id: organization.into(), plugin_id: plugin.into(), public_key: "key".into() };
        let (first, second) = ("fp.workload.".to_owned() + &"a".repeat(64), "fp.workload.".to_owned() + &"b".repeat(64));
        // An entry without an issuer follows the plugin: any workload the controller enrolled for it, such as the new
        // workload identity of a Shell re-enable, and nothing else.
        let plugin = entry(None);
        assert!(plugin.admits(&first, Some(&enrolled("household", "org.fuzzypeanut.calendar"))));
        assert!(plugin.admits(&second, Some(&enrolled("household", "org.fuzzypeanut.calendar"))));
        assert!(!plugin.admits(&first, Some(&enrolled("household", "org.fuzzypeanut.mail"))));
        assert!(!plugin.admits(&first, Some(&enrolled("other", "org.fuzzypeanut.calendar"))));
        assert!(!plugin.admits(&first, None), "an operator-pinned principal needs an entry naming it");
        // An entry naming a principal admits only that operator-pinned principal.
        let pinned = entry(Some(&first));
        assert!(pinned.admits(&first, None));
        assert!(!pinned.admits(&second, None));
        assert!(!pinned.admits(&first, Some(&enrolled("household", "org.fuzzypeanut.calendar"))));
    }

    #[test]
    fn directory_visibility_is_opt_in_and_intersected_with_current_membership() {
        let actor = Uuid::new_v4();
        let active = Uuid::new_v4();
        let removed = Uuid::new_v4();
        let policy: Policy = serde_json::from_value(json!({
            "organization":{},
            "members":{ actor.to_string():{"scopes":{}},active.to_string():{"scopes":{}} },
            "groups":{"reviewers":{},"platform-admins":{"allow":["platform.admin"]}},
            "entitlements":[],
            "sharing_directory":{
                "visibleAccounts":[actor,active,removed],
                "visibleGroups":{"reviewers":"Reviewers","platform-admins":"Admins","deleted":"Deleted"}
            }
        })).unwrap();
        assert!(policy.valid("team"));
        assert!(policy.sharing_account_visible(actor, active));
        assert!(!policy.sharing_account_visible(actor, removed));
        assert!(!policy.sharing_account_visible(actor, actor));
        assert_eq!(policy.sharing_group_name("reviewers"), Some("Reviewers"));
        assert!(policy.sharing_group_name("platform-admins").is_none());
        assert!(policy.sharing_group_name("deleted").is_none());
    }
}
