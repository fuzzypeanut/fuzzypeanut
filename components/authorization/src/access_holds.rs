//! Whether a member's access to an application lasted without a break (PRD 0103), for what must end with that access.
//!
//! A trigger keeps every changed policy while somebody holds access in that organization. Here each kept policy is
//! compared, in order, with the open holds of all applications, and then deleted. Nobody gets an answer while one is
//! left. What a hold does not survive is final: it stays stored as ended.
use std::collections::{HashMap, HashSet};

use axum::body::Bytes;
use serde::Deserialize;
use sqlx::{Postgres, Transaction};

use super::*;
use crate::application_access::{Question, distinct, named, question};

/// Kept policies that one question compares. Each is committed, so the next one goes on where this one stopped.
const PARTS: usize = 32;
/// As long as a statement waits for a lock.
const PLACE_WAIT: Duration = Duration::from_millis(1500);

/// The organizations whose holds were not yet compared with this service's ceiling, which is a file and leaves no
/// trace in the policy. None: not even their list is known.
pub(super) type Unchecked = std::sync::Mutex<Option<HashSet<String>>>;

#[derive(sqlx::FromRow)]
struct Hold {
    hold_id: Uuid,
    plugin_id: String,
    action: String,
    route_id: String,
    capability_version: String,
    member_id: Uuid,
}

