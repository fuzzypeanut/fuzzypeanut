//! vCard text handling shared by CardDAV and export: validation of one submitted card, the stored original lines,
//! and rendering that keeps every original line the native model still agrees with (RFC 6352 §6.3.2.2, §8.5).
use crate::exchange::Row;
use crate::profile::{Label, Profile};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};

/// Largest accepted address object, advertised as CARDDAV:max-resource-size.
pub(crate) const MAX_BYTES: usize = 204_800;
const MAX_LINES: usize = 1000;

/// The submitted card minus BEGIN, END and VERSION, as unfolded logical lines.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Source {
    pub(crate) version: String,
    pub(crate) lines: Vec<String>,
}

/// Why a submitted card was refused. Each maps to one RFC 6352 §6.3.2.1 precondition.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Refusal {
    /// CARDDAV:valid-address-data
    Invalid,
    /// CARDDAV:supported-address-data
    Unsupported,
}

/// One parsed content line. Parameter names are upper case; quoted values lose their quotes.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Line<'a> {
    pub(crate) name: &'a str,
    pub(crate) params: Vec<(String, Vec<String>)>,
    pub(crate) value: &'a str,
}

impl Line<'_> {
    /// The property name without its group prefix, upper case.
    pub(crate) fn property(&self) -> String {
        self.name
            .rsplit('.')
            .next()
            .unwrap_or(self.name)
            .to_ascii_uppercase()
    }
    pub(crate) fn param(&self, name: &str) -> Option<&[String]> {
        self.params
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, values)| values.as_slice())
    }
}

/// Parse `[group.]name *(;param) : value`. Returns `None` for anything that is not a content line.
pub(crate) fn parse_line(line: &str) -> Option<Line<'_>> {
    let end = line.find([';', ':'])?;
    let name = &line[..end];
    if name.is_empty()
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.')
        || name.starts_with('.')
        || name.ends_with('.')
    {
        return None;
    }
    let mut params = Vec::new();
    let bytes = line.as_bytes();
    let mut index = end;
    while bytes[index] == b';' {
        index += 1;
        let start = index;
        while index < bytes.len() && !matches!(bytes[index], b'=' | b';' | b':') {
            index += 1;
        }
        let key = line[start..index].to_ascii_uppercase();
        if key.is_empty() || index >= bytes.len() {
            return None;
        }
        let mut values = Vec::new();
        if bytes[index] == b'=' {
            index += 1;
            loop {
                let mut value = String::new();
                if bytes.get(index) == Some(&b'"') {
                    let close = line[index + 1..].find('"')? + index + 1;
                    value.push_str(&line[index + 1..close]);
                    index = close + 1;
                } else {
                    let start = index;
                    while index < bytes.len() && !matches!(bytes[index], b',' | b';' | b':') {
                        if bytes[index] == b'"' {
                            return None;
                        }
                        index += 1;
                    }
                    value.push_str(&line[start..index]);
                }
                values.push(value);
                match bytes.get(index) {
                    Some(b',') => index += 1,
                    Some(b';' | b':') => break,
                    _ => return None,
                }
            }
            params.push((key, values));
        } else {
            // vCard 2.1 style bare parameter: `TEL;CELL:...` means TYPE=CELL.
            params.push(("TYPE".into(), vec![line[start..index].to_owned()]));
        }
    }
    if bytes.get(index) != Some(&b':') {
        return None;
    }
    Some(Line {
        name,
        params,
        value: &line[index + 1..],
    })
}

