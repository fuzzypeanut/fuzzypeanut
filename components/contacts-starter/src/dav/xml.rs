//! Bounded XML request parsing and the multistatus/error output helpers.
use axum::{
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use quick_xml::{NsReader, events::Event, name::ResolveResult};

pub(crate) const DAV_NS: &str = "DAV:";
pub(crate) const CARD_NS: &str = "urn:ietf:params:xml:ns:carddav";
pub(crate) const BODY_LIMIT: usize = 256 * 1024;
const DEPTH: usize = 15;
const ELEMENTS: usize = 4000;
const TEXT: usize = 1024;
const HREFS: usize = 1000;
const ATTRIBUTES: usize = 8;
const ATTRIBUTE_BYTES: usize = 256;
const NAMESPACES: usize = 32;

/// One element of a request body: namespace, local name, unqualified attributes, children and text.
#[derive(Debug, Default)]
pub(crate) struct Element {
    pub(crate) ns: String,
    pub(crate) name: String,
    pub(crate) attrs: Vec<(String, String)>,
    pub(crate) children: Vec<Element>,
    pub(crate) text: String,
}

impl Element {
    pub(crate) fn is(&self, ns: &str, name: &str) -> bool {
        self.ns == ns && self.name == name
    }
    pub(crate) fn child(&self, ns: &str, name: &str) -> Option<&Element> {
        self.children.iter().find(|child| child.is(ns, name))
    }
    pub(crate) fn all<'a>(
        &'a self,
        ns: &'a str,
        name: &'a str,
    ) -> impl Iterator<Item = &'a Element> + 'a {
        self.children.iter().filter(move |child| child.is(ns, name))
    }
    pub(crate) fn attr(&self, name: &str) -> Option<&str> {
        self.attrs
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }
    /// The (namespace, name) pairs of this element's children, as in a DAV:prop request.
    pub(crate) fn names(&self) -> Vec<(String, String)> {
        self.children
            .iter()
            .map(|child| (child.ns.clone(), child.name.clone()))
            .collect()
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum XmlError {
    TooLarge,
    Invalid,
}

fn name_ok(name: &str) -> bool {
    let mut chars = name.chars();
    chars.next().is_some_and(|c| c.is_alphabetic() || c == '_')
        && chars.all(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

fn text(bytes: &[u8]) -> Result<&str, XmlError> {
    std::str::from_utf8(bytes).map_err(|_| XmlError::Invalid)
}

/// Parse a request body into one element tree. An empty body is `None`. Document type declarations, processing
/// instructions, undefined entities, unknown prefixes and anything beyond the fixed limits are refused.
pub(crate) fn parse(bytes: &[u8]) -> Result<Option<Element>, XmlError> {
    use XmlError::Invalid;
    if bytes.len() > BODY_LIMIT {
        return Err(XmlError::TooLarge);
    }
    if bytes.iter().all(u8::is_ascii_whitespace) {
        return Ok(None);
    }
    let mut reader = NsReader::from_reader(bytes);
    let mut stack: Vec<Element> = Vec::new();
    let mut root: Option<Element> = None;
    let (mut elements, mut hrefs, mut namespaces) = (0, 0, 0);
    fn append(stack: &mut [Element], value: &str) -> Result<(), XmlError> {
        match stack.last_mut() {
            None if value.trim().is_empty() => Ok(()),
            None => Err(Invalid),
            Some(top) if top.text.is_empty() && value.trim().is_empty() => Ok(()),
            Some(top) => {
                top.text.push_str(value);
                if top.text.len() > TEXT {
                    Err(Invalid)
                } else {
                    Ok(())
                }
            }
        }
    }
    loop {
        let (namespace, event) = reader.read_resolved_event().map_err(|_| Invalid)?;
        let namespace = match namespace {
            ResolveResult::Bound(value) => Some(text(value.as_ref())?.to_owned()),
            ResolveResult::Unbound => Some(String::new()),
            ResolveResult::Unknown(_) => None,
        };
        match event {
            Event::Start(ref node) | Event::Empty(ref node) => {
                elements += 1;
                if root.is_some() || elements > ELEMENTS || stack.len() >= DEPTH {
                    return Err(Invalid);
                }
                let name = text(node.local_name().into_inner())?.to_owned();
                if !name_ok(&name) {
                    return Err(Invalid);
                }
                let mut attrs = Vec::new();
                for attribute in node.attributes() {
                    let attribute = attribute.map_err(|_| Invalid)?;
                    if attribute.value.len() > ATTRIBUTE_BYTES {
                        return Err(Invalid);
                    }
                    if attribute.key.as_namespace_binding().is_some() {
                        namespaces += 1;
                        if namespaces > NAMESPACES {
                            return Err(Invalid);
                        }
                        continue;
                    }
                    let value = attribute
                        .unescape_value()
                        .map_err(|_| Invalid)?
                        .into_owned();
                    if attribute.key.prefix().is_none() {
                        attrs.push((
                            text(attribute.key.local_name().into_inner())?.to_owned(),
                            value,
                        ));
                    }
                    if attrs.len() > ATTRIBUTES {
                        return Err(Invalid);
                    }
                }
                let element = Element {
                    ns: namespace.ok_or(Invalid)?,
                    name,
                    attrs,
                    ..Element::default()
                };
                if element.is(DAV_NS, "href") {
                    hrefs += 1;
                    if hrefs > HREFS {
                        return Err(Invalid);
                    }
                }
                if matches!(event, Event::Empty(_)) {
                    match stack.last_mut() {
                        Some(parent) => parent.children.push(element),
                        None => root = Some(element),
                    }
                } else {
                    stack.push(element);
                }
            }
            Event::End(_) => {
                let element = stack.pop().ok_or(Invalid)?;
                match stack.last_mut() {
                    Some(parent) => parent.children.push(element),
                    None => root = Some(element),
                }
            }
            Event::Text(value) => append(&mut stack, &value.decode().map_err(|_| Invalid)?)?,
            Event::CData(value) => append(&mut stack, &value.decode().map_err(|_| Invalid)?)?,
            Event::GeneralRef(value) => {
                let resolved = if value.is_char_ref() {
                    value
                        .resolve_char_ref()
                        .map_err(|_| Invalid)?
                        .ok_or(Invalid)?
                } else {
                    match value.decode().map_err(|_| Invalid)?.as_ref() {
                        "amp" => '&',
                        "lt" => '<',
                        "gt" => '>',
                        "apos" => '\'',
                        "quot" => '"',
                        _ => return Err(Invalid),
                    }
                };
                append(&mut stack, resolved.encode_utf8(&mut [0; 4]))?;
            }
            Event::Decl(_) | Event::Comment(_) => {}
            Event::PI(_) | Event::DocType(_) => return Err(Invalid),
            Event::Eof => break,
        }
    }
    if !stack.is_empty() {
        return Err(Invalid);
    }
    root.map(Some).ok_or(Invalid)
}

pub(crate) fn escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

pub(crate) fn href(path: &str) -> String {
    format!("<D:href>{}</D:href>", escape(path))
}

/// An element for any requested property name. DAV: and CardDAV names use the document prefixes; others declare
/// their namespace locally.
pub(crate) fn element(ns: &str, name: &str, content: &str) -> String {
    let (open, close) = match ns {
        DAV_NS => (format!("D:{name}"), format!("D:{name}")),
        CARD_NS => (format!("C:{name}"), format!("C:{name}")),
        "" => (format!("{name} xmlns=\"\""), name.to_owned()),
        _ => (
            format!("X:{name} xmlns:X=\"{}\"", escape(ns)),
            format!("X:{name}"),
        ),
    };
    if content.is_empty() {
        format!("<{open}/>")
    } else {
        format!("<{open}>{content}</{close}>")
    }
}

pub(crate) fn status_line(status: StatusCode) -> String {
    format!(
        "<D:status>HTTP/1.1 {} {}</D:status>",
        status.as_u16(),
        status.canonical_reason().unwrap_or("")
    )
}

pub(crate) fn status_response(path: &str, status: StatusCode, error: Option<&str>) -> String {
    let error = error
        .map(|value| format!("<D:error>{value}</D:error>"))
        .unwrap_or_default();
    format!(
        "<D:response>{}{}{error}</D:response>",
        href(path),
        status_line(status)
    )
}

const XML: &str = "application/xml; charset=utf-8";
const NAMESPACES_DECLARED: &str = "xmlns:D=\"DAV:\" xmlns:C=\"urn:ietf:params:xml:ns:carddav\"";

pub(crate) fn multistatus(contents: &str) -> Response {
    (
        StatusCode::MULTI_STATUS,
        [(header::CONTENT_TYPE, XML)],
        format!("<?xml version=\"1.0\" encoding=\"utf-8\"?><D:multistatus {NAMESPACES_DECLARED}>{contents}</D:multistatus>"),
    )
        .into_response()
}

/// A DAV:error body naming one precondition or postcondition.
pub(crate) fn error(status: StatusCode, condition: &str) -> Response {
    (
        status,
        [(header::CONTENT_TYPE, XML)],
        format!("<?xml version=\"1.0\" encoding=\"utf-8\"?><D:error {NAMESPACES_DECLARED}>{condition}</D:error>"),
    )
        .into_response()
}

pub(crate) fn need_privileges(path: &str, privilege: &str) -> String {
    format!(
        "<D:need-privileges><D:resource>{}<D:privilege><D:{privilege}/></D:privilege></D:resource></D:need-privileges>",
        href(path)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn invalid(body: &str) -> bool {
        parse(body.as_bytes()) == Err(XmlError::Invalid)
    }

    impl PartialEq for Element {
        fn eq(&self, other: &Self) -> bool {
            self.ns == other.ns && self.name == other.name
        }
    }

    #[test]
    fn xml_entities_and_cdata_are_text() {
        let tree = parse(b"<C:text-match xmlns:C=\"urn:ietf:params:xml:ns:carddav\">a &amp; b<![CDATA[ <c>]]>&#33;</C:text-match>")
            .unwrap()
            .unwrap();
        assert!(tree.is(CARD_NS, "text-match"));
        assert_eq!(tree.text, "a & b <c>!");
    }

    #[test]
    fn xml_names_keep_namespaces() {
        let tree = parse(b"<propfind xmlns=\"DAV:\" xmlns:A=\"urn:a\"><prop><A:getetag/><getetag/><x xmlns=\"\"/></prop></propfind>")
            .unwrap()
            .unwrap();
        let names = tree.child(DAV_NS, "prop").unwrap().names();
        assert_eq!(
            names,
            [
                ("urn:a".into(), "getetag".into()),
                ("DAV:".into(), "getetag".into()),
                ("".into(), "x".into())
            ]
        );
    }

    #[test]
    fn xml_refuses_hostile_documents() {
        assert!(invalid(
            "<!DOCTYPE x [<!ENTITY a \"aaaa\"><!ENTITY b \"&a;&a;\">]><x>&b;</x>"
        ));
        assert!(invalid(
            "<!DOCTYPE x [<!ENTITY a SYSTEM \"file:///etc/passwd\">]><x>&a;</x>"
        ));
        assert!(invalid("<x>&undefined;</x>"));
        assert!(invalid("<?pi data?><x/>"));
        assert!(invalid("<x/><y/>"));
        assert!(invalid("<x><y></x>"));
        assert!(invalid("<p:x/>"));
        assert!(invalid("text<x/>"));
        assert!(invalid(&format!("<x a=\"{}\"/>", "v".repeat(257))));
        assert!(invalid(&format!(
            "<x {}/>",
            (0..9)
                .map(|i| format!("a{i}=\"v\""))
                .collect::<Vec<_>>()
                .join(" ")
        )));
        assert!(invalid(&format!("<x>{}</x>", "t".repeat(1025))));
        assert!(parse(format!("<x>{}</x>", "t".repeat(1024)).as_bytes()).is_ok());
        assert!(invalid(&format!(
            "{}{}",
            "<x>".repeat(16),
            "</x>".repeat(16)
        )));
        assert!(parse(format!("{}{}", "<x>".repeat(15), "</x>".repeat(15)).as_bytes()).is_ok());
        assert!(invalid(&format!("<x>{}</x>", "<y/>".repeat(4000))));
        assert!(invalid(&format!(
            "<x xmlns=\"DAV:\">{}</x>",
            "<href>a</href>".repeat(1001)
        )));
        assert_eq!(parse(&vec![b' '; BODY_LIMIT + 1]), Err(XmlError::TooLarge));
        assert!(parse(b"").unwrap().is_none());
    }

    #[test]
    fn xml_whitespace_between_children_is_not_text() {
        let body = format!("<x xmlns=\"DAV:\">{}</x>", "\n  <href>a</href>".repeat(900));
        assert_eq!(parse(body.as_bytes()).unwrap().unwrap().children.len(), 900);
    }
}
