use super::*;
use std::collections::HashSet;

const MAX_ROWS: u64 = 1_048_576;
const MAX_COLUMNS: u64 = 16_384;

fn required_array(value: &Value, max: usize) -> Result<&Vec<Value>,Fault> {
    value.as_array().filter(|items| items.len() <= max).ok_or(INVALID)
}
fn coordinate(value: &Value, max: u64) -> Result<u64,Fault> {
    value.as_u64().filter(|n| *n < max).ok_or(INVALID)
}
fn identifier(value: &Value) -> Result<&str,Fault> {
    value.as_str().filter(|value| !value.is_empty() && value.len()<=128 &&
        value.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c,'_'|'-'))).ok_or(INVALID)
}

pub(super) fn workbook(value: &Value) -> Result<(),Fault> {
    let root = value.as_object().ok_or(INVALID)?;
    if root.keys().any(|key| !matches!(key.as_str(),"format"|"version"|"title"|"sheets"|"names"|"activeSheet"))
        || value["format"]!="fuzzypeanut-sheets" || value["version"]!=1 { return Err(INVALID); }

    let mut remaining=4_000_000;
    safe_values(value,0,&mut remaining)?;
    let sheets=required_array(&value["sheets"],64)?;
    if sheets.is_empty() { return Err(INVALID); }
    let mut sheet_ids=HashSet::new();
    let mut sheet_names=HashSet::new();
    let mut cell_count=0;
    for sheet in sheets {
        let object=sheet.as_object().ok_or(INVALID)?;
        if object.len()!=4 || !sheet_ids.insert(identifier(&sheet["id"])?) { return Err(INVALID); }
        let name=sheet["name"].as_str().filter(|s| !s.trim().is_empty() && s.chars().count()<=128 && !s.chars().any(char::is_control)).ok_or(INVALID)?;
        if !sheet_names.insert(name.to_lowercase()) { return Err(INVALID); }
        let meta=sheet["meta"].as_object().ok_or(INVALID)?;
        for field in ["merges","condFormats","validations","charts","comments","rowSizes","colSizes","hiddenRows","hiddenCols"] {
            required_array(meta.get(field).ok_or(INVALID)?,20_000)?;
        }
        for axis in ["rows","cols"] {
            let maximum=if axis=="rows" {MAX_ROWS} else {MAX_COLUMNS};
            let dimension=coordinate(&sheet["meta"]["dims"][axis],maximum+1)?;
            if dimension==0 || coordinate(&sheet["meta"]["frozen"][axis],maximum+1)?>dimension { return Err(INVALID); }
        }
        if !sheet["meta"]["gridlines"].is_boolean() { return Err(INVALID); }
        let mut positions=HashSet::new();
        for cell in required_array(&sheet["cells"],450_000)? {
            let tuple=required_array(cell,3)?;
            if tuple.len()!=3 || !positions.insert((coordinate(&tuple[0],MAX_ROWS)?,coordinate(&tuple[1],MAX_COLUMNS)?)) { return Err(INVALID); }
            cell_count+=1;
            if cell_count>450_000 { return Err(INVALID); }
            let data=tuple[2].as_object().ok_or(INVALID)?;
            if data.keys().any(|key| !matches!(key.as_str(),"f"|"v"|"s"|"note")) { return Err(INVALID); }
            if data.get("f").is_some_and(|v| !v.as_str().is_some_and(|s| s.len()<=4096))
                || data.get("s").is_some_and(|v| !v.is_object())
                || data.get("note").is_some_and(|v| !v.is_string())
                || data.get("v").is_some_and(|v| v.is_array() || v.is_object()) { return Err(INVALID); }
        }
    }
    for name in required_array(&value["names"],4096)? {
        if !name["name"].is_string() || !sheet_ids.contains(identifier(&name["sheetId"])?) { return Err(INVALID); }
    }
    if let Some(active)=root.get("activeSheet") {
        if !sheet_ids.contains(identifier(active)?) { return Err(INVALID); }
    }
    Ok(())
}

fn safe_values(value: &Value, depth: usize, remaining: &mut usize) -> Result<(),Fault> {
    if depth>24 || *remaining==0 { return Err(INVALID); }
    *remaining-=1;
    match value {
        Value::Array(array) => {
            for item in array { safe_values(item,depth+1,remaining)?; }
        }
        Value::Object(map) => {
            if map.len()>20_000 { return Err(INVALID); }
            for (key,item) in map {
                if matches!(key.as_str(),"__proto__"|"constructor"|"prototype") { return Err(INVALID); }
                if matches!(key.as_str(),"color"|"fill"|"tabColor") && !item.is_null() {
                    check_color(item)?;
                }
                if key=="scale" {
                    for color in item.as_object().ok_or(INVALID)?.values() { check_color(color)?; }
                }
                if key=="colors" {
                    for color in required_array(item,64)? { check_color(color)?; }
                }
                if key=="font" && !item.as_str().is_some_and(|font| font.len()<=128 &&
                    font.chars().all(|c| c.is_alphanumeric() || matches!(c,' '|'-'|'_'|','))) { return Err(INVALID); }
                safe_values(item,depth+1,remaining)?;
            }
        }
        Value::String(text) if text.len()>32_768 || text.contains('\0') => return Err(INVALID),
        _ => {}
    }
    Ok(())
}

fn check_color(value: &Value) -> Result<(),Fault> {
    let color=value.as_str().ok_or(INVALID)?;
    if color.strip_prefix('#').is_some_and(|hex| matches!(hex.len(),3|4|6|8) && hex.bytes().all(|c|c.is_ascii_hexdigit())) {
        Ok(())
    } else { Err(INVALID) }
}