fn route(organization: &str, plugin: String, action: String, route: String, version: String) -> Check {
    Check { organization_id: organization.into(), action, resource: policy::Resource {
        organization_id: organization.into(), owner: plugin, r#type: "platform.route".into(), id: route, capability_version: version } }
}

/// Ends the open holds of the organization for which this policy gives no access.
async fn compare(tx: &mut Transaction<'static, Postgres>, organization: &str, policy: &Policy, ceiling: &Scope) -> Result<()> {
    let holds: Vec<Hold> = sqlx::query_as("SELECT hold_id,plugin_id,action,route_id,capability_version,member_id
        FROM access_hold WHERE organization_id=$1 AND ended_at IS NULL").bind(organization).fetch_all(&mut **tx).await?;
    let mut routes: HashMap<_, Vec<(Uuid, Uuid)>> = HashMap::new();
    for hold in holds {
        routes.entry((hold.plugin_id, hold.action, hold.route_id, hold.capability_version)).or_default().push((hold.member_id, hold.hold_id));
    }
    let mut ended = Vec::new();
    for ((plugin, action, id, version), holds) in routes {
        let check = route(organization, plugin, action, id, version);
        let permitted = policy.permitted(holds.iter().map(|(member, _)| *member), &check, ceiling);
        ended.extend(holds.into_iter().filter(|(member, _)| !permitted.contains(member)).map(|(_, hold)| hold));
    }
    end(&mut **tx, &ended).await
}

/// Always in the same order, so that two that end the same holds wait for each other and not in a circle.
async fn end(db: impl sqlx::PgExecutor<'_>, holds: &[Uuid]) -> Result<()> {
    if holds.is_empty() { return Ok(()); }
    sqlx::query("WITH ending AS (SELECT hold_id FROM access_hold WHERE hold_id=ANY($1) AND ended_at IS NULL ORDER BY hold_id FOR UPDATE)
        UPDATE access_hold h SET ended_at=clock_timestamp() FROM ending WHERE h.hold_id=ending.hold_id")
        .bind(holds).execute(db).await?;
    Ok(())
}

/// The policy, locked by the transaction, with nothing kept left. The place comes last, because the fields end in this
/// order. Whoever takes this apart names the place first, because variables end in the reverse order.
struct Settled<'a> { tx: Transaction<'static, Postgres>, policy: Policy, place: tokio::sync::SemaphorePermit<'a> }

/// Compares what is kept. This waits for the lock on the policy with a connection in hand, so only one does it at a
/// time and the others wait without one. Otherwise they could take all that members' ordinary requests need.
/// None: more is left than one question works off. What was done stays done.
async fn settled<'a>(app: &'a App, organization: &str) -> Result<Option<Settled<'a>>> {
    let place = tokio::time::timeout(PLACE_WAIT, app.hold_work.acquire()).await.context("holds are busy")??;
    for _ in 0..PARTS {
        let mut tx = app.db.begin().await?;
        let policy: Option<DbJson<Value>> = sqlx::query_scalar("SELECT lock_policy_for_holds($1)")
            .bind(organization).fetch_one(&mut *tx).await?;
        let DbJson(policy) = policy.context("no policy")?;
        let kept: Option<(i64, DbJson<Value>)> = sqlx::query_as("SELECT id,snapshot FROM access_hold_policy
            WHERE organization_id=$1 ORDER BY id LIMIT 1").bind(organization).fetch_optional(&mut *tx).await?;
        let Some((id, DbJson(kept))) = kept else {
            let policy: Policy = serde_json::from_value(policy)?;
            ensure!(policy.valid(organization), "invalid policy");
            return Ok(Some(Settled { tx, policy, place }));
        };
        // While an invalid policy was in force, nobody was decided about. It must not go unnoticed, because one that
        // only this release cannot read would look the same.
        match serde_json::from_value::<Policy>(kept).ok().filter(|kept| kept.valid(organization)) {
            Some(kept) => compare(&mut tx, organization, &kept, &app.ceiling).await?,
            None => eprintln!("Holds on access: policy {id} of {organization} is invalid and was not compared."),
        }
        sqlx::query("DELETE FROM access_hold_policy WHERE id=$1").bind(id).execute(&mut *tx).await?;
        tx.commit().await?;
    }
    Ok(None)
}

/// At the start and once a minute, so that kept policies do not pile up while an application is off.
pub(super) async fn watch(app: Arc<App>) {
    loop {
        let pause = match pass(&app).await {
            Ok(()) => 60,
            Err(error) => { eprintln!("Holds on access could not be compared: {error:#}"); 5 }
        };
        tokio::time::sleep(Duration::from_secs(pause)).await;
    }
}

async fn pass(app: &App) -> Result<()> {
    if let Some(mark) = &app.data_mark {
        sqlx::query("UPDATE access_hold SET ended_at=clock_timestamp() WHERE ended_at IS NULL AND data_mark<>$1")
            .bind(mark).execute(&app.db).await?;
    }
    let organizations: Vec<String> = sqlx::query_scalar("SELECT organization_id::text FROM access_hold_policy
        UNION SELECT organization_id::text FROM access_hold WHERE ended_at IS NULL").fetch_all(&app.db).await?;
    if let Ok(mut unchecked) = app.unchecked_holds.lock() {
        unchecked.get_or_insert_with(|| organizations.iter().cloned().collect());
    }
    let mut failed = None;
    for organization in organizations {
        match compared(app, &organization).await {
            Ok(()) => if let Ok(mut unchecked) = app.unchecked_holds.lock() && let Some(unchecked) = unchecked.as_mut() {
                unchecked.remove(&organization);
            },
            Err(error) => failed = Some(error),
        }
    }
    failed.map_or(Ok(()), Err)
}

async fn compared(app: &App, organization: &str) -> Result<()> {
    // Each round gives its place back, so that questions get their turn.
    let Settled { place: _place, mut tx, policy } = loop {
        if let Some(settled) = settled(app, organization).await? { break settled; }
    };
    compare(&mut tx, organization, &policy, &app.ceiling).await?;
    tx.commit().await?;
    Ok(())
}

/// The mark of the data, once this organization's holds were compared with the ceiling.
fn ready<'a>(app: &'a App, organization: &str) -> Option<&'a str> {
    let unchecked = app.unchecked_holds.lock().ok()?;
    if unchecked.as_ref()?.contains(organization) { return None; }
    app.data_mark.as_deref()
}

fn invalid() -> Response { failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST") }
fn denied() -> Response { failure(StatusCode::FORBIDDEN, "ACCESS_DENIED") }
fn expired() -> Response { failure(StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED") }

pub(super) async fn open(State(app): State<Arc<App>>, headers: HeaderMap, bytes: Bytes) -> Response {
    let Question { claims, enrolled, _places } = match question(&app, &headers, &bytes).await {
        Ok(question) => question,
        Err(refusal) => return refusal,
    };
    let Some(request) = named(&bytes) else { return invalid() };
    let organization = request.organization_id;
    let Some(plugin) = enrolled.filter(|workload| workload.organization_id == organization).map(|workload| workload.plugin_id) else { return denied() };
    let check = route(&organization, plugin, request.action, request.route_id, request.capability_version);
    if !check.valid() { return invalid(); }
    match opened(&app, &check, &request.member_ids, claims.exp).await {
        Ok(Some(holds)) => response(StatusCode::OK, json!({"holds": request.member_ids.iter()
            .filter_map(|member| holds.get(member).map(|hold| json!({"memberId":member,"holdId":hold}))).collect::<Vec<_>>()})),
        Ok(None) => expired(),
        Err(_) => unavailable(),
    }
}

/// None if the proof ran out meanwhile.
async fn opened(app: &App, check: &Check, members: &[Uuid], expires: i64) -> Result<Option<HashMap<Uuid, Uuid>>> {
    let organization = &check.organization_id;
    let mark = ready(app, organization).context("not ready")?;
    let accounts = app.sharing_broker.as_ref().context("no Identity")?.disabled_counts(members).await?;
    let Settled { place: _place, mut tx, policy } = settled(app, organization).await?.context("policies are left")?;
    let permitted: Vec<Uuid> = policy.permitted(members.iter().copied().filter(|member| accounts.contains_key(member)), check, &app.ceiling)
        .into_iter().collect();
    let existing: Vec<(Uuid, Uuid, String, i64)> = sqlx::query_as("SELECT member_id,hold_id,data_mark::text,disabled_count FROM access_hold
        WHERE organization_id=$1 AND plugin_id=$2 AND action=$3 AND route_id=$4 AND capability_version=$5 AND member_id=ANY($6) AND ended_at IS NULL")
        .bind(organization).bind(&check.resource.owner).bind(&check.action).bind(&check.resource.id)
        .bind(&check.resource.capability_version).bind(&permitted).fetch_all(&mut *tx).await?;
    let (mut holds, mut ended) = (HashMap::new(), Vec::new());
    for (member, hold, marked, disabled) in existing {
        // Another question can have asked Identity later than this one. What this one knows then says nothing.
        ensure!(disabled <= accounts[&member] || marked != mark, "Identity's answer is older than the hold");
        if marked == mark && disabled == accounts[&member] { holds.insert(member, hold); } else { ended.push(hold); }
    }
    end(&mut *tx, &ended).await?;
    let new: Vec<Uuid> = permitted.into_iter().filter(|member| !holds.contains_key(member)).collect();
    let counts: Vec<i64> = new.iter().map(|member| accounts[member]).collect();
    let created: Vec<(Uuid, Uuid)> = sqlx::query_as("INSERT INTO access_hold
        (organization_id,plugin_id,action,route_id,capability_version,member_id,data_mark,disabled_count)
        SELECT $1,$2,$3,$4,$5,member,$6,disabled FROM unnest($7::uuid[],$8::bigint[]) AS given(member,disabled) RETURNING member_id,hold_id")
        .bind(organization).bind(&check.resource.owner).bind(&check.action).bind(&check.resource.id)
        .bind(&check.resource.capability_version).bind(mark).bind(&new).bind(&counts).fetch_all(&mut *tx).await?;
    if Utc::now().timestamp() >= expires { return Ok(None); }
    tx.commit().await?;
    holds.extend(created);
    Ok(Some(holds))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Holds { organization_id: String, hold_ids: Vec<Uuid> }

pub(super) async fn check(State(app): State<Arc<App>>, headers: HeaderMap, bytes: Bytes) -> Response {
    let Question { claims, enrolled, _places } = match question(&app, &headers, &bytes).await {
        Ok(question) => question,
        Err(refusal) => return refusal,
    };
    let Some(request) = serde_json::from_slice::<Holds>(&bytes).ok().filter(|request| distinct(&request.hold_ids)) else { return invalid() };
    let Some(plugin) = enrolled.filter(|workload| workload.organization_id == request.organization_id).map(|workload| workload.plugin_id) else { return denied() };
    let Ok(standing) = states(&app, &request.organization_id, &plugin, &request.hold_ids).await else { return unavailable() };
    if Utc::now().timestamp() >= claims.exp { return expired(); }
    response(StatusCode::OK, json!({"holds": request.hold_ids.iter().map(|hold| json!({"holdId":hold, "state": match standing.get(hold) {
        Some(true) => "standing",
        Some(false) => "ended",
        None => "unknown",
    }})).collect::<Vec<_>>()}))
}

/// Whether each hold stands. One that this plugin does not have is absent.
async fn states(app: &App, organization: &str, plugin: &str, ids: &[Uuid]) -> Result<HashMap<Uuid, bool>> {
    let mark = ready(app, organization).context("not ready")?;
    let broker = app.sharing_broker.as_ref().context("no Identity")?;
    let mut attempts = 0;
    let rows = loop {
        // One statement, so that a policy that ends a hold is seen as kept as long as the hold is not seen as ended.
        let (left, DbJson(rows)): (bool, DbJson<Vec<(Uuid, Uuid, i64, bool)>>) = sqlx::query_as(
            "SELECT EXISTS (SELECT FROM access_hold_policy WHERE organization_id=$1),
                coalesce((SELECT jsonb_agg(jsonb_build_array(hold_id,member_id,disabled_count,ended_at IS NULL AND data_mark=$4))
                    FROM access_hold WHERE organization_id=$1 AND plugin_id=$2 AND hold_id=ANY($3)),'[]') WHERE NOT pg_is_in_recovery()")
            .bind(organization).bind(plugin).bind(ids).bind(mark).fetch_one(&app.db).await?;
        if !left { break rows; }
        attempts += 1;
        ensure!(attempts <= 3, "policies are left");
        drop(settled(app, organization).await?.context("policies are left")?);
    };
    let members: Vec<Uuid> = rows.iter().filter(|(.., open)| *open).map(|(_, member, ..)| *member)
        .collect::<HashSet<_>>().into_iter().collect();
    let accounts = broker.disabled_counts(&members).await?;
    let states: HashMap<Uuid, bool> = rows.iter()
        .map(|(hold, member, disabled, open)| (*hold, *open && accounts.get(member) == Some(disabled))).collect();
    let ended: Vec<Uuid> = rows.iter().filter(|(hold, .., open)| *open && !states[hold]).map(|(hold, ..)| *hold).collect();
    end(&app.db, &ended).await?;
    Ok(states)
}
