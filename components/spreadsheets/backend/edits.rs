use super::*;
use sqlx::PgConnection;
use std::collections::{BTreeMap, HashSet};

pub(super) const CHECKPOINT_INTERVAL: i64 = 16;
const MAX_DELTA: usize = 512 * 1024;
const MAX_CELL_EDITS: usize = 10_000;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Delta {
    sheets: Option<Vec<SheetHeader>>,
    names: Option<Value>,
    active_sheet: Option<String>,
    title: Option<String>,
    cells: Vec<CellEdits>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SheetHeader {
    id: String,
    name: String,
    meta: Value,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CellEdits {
    sheet: String,
    entries: Vec<(u32,u32,Option<Value>)>,
}

pub(super) fn validate_delta(bytes: &[u8]) -> Result<Value, Fault> {
    if bytes.len() > MAX_DELTA {
        return Err(Fault(StatusCode::PAYLOAD_TOO_LARGE, "EDIT_LIMIT", "This edit is too large to save as one operation."));
    }
    serde_json::from_slice(bytes).map_err(|_| INVALID)
}

pub(super) fn apply(workbook: &mut Value, change: Value) -> Result<(), Fault> {
    let delta: Delta = serde_json::from_value(change).map_err(|_| INVALID)?;
    if delta.cells.len()>64 || delta.cells.iter().map(|edits| edits.entries.len()).sum::<usize>()>MAX_CELL_EDITS {
        return Err(INVALID);
    }
    if let Some(headers) = delta.sheets {
        if headers.is_empty() || headers.len()>64 { return Err(INVALID); }
        let current = workbook["sheets"].as_array_mut().ok_or(INVALID)?;
        let mut old: BTreeMap<_,_> = std::mem::take(current).into_iter()
            .filter_map(|mut sheet| Some((sheet["id"].as_str()?.to_owned(),sheet["cells"].take())))
            .collect();
        current.extend(headers.into_iter().map(|header| {
            let cells = old.remove(&header.id).unwrap_or_else(|| json!([]));
            json!({"id":header.id,"name":header.name,"meta":header.meta,"cells":cells})
        }));
    }
    let root = workbook.as_object_mut().ok_or(INVALID)?;
    if let Some(names) = delta.names { root.insert("names".into(), names); }
    if let Some(active) = delta.active_sheet {
        root.insert("activeSheet".into(),json!(active));
    }
    if let Some(title) = delta.title { root.insert("title".into(),json!(title)); }

    let sheets = workbook["sheets"].as_array_mut().ok_or(INVALID)?;
    let mut seen = HashSet::new();
    for edits in delta.cells {
        if edits.entries.is_empty() || !seen.insert(edits.sheet.clone()) { return Err(INVALID); }
        let sheet = sheets.iter_mut().find(|s| s["id"]==edits.sheet).ok_or(INVALID)?;
        let cells = sheet["cells"].as_array_mut().ok_or(INVALID)?;
        let mut indexed = BTreeMap::new();
        for mut value in std::mem::take(cells) {
            let row = value[0].as_u64().ok_or(INVALID)?;
            let col = value[1].as_u64().ok_or(INVALID)?;
            indexed.insert((row,col),value[2].take());
        }
        let mut positions = HashSet::new();
        for (row,col,data) in edits.entries {
            let key = (u64::from(row),u64::from(col));
            if key.0>=1_048_576 || key.1>=16_384 || !positions.insert(key) { return Err(INVALID); }
            if let Some(data) = data { indexed.insert(key,data); }
            else { indexed.remove(&key); }
        }
        cells.extend(indexed.into_iter().map(|((r,c),value)|json!([r,c,value])));
    }
    Ok(())
}

// Move one complete range into immutable history in the same transaction as its checkpoint.
pub(super) async fn compact(db: &mut PgConnection, tenant: &str, id: Uuid, checkpoint: i64,
    revision: i64) -> Result<(),Fault>
{
    let block=sqlx::query(
        "INSERT INTO workbook_edit_archive(organization,workbook_id,first_revision,last_revision,edits)
         SELECT $1,$2,min(revision),max(revision),jsonb_agg(to_jsonb(workbook_edit) - 'organization' - 'workbook_id' ORDER BY revision)
         FROM workbook_edit WHERE organization=$1 AND workbook_id=$2 AND revision>$3 AND revision<=$4
         HAVING count(*)=$4-$3",
    ).bind(tenant).bind(id).bind(checkpoint).bind(revision).execute(&mut *db).await?;
    if block.rows_affected()!=1 { return Err(UNAVAILABLE); }
    sqlx::query("DELETE FROM workbook_edit WHERE organization=$1 AND workbook_id=$2 AND revision>$3 AND revision<=$4")
        .bind(tenant).bind(id).bind(checkpoint).bind(revision).execute(db).await?;
    Ok(())
}

pub(super) async fn materialize(db: &mut PgConnection, tenant: &str, id: Uuid, base: i64,
    revision: i64, mut content: Value) -> Result<Value,Fault>
{
    if revision-base >= CHECKPOINT_INTERVAL || revision<base { return Err(UNAVAILABLE); }
    if base == revision { return Ok(content); }
    let entries: Vec<(i64,Value)> = sqlx::query_as(
        "SELECT revision,delta FROM workbook_edit_range($1,$2,$3,$4) ORDER BY revision",
    ).bind(tenant).bind(id).bind(base).bind(revision).fetch_all(db).await?;
    if entries.len() as i64 != revision-base { return Err(UNAVAILABLE); }
    for (offset,(number,delta)) in entries.into_iter().enumerate() {
        if number != base+offset as i64+1 { return Err(UNAVAILABLE); }
        apply(&mut content,delta).map_err(|_|UNAVAILABLE)?;
    }
    Ok(content)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn edit_replays_sparse_cells_and_structural_metadata() {
        let mut workbook = json!({"title":"Before","sheets":[{"id":"x","name":"X","meta":{},"cells":[[1,1,{"v":2}]]}]});
        let delta=json!({"title":"After","sheets":[{"id":"y","name":"Y","meta":{}},{"id":"x","name":"X","meta":{}}],
            "cells":[{"sheet":"x","entries":[[1,1,null],[0,0,{"f":"ROUND(1.5,0)"}]]},{"sheet":"y","entries":[[3,2,{"s":{"fill":"#ffffff"}}]]}]});
        assert!(apply(&mut workbook,delta.clone()).is_ok());
        assert_eq!(workbook["title"],"After");
        assert_eq!(workbook["sheets"][0]["cells"],json!([[3,2,{"s":{"fill":"#ffffff"}}]]));
        assert_eq!(workbook["sheets"][1]["cells"],json!([[0,0,{"f":"ROUND(1.5,0)"}]]));
        let expected=workbook.clone();
        assert!(apply(&mut workbook,delta).is_ok());
        assert_eq!(workbook,expected);
    }

    #[test]
    fn rejects_duplicate_and_out_of_range_positions() {
        for entries in [json!([[1,1,null],[1,1,{"v":9}]]),json!([[1048576,0,null]])] {
            let mut workbook=json!({"sheets":[{"id":"x","cells":[]}]});
            assert!(apply(&mut workbook,json!({"cells":[{"sheet":"x","entries":entries}]})).is_err());
        }
    }
}
