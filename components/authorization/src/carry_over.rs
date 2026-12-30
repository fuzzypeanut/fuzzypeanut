//! PRD 0102: during an update, the installer gives the holders of a permission the ones that replace it in the new release.
//! The Registry decides from the signed packages what may be carried over. This checks it against the policy and the
//! ceiling, and migration 0029 makes the change. Only the operator's database credential can do it.
use crate::{identifier, policy::{self, Policy, Replacement, Scope}};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::{PgPool, types::Json};

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Carried {
    from: String,
    /// The route of the earlier permission that served what the new route serves.
    from_route_id: String,
    action: String,
    route_id: String,
}

/// Prints whether it was carried over. If not, nothing was changed and an administrator has to decide; that is no error.
pub async fn run(db: &PgPool, actor: &str, org: &str, plugin: &str, release: &str, replacements: &str) -> Result<()> {
    ensure!(identifier(actor) && policy::bounded(org, 128) && policy::permission(plugin) && identifier(release),
        "invalid operator, organization, plugin or release");
    let carried: Vec<Carried> = serde_json::from_str(replacements).context("invalid replacements")?;
    ensure!((1..=64).contains(&carried.len()), "1 to 64 replacements");
    let ceiling: Scope = serde_json::from_slice(&std::fs::read(std::env::var("FP_INSTALLATION_CEILING_FILE")?)?)?;
    ensure!(ceiling.valid_ceiling(), "invalid installation policy");
    let mut tx = db.begin().await?;
    let Json(policy): Json<Policy> = sqlx::query_scalar("SELECT snapshot FROM organization_policy WHERE organization_id=$1 FOR UPDATE")
        .bind(org).fetch_optional(&mut *tx).await?.context("unknown organization")?;
    let pairs: Vec<_> = carried.iter().map(|item| Replacement {from: item.from.clone(), action: item.action.clone(),
        route_id: item.route_id.clone()}).collect();
    let mut revision: Option<i64> = None;
    if policy.allows_carry_over(org, plugin, &pairs, &ceiling) {
        revision = sqlx::query_scalar("SELECT carry_permissions($1,$2,$3,$4,$5)").bind(org).bind(actor).bind(plugin)
            .bind(Json(&carried)).bind(release).fetch_one(&mut *tx).await?;
    }
    if revision.is_some() {
        let Json(updated): Json<Policy> = sqlx::query_scalar("SELECT snapshot FROM organization_policy WHERE organization_id=$1")
            .bind(org).fetch_one(&mut *tx).await?;
        ensure!(updated.valid(org), "invalid organization policy");
        tx.commit().await?;
    }
    println!("{}", json!({"carried":revision.is_some(), "revision":revision}));
    Ok(())
}
