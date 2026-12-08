use super::*;
use axum::extract::Path as RoutePath;

#[derive(Deserialize, Serialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
enum GrantRole { Viewer, Commenter, Editor, Revoked }

impl GrantRole {
    fn as_str(self) -> Option<&'static str> {
        match self {
            Self::Viewer => Some("viewer"),
            Self::Commenter => Some("commenter"),
            Self::Editor => Some("editor"),
            Self::Revoked => None,
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all="camelCase")]
pub(super) struct Grant {
    recipient: Option<Uuid>,
    group_id: Option<String>,
    role: GrantRole,
}

async fn directory(app: &App, who: &Claims, id: Uuid, operation: Value) -> Result<Value, Fault> {
    let (_, claims) = who.delegation.split_once('.').ok_or(DENIED)?;
    let (claims, _) = claims.split_once('.').ok_or(DENIED)?;
    let claims: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(claims).map_err(|_| DENIED)?)
        .map_err(|_| DENIED)?;
    let delegation_id = claims["jti"].as_str().ok_or(DENIED)?;
    let body = json!({
        "delegation":who.delegation,
        "check":{"organizationId":who.organization_id,"action":ACTION,
            "resource":{"organizationId":who.organization_id,"owner":PLUGIN,
              "type":"platform.route","id":"personal","capabilityVersion":"1.0.0"}},
        "resourceType":"document","resourceId":id,"operation":operation
    });
    let now = chrono::Utc::now().timestamp();
    let message = format!("{}.{}",
        URL_SAFE_NO_PAD.encode(br#"{"alg":"EdDSA","typ":"JWT"}"#),
        URL_SAFE_NO_PAD.encode(serde_json::to_vec(&json!({
            "iss":app.principal,"sub":app.principal,"aud":"fp.authorization",
            "iat":now,"nbf":now,"exp":now+5,"jti":Uuid::new_v4(),
            "scope":"authorization:sharing-directory","delegation_id":delegation_id,
            "command_digest":URL_SAFE_NO_PAD.encode(Sha256::digest(serde_json::to_vec(&body).map_err(|_| INVALID)?)),
        })).map_err(|_| INVALID)?));
    let proof = format!("{}.{}", message, URL_SAFE_NO_PAD.encode(app.readiness.sign(message.as_bytes())));
    app.authorization.request(Method::POST, "/api/v1/authorization/sharing-directory", &proof, Some(&body), None)
        .await.map_err(|error| match error {
            fuzzypeanut_sdk::Error::Api { status:400, .. } => INVALID,
            fuzzypeanut_sdk::Error::Api { status:401 | 403, .. } => DENIED,
            _ => UNAVAILABLE,
        })
}