/// Validate one submitted card and keep its original lines. `Unsupported` covers a version other than 3.0 or 4.0;
/// everything else that is not exactly one well-formed card with a UID is `Invalid`.
pub(crate) fn split(text: &str) -> Result<Source, Refusal> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut lines: Vec<String> = Vec::new();
    for physical in text.split('\n') {
        let physical = physical.strip_suffix('\r').unwrap_or(physical);
        if let Some(rest) = physical.strip_prefix([' ', '\t']) {
            lines.last_mut().ok_or(Refusal::Invalid)?.push_str(rest);
        } else if !physical.is_empty() {
            if lines.len() == MAX_LINES {
                return Err(Refusal::Invalid);
            }
            lines.push(physical.to_owned());
        }
    }
    let (Some(first), Some(last)) = (lines.first(), lines.last()) else {
        return Err(Refusal::Invalid);
    };
    if lines.len() < 2
        || !first.eq_ignore_ascii_case("BEGIN:VCARD")
        || !last.eq_ignore_ascii_case("END:VCARD")
    {
        return Err(Refusal::Invalid);
    }
    let mut version = None;
    let mut uid = false;
    let mut kept = Vec::with_capacity(lines.len());
    for line in &lines[1..lines.len() - 1] {
        let parsed = parse_line(line).ok_or(Refusal::Invalid)?;
        match parsed.property().as_str() {
            "BEGIN" | "END" => return Err(Refusal::Invalid),
            "VERSION" => {
                if version.is_some() {
                    return Err(Refusal::Invalid);
                }
                version = Some(parsed.value.to_owned());
            }
            "UID" => {
                uid |= !parsed.value.trim().is_empty();
                kept.push(line.clone());
            }
            _ => kept.push(line.clone()),
        }
    }
    let version = version.ok_or(Refusal::Invalid)?;
    if version != "3.0" && version != "4.0" {
        return Err(Refusal::Unsupported);
    }
    if !uid {
        return Err(Refusal::Invalid);
    }
    Ok(Source {
        version,
        lines: kept,
    })
}

/// The UID of a validated card, unescaped, when it is acceptable as a resource identity.
pub(crate) fn uid(source: &Source) -> Option<String> {
    let line = source
        .lines
        .iter()
        .filter_map(|line| parse_line(line))
        .find(|line| line.property() == "UID")?;
    let value = unescape(line.value);
    (!value.trim().is_empty() && value.len() <= 255 && !value.chars().any(char::is_control))
        .then_some(value)
}

pub(crate) fn unescape(value: &str) -> String {
    unescape_parts(value, None).remove(0)
}

fn unescape_parts(value: &str, separator: Option<char>) -> Vec<String> {
    let mut parts = vec![String::new()];
    let mut escaped = false;
    for c in value.chars() {
        let part = parts.last_mut().expect("at least one part");
        if escaped {
            part.push(if matches!(c, 'n' | 'N') { '\n' } else { c });
            escaped = false;
        } else if c == '\\' {
            escaped = true;
        } else if Some(c) == separator {
            parts.push(String::new());
        } else {
            part.push(c);
        }
    }
    if escaped {
        parts.last_mut().expect("at least one part").push('\\');
    }
    parts
}

pub(crate) fn escape(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace('\n', "\\n")
        .replace(';', "\\;")
        .replace(',', "\\,")
}

fn label_name(label: &Label) -> &'static str {
    match label {
        Label::Home => "home",
        Label::Work => "work",
        Label::Mobile => "mobile",
        Label::Other => "other",
    }
}

/// The label import derives from a TYPE parameter.
fn line_label(line: &Line) -> &'static str {
    line.param("TYPE")
        .and_then(|values| {
            values
                .iter()
                .find_map(|value| match value.to_ascii_lowercase().as_str() {
                    "home" => Some("home"),
                    "work" => Some("work"),
                    "cell" | "mobile" => Some("mobile"),
                    _ => None,
                })
        })
        .unwrap_or("other")
}

fn clean(value: &str) -> String {
    value.trim().replace("\r\n", "\n")
}

fn categories(values: impl IntoIterator<Item = String>) -> String {
    let mut values: Vec<String> = values
        .into_iter()
        .map(|value| value.trim().to_owned())
        .collect();
    values.sort();
    values.dedup();
    values.join("\u{1}")
}

