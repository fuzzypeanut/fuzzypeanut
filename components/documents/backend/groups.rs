use super::*;
use sqlx::PgConnection;

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Decision {
    pub matched_group_ids: Vec<String>,
    #[serde(default)]
    pub policy_revision: i64,
}

pub(super) async fn matching(app: &App, who: &Claims, candidates: &[String]) -> Result<Decision, Fault> {
    let mut matching = Decision::default();
    for groups in candidates.chunks(32) {
        let body = json!({
            "check":{"organizationId":who.organization_id,"action":ACTION,
                     "resource":{"organizationId":who.organization_id,"owner":PLUGIN,
                       "type":"platform.route","id":"personal","capabilityVersion":"1.0.0"}},
            "groupIds":groups
        });
        let decision: Decision = app.authorization.request(
            Method::POST, "/api/v1/authorization/group-membership/check", &who.delegation, Some(&body), None
        ).await.map_err(|error| match error {
            fuzzypeanut_sdk::Error::Api { status:401 | 403, .. } => DENIED,
            _ => UNAVAILABLE,
        })?;
        if decision.policy_revision <= 0 ||
            (matching.policy_revision != 0 && matching.policy_revision != decision.policy_revision) ||
            decision.matched_group_ids.iter().any(|group| !groups.contains(group)) {
            return Err(UNAVAILABLE);
        }
        matching.policy_revision = decision.policy_revision;
        matching.matched_group_ids.extend(decision.matched_group_ids);
    }
    Ok(matching)
}

pub(super) async fn for_document(app:&App, db:&mut PgConnection, who:&Claims, id:Uuid) -> Result<Decision,Fault> {
    let groups: Vec<String> = sqlx::query_scalar(
        "SELECT group_id FROM document_group_grant WHERE organization=$1 AND document_id=$2 ORDER BY group_id LIMIT 32")
        .bind(&who.organization_id).bind(id).fetch_all(db).await?;
    authorized_matches(app,who,&groups).await
}

pub(super) async fn authorized_matches(app:&App, who:&Claims, candidates:&[String]) -> Result<Decision,Fault> {
    match matching(app,who,candidates).await {
        // An unadmitted group never confers rights. Preserve independent grants.
        Err(Fault(StatusCode::FORBIDDEN, _, _)) => Ok(Decision::default()),
        result => result,
    }
}

pub(super) async fn role(db:&mut PgConnection, who:&Claims, id:Uuid, groups:&Decision) -> Result<Option<String>,Fault> {
    Ok(sqlx::query_scalar("SELECT document_role($1,$2,$3,$4)")
        .bind(&who.organization_id).bind(id).bind(who.sub).bind(&groups.matched_group_ids).fetch_one(db).await?)
}

pub(super) async fn access(app:&App, db:&mut PgConnection, who:&Claims, id:Uuid) -> Result<Option<String>,Fault> {
    let decision=for_document(app,db,who,id).await?;
    role(db,who,id,&decision).await
}
