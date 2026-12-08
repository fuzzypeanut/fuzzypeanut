use super::*;
use serde::Deserialize;

fn luminance(color: &str) -> Option<f64> {
    if color.len() != 7 || !color.starts_with('#') || !color.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit) { return None; }
    let channel = |index| {
        let value = u8::from_str_radix(&color[index..index+2], 16).ok()? as f64 / 255.0;
        Some(if value <= 0.04045 { value / 12.92 } else { ((value + 0.055) / 1.055).powf(2.4) })
    };
    Some(channel(1)? * 0.2126 + channel(3)? * 0.7152 + channel(5)? * 0.0722)
}

fn contrast(first: &str, second: &str) -> bool {
    match (luminance(first), luminance(second)) {
        (Some(a), Some(b)) => (a.max(b) + 0.05) / (a.min(b) + 0.05) >= 4.5,
        _ => false,
    }
}

fn valid_palette(value: &Value, surfaces: [&str; 3]) -> bool {
    value.as_object().is_some_and(|v| v.len() == 2
        && v.get("accent").and_then(Value::as_str).zip(v.get("onAccent").and_then(Value::as_str))
            .is_some_and(|(accent, on_accent)| contrast(accent, on_accent)
                && surfaces.iter().all(|surface| contrast(accent, surface))))
}

pub(crate) fn valid_theme(theme: &Value) -> bool {
    theme.as_object().is_some_and(|v| {
        v.keys().all(|key| matches!(key.as_str(), "schemaVersion" | "name" | "light" | "dark" | "font"))
            && v.get("schemaVersion").and_then(Value::as_u64) == Some(1)
            && v.get("name").and_then(Value::as_str).is_some_and(|name| policy::bounded(name, 80) && name.trim() == name)
            && v.get("font").is_none_or(|font| matches!(font.as_str(),Some("system" | "sans" | "serif")))
            && valid_palette(&theme["light"], ["#ffffff", "#f5f7f9", "#e1efeb"])
            && valid_palette(&theme["dark"], ["#182329", "#111b20", "#203c37"])
    })
}


#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Organization {
    organization: String,
}

pub(crate) async fn current(State(app): State<Arc<App>>, headers: HeaderMap,
    axum::extract::Query(query): axum::extract::Query<Organization>) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let claims = match app.trust.verify(&app.db, &headers, "authorization:list-organizations").await {
        Ok(Some(claims)) => claims,
        Ok(None) => return failure(StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED"),
        Err(_) => return unavailable(),
    };
    let Ok(actor) = Uuid::parse_str(&claims.sub) else {
        return failure(StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED");
    };
    match sqlx::query_scalar::<_, Option<Value>>("SELECT appearance FROM organization_policy
        WHERE organization_id=$1 AND snapshot->'members' ? $2 AND NOT pg_is_in_recovery()")
        .bind(&query.organization).bind(actor.to_string()).fetch_optional(&app.db).await {
        Ok(Some(value)) if Utc::now().timestamp() < claims.exp =>
            response(StatusCode::OK, value.unwrap_or_else(|| json!({"branding":null,"allowOverrides":true}))),
        Ok(_) => failure(StatusCode::FORBIDDEN, "ACCESS_DENIED"),
        Err(_) => unavailable(),
    }
}
