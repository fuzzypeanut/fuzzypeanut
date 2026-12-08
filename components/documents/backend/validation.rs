use std::collections::HashMap;
use serde_json::{Map, Value};

const MAX_NODES: usize = 100_000;
const MAX_IMAGE_BYTES: usize = 15 * 1024 * 1024;

fn allowed_fields(object: &Map<String, Value>, keys: &[&str]) -> bool {
    object.keys().all(|key| keys.contains(&key.as_str()))
}

fn short_text(value: &Value, limit: usize) -> bool {
    value.as_str().is_some_and(|text| text.len() <= limit && !text.contains('\0'))
}

fn number(value: &Value, minimum: f64, maximum: f64) -> bool {
    value.as_f64().is_some_and(|n| (minimum..=maximum).contains(&n))
}

fn color(value: &Value) -> bool {
    value.as_str().is_some_and(|text| {
        if text.len() > 80 || text.is_empty() { return false; }
        if let Some(hex) = text.strip_prefix('#') {
            return [3, 4, 6, 8].contains(&hex.len()) && hex.bytes().all(|b| b.is_ascii_hexdigit());
        }
        if text.bytes().all(|b| b.is_ascii_alphabetic()) { return true; }
        ["rgb(", "rgba(", "hsl(", "hsla("].into_iter().any(|prefix| {
            text.strip_prefix(prefix).and_then(|tail| tail.strip_suffix(')'))
                .is_some_and(|args| !args.is_empty() && args.bytes().all(|b| b.is_ascii_digit() || b" %.,/".contains(&b)))
        })
    })
}

fn choice(value: &Value, values: &[&str]) -> bool {
    value.as_str().is_some_and(|text| values.contains(&text))
}

fn image(value: &Value) -> bool {
    let Some((mime, data)) = value.as_str().and_then(|source| source.split_once(";base64,")) else { return false; };
    if mime != "data:image/png" || data.len() > MAX_IMAGE_BYTES.div_ceil(3) * 4 { return false; }
    let decoded = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, data);
    decoded.is_ok_and(|data| {
        if data.len() > MAX_IMAGE_BYTES || !data.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR") {
            return false;
        }
        let Some(dimensions) = data.get(16..24) else { return false; };
        let width = u32::from_be_bytes(dimensions[0..4].try_into().expect("four PNG width bytes"));
        let height = u32::from_be_bytes(dimensions[4..8].try_into().expect("four PNG height bytes"));
        (1..=6000).contains(&width) && (1..=6000).contains(&height)
            && u64::from(width) * u64::from(height) <= 16_000_000
    })
}

fn page(value: &Value) -> bool {
    value.as_object().is_some_and(|obj| obj.iter().all(|(key, value)| match key.as_str() {
        "size" => choice(value, &["letter","legal","tabloid","statement","executive","a3","a4","a5","b5"]),
        "orientation" => choice(value, &["portrait","landscape"]),
        "color" => color(value),
        "margins" => value.as_object().is_some_and(|obj| allowed_fields(obj, &["left","right","top","bottom"])
            && obj.values().all(|n| number(n, 0.0, 1000.0))),
        _ => false,
    }))
}

fn header_footer(value: &Value) -> bool {
    value.as_object().is_some_and(|obj| obj.iter().all(|(key, value)| match key.as_str() {
        "header" | "footer" | "firstHeader" | "firstFooter" =>
            value.as_object().is_some_and(|obj| allowed_fields(obj, &["left","center","right"])
                && obj.values().all(|text| short_text(text, 1000))),
        "differentFirstPage" => value.is_boolean(),
        "startNumber" => value.as_u64().is_some_and(|number| number <= 100_000),
        "headerMargin" | "footerMargin" => number(value, 0.0, 1000.0),
        _ => false,
    }))
}

fn safe_link(value: &Value) -> bool {
    value.as_str().is_some_and(|text| text.len() <= 2048 && !text.chars().any(char::is_control) &&
        (text.starts_with('#') || ["https:", "http:", "mailto:", "tel:"].iter().any(|scheme| text.starts_with(scheme))))
}

