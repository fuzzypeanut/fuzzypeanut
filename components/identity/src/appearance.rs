use super::*;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Command {
    handle: String,
    change: Option<Change>,
    member: Option<Member>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Member {
    organization: String,
    allow_overrides: bool,
    request_id: Option<Uuid>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Change {
    revision: i64,
    preferences: Value,
}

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

fn valid_theme(theme: &Value) -> bool {
    theme.as_object().is_some_and(|v| {
        v.keys().all(|key| matches!(key.as_str(), "schemaVersion" | "name" | "light" | "dark" | "font"))
            && v.get("schemaVersion").and_then(Value::as_u64) == Some(1)
            && v.get("name").and_then(Value::as_str).is_some_and(|name| bounded(name, 80) && name.trim() == name)
            && v.get("font").is_none_or(|font| matches!(font.as_str(),Some("system" | "sans" | "serif")))
            && valid_palette(&theme["light"], ["#ffffff", "#f5f7f9", "#e1efeb"])
            && valid_palette(&theme["dark"], ["#182329", "#111b20", "#203c37"])
    })
}

fn valid_navigation(value: &Value) -> bool {
    value.as_object().is_some_and(|v| v.len() == 2 && value["collapsed"].is_boolean()
        && value["expanded"].as_array().is_some_and(|items| {
            let mut seen = std::collections::HashSet::new();
            items.len() <= 100 && items.iter().all(|item| item.as_str().is_some_and(|id|
                identifier(id) && seen.insert(id)))
        }))
}

fn valid_preferences(value: &Value, scoped: bool) -> bool {
    value.as_object().is_some_and(|v| (v.len() == 5
        || (scoped && v.len() == 6 && valid_navigation(&value["navigation"])))
        && matches!(value["appearance"].as_str(),Some("system" | "light" | "dark"))
        && matches!(value["density"].as_str(),Some("standard" | "compact" | "comfortable"))
        && matches!(value["font"].as_str(),Some("system" | "sans" | "serif"))
        && match value["selected"].as_str() {
            Some("default" | "ocean") => v.get("custom").is_some_and(Value::is_null),
            Some("custom") => valid_theme(&value["custom"]),
            _ => false,
        })
}

pub(crate) async fn preferences(State(app): State<Arc<App>>, headers: HeaderMap, body: axum::body::Bytes) -> Response {
    let Ok(_permit) = app.capacity.try_acquire() else { return unavailable() };
    let claims = match app.trust.verify(&app.db, &headers, "identity:appearance").await {
        Ok(Some(claims)) => claims,
        Ok(None) => return unauthorized(),
        Err(_) => return unavailable(),
    };
    let digest = URL_SAFE_NO_PAD.encode(Sha256::digest(&body));
    if claims.account_command_digest.as_deref() != Some(digest.as_str()) { return unauthorized(); }
    let Ok(command) = serde_json::from_slice::<Command>(&body) else { return invalid() };
    let Some(handle) = session_digest(&command.handle) else { return unauthorized() };
    let organization = command.member.as_ref().map(|member| member.organization.as_str());
    if organization.is_some_and(|org| !identifier(org)) { return invalid(); }
    let actor = match current_session(&app.db, handle, organization).await {
        Ok(Some((actor, _, _))) if Utc::now().timestamp() < claims.exp => actor,
        Ok(_) => return unauthorized(),
        Err(_) => return unavailable(),
    };
    if let Some(change) = command.change {
        if !(0..9_007_199_254_740_991).contains(&change.revision)
            || !valid_preferences(&change.preferences, command.member.is_some()) { return invalid(); }
        let content = change.preferences.to_string();
        if let Some(member) = command.member {
            let Some(request_id) = member.request_id else { return invalid() };
            return match sqlx::query_scalar::<_, Option<i64>>(
                "SELECT write_member_appearance($1,$2,$3,$4,$5,$6::jsonb,$7,$8)")
                .bind(handle.as_slice()).bind(actor).bind(member.organization).bind(change.revision)
                .bind(request_id).bind(content).bind(member.allow_overrides).bind(claims.exp)
                .fetch_one(&app.db).await {
                Ok(Some(0)) => failure(StatusCode::CONFLICT, "APPEARANCE_CONFLICT"),
                Ok(Some(revision)) => response(StatusCode::OK, json!({"revision":revision,"preferences":change.preferences})),
                Ok(None) => failure(StatusCode::FORBIDDEN, "ACCESS_DENIED"),
                Err(_) => unavailable(),
            };
        }
        let changed = if change.revision == 0 {
            sqlx::query_scalar::<_, i64>("INSERT INTO account_appearance(account, revision, preferences)
                SELECT user_id, 1, $2::jsonb FROM current_platform_session WHERE digest=$1
                ON CONFLICT (account) DO NOTHING RETURNING revision")
                .bind(handle.as_slice()).bind(content).fetch_optional(&app.db).await
        } else {
            sqlx::query_scalar::<_, i64>("UPDATE account_appearance SET revision=revision+1, preferences=$3::jsonb
                WHERE account=(SELECT user_id FROM current_platform_session WHERE digest=$1) AND revision=$2 RETURNING revision")
                .bind(handle.as_slice()).bind(change.revision).bind(content).fetch_optional(&app.db).await
        };
        match changed {
            Ok(Some(revision)) => return response(StatusCode::OK, json!({"revision":revision,"preferences":change.preferences})),
            Err(_) => return unavailable(),
            Ok(None) => return failure(StatusCode::CONFLICT, "APPEARANCE_CONFLICT"),
        }
    }
    let result = if let Some(member) = command.member {
        if member.request_id.is_some() { return invalid(); }
        sqlx::query_as::<_,(i64,String)>("SELECT revision,preferences::text FROM member_appearance
            WHERE account=$1 AND organization_id IN ($2,'') ORDER BY revision DESC LIMIT 1")
            .bind(actor).bind(member.organization).fetch_optional(&app.db).await
    } else {
        sqlx::query_as::<_,(i64,String)>("SELECT revision, preferences::text FROM account_appearance WHERE account=$1")
            .bind(actor).fetch_optional(&app.db).await
    };
    match result {
        Ok(Some((revision, preferences))) => match serde_json::from_str::<Value>(&preferences) {
            Ok(value) => response(StatusCode::OK, json!({"revision":revision,"preferences":value})),
            Err(_) => unavailable(),
        },
        Ok(None) => response(StatusCode::OK, json!({"revision":0,"preferences":null})),
        Err(_) => unavailable(),
    }
}
