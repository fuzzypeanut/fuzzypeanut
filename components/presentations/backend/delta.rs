use super::*;
use sqlx::PgConnection;

pub(crate) async fn part_at(db: &mut PgConnection, org: &str, owner: Uuid, deck: Uuid, key: &str, rev: i64) -> Result<Option<Value>, Fault> {
    let body = sqlx::query_scalar::<_, Option<Value>>(
        "SELECT body FROM deck_part WHERE organization=$1 AND actor=$2 AND deck_id=$3
         AND part=$4 AND revision<=$5 ORDER BY revision DESC LIMIT 1",
    ).bind(org).bind(owner).bind(deck).bind(key).bind(rev)
     .fetch_optional(db).await?.flatten();
    Ok(body)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ObjectUpdate {
    pub(crate) id: String,
    pub(crate) value: Value,
}

pub(crate) fn merge_objects(base: Value, mut head: Value, changes: Vec<ObjectUpdate>) -> Result<Value, Fault> {
    if changes.is_empty() || changes.len()>256 { return Err(INVALID); }
    let from = base.get("elements").and_then(Value::as_array).ok_or(INVALID)?;
    let now = head.get_mut("elements").and_then(Value::as_array_mut).ok_or(STALE)?;
    let mut observed = std::collections::HashSet::new();
    for change in changes {
        if !super::decks::valid_object_id(&change.id) || !observed.insert(change.id.clone())
            || change.value.get("id").and_then(Value::as_str) != Some(change.id.as_str()) {
            return Err(INVALID);
        }
        let matches = |value: &Value| value.get("id").and_then(Value::as_str) == Some(&change.id);
        let before = from.iter().find(|value| matches(value)).ok_or(STALE)?;
        let current = now.iter_mut().find(|value| matches(value)).ok_or(STALE)?;
        if current != before { return Err(STALE); }
        *current = change.value;
    }
    Ok(head)
}
