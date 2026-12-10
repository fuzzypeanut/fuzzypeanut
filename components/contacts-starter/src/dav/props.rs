//! Live properties of every CardDAV resource (RFC 4918, RFC 3744, RFC 3253 §3.1.5, RFC 6352, RFC 6578) and the
//! PROPFIND/REPORT response builder.
use super::query::{DataRequest, QueryError};
use super::xml::{CARD_NS, DAV_NS, Element, element, escape, href, status_line, status_response};
use crate::books::Role;
use axum::http::StatusCode;

pub(crate) const ROOT: &str = "/dav/carddav/";
pub(crate) const PRINCIPAL: &str = "/dav/carddav/principal/";
pub(crate) const HOME: &str = "/dav/carddav/books/";

pub(crate) enum Kind {
    Root,
    Principal,
    Home,
    Book {
        title: String,
        token: String,
        role: Role,
        owned: bool,
    },
    /// `data` is the requested address data: absent when not requested, `None` inside when it cannot be converted.
    Card {
        role: Role,
        owned: bool,
        etag: String,
        length: Option<usize>,
        data: Option<Option<String>>,
    },
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Scope {
    Root,
    Principal,
    Home,
    Book,
    Card,
}

impl Kind {
    pub(crate) fn scope(&self) -> Scope {
        match self {
            Kind::Root => Scope::Root,
            Kind::Principal => Scope::Principal,
            Kind::Home => Scope::Home,
            Kind::Book { .. } => Scope::Book,
            Kind::Card { .. } => Scope::Card,
        }
    }
}

pub(crate) struct Resource {
    pub(crate) href: String,
    pub(crate) kind: Kind,
}

impl Resource {
    /// The resources that exist for every credential, by public path.
    pub(crate) fn fixed(path: &str) -> Option<Self> {
        let kind = match path {
            ROOT => Kind::Root,
            PRINCIPAL => Kind::Principal,
            HOME => Kind::Home,
            _ => return None,
        };
        Some(Self {
            href: path.to_owned(),
            kind,
        })
    }
}

enum Value {
    Xml(String),
    Hrefs(Vec<&'static str>),
    Forbidden,
    Unconvertible,
}

const ALLPROP: &[&str] = &[
    "resourcetype",
    "displayname",
    "getetag",
    "getcontenttype",
    "getcontentlength",
];
const PROPERTIES: &[(&str, &str)] = &[
    (DAV_NS, "resourcetype"),
    (DAV_NS, "displayname"),
    (DAV_NS, "getetag"),
    (DAV_NS, "getcontenttype"),
    (DAV_NS, "getcontentlength"),
    (DAV_NS, "sync-token"),
    (DAV_NS, "current-user-principal"),
    (DAV_NS, "principal-URL"),
    (DAV_NS, "alternate-URI-set"),
    (DAV_NS, "group-membership"),
    (DAV_NS, "owner"),
    (DAV_NS, "group"),
    (DAV_NS, "supported-privilege-set"),
    (DAV_NS, "current-user-privilege-set"),
    (DAV_NS, "acl"),
    (DAV_NS, "acl-restrictions"),
    (DAV_NS, "inherited-acl-set"),
    (DAV_NS, "principal-collection-set"),
    (DAV_NS, "supported-report-set"),
    (CARD_NS, "addressbook-home-set"),
    (CARD_NS, "supported-address-data"),
    (CARD_NS, "supported-collation-set"),
    (CARD_NS, "max-resource-size"),
    (CARD_NS, "address-data"),
];

/// Property names that RFC 4918 and the extensions above protect from PROPPATCH.
pub(crate) fn protected(ns: &str, name: &str) -> bool {
    PROPERTIES.iter().any(|(n, p)| *n == ns && *p == name)
}

const SUPPORTED_PRIVILEGES: &str = "<D:supported-privilege><D:privilege><D:all/></D:privilege><D:abstract/>\
<D:description xml:lang=\"en\">Any operation</D:description>\
<D:supported-privilege><D:privilege><D:read/></D:privilege><D:description xml:lang=\"en\">Read</D:description></D:supported-privilege>\
<D:supported-privilege><D:privilege><D:read-current-user-privilege-set/></D:privilege><D:description xml:lang=\"en\">Read own privileges</D:description></D:supported-privilege>\
<D:supported-privilege><D:privilege><D:write/></D:privilege><D:description xml:lang=\"en\">Write</D:description>\
<D:supported-privilege><D:privilege><D:write-properties/></D:privilege><D:description xml:lang=\"en\">Write properties</D:description></D:supported-privilege>\
<D:supported-privilege><D:privilege><D:write-content/></D:privilege><D:description xml:lang=\"en\">Write content</D:description></D:supported-privilege>\
<D:supported-privilege><D:privilege><D:bind/></D:privilege><D:description xml:lang=\"en\">Add members</D:description></D:supported-privilege>\
<D:supported-privilege><D:privilege><D:unbind/></D:privilege><D:description xml:lang=\"en\">Remove members</D:description></D:supported-privilege>\
</D:supported-privilege>\
<D:supported-privilege><D:privilege><D:read-acl/></D:privilege><D:description xml:lang=\"en\">Read access control</D:description></D:supported-privilege>\
<D:supported-privilege><D:privilege><D:write-acl/></D:privilege><D:description xml:lang=\"en\">Change access control</D:description></D:supported-privilege>\
</D:supported-privilege>";

/// Reports each resource kind answers; anything else is refused with DAV:supported-report.
pub(crate) fn reports(scope: Scope) -> &'static [(&'static str, &'static str)] {
    const COMMON: [(&str, &str); 4] = [
        (DAV_NS, "expand-property"),
        (DAV_NS, "principal-match"),
        (DAV_NS, "principal-property-search"),
        (DAV_NS, "acl-principal-prop-set"),
    ];
    const BOOK: [(&str, &str); 7] = [
        (CARD_NS, "addressbook-query"),
        (CARD_NS, "addressbook-multiget"),
        (DAV_NS, "sync-collection"),
        COMMON[0],
        COMMON[1],
        COMMON[2],
        COMMON[3],
    ];
    const CARD: [(&str, &str); 5] = [
        (CARD_NS, "addressbook-query"),
        COMMON[0],
        COMMON[1],
        COMMON[2],
        COMMON[3],
    ];
    const ROOT_REPORTS: [(&str, &str); 5] = [
        COMMON[0],
        COMMON[1],
        COMMON[2],
        (DAV_NS, "principal-search-property-set"),
        COMMON[3],
    ];
    match scope {
        Scope::Root => &ROOT_REPORTS,
        Scope::Principal | Scope::Home => &COMMON,
        Scope::Book => &BOOK,
        Scope::Card => &CARD,
    }
}

fn privileges(kind: &Kind) -> String {
    let mut names = vec!["read", "read-current-user-privilege-set"];
    match kind {
        Kind::Book { role, .. } if *role >= Role::Edit => {
            names.extend(["write-content", "bind", "unbind"])
        }
        Kind::Card { role, .. } if *role >= Role::Edit => names.push("write-content"),
        _ => {}
    }
    names
        .iter()
        .map(|name| format!("<D:privilege><D:{name}/></D:privilege>"))
        .collect()
}

fn value(resource: &Resource, ns: &str, name: &str) -> Option<Value> {
    use Kind::*;
    let kind = &resource.kind;
    let owned = matches!(
        kind,
        Book { owned: true, .. } | Card { owned: true, .. } | Principal
    );
    Some(match (ns, name, kind) {
        (DAV_NS, "resourcetype", _) => Value::Xml(
            match kind {
                Root | Home => "<D:collection/>",
                Principal => "<D:principal/>",
                Book { .. } => "<D:collection/><C:addressbook/>",
                Card { .. } => "",
            }
            .into(),
        ),
        (DAV_NS, "displayname", Book { title, .. }) => Value::Xml(escape(title)),
        (DAV_NS, "getetag", Card { etag, .. }) => Value::Xml(escape(etag)),
        (DAV_NS, "getcontenttype", Card { .. }) => Value::Xml("text/vcard; charset=utf-8".into()),
        (DAV_NS, "getcontentlength", Card { length: Some(length), .. }) => Value::Xml(length.to_string()),
        (DAV_NS, "sync-token", Book { token, .. }) => Value::Xml(escape(token)),
        (DAV_NS, "current-user-principal", _) => Value::Hrefs(vec![PRINCIPAL]),
        (DAV_NS, "principal-URL", Principal) => Value::Hrefs(vec![PRINCIPAL]),
        (DAV_NS, "alternate-URI-set" | "group-membership", Principal) => Value::Hrefs(vec![]),
        // Only the caller's own principal is ever named; other owners are not disclosed.
        (DAV_NS, "owner", _) => Value::Hrefs(if owned { vec![PRINCIPAL] } else { vec![] }),
        (DAV_NS, "group", _) | (DAV_NS, "inherited-acl-set", _) => Value::Hrefs(vec![]),
        (DAV_NS, "supported-privilege-set", _) => Value::Xml(SUPPORTED_PRIVILEGES.into()),
        (DAV_NS, "current-user-privilege-set", _) => Value::Xml(privileges(kind)),
        (DAV_NS, "acl", _) => Value::Forbidden,
        (DAV_NS, "acl-restrictions", _) => Value::Xml("<D:grant-only/><D:no-invert/>".into()),
        (DAV_NS, "principal-collection-set", _) => Value::Hrefs(vec![ROOT]),
        (DAV_NS, "supported-report-set", _) => Value::Xml(
            reports(kind.scope())
                .iter()
                .map(|(ns, name)| format!("<D:supported-report><D:report>{}</D:report></D:supported-report>", element(ns, name, "")))
                .collect(),
        ),
        (CARD_NS, "addressbook-home-set", Root | Principal | Home) => Value::Hrefs(vec![HOME]),
        (CARD_NS, "supported-address-data", Book { .. }) => Value::Xml(
            "<C:address-data-type content-type=\"text/vcard\" version=\"3.0\"/><C:address-data-type content-type=\"text/vcard\" version=\"4.0\"/>".into(),
        ),
        (CARD_NS, "supported-collation-set", Book { .. }) => Value::Xml(
            "<C:supported-collation>i;ascii-casemap</C:supported-collation><C:supported-collation>i;unicode-casemap</C:supported-collation>".into(),
        ),
        (CARD_NS, "max-resource-size", Book { .. }) => Value::Xml(crate::vcard::MAX_BYTES.to_string()),
        (CARD_NS, "address-data", Card { data: Some(Some(data)), .. }) => Value::Xml(escape(data)),
        (CARD_NS, "address-data", Card { data: Some(None), .. }) => Value::Unconvertible,
        _ => return None,
    })
}

/// The text content of a property, for DAV:principal-property-search.
pub(crate) fn text(resource: &Resource, ns: &str, name: &str) -> Option<String> {
    match value(resource, ns, name) {
        Some(Value::Xml(content)) => Some(content),
        _ => None,
    }
}

enum Mode {
    All(Vec<(String, String)>),
    Names,
    Props(Vec<(String, String)>),
}

/// The properties a PROPFIND or REPORT asks for, and the address-data form if it asks for that.
pub(crate) struct Wanted {
    mode: Mode,
    pub(crate) data: Option<DataRequest>,
}

impl Wanted {
    /// Read DAV:allprop (with DAV:include), DAV:propname or DAV:prop among `parent`'s children. None of them means
    /// allprop, as for an empty PROPFIND body.
    pub(crate) fn within(parent: Option<&Element>) -> Result<Self, QueryError> {
        let Some(parent) = parent else {
            return Ok(Self {
                mode: Mode::All(vec![]),
                data: None,
            });
        };
        let chosen: Vec<&Element> = parent
            .children
            .iter()
            .filter(|child| {
                child.ns == DAV_NS && matches!(child.name.as_str(), "allprop" | "propname" | "prop")
            })
            .collect();
        if chosen.len() > 1 {
            return Err(QueryError::Invalid);
        }
        let include = parent
            .child(DAV_NS, "include")
            .map(Element::names)
            .unwrap_or_default();
        Ok(match chosen.first() {
            None => Self {
                mode: Mode::All(include),
                data: None,
            },
            Some(child) if child.name == "allprop" => Self {
                mode: Mode::All(include),
                data: None,
            },
            Some(child) if child.name == "propname" => Self {
                mode: Mode::Names,
                data: None,
            },
            Some(prop) => Self {
                mode: Mode::Props(prop.names()),
                data: prop
                    .child(CARD_NS, "address-data")
                    .map(DataRequest::parse)
                    .transpose()?,
            },
        })
    }