fn attributes(kind: &str, value: &Value) -> bool {
    value.as_object().is_some_and(|obj| obj.iter().all(|(key, value)| match (kind, key.as_str()) {
        ("doc", "page") => page(value),
        ("doc", "headerFooter") => header_footer(value),
        ("paragraph", "style") => choice(value, &["normal","title","subtitle","h1","h2","h3","h4","h5","h6"]),
        ("paragraph", "align") => value.is_null() || choice(value, &["left","right","center","justify"]),
        ("paragraph", "indent" | "firstIndent" | "rightIndent" | "spaceBefore" | "spaceAfter") =>
            value.is_null() || number(value, -2000.0, 2000.0),
        ("paragraph", "lineHeight") => value.is_null() || number(value, 0.5, 10.0),
        ("image", "src") => image(value),
        ("image", "alt" | "title") | ("link", "title") => value.is_null() || short_text(value, 2048),
        ("image", "width" | "height") => value.is_null() || number(value, 1.0, 10_000.0),
        ("image", "wrap") => choice(value, &["inline","left","right","block"]),
        ("bullet_list" | "ordered_list", "listStyle") => short_text(value, 32)
            && value.as_str().is_some_and(|name| name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')),
        ("ordered_list", "order") => value.as_u64().is_some_and(|order| order <= 100_000),
        ("list_item", "checked") => value.is_boolean(),
        ("table_cell" | "table_header", "colspan" | "rowspan") => value.as_u64().is_some_and(|n| (1..=100).contains(&n)),
        ("table_cell" | "table_header", "colwidth") => value.is_null() || value.as_array()
            .is_some_and(|widths| widths.len() <= 100 && widths.iter().all(|width| number(width, 1.0, 10_000.0))),
        ("table_cell" | "table_header", "background") => value.is_null() || color(value),
        ("reviewChange", "id") => value.as_str().is_some_and(|id| id.len() == 17 && id.starts_with('s') && id[1..].bytes().all(|b| b.is_ascii_hexdigit())),
        ("reviewChange", "actor") => value.as_str().and_then(|id| uuid::Uuid::parse_str(id).ok()).is_some_and(|id| !id.is_nil()),
        ("reviewChange", "time") => value.as_u64().is_some_and(|time| time <= 253_402_300_799_999),
        ("reviewChange", "kind") => choice(value, &["insertion","deletion"]),
        ("reviewChange", "source") => value.is_null() || short_text(value, 256),
        ("link", "href") => safe_link(value),
        ("fontFamily", "family") => short_text(value, 64) && value.as_str()
            .is_some_and(|text| text.bytes().all(|b| b.is_ascii_alphanumeric() || b" -".contains(&b))),
        ("fontSize", "size") => number(value, 1.0, 400.0),
        ("color" | "highlight", "color") => color(value),
        _ => false,
    }))
}

const BLOCKS: &[&str] = &["paragraph","horizontal_rule","bullet_list","ordered_list","table","page_break"];
const INLINE: &[&str] = &["text","hard_break","image"];
const MARKS: &[&str] = &["link","bold","italic","underline","strike","superscript","subscript","fontFamily","fontSize","color","highlight","reviewChange"];

fn nodes(value: &Value, allowed: &[&str], depth: usize, count: &mut usize) -> bool {
    *count += 1;
    if depth > 48 || *count > MAX_NODES { return false; }
    let Some(object) = value.as_object() else { return false; };
    let Some(kind) = object.get("type").and_then(Value::as_str) else { return false; };
    if !allowed.contains(&kind) || !allowed_fields(object, &["type","attrs","content","marks","text"])
        || object.get("attrs").is_some_and(|value| !attributes(kind, value)) { return false; }
    if kind == "image" && value["attrs"]["src"].is_null() || kind == "link" && value["attrs"]["href"].is_null() {
        return false;
    }
    if MARKS.contains(&kind) {
        return allowed_fields(object, &["type","attrs"]) && (kind != "reviewChange" ||
            ["id","actor","time","kind"].iter().all(|key| !value["attrs"][key].is_null()));
    }
    if object.get("marks").is_some_and(|marks| !INLINE.contains(&kind) || !marks.as_array()
        .is_some_and(|marks| marks.len() <= 12 && marks.iter().all(|mark| nodes(mark, MARKS, depth + 1, count)) &&
            marks.iter().filter(|mark| mark["type"] == "reviewChange").count() <= usize::from(kind == "text"))) {
        return false;
    }
    if kind == "text" {
        return object.get("content").is_none() && object.get("text").is_some_and(|text| short_text(text, crate::MAX_CONTENT));
    }
    if object.contains_key("text") { return false; }
    let children: &[&str] = match kind {
        "doc" | "list_item" | "table_cell" | "table_header" => BLOCKS,
        "paragraph" => INLINE,
        "bullet_list" | "ordered_list" => &["list_item"],
        "table" => &["table_row"],
        "table_row" => &["table_cell","table_header"],
        _ => &[],
    };
    match object.get("content") {
        None => matches!(kind, "paragraph" | "horizontal_rule" | "page_break" | "hard_break" | "image"),
        Some(content) => content.as_array().is_some_and(|items| !children.is_empty()
            && (kind == "paragraph" || !items.is_empty())
            && items.iter().all(|node| nodes(node, children, depth + 1, count))),
    }
}

pub(super) fn document(value: &Value) -> bool {
    nodes(value, &["doc"], 0, &mut 0)
}

// Review authorship is bound to the verified request actor. A collaborator may
// shorten, decide or reformat an existing change without claiming its authorship.
pub(super) fn review_transition(before: Option<&Value>, after: &Value, actor: uuid::Uuid) -> bool {
    fn collect<'a>(node: &'a Value, found: &mut HashMap<&'a str, (&'a Value, String)>) -> bool {
        if let Some(mark) = node["marks"].as_array().and_then(|marks| marks.iter().find(|mark| mark["type"] == "reviewChange")) {
            let attrs = &mark["attrs"];
            let Some(id) = attrs["id"].as_str() else { return false; };
            let entry = found.entry(id).or_insert_with(|| (attrs, String::new()));
            if entry.0 != attrs { return false; }
            entry.1.push_str(node["text"].as_str().unwrap_or_default());
        }
        node["content"].as_array().is_none_or(|content| content.iter().all(|child| collect(child, found)))
    }
    let mut previous = HashMap::new();
    let mut next = HashMap::new();
    if !before.is_none_or(|node| collect(node, &mut previous)) || !collect(after, &mut next) {
        return false;
    }
    next.into_iter().all(|(id, (attributes, text))| {
        let owned = attributes["actor"].as_str().and_then(|value| uuid::Uuid::parse_str(value).ok()) == Some(actor);
        match previous.get(id) {
            Some((old, previous_text)) => {
                let mut original = previous_text.chars();
                *old == attributes && (owned || text.chars().all(|character| original.any(|prior| prior == character)))
            },
            None => owned && (before.is_none() || attributes["source"].is_null()),
        }
    })
}