/// What a single original line contributes to the native model, in the same terms as `parse_vcard_import`.
/// `None` means the model does not hold the property, so the line is always kept.
pub(crate) fn projection(line: &str) -> Option<String> {
    let parsed = parse_line(line)?;
    let value = parsed.value;
    let key = match parsed.property().as_str() {
        "UID" => format!("UID\0{}", unescape(value)),
        "FN" => format!("FN\0{}", unescape(value).trim()),
        "N" => {
            let mut parts = unescape_parts(value, Some(';')).into_iter();
            let family = parts.next().unwrap_or_default();
            let given = parts.next().unwrap_or_default();
            format!("N\0{}\0{}", clean(&family), clean(&given))
        }
        "ORG" => format!(
            "ORG\0{}",
            clean(unescape_parts(value, Some(';')).join(" ").trim())
        ),
        "TITLE" => format!("TITLE\0{}", clean(&unescape(value))),
        "NOTE" => format!("NOTE\0{}", clean(&unescape(value))),
        "EMAIL" => format!(
            "EMAIL\0{}\0{}",
            line_label(&parsed),
            clean(&unescape(value))
        ),
        "TEL" => {
            format!(
                "TEL\0{}\0{}",
                line_label(&parsed),
                clean(&unescape(value.strip_prefix("tel:").unwrap_or(value)))
            )
        }
        "ADR" => {
            let joined: Vec<String> = unescape_parts(value, Some(';'))
                .into_iter()
                .filter(|part| !part.is_empty())
                .collect();
            format!(
                "ADR\0{}\0{}",
                line_label(&parsed),
                clean(&joined.join("\n"))
            )
        }
        "CATEGORIES" => format!(
            "CATEGORIES\0{}",
            categories(unescape_parts(value, Some(',')))
        ),
        "X-FP-LABELS" => format!(
            "X-FP-LABELS\0{}",
            categories(unescape_parts(value, Some(',')))
        ),
        _ => return None,
    };
    Some(key)
}

fn photo(pixels: &str) -> Option<String> {
    let pixels = STANDARD.decode(pixels).ok()?;
    let mut data = Vec::new();
    let mut encoder = png::Encoder::new(&mut data, 128, 128);
    encoder.set_color(png::ColorType::Rgb);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder.write_header().ok()?;
    writer.write_image_data(&pixels).ok()?;
    writer.finish().ok()?;
    Some(STANDARD.encode(data))
}

/// The modeled lines of a row, each with the projection an original line must have to stand in for it.
fn generated(
    row: &Row,
    uid: &str,
    version: &str,
    with_photo: bool,
    submitted: bool,
) -> Vec<(Option<String>, String)> {
    let empty = Profile::default();
    let profile = row.profile.as_ref().map(|value| &value.0).unwrap_or(&empty);
    let mut lines = Vec::new();
    let mut push = |key: Option<String>, name: &str, value: String| {
        if !value.is_empty() {
            lines.push((key, format!("{name}:{value}")));
        }
    };
    push(Some(format!("UID\0{uid}")), "UID", escape(uid));
    push(Some(format!("FN\0{}", row.name)), "FN", escape(&row.name));
    // A submitted card without a name keeps that form; native cards always carry N as vCard 3.0 requires.
    if !(submitted && profile.family_name.is_empty() && profile.given_name.is_empty()) {
        push(
            Some(format!(
                "N\0{}\0{}",
                profile.family_name, profile.given_name
            )),
            "N",
            format!(
                "{};{};;;",
                escape(&profile.family_name),
                escape(&profile.given_name)
            ),
        );
    }
    for (key, value) in [
        ("ORG", &profile.organization),
        ("TITLE", &profile.title),
        ("NOTE", &profile.notes),
    ] {
        push(Some(format!("{key}\0{value}")), key, escape(value));
    }
    push(
        Some(format!("EMAIL\0other\0{}", row.email)),
        "EMAIL",
        escape(&row.email),
    );
    push(
        Some(format!("TEL\0other\0{}", row.telephone)),
        "TEL",
        escape(&row.telephone),
    );
    for (key, list) in [
        ("EMAIL", &profile.emails),
        ("TEL", &profile.phones),
        ("ADR", &profile.addresses),
    ] {
        for entry in list {
            let label = match entry.label {
                Label::Home => "HOME",
                Label::Work => "WORK",
                Label::Mobile => "CELL",
                Label::Other => "OTHER",
            };
            let value = if key == "ADR" {
                format!(";;{};;;;", escape(&entry.value))
            } else {
                escape(&entry.value)
            };
            push(
                Some(format!(
                    "{key}\0{}\0{}",
                    label_name(&entry.label),
                    entry.value
                )),
                &format!("{key};TYPE={label}"),
                value,
            );
        }
    }
    for (key, list) in [("CATEGORIES", &row.groups), ("X-FP-LABELS", &row.labels)] {
        let value = list
            .iter()
            .map(|value| escape(value))
            .collect::<Vec<_>>()
            .join(",");
        push(
            Some(format!("{key}\0{}", categories(list.iter().cloned()))),
            key,
            value,
        );
    }
    if with_photo && let Some(data) = profile.photo.as_deref().and_then(photo) {
        if version == "4.0" {
            push(None, "PHOTO", format!("data:image/png;base64,{data}"));
        } else {
            push(None, "PHOTO;ENCODING=b;TYPE=PNG", data);
        }
    }
    lines
}