    /// Whether card text must be rendered to answer.
    pub(crate) fn needs_card(&self) -> bool {
        match &self.mode {
            Mode::All(_) => true,
            Mode::Names => false,
            Mode::Props(names) => {
                names
                    .iter()
                    .any(|(ns, name)| ns == DAV_NS && name == "getcontentlength")
                    || self.data.is_some()
            }
        }
    }
}

fn hrefs(list: &[&str]) -> String {
    list.iter().map(|path| href(path)).collect()
}

/// One DAV:response with a propstat per outcome.
pub(crate) fn response(resource: &Resource, wanted: &Wanted) -> String {
    let names: Vec<(String, String)> = match &wanted.mode {
        Mode::Props(names) => names.clone(),
        Mode::All(include) => ALLPROP
            .iter()
            .map(|name| (DAV_NS.to_owned(), name.to_string()))
            .chain(include.iter().cloned())
            .collect(),
        Mode::Names => {
            let found: String = PROPERTIES
                .iter()
                .filter(|(ns, name)| value(resource, ns, name).is_some())
                .map(|(ns, name)| element(ns, name, ""))
                .collect();
            return propstats(resource, found, String::new(), String::new(), false);
        }
    };
    let all = matches!(wanted.mode, Mode::All(_));
    let (mut found, mut forbidden, mut missing, mut unconvertible) =
        (String::new(), String::new(), String::new(), false);
    for (ns, name) in &names {
        match value(resource, ns, name) {
            Some(Value::Xml(content)) => found.push_str(&element(ns, name, &content)),
            Some(Value::Hrefs(list)) => found.push_str(&element(ns, name, &hrefs(&list))),
            Some(Value::Forbidden) => forbidden.push_str(&element(ns, name, "")),
            Some(Value::Unconvertible) => {
                unconvertible = true;
                forbidden.push_str(&element(ns, name, ""));
            }
            None if all => {}
            None => missing.push_str(&element(ns, name, "")),
        }
    }
    propstats(resource, found, forbidden, missing, unconvertible)
}

fn propstats(
    resource: &Resource,
    found: String,
    forbidden: String,
    missing: String,
    unconvertible: bool,
) -> String {
    let mut output = format!("<D:response>{}", href(&resource.href));
    for (props, status) in [
        (&found, StatusCode::OK),
        (&forbidden, StatusCode::FORBIDDEN),
        (&missing, StatusCode::NOT_FOUND),
    ] {
        if !props.is_empty()
            || (status == StatusCode::OK && forbidden.is_empty() && missing.is_empty())
        {
            output.push_str(&format!(
                "<D:propstat><D:prop>{props}</D:prop>{}</D:propstat>",
                status_line(status)
            ));
        }
    }
    if unconvertible {
        output.push_str("<D:error><C:supported-address-data-conversion/></D:error>");
    }
    output.push_str("</D:response>");
    output
}

/// The DAV:expand-property report (RFC 3253 §3.8) for one resource. Href-valued properties with nested
/// DAV:property elements are replaced by responses for the referenced resources, at most three levels deep.
pub(crate) fn expand(
    resource: &Resource,
    properties: &[Element],
    depth: usize,
) -> Result<String, QueryError> {
    let (mut found, mut forbidden, mut missing) = (String::new(), String::new(), String::new());
    for property in properties {
        if !property.is(DAV_NS, "property") {
            return Err(QueryError::Invalid);
        }
        let name = property.attr("name").ok_or(QueryError::Invalid)?;
        let ns = property.attr("namespace").unwrap_or(DAV_NS);
        match value(resource, ns, name) {
            Some(Value::Hrefs(list)) if !property.children.is_empty() && depth < 3 => {
                let mut content = String::new();
                for path in list {
                    match Resource::fixed(path) {
                        Some(target) => {
                            content.push_str(&expand(&target, &property.children, depth + 1)?)
                        }
                        None => {
                            content.push_str(&status_response(path, StatusCode::NOT_FOUND, None))
                        }
                    }
                }
                found.push_str(&element(ns, name, &content));
            }
            Some(Value::Hrefs(list)) => found.push_str(&element(ns, name, &hrefs(&list))),
            Some(Value::Xml(content)) => found.push_str(&element(ns, name, &content)),
            Some(Value::Forbidden | Value::Unconvertible) => {
                forbidden.push_str(&element(ns, name, ""))
            }
            None => missing.push_str(&element(ns, name, "")),
        }
    }
    Ok(propstats(resource, found, forbidden, missing, false))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dav::xml::parse;

    fn book() -> Resource {
        Resource {
            href: "/dav/carddav/books/personal/".into(),
            kind: Kind::Book {
                title: "Personal".into(),
                token: "urn:t".into(),
                role: Role::View,
                owned: false,
            },
        }
    }

    fn wanted(body: &str) -> Wanted {
        let tree = parse(body.as_bytes()).unwrap();
        Wanted::within(tree.as_ref()).unwrap()
    }

    #[test]
    fn props_named_found_and_missing() {
        let output = response(
            &book(),
            &wanted(
                "<propfind xmlns=\"DAV:\" xmlns:A=\"urn:a\"><prop><displayname/><A:getctag/><acl/><owner/></prop></propfind>",
            ),
        );
        assert!(output.contains("<D:displayname>Personal</D:displayname>"));
        assert!(
            output.contains(
                "<X:getctag xmlns:X=\"urn:a\"/></D:prop><D:status>HTTP/1.1 404 Not Found"
            )
        );
        assert!(output.contains("<D:acl/></D:prop><D:status>HTTP/1.1 403 Forbidden"));
        assert!(output.contains("<D:owner/>"));
    }

    #[test]
    fn props_allprop_and_propname() {
        let all = response(&book(), &wanted(""));
        assert!(
            all.contains("<D:displayname>") && !all.contains("sync-token") && !all.contains("404")
        );
        let names = response(
            &book(),
            &wanted("<propfind xmlns=\"DAV:\"><propname/></propfind>"),
        );
        assert!(names.contains("<D:sync-token/>") && names.contains("<C:max-resource-size/>"));
        let included = response(
            &book(),
            &wanted(
                "<propfind xmlns=\"DAV:\"><allprop/><include><sync-token/></include></propfind>",
            ),
        );
        assert!(included.contains("<D:sync-token>urn:t</D:sync-token>"));
    }

    #[test]
    fn props_book_reports_and_privileges() {
        let output = response(
            &book(),
            &wanted(
                "<propfind xmlns=\"DAV:\"><prop><supported-report-set/><current-user-privilege-set/></prop></propfind>",
            ),
        );
        assert_eq!(output.matches("<D:supported-report>").count(), 7);
        assert!(!output.contains("write-content"));
    }

    #[test]
    fn props_expand_three_levels() {
        let tree = parse(b"<expand-property xmlns=\"DAV:\"><property name=\"current-user-principal\"><property name=\"addressbook-home-set\" namespace=\"urn:ietf:params:xml:ns:carddav\"><property name=\"principal-collection-set\"><property name=\"resourcetype\"/></property></property></property></expand-property>").unwrap().unwrap();
        let output = expand(&book(), &tree.children, 0).unwrap();
        assert!(output.contains("<D:href>/dav/carddav/principal/</D:href>"));
        assert!(output.contains("<D:href>/dav/carddav/books/</D:href>"));
        assert!(output.contains("<D:principal-collection-set><D:response><D:href>/dav/carddav/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/>"));
    }
}
