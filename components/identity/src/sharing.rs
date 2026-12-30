use std::collections::HashSet;

use axum::body::Bytes;

use super::*;

const SCOPE: &str = "identity:project-sharing-account-names";
const MAX_ACCOUNTS: usize = 100;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct AccountNames {
    account_ids: Vec<Uuid>,
    query: Option<String>,
    #[serde(default)]
    email: bool,
    #[serde(default)]
    username: bool,
    /// How often each account was disabled before (PRD 0103).
    #[serde(default)]
    disabled_count: bool,
}

impl AccountNames {
    fn valid(&self) -> bool {
        !self.account_ids.is_empty()
            && self.account_ids.len() <= if self.query.is_some() { 5000 } else { MAX_ACCOUNTS }
            && self.query.as_ref().is_none_or(|query| {
                query.trim() == query && (2..=128).contains(&query.chars().count())
                    && !query.chars().any(char::is_control)
            })
            && self.account_ids.iter().all(|id| !id.is_nil())
            && self.account_ids.iter().collect::<HashSet<_>>().len() == self.account_ids.len()
    }
}

pub(super) async fn account_names(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else {
        return unavailable();
    };
    let claims = match app.trust.verify(&app.db, &headers, SCOPE).await {
        Ok(Some(claims)) if claims.iss == "fp.authorization" && claims.sub == claims.iss
            && claims.exp.saturating_sub(claims.iat) <= 5 => claims,
        Ok(_) => return unauthorized(),
        Err(_) => return unavailable(),
    };
    let digest = URL_SAFE_NO_PAD.encode(Sha256::digest(&bytes));
    if claims.account_command_digest.as_deref() != Some(digest.as_str()) {
        return unauthorized();
    }
    let Some(expires) = DateTime::from_timestamp(claims.exp, 0) else {
        return unauthorized();
    };
    let Ok(request) = serde_json::from_slice::<AccountNames>(&bytes) else {
        return invalid();
    };
    if !request.valid() {
        return invalid();
    }
    // Consume the proof even if the requested IDs have no enabled accounts.
    let result = sqlx::query_scalar::<_, Value>(
        "WITH admitted AS (
            INSERT INTO consumed_proof (workload,jti,expires_at)
            SELECT $1,$2,$3 WHERE clock_timestamp() < $3 AND NOT pg_is_in_recovery()
            ON CONFLICT DO NOTHING RETURNING 1
         )
         SELECT COALESCE((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
               'id',id,'displayName',display_name,'email',email,'username',username,
               'disabledCount',CASE WHEN $8 THEN disabled_count END))
                    ORDER BY lower(display_name),id) FROM (
               SELECT id,display_name,disabled_count, CASE WHEN $6 THEN directory_email END AS email,
                      CASE WHEN $7 THEN directory_username END AS username
               FROM canonical_user WHERE enabled AND id=ANY($4)
                 AND ($5::text IS NULL OR strpos(lower(display_name),lower($5))>0
                   OR ($6 AND strpos(lower(directory_email),lower($5))>0)
                   OR ($7 AND strpos(lower(directory_username),lower($5))>0))
               ORDER BY lower(display_name),id LIMIT CASE WHEN $5::text IS NULL THEN 100 ELSE 50 END
             ) visible), '[]'::jsonb)
         FROM admitted",
    )
    .bind(&claims.iss)
    .bind(&claims.jti)
    .bind(expires)
    .bind(&request.account_ids)
    .bind(&request.query)
    .bind(request.email)
    .bind(request.username)
    .bind(request.disabled_count)
    .fetch_optional(&app.db)
    .await;
    match result {
        Ok(Some(accounts)) => response(StatusCode::OK, json!({"accounts": accounts})),
        Ok(None) => unauthorized(),
        Err(_) => unavailable(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn projection_requires_a_bounded_unique_batch_of_canonical_ids() {
        let id = Uuid::new_v4();
        for account_ids in [vec![], vec![id, id], vec![Uuid::nil()], (0..101).map(|_| Uuid::new_v4()).collect()] {
            assert!(!AccountNames { account_ids, query: None, email: false, username: false, disabled_count: false }.valid());
        }
        assert!(AccountNames { account_ids: (0..100).map(|_| Uuid::new_v4()).collect(), query: None, email: false, username: false, disabled_count: false }.valid());
    }
}