/// The card as unfolded logical lines, BEGIN to END. Original lines come first in their submitted order: unmodeled
/// ones always, modeled ones while the model still holds the same value. Model values without a surviving original
/// line follow. A submitted PHOTO takes the place of the generated one.
pub(crate) fn lines(row: &Row, uid: &str, with_photo: bool) -> Vec<String> {
    let source = row.vcard_source.as_ref().map(|value| &value.0);
    let version = source
        .map(|source| source.version.as_str())
        .unwrap_or("3.0");
    let has_photo = source.is_some_and(|source| {
        source
            .lines
            .iter()
            .any(|line| parse_line(line).is_some_and(|line| line.property() == "PHOTO"))
    });
    let mut generated = generated(
        row,
        uid,
        version,
        with_photo && !has_photo,
        source.is_some(),
    );
    let mut used = vec![false; generated.len()];
    let mut output = vec!["BEGIN:VCARD".to_owned(), format!("VERSION:{version}")];
    for line in source
        .map(|source| source.lines.as_slice())
        .unwrap_or_default()
    {
        match projection(line) {
            None => output.push(line.clone()),
            Some(key) => {
                if let Some(index) = generated
                    .iter()
                    .enumerate()
                    .position(|(i, (k, _))| !used[i] && k.as_deref() == Some(&key))
                {
                    used[index] = true;
                    output.push(line.clone());
                }
            }
        }
    }
    for (index, (_, line)) in generated.iter_mut().enumerate() {
        if !used[index] {
            output.push(std::mem::take(line));
        }
    }
    output.push("END:VCARD".to_owned());
    output
}

/// Fold one logical line at 75 octets (RFC 6350 §3.2) and terminate it with CRLF.
pub(crate) fn fold(output: &mut String, line: &str) {
    let mut size = 0;
    for c in line.chars() {
        if size + c.len_utf8() > 75 {
            output.push_str("\r\n ");
            size = 1;
        }
        output.push(c);
        size += c.len_utf8();
    }
    output.push_str("\r\n");
}