fn target(entry: &Value) -> Value {
    if let Some(id) = entry["recipient"].as_str() {
        json!({"kind":"account","id":id})
    } else {
        json!({"kind":"group","id":entry["groupId"]})
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Search {
    query: String,
    cursor: Option<String>,
}

pub(super) async fn search(
    State(app): State<Arc<App>>, headers: HeaderMap, RoutePath(id): RoutePath<Uuid>, Json(search): Json<Search>,
) -> Result<Json<Value>, Fault> {
    let who = actor(&app, &headers).await?;
    let owner: Option<Uuid> = sqlx::query_scalar(
        "SELECT actor FROM document WHERE organization=$1 AND id=$2 AND deleted_at IS NULL")
        .bind(&who.organization_id).bind(id).fetch_optional(&app.db).await?;
    if owner != Some(who.sub) { return Err(MISSING); }
    Ok(Json(directory(&app, &who, id, json!({"kind":"search","query":search.query,"cursor":search.cursor})).await?))
}

pub(super) async fn list(
    State(app): State<Arc<App>>, headers: HeaderMap, RoutePath(id): RoutePath<Uuid>,
) -> Result<Json<Value>, Fault> {
    let who = actor(&app, &headers).await?;
    let role: Option<String> = sqlx::query_scalar("SELECT document_role($1,$2,$3)")
        .bind(&who.organization_id).bind(id).bind(who.sub).fetch_one(&app.db).await?;
    let role = role.as_deref().ok_or(MISSING)?;
    if role != "owner" { return Err(DENIED); }
    let entries: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT g.recipient,g.role FROM document_grant g JOIN document d
           ON (d.organization,d.id)=(g.organization,g.document_id)
         WHERE g.organization=$1 AND g.document_id=$2 AND d.actor=$3 AND d.deleted_at IS NULL
         ORDER BY g.recipient LIMIT 100",
    ).bind(&who.organization_id).bind(id).bind(who.sub).fetch_all(&app.db).await?;
    let groups: Vec<(String,String)> = sqlx::query_as(
        "SELECT g.group_id,g.role FROM document_group_grant g JOIN document d
         ON (d.organization,d.id)=(g.organization,g.document_id)
         WHERE g.organization=$1 AND g.document_id=$2 AND d.actor=$3 AND d.deleted_at IS NULL
         ORDER BY g.group_id LIMIT 32")
        .bind(&who.organization_id).bind(id).bind(who.sub).fetch_all(&app.db).await?;
    let mut entries: Vec<_> = entries.into_iter().map(|(recipient,role)|json!({"recipient":recipient,"role":role}))
        .chain(groups.into_iter().map(|(id,role)|json!({"groupId":id,"role":role}))).collect();
    for batch in entries.chunks_mut(25) {
        let recipients: Vec<_> = batch.iter().map(target).collect();
        let Ok(result) = directory(&app, &who, id, json!({"kind":"resolve","recipients":recipients})).await
            else { break };
        if let Some(labels) = result["items"].as_array() {
            for (entry, subject) in batch.iter_mut().zip(recipients) {
                if let Some(label) = labels.iter().find(|row| row["kind"] == subject["kind"] && row["id"] == subject["id"]) {
                    entry["displayName"] = label["displayName"].clone();
                    entry["disambiguator"] = label["disambiguator"].clone();
                }
            }
        }
    }
    Ok(Json(json!({"entries":entries})))
}

pub(super) async fn change(
    State(app): State<Arc<App>>, headers: HeaderMap, RoutePath(id): RoutePath<Uuid>,
    Json(grant): Json<Grant>,
) -> Result<Json<Value>, Fault> {
    let who = actor(&app, &headers).await?;
    if grant.recipient.is_some()==grant.group_id.is_some() ||
        grant.recipient.is_some_and(|id| id==who.sub || id.is_nil()) ||
        grant.group_id.as_ref().is_some_and(|id| id.is_empty() || id.len()>128 ||
            id.chars().any(char::is_control) || id.trim()!=id) {
        return Err(INVALID);
    }
    let request = single(&headers, "idempotency-key").and_then(|value| Uuid::parse_str(value).ok()).ok_or(INVALID)?;
    let mut tx = app.db.begin().await?;
    let tenant = &who.organization_id;
    let (operation, role) = match grant.role.as_str() {
        Some(role) => (if grant.group_id.is_some() {"share-group"} else {"share"}, Some(role)),
        None => (if grant.group_id.is_some() {"revoke-group"} else {"revoke"}, None),
    };
    let mut hash = Sha256::new();
    hash.update(serde_json::to_vec(&(id, operation, grant.recipient, &grant.group_id, role)).map_err(|_| INVALID)?);
    let digest = hash.finalize();
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("{tenant}/{}/{request}",who.sub)).execute(&mut *tx).await?;
    let owner: Option<Uuid> = sqlx::query_scalar(
        "SELECT actor FROM document WHERE organization=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE")
        .bind(tenant).bind(id).fetch_optional(&mut *tx).await?;
    if owner != Some(who.sub) { return Err(MISSING); }
    let prior: Option<Vec<u8>> = sqlx::query_scalar(
        "SELECT request_digest FROM document_mutation WHERE organization=$1 AND actor=$2 AND request_id=$3")
        .bind(tenant).bind(who.sub).bind(request).fetch_optional(&mut *tx).await?;
    if let Some(previous) = prior {
        if previous.as_slice() != digest.as_slice() { return Err(REPLAY); }
        return Ok(Json(json!({"saved":true})));
    }
    if role.is_some() {
        let recipient = target(&json!({"recipient":grant.recipient,"groupId":grant.group_id}));
        let result = directory(&app,&who,id,json!({"kind":"validate","recipient":recipient})).await?;
        if result["eligible"] != true { return Err(DENIED); }
    }
    if let Some(group)=grant.group_id {
        if let Some(role)=role {
            groups::matching(&app,&who,std::slice::from_ref(&group)).await?;
            let changed=sqlx::query(
                "INSERT INTO document_group_grant (organization,document_id,group_id,role)
                 SELECT $1,$2,$3,$4 WHERE
                  (SELECT count(*) FROM document_group_grant WHERE organization=$1 AND document_id=$2)<32
                  OR EXISTS(SELECT FROM document_group_grant WHERE organization=$1 AND document_id=$2 AND group_id=$3)
                 ON CONFLICT (organization,document_id,group_id) DO UPDATE SET role=excluded.role")
                .bind(tenant).bind(id).bind(group).bind(role).execute(&mut *tx).await?;
            if changed.rows_affected()==0 { return Err(Fault(StatusCode::CONFLICT,"SHARING_LIMIT","This document has reached its group sharing limit.")); }
        } else {
            sqlx::query("DELETE FROM document_group_grant WHERE organization=$1 AND document_id=$2 AND group_id=$3")
                .bind(tenant).bind(id).bind(group).execute(&mut *tx).await?;
        }
        sqlx::query("DELETE FROM document_presence WHERE organization=$1 AND document_id=$2")
            .bind(tenant).bind(id).execute(&mut *tx).await?;
    } else if let Some(recipient)=grant.recipient {
        if let Some(role) = role {
            let changed = sqlx::query(
                "INSERT INTO document_grant (organization,document_id,recipient,role)
                 SELECT $1,$2,$3,$4 WHERE
                     (SELECT count(*) FROM document_grant WHERE organization=$1 AND document_id=$2)<100
                     OR EXISTS(SELECT 1 FROM document_grant WHERE organization=$1 AND document_id=$2 AND recipient=$3)
                 ON CONFLICT (organization,document_id,recipient) DO UPDATE SET role=excluded.role")
                .bind(tenant).bind(id).bind(recipient).bind(role).execute(&mut *tx).await?;
            if changed.rows_affected() == 0 {
                return Err(Fault(StatusCode::CONFLICT, "SHARING_LIMIT", "This document has reached its sharing limit."));
            }
        } else {
            sqlx::query("DELETE FROM document_grant WHERE organization=$1 AND document_id=$2 AND recipient=$3")
                .bind(tenant).bind(id).bind(recipient).execute(&mut *tx).await?;
            sqlx::query("DELETE FROM document_star WHERE organization=$1 AND document_id=$2 AND actor=$3")
                .bind(tenant).bind(id).bind(recipient).execute(&mut *tx).await?;
        }
    }
    sqlx::query("INSERT INTO document_mutation (organization,actor,request_id,document_id,action,request_digest,status,result)
                 VALUES ($1,$2,$3,$4,$5,$6,200,'null'::jsonb)")
        .bind(tenant).bind(who.sub).bind(request).bind(id).bind(operation).bind(digest.as_slice()).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(json!({"saved":true})))
}
