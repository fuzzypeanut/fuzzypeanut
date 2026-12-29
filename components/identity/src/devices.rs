use super::*;

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Protocol {
    #[default]
    CardDav,
    CalDav,
    WebDav,
}

impl Protocol {
    fn name(self) -> &'static str {
        match self { Self::CardDav => "carddav", Self::CalDav => "caldav", Self::WebDav => "webdav" }
    }
}

/// The route a device proof is for. The Gateway resolves it from the Registry: the route of the application that
/// provides the protocol's capability in the credential's organization.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Route {
    owner: String,
    action: String,
    id: String,
}

impl Route {
    /// A route permission is defined in its plugin's own namespace (manifest validation), so it must name the owner.
    fn valid(&self) -> bool {
        identifier(&self.owner) && identifier(&self.action) && identifier(&self.id)
            && self.action.strip_prefix(self.owner.as_str()).is_some_and(|rest| rest.len() > 1 && rest.starts_with('.'))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Issue {
    handle: String,
    organization: String,
    name: String,
    books: Vec<String>,
    #[serde(default)]
    protocol: Protocol,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Manage {
    handle: String,
    organization: String,
    revoke: Option<Uuid>,
    #[serde(default)]
    protocol: Protocol,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Access {
    id: Uuid,
    password: String,
    book: Option<String>,
    #[serde(default)]
    protocol: Protocol,
    /// Without a route, a valid credential yields only its organization, so the Gateway can resolve the route.
    route: Option<Route>,
    /// The Gateway asks again for a transfer it already opened. Only a refusal is recorded, not another use.
    #[serde(default)]
    recheck: bool,
    /// With `recheck`: policy or the route ended the transfer. The refusal is recorded and no proof is returned.
    #[serde(default)]
    refused: bool,
}

fn book(value: &str) -> bool {
    value == "personal" || Uuid::parse_str(value).is_ok_and(|id| id.to_string() == value)
}

pub(crate) async fn issue(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else {
        return unavailable();
    };
    let claims = match app
        .trust
        .verify(&app.db, &headers, "identity:issue-device")
        .await
    {
        Ok(Some(claims)) => claims,
        Ok(None) => return unauthorized(),
        Err(_) => return unavailable(),
    };
    let command = URL_SAFE_NO_PAD.encode(Sha256::digest(&body));
    if claims.account_command_digest.as_deref() != Some(command.as_str()) {
        return unauthorized();
    }
    let Ok(mut input) = serde_json::from_slice::<Issue>(&body) else {
        return invalid();
    };
    input.name = input.name.trim().into();
    input.books.sort_unstable();
    input.books.dedup();
    if !identifier(&input.organization)
        || !bounded(&input.name, 100)
        || !(1..=32).contains(&input.books.len())
        || !input.books.iter().all(|name| book(name))
    {
        return invalid();
    }
    let Some(handle) = session_digest(&input.handle) else {
        return unauthorized();
    };
    let (Some(provider), Some(issuer)) = (
        claims.provider_id.as_deref(),
        claims.upstream_issuer.as_deref(),
    ) else {
        return unauthorized();
    };
    let mut secret = [0u8; 32];
    if SystemRandom::new().fill(&mut secret).is_err() {
        return unavailable();
    }
    let password = URL_SAFE_NO_PAD.encode(secret);
    let Some(digest) = session_digest(&password) else {
        return unavailable();
    };
    let id = Uuid::new_v4();
    let result: Result<Option<Uuid>,sqlx::Error> = async {
        let mut tx = app.db.begin().await?;
        let account: Option<Uuid> = sqlx::query_scalar("SELECT s.user_id FROM platform_session s
            JOIN current_platform_session current ON current.digest=s.digest
            JOIN provider p ON p.id=s.provider_id
            WHERE s.digest=$1 AND s.provider_id=$2 AND s.issuer=$3 AND s.subject=$4 AND p.asserting_workload=$5
              AND (NOT EXISTS (SELECT FROM organization_auth_policy WHERE organization_id=$6 AND restricted)
                   OR EXISTS (SELECT FROM organization_provider WHERE organization_id=$6 AND provider_id=s.provider_id))")
            .bind(handle.as_slice()).bind(provider).bind(issuer).bind(&claims.sub).bind(&claims.iss)
            .bind(&input.organization).fetch_optional(&mut *tx).await?;
        let Some(account) = account else { return Ok(None) };
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))").bind(account.to_string()).execute(&mut *tx).await?;
        let inserted = sqlx::query("INSERT INTO consumed_proof (workload,jti,expires_at)
            SELECT $1,$2,to_timestamp($3) WHERE to_timestamp($3)>clock_timestamp() ON CONFLICT DO NOTHING")
            .bind(&claims.iss).bind(&claims.jti).bind(claims.exp as f64).execute(&mut *tx).await?;
        if inserted.rows_affected() != 1 { return Ok(None); }
        let created = sqlx::query("INSERT INTO device_credential
            (id,secret_digest,account,account_generation,provider,provider_revision,issuer,subject,organization,protocol,books,name)
            SELECT $1,$2,s.user_id,s.account_generation,s.provider_id,s.provider_revision,s.issuer,s.subject,$3,$4,$5,$6
            FROM platform_session s JOIN current_platform_session current ON current.digest=s.digest
            WHERE s.digest=$7 AND s.user_id=$8 AND (SELECT count(*) FROM device_credential
                WHERE account=$8 AND protocol=$4 AND revoked_at IS NULL) < 32")
            .bind(id).bind(digest.as_slice()).bind(&input.organization).bind(input.protocol.name()).bind(&input.books)
            .bind(&input.name).bind(handle.as_slice()).bind(account).execute(&mut *tx).await?;
        if created.rows_affected() != 1 { return Ok(None); }
        audit(&mut tx,id,account,&input.organization,"issue").await?;
        tx.commit().await?;
        Ok(Some(account))
    }.await;
    match result {
        Ok(Some(_)) => response(StatusCode::CREATED, json!({"id":id,"password":password})),
        Ok(None) => unauthorized(),
        Err(_) => unavailable(),
    }
}

pub(crate) async fn manage(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    supplied: Result<Json<Manage>, JsonRejection>,
) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else {
        return unavailable();
    };
    match app
        .trust
        .verify(&app.db, &headers, "identity:manage-devices")
        .await
    {
        Ok(Some(_)) => (),
        Ok(None) => return unauthorized(),
        Err(_) => return unavailable(),
    }
    let Ok(Json(input)) = supplied else {
        return invalid();
    };
    let Some(handle) = session_digest(&input.handle) else {
        return invalid();
    };
    if !identifier(&input.organization) {
        return invalid();
    }
    let account = match current_session(&app.db, handle, Some(&input.organization)).await {
        Ok(Some((account, _, _))) => account,
        Ok(None) => return unauthorized(),
        Err(_) => return unavailable(),
    };
    if let Some(id) = input.revoke {
        let result: Result<(),sqlx::Error> = async {
            let mut tx = app.db.begin().await?;
            let changed = sqlx::query("UPDATE device_credential SET revoked_at=clock_timestamp()
                WHERE id=$1 AND account=$2 AND organization=$3 AND protocol=$4 AND revoked_at IS NULL
                  AND EXISTS (SELECT FROM current_platform_session WHERE digest=$5 AND user_id=$2)")
                .bind(id).bind(account).bind(&input.organization).bind(input.protocol.name()).bind(handle.as_slice()).execute(&mut *tx).await?;
            if changed.rows_affected()==1 { audit(&mut tx,id,account,&input.organization,"revoke").await?; }
            tx.commit().await
        }.await;
        return match result {
            Ok(()) => response(StatusCode::OK, json!({"status":"revoked"})),
            Err(_) => unavailable(),
        };
    }
    match sqlx::query_scalar::<_,Value>("SELECT coalesce(jsonb_agg(jsonb_build_object(
        'id',id,'name',name,'books',books,'createdAt',created_at) ORDER BY created_at DESC),'[]')
        FROM device_credential WHERE account=$1 AND organization=$2 AND protocol=$3 AND revoked_at IS NULL")
        .bind(account).bind(&input.organization).bind(input.protocol.name()).fetch_one(&app.db).await
    {
        Ok(items) => response(StatusCode::OK,json!({"items":items})), Err(_) => unavailable(),
    }
}

/// Set by the Gateway when it asks again for an open transfer, because the place is chosen before the body is read.
/// Whoever sets it wrongly only waits among the checks, and is refused then.
const RECHECK: &str = "x-fp-recheck";

pub(crate) async fn access(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    supplied: Result<Json<Access>, JsonRejection>,
) -> Response {
    // Open transfers ask about once a second each. They share the places of the other checks, so that they do not
    // take those for signing out or suspending an account.
    let recheck = headers.contains_key(RECHECK);
    let (_check, _permit) = if recheck {
        let Some(check) = app.capacity.wait().await else { return busy() };
        (Some(check), None)
    } else {
        let Ok(permit) = app.capacity.try_acquire() else { return unavailable() };
        (None, Some(permit))
    };
    let claims = match app
        .trust
        .verify(&app.db, &headers, "identity:device-access")
        .await
    {
        Ok(Some(claims)) => claims,
        Ok(None) => return unauthorized(),
        Err(_) => return unavailable(),
    };
    let Ok(Json(input)) = supplied else {
        return invalid();
    };
    let Some(digest) = session_digest(&input.password) else {
        return unauthorized();
    };
    if input.book.as_deref().is_some_and(|name| !book(name)) || input.route.as_ref().is_some_and(|route| !route.valid())
        || (input.recheck && input.route.is_none()) || (input.refused && !input.recheck)
        || (recheck && !input.recheck) {
        return invalid();
    }
    let Some((issuer, key, key_id)) = &app.delegation else {
        return unavailable();
    };
    let result: Result<Option<(Uuid,String,Vec<String>)>,sqlx::Error> = async {
        let mut tx = app.db.begin().await?;
        let row: Option<(Uuid,String,Vec<String>)> = sqlx::query_as("SELECT d.account,d.organization,d.books
            FROM device_credential d JOIN canonical_user u ON u.id=d.account JOIN sign_in_provider p ON p.id=d.provider
            JOIN identity_binding b ON b.user_id=d.account AND b.provider_id=d.provider AND b.issuer=d.issuer AND b.subject=d.subject
            WHERE d.id=$1 AND d.secret_digest=$2 AND d.protocol=$3 AND d.revoked_at IS NULL
              AND ($4::text IS NULL OR $4=ANY(d.books)) AND NOT pg_is_in_recovery()
              AND u.enabled AND u.session_generation=d.account_generation AND p.revision=d.provider_revision AND b.enabled
              AND (NOT EXISTS (SELECT FROM organization_auth_policy WHERE organization_id=d.organization AND restricted)
                   OR EXISTS (SELECT FROM organization_provider WHERE organization_id=d.organization AND provider_id=d.provider))
            FOR SHARE OF d").bind(input.id).bind(digest.as_slice()).bind(input.protocol.name())
            .bind(&input.book).fetch_optional(&mut *tx).await?;
        let recorded = match &row {
            Some((account,org,_)) if input.route.is_some() && !input.recheck => {
                audit(&mut tx,input.id,*account,org,"use").await?;
                true
            }
            row if input.recheck && (input.refused || row.is_none()) => {
                sqlx::query("INSERT INTO device_credential_event (credential,account,organization,action)
                    SELECT id,account,organization,'refuse' FROM device_credential WHERE id=$1 AND secret_digest=$2 AND protocol=$3")
                    .bind(input.id).bind(digest.as_slice()).bind(input.protocol.name()).execute(&mut *tx).await?;
                true
            }
            _ => false,
        };
        // The row lock alone makes PostgreSQL write to its log, and a commit would wait until the disk has it. Nothing
        // is lost with a rollback here, and it holds the lock for just as long.
        if recorded { tx.commit().await? } else { tx.rollback().await? }
        Ok(row)
    }.await;
    let (account, organization, books) = match result {
        Ok(Some(row)) => row,
        Ok(None) => return unauthorized(),
        Err(error) => {
            let code = error.as_database_error().and_then(|value| value.code());
            eprintln!(
                "Connected-device credential verification database failure ({})",
                code.as_deref().unwrap_or("driver")
            );
            return unavailable();
        }
    };
    let now = Utc::now().timestamp();
    let expiration = (now + 5).min(claims.exp);
    if expiration <= now {
        return unauthorized();
    }
    let Some(route) = input.route.filter(|_| !input.refused) else {
        return response(StatusCode::OK, json!({"organization":organization}));
    };
    let mut header = Header::new(Algorithm::EdDSA);
    header.kid = key_id.clone();
    match encode(
        &header,
        &json!({
            "iss":issuer,"aud":"fp.authorization","sub":account,"jti":Uuid::new_v4(),"iat":now,"nbf":now,"exp":expiration,
            "scope":"authorization:check","organization_id":organization,"action":route.action,"resource_owner":route.owner,
            "resource_type":"platform.route","resource_id":route.id,"capability_version":"1.0.0","delegated_by":claims.iss,
            "device_protocol":input.protocol.name(),"device_books":books
        }),
        key,
    ) {
        Ok(proof) => response(
            StatusCode::OK,
            json!({"proof":proof,"organization":organization}),
        ),
        Err(_) => unavailable(),
    }
}

async fn audit(
    db: &mut sqlx::PgConnection,
    id: Uuid,
    account: Uuid,
    org: &str,
    action: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query("INSERT INTO device_credential_event (credential,account,organization,action) VALUES ($1,$2,$3,$4)")
        .bind(id).bind(account).bind(org).bind(action).execute(db).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{Protocol, Route};

    #[test]
    fn webdav_is_a_separate_device_protocol() {
        for (text, name) in [("\"carddav\"", "carddav"), ("\"caldav\"", "caldav"), ("\"webdav\"", "webdav")] {
            assert_eq!(serde_json::from_str::<Protocol>(text).unwrap().name(), name);
        }
        assert_eq!(Protocol::default().name(), "carddav");
        assert!(serde_json::from_str::<Protocol>("\"WebDAV\"").is_err() && serde_json::from_str::<Protocol>("\"dav\"").is_err());
    }

    fn route(owner: &str, action: &str, id: &str) -> Route {
        Route { owner: owner.into(), action: action.into(), id: id.into() }
    }

    #[test]
    fn a_device_route_may_belong_to_any_plugin_namespace() {
        assert!(route("org.fuzzypeanut.contacts", "org.fuzzypeanut.contacts.personal", "personal").valid());
        assert!(route("org.fuzzypeanut.calendar", "org.fuzzypeanut.calendar.personal", "personal").valid());
    }

    #[test]
    fn a_device_route_permission_must_be_its_owner_s() {
        assert!(!route("org.fuzzypeanut.contacts", "org.fuzzypeanut.calendar.personal", "personal").valid());
        assert!(!route("org.fuzzypeanut.contacts", "org.fuzzypeanut.contactsx.personal", "personal").valid());
        assert!(!route("org.fuzzypeanut.contacts", "org.fuzzypeanut.contacts.", "personal").valid());
        assert!(!route("org.fuzzypeanut.contacts", "org.fuzzypeanut.contacts", "personal").valid());
        assert!(!route("org.fuzzypeanut.contacts", "org.fuzzypeanut.contacts.personal", "").valid());
        assert!(!route("org example", "org example.personal", "personal").valid());
    }
}