pub(crate) fn write(output: &mut String, row: &Row, uid: &str) {
    for line in lines(row, uid, true) {
        fold(output, &line);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::exchange::parse_vcard;

    fn row(text: &str) -> Row {
        let fields = parse_vcard(text)
            .ok()
            .expect("valid card")
            .pop()
            .expect("one card");
        let source = split(text).expect("valid card");
        Row {
            id: uuid::Uuid::nil(),
            name: fields.name,
            email: fields.email,
            telephone: fields.telephone,
            profile: fields.profile.map(sqlx::types::Json),
            groups: fields.groups.unwrap_or_default(),
            labels: fields.labels.unwrap_or_default(),
            original_uid: None,
            vcard_source: Some(sqlx::types::Json(source)),
        }
    }

    fn render(row: &Row) -> String {
        let mut output = String::new();
        write(&mut output, row, "u-1");
        output
    }

    const APPLE: &str = "BEGIN:VCARD\r\nVERSION:3.0\r\nPRODID:-//Apple Inc.//iOS 18.0//EN\r\nN:Doe;Jane;Q.;Dr.;PhD\r\n\
        FN:Jane Doe\r\nUID:u-1\r\nitem1.EMAIL;type=INTERNET;type=pref:jane@example.invalid\r\nitem1.X-ABLabel:_$!<Other>!$_\r\n\
        TEL;type=CELL;type=VOICE:+1 555 0100\r\nitem2.ADR;type=HOME:;;1 Main St;Springfield;IL;62701;USA\r\n\
        X-CUSTOM;X-PARAM=\"a:b\",c:keep\\, me\r\nCATEGORIES:Friends,Family\r\nEND:VCARD\r\n";

    #[test]
    fn vcard_lines_round_trip_is_octet_equal() {
        assert_eq!(render(&row(APPLE)), APPLE);
    }

    #[test]
    fn vcard_lines_keep_unrelated_lines_after_native_edit() {
        let mut edited = row(APPLE);
        edited.name = "Janet Doe".into();
        let output = render(&edited);
        assert!(output.contains("FN:Janet Doe\r\n") && !output.contains("FN:Jane Doe"));
        for kept in [
            "N:Doe;Jane;Q.;Dr.;PhD",
            "item1.EMAIL;type=INTERNET;type=pref:jane@example.invalid",
            "X-CUSTOM;X-PARAM=\"a:b\",c:keep\\, me",
            "item2.ADR;type=HOME:;;1 Main St;Springfield;IL;62701;USA",
            "PRODID:-//Apple Inc.//iOS 18.0//EN",
        ] {
            assert!(output.contains(kept), "{kept} missing from {output}");
        }
    }

    #[test]
    fn vcard_lines_replace_changed_values() {
        let mut edited = row(APPLE);
        edited.email = "new@example.invalid".into();
        edited.groups = vec!["Work".into()];
        let output = render(&edited);
        assert!(
            !output.contains("jane@example.invalid")
                && output.contains("EMAIL:new@example.invalid\r\n")
        );
        assert!(!output.contains("Friends") && output.contains("CATEGORIES:Work\r\n"));
    }

    #[test]
    fn vcard_lines_group_prefix_is_mapped_by_import() {
        let fields = parse_vcard(APPLE).ok().unwrap().pop().unwrap();
        assert_eq!(fields.email, "jane@example.invalid");
        assert_eq!(fields.profile.unwrap().addresses.len(), 1);
    }

    #[test]
    fn vcard_lines_version_four_is_kept() {
        let card = "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:u-1\r\nFN:Four\r\nN:;Four;;;\r\nKIND:individual\r\nEND:VCARD\r\n";
        assert_eq!(render(&row(card)), card);
    }

    #[test]
    fn vcard_lines_unnamed_card_is_octet_equal() {
        let card = "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:u-1\r\nFN:No Name Parts\r\nEND:VCARD\r\n";
        assert_eq!(render(&row(card)), card);
        let mut native = row(card);
        native.vcard_source = None;
        assert!(render(&native).contains("\r\nN:;;;;\r\n"));
    }

    #[test]
    fn vcard_lines_folded_input_is_unfolded() {
        let card = "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:u-1\r\nFN:Fold\r\nNOTE:one\r\n  two\r\nEND:VCARD\r\n";
        let source = split(card).unwrap();
        assert!(source.lines.contains(&"NOTE:one two".to_owned()));
    }

    #[test]
    fn vcard_lines_refusals() {
        let base = "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:x\r\nFN:A\r\nEND:VCARD\r\n";
        assert!(split(base).is_ok());
        assert_eq!(
            split(&base.replace("VERSION:3.0", "VERSION:2.1")),
            Err(Refusal::Unsupported)
        );
        assert_eq!(split(&base.replace("UID:x\r\n", "")), Err(Refusal::Invalid));
        assert_eq!(
            split(&base.replace("END:VCARD\r\n", "")),
            Err(Refusal::Invalid)
        );
        assert_eq!(split(&format!("{base}{base}")), Err(Refusal::Invalid));
        assert_eq!(
            split(&base.replace("VERSION:3.0\r\n", "")),
            Err(Refusal::Invalid)
        );
        assert_eq!(
            split(&base.replace("FN:A", "not a line")),
            Err(Refusal::Invalid)
        );
        let many = format!(
            "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:x\r\n{}END:VCARD\r\n",
            "NOTE:x\r\n".repeat(997)
        );
        assert_eq!(split(&many), Err(Refusal::Invalid));
        let most = format!(
            "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:x\r\n{}END:VCARD\r\n",
            "NOTE:x\r\n".repeat(996)
        );
        assert!(split(&most).is_ok());
    }

    #[test]
    fn vcard_lines_parse_parameters() {
        let line = parse_line("item1.TEL;TYPE=\"home,voice\";CELL;X-A=b:tel:+1").unwrap();
        assert_eq!(line.property(), "TEL");
        assert_eq!(line.param("type").unwrap(), ["home,voice".to_owned()]);
        assert_eq!(line.params[1], ("TYPE".to_owned(), vec!["CELL".to_owned()]));
        assert_eq!(line.value, "tel:+1");
        assert!(parse_line("NO VALUE").is_none() && parse_line(".X:y").is_none());
    }
}
