//! Settings diagnoses have a fixed event shape and two independent Gateway
//! grants. A member query cannot address another subject or any other event.
use super::*;

fn account(id: &str) -> bool {
    Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == id)
}

pub(super) async fn record(State(app): State<Shared>, headers: HeaderMap) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let claims = match app.trust.verify(&app.db, &headers, "audit:diagnosis").await {
        Ok(Some(c)) => c,
        Ok(None) => return failure(StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED"),
        Err(_) => return unavailable(),
    };
    // All metadata comes from the short-lived proof. Never accept a report body.
    let (Some(member), Some(plugin), Ok(id), Some(instant)) = (claims.target, claims.application_id,
        Uuid::parse_str(&claims.jti), DateTime::from_timestamp(claims.iat, 0)) else {
        return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST");
    };
    if !account(&member) || !account(&claims.sub) || !identifier(&plugin)
        || claims.test_id.as_ref().is_some_and(|id| !identifier(id)) {
        return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST");
    }
    let event = Event { id, organization_id:claims.organization_id, actor_id:claims.sub,
        action:"settings.diagnosis".into(), target:member, application_id:Some(plugin), test_id:claims.test_id,
        occurred_at:instant, request_id:id.to_string(), outcome:ledger::Outcome::Success, consumer:None, provider:None, code:None };
    match tokio::time::timeout(Duration::from_secs(3), ledger::append(&app.db, event, &claims.iss, claims.exp)).await {
        Ok(Ok(Append::Created(_) | Append::Replay(_))) => response(StatusCode::OK,json!({"id":id})),
        _ => unavailable(),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Cursor { before: Option<i64> }

pub(super) async fn history(State(app):State<Shared>, headers:HeaderMap,
    query:Result<Query<Cursor>,QueryRejection>) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let claims = match app.trust.verify(&app.db, &headers, "audit:own-diagnoses").await {
        Ok(Some(c)) => c,
        Ok(None) => return failure(StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED"),
        Err(_) => return unavailable(),
    };
    let Ok(Query(cursor)) = query else { return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST") };
    if !account(&claims.sub) || cursor.before.is_some_and(|n| !(1..=MAX_SEQUENCE).contains(&n)) {
        return failure(StatusCode::BAD_REQUEST, "INVALID_REQUEST");
    }
    let fetch = sqlx::query_as::<_,(i64,String,String,String,Option<String>)>(
        "SELECT sequence,payload->>'actorId',payload->>'applicationId',payload->>'occurredAt',payload->>'testId'
         FROM audit_record WHERE organization=$1 AND payload->>'target'=$2
           AND payload->>'action'='settings.diagnosis' AND payload ? 'applicationId'
           AND sequence<$3 ORDER BY sequence DESC LIMIT 21")
        .bind(&claims.organization_id).bind(&claims.sub).bind(cursor.before.unwrap_or(MAX_SEQUENCE+1))
        .fetch_all(&app.db);
    let Ok(Ok(rows)) = tokio::time::timeout(Duration::from_secs(2), fetch).await else { return unavailable() };
    if Utc::now().timestamp() >= claims.exp { return unavailable(); }
    let next = (rows.len()>20).then(|| rows[19].0);
    let items:Vec<_> = rows.into_iter().take(20).map(|(_,actor,plugin,instant,test)| {
        let mut item = json!({"actorId":actor,"applicationId":plugin,"occurredAt":instant});
        if let Some(test) = test { item["testId"] = json!(test); }
        item
    }).collect();
    response(StatusCode::OK, json!({"items":items,"before":next}))
}
