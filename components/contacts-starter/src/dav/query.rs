//! addressbook-query filters (RFC 6352 §10.5), the two required collations (§8.3) and address-data selection (§10.4).
use super::xml::{CARD_NS, Element};
use crate::vcard::{Line, parse_line};

const PROP_FILTERS: usize = 32;
const TEXT_MATCHES: usize = 8;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum QueryError {
    /// 400: malformed filter.
    Invalid,
    /// 403 CARDDAV:supported-collation.
    Collation,
    /// 403 CARDDAV:supported-filter.
    Filter,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Collation {
    Ascii,
    Unicode,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum MatchType {
    Equals,
    Contains,
    StartsWith,
    EndsWith,
}

#[derive(Debug)]
struct TextMatch {
    collation: Collation,
    negate: bool,
    kind: MatchType,
    value: String,
}

#[derive(Debug)]
struct ParamFilter {
    name: String,
    undefined: bool,
    text: Option<TextMatch>,
}

#[derive(Debug)]
struct PropFilter {
    name: String,
    all: bool,
    undefined: bool,
    texts: Vec<TextMatch>,
    params: Vec<ParamFilter>,
}

#[derive(Debug, Default)]
pub(crate) struct Filter {
    all: bool,
    props: Vec<PropFilter>,
}

fn test(element: &Element) -> Result<bool, QueryError> {
    match element.attr("test") {
        None | Some("anyof") => Ok(false),
        Some("allof") => Ok(true),
        Some(_) => Err(QueryError::Invalid),
    }
}

fn text_match(element: &Element, count: &mut usize) -> Result<TextMatch, QueryError> {
    *count += 1;
    if *count > TEXT_MATCHES {
        return Err(QueryError::Filter);
    }
    if !element.children.is_empty() {
        return Err(QueryError::Invalid);
    }
    let collation = match element.attr("collation") {
        None | Some("i;unicode-casemap") => Collation::Unicode,
        Some("i;ascii-casemap") => Collation::Ascii,
        Some(_) => return Err(QueryError::Collation),
    };
    let negate = match element.attr("negate-condition") {
        None | Some("no") => false,
        Some("yes") => true,
        Some(_) => return Err(QueryError::Invalid),
    };
    let kind = match element.attr("match-type") {
        None | Some("contains") => MatchType::Contains,
        Some("equals") => MatchType::Equals,
        Some("starts-with") => MatchType::StartsWith,
        Some("ends-with") => MatchType::EndsWith,
        Some(_) => return Err(QueryError::Invalid),
    };
    Ok(TextMatch {
        collation,
        negate,
        kind,
        value: prepare(collation, &element.text),
    })
}

fn name(element: &Element) -> Result<String, QueryError> {
    let name = element.attr("name").ok_or(QueryError::Invalid)?;
    if name.is_empty()
        || name.len() > 64
        || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return Err(QueryError::Invalid);
    }
    Ok(name.to_ascii_uppercase())
}

impl Filter {
    /// Parse CARDDAV:filter. A missing filter matches every card.
    pub(crate) fn parse(element: Option<&Element>) -> Result<Self, QueryError> {
        let Some(element) = element else {
            return Ok(Self::default());
        };
        let mut texts = 0;
        let mut props = Vec::new();
        for child in &element.children {
            if !child.is(CARD_NS, "prop-filter") {
                return Err(QueryError::Invalid);
            }
            if props.len() == PROP_FILTERS {
                return Err(QueryError::Filter);
            }
            let mut filter = PropFilter {
                name: name(child)?,
                all: test(child)?,
                undefined: false,
                texts: vec![],
                params: vec![],
            };
            for part in &child.children {
                match (part.ns.as_str(), part.name.as_str()) {
                    (CARD_NS, "is-not-defined") => filter.undefined = true,
                    (CARD_NS, "text-match") => filter.texts.push(text_match(part, &mut texts)?),
                    (CARD_NS, "param-filter") => {
                        let mut param = ParamFilter {
                            name: name(part)?,
                            undefined: false,
                            text: None,
                        };
                        for inner in &part.children {
                            match (inner.ns.as_str(), inner.name.as_str()) {
                                (CARD_NS, "is-not-defined")
                                    if param.text.is_none() && !param.undefined =>
                                {
                                    param.undefined = true
                                }
                                (CARD_NS, "text-match")
                                    if param.text.is_none() && !param.undefined =>
                                {
                                    param.text = Some(text_match(inner, &mut texts)?)
                                }
                                _ => return Err(QueryError::Invalid),
                            }
                        }
                        filter.params.push(param);
                    }
                    _ => return Err(QueryError::Invalid),
                }
            }
            if filter.undefined && (!filter.texts.is_empty() || !filter.params.is_empty()) {
                return Err(QueryError::Invalid);
            }
            props.push(filter);
        }
        Ok(Self {
            all: test(element)?,
            props,
        })
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.props.is_empty()
    }

    /// Whether the filter needs the generated PHOTO line to decide.
    pub(crate) fn mentions_photo(&self) -> bool {
        self.props.iter().any(|filter| filter.name == "PHOTO")
    }

    /// Evaluate against a card's unfolded logical lines.
    pub(crate) fn matches(&self, lines: &[String]) -> bool {
        if self.props.is_empty() {
            return true;
        }
        let parsed: Vec<Line> = lines.iter().filter_map(|line| parse_line(line)).collect();
        let check = |filter: &PropFilter| {
            let mut instances = parsed
                .iter()
                .filter(|line| line.property() == filter.name)
                .peekable();
            if filter.undefined {
                return instances.peek().is_none();
            }
            let tests = filter.texts.len() + filter.params.len();
            instances.any(|line| {
                if tests == 0 {
                    return true;
                }
                let value = crate::vcard::unescape(line.value);
                let mut results = filter
                    .texts
                    .iter()
                    .map(|text| text.matches(&value))
                    .chain(filter.params.iter().map(|param| param.matches(line)));
                if filter.all {
                    results.all(|ok| ok)
                } else {
                    results.any(|ok| ok)
                }
            })
        };
        if self.all {
            self.props.iter().all(check)
        } else {
            self.props.iter().any(check)
        }
    }
}

impl ParamFilter {
    fn matches(&self, line: &Line) -> bool {
        match (line.param(&self.name), &self.text) {
            (None, _) => self.undefined,
            (Some(_), _) if self.undefined => false,
            (Some(_), None) => true,
            (Some(values), Some(text)) => values.iter().any(|value| text.matches(value)),
        }
    }
}

impl TextMatch {
    fn matches(&self, value: &str) -> bool {
        let value = prepare(self.collation, value);
        let found = match self.kind {
            MatchType::Equals => value == self.value,
            MatchType::Contains => value.contains(&self.value),
            MatchType::StartsWith => value.starts_with(&self.value),
            MatchType::EndsWith => value.ends_with(&self.value),
        };
        found != self.negate
    }
}

/// The comparison form of a string. i;ascii-casemap folds only ASCII letters. i;unicode-casemap (RFC 5051) maps
/// each code point to its simple titlecase and then fully decomposes (NFKD).
fn prepare(collation: Collation, value: &str) -> String {
    match collation {
        Collation::Ascii => value.to_ascii_lowercase(),
        Collation::Unicode => {
            let mapper = icu_casemap::CaseMapper::new();
            let titled: String = value.chars().map(|c| mapper.simple_titlecase(c)).collect();
            icu_normalizer::DecomposingNormalizerBorrowed::new_nfkd()
                .normalize(&titled)
                .into_owned()
        }
    }
}

/// What a request's CARDDAV:address-data element asks for.
#[derive(Debug, Default)]
pub(crate) struct DataRequest {
    /// Requested vCard version; a card stored in another version cannot be converted.
    version: Option<String>,
    unsupported: bool,
    /// Property names to return and whether their values are omitted. `None` returns every property.
    props: Option<Vec<(String, bool)>>,
}

impl DataRequest {
    pub(crate) fn parse(element: &Element) -> Result<Self, QueryError> {
        let mut request = DataRequest::default();
        match element.attr("content-type") {
            None | Some("text/vcard") => {}
            Some(_) => request.unsupported = true,
        }
        match element.attr("version") {
            None => {}
            Some(version @ ("3.0" | "4.0")) => request.version = Some(version.to_owned()),
            Some(_) => request.unsupported = true,
        }
        if element.child(CARD_NS, "allprop").is_none() {
            let mut props = Vec::new();
            for child in element.all(CARD_NS, "prop") {
                let omitted = match child.attr("novalue") {
                    None | Some("no") => false,
                    Some("yes") => true,
                    Some(_) => return Err(QueryError::Invalid),
                };
                props.push((name(child)?, omitted));
            }
            if !props.is_empty() {
                request.props = Some(props);
            }
        }
        Ok(request)
    }

    /// The card text to return, or `None` when the stored version cannot be provided as requested.
    pub(crate) fn render(&self, lines: &[String], version: &str) -> Option<String> {
        if self.unsupported
            || self
                .version
                .as_deref()
                .is_some_and(|wanted| wanted != version)
        {
            return None;
        }
        let mut output = String::new();
        for line in lines {
            let Some(parsed) = parse_line(line) else {
                continue;
            };
            let property = parsed.property();
            let keep = match &self.props {
                None => Some(false),
                Some(_) if matches!(property.as_str(), "BEGIN" | "END" | "VERSION") => Some(false),
                Some(props) => props
                    .iter()
                    .find(|(name, _)| *name == property)
                    .map(|(_, omitted)| *omitted),
            };
            match keep {
                Some(false) => crate::vcard::fold(&mut output, line),
                Some(true) => {
                    let head = &line[..line.len() - parsed.value.len()];
                    crate::vcard::fold(&mut output, head);
                }
                None => {}
            }
        }
        Some(output)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dav::xml::parse;

    fn filter(body: &str) -> Result<Filter, QueryError> {
        let xml = format!("<C:filter xmlns:C=\"urn:ietf:params:xml:ns:carddav\" {body}</C:filter>");
        Filter::parse(Some(&parse(xml.as_bytes()).unwrap().unwrap()))
    }

    fn card(lines: &[&str]) -> Vec<String> {
        let mut all = vec!["BEGIN:VCARD".to_owned(), "VERSION:3.0".to_owned()];
        all.extend(lines.iter().map(|line| line.to_string()));
        all.push("END:VCARD".to_owned());
        all
    }

    #[test]
    fn collation_unicode_casemap_folds_case_and_compatibility() {
        assert_eq!(
            prepare(Collation::Unicode, "straße"),
            prepare(Collation::Unicode, "STRAßE")
        );
        assert_eq!(
            prepare(Collation::Unicode, "Ǆ"),
            prepare(Collation::Unicode, "ǆ")
        );
        assert_eq!(
            prepare(Collation::Unicode, "é"),
            prepare(Collation::Unicode, "E\u{301}")
        );
        assert_eq!(
            prepare(Collation::Unicode, "①"),
            prepare(Collation::Unicode, "1")
        );
        assert_ne!(
            prepare(Collation::Ascii, "É"),
            prepare(Collation::Ascii, "é")
        );
        assert_eq!(prepare(Collation::Ascii, "ABC"), "abc");
    }

    #[test]
    fn filter_match_types_negation_and_tests() {
        let lines = card(&[
            "FN:Jane Doe",
            "item1.EMAIL;TYPE=work:jane@example.invalid",
            "NICKNAME:JD",
        ]);
        let ok = |body: &str| filter(body).unwrap().matches(&lines);
        assert!(ok(
            "><C:prop-filter name=\"FN\"><C:text-match>jane</C:text-match></C:prop-filter>"
        ));
        assert!(ok(
            "><C:prop-filter name=\"fn\"><C:text-match match-type=\"equals\">JANE DOE</C:text-match></C:prop-filter>"
        ));
        assert!(!ok(
            "><C:prop-filter name=\"FN\"><C:text-match match-type=\"starts-with\">doe</C:text-match></C:prop-filter>"
        ));
        assert!(ok(
            "><C:prop-filter name=\"FN\"><C:text-match match-type=\"ends-with\">doe</C:text-match></C:prop-filter>"
        ));
        assert!(ok(
            "><C:prop-filter name=\"FN\"><C:text-match negate-condition=\"yes\">smith</C:text-match></C:prop-filter>"
        ));
        assert!(ok(
            "><C:prop-filter name=\"EMAIL\"><C:text-match>example</C:text-match></C:prop-filter>"
        ));
        assert!(ok("><C:prop-filter name=\"NICKNAME\"/>"));
        assert!(ok(
            "><C:prop-filter name=\"TEL\"><C:is-not-defined/></C:prop-filter>"
        ));
        assert!(!ok(
            "><C:prop-filter name=\"FN\"><C:is-not-defined/></C:prop-filter>"
        ));
        assert!(ok(
            " test=\"anyof\"><C:prop-filter name=\"TEL\"/><C:prop-filter name=\"FN\"/>"
        ));
        assert!(!ok(
            " test=\"allof\"><C:prop-filter name=\"TEL\"/><C:prop-filter name=\"FN\"/>"
        ));
        assert!(ok(
            "><C:prop-filter name=\"EMAIL\" test=\"allof\"><C:text-match>jane</C:text-match>\
            <C:param-filter name=\"TYPE\"><C:text-match match-type=\"equals\">WORK</C:text-match></C:param-filter></C:prop-filter>"
        ));
        assert!(!ok(
            "><C:prop-filter name=\"EMAIL\"><C:param-filter name=\"TYPE\"><C:is-not-defined/></C:param-filter></C:prop-filter>"
        ));
        assert!(ok(
            "><C:prop-filter name=\"FN\"><C:param-filter name=\"LANGUAGE\"><C:is-not-defined/></C:param-filter></C:prop-filter>"
        ));
        assert!(ok(">"));
    }

    #[test]
    fn filter_refusals_and_budget() {
        assert_eq!(filter("><C:prop-filter name=\"FN\"><C:text-match collation=\"i;octet\">a</C:text-match></C:prop-filter>").unwrap_err(), QueryError::Collation);
        assert_eq!(filter("><C:prop-filter name=\"FN\"><C:text-match negate-condition=\"maybe\">a</C:text-match></C:prop-filter>").unwrap_err(), QueryError::Invalid);
        assert_eq!(filter("><C:prop-filter name=\"FN\"><C:text-match match-type=\"regex\">a</C:text-match></C:prop-filter>").unwrap_err(), QueryError::Invalid);
        assert_eq!(filter(" test=\"some\">").unwrap_err(), QueryError::Invalid);
        assert_eq!(
            filter(&format!(">{}", "<C:prop-filter name=\"FN\"/>".repeat(33))).unwrap_err(),
            QueryError::Filter
        );
        assert!(filter(&format!(">{}", "<C:prop-filter name=\"FN\"/>".repeat(32))).is_ok());
        let nine = "<C:text-match>a</C:text-match>".repeat(9);
        assert_eq!(
            filter(&format!(
                "><C:prop-filter name=\"FN\">{nine}</C:prop-filter>"
            ))
            .unwrap_err(),
            QueryError::Filter
        );
    }

    #[test]
    fn filter_address_data_selection() {
        let xml = "<C:address-data xmlns:C=\"urn:ietf:params:xml:ns:carddav\"><C:prop name=\"FN\"/><C:prop name=\"EMAIL\" novalue=\"yes\"/></C:address-data>";
        let request = DataRequest::parse(&parse(xml.as_bytes()).unwrap().unwrap()).unwrap();
        let lines = card(&["UID:1", "FN:A", "EMAIL;TYPE=work:a@example.invalid"]);
        assert_eq!(
            request.render(&lines, "3.0").unwrap(),
            "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:A\r\nEMAIL;TYPE=work:\r\nEND:VCARD\r\n"
        );
        let four =
            parse(b"<C:address-data xmlns:C=\"urn:ietf:params:xml:ns:carddav\" version=\"4.0\"/>")
                .unwrap()
                .unwrap();
        assert!(
            DataRequest::parse(&four)
                .unwrap()
                .render(&lines, "3.0")
                .is_none()
        );
    }
}
