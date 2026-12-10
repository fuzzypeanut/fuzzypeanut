//! HTTP and WebDAV conditional request evaluation: If-Match, If-None-Match (RFC 9110 §13) and If (RFC 4918 §10.4).
//! The service holds no locks, so every state-token condition is false and every `Not` state-token condition true.

const IF_LIMIT: usize = 2048;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Tags {
    Any,
    List(Vec<(bool, String)>),
}

/// Parse an If-Match or If-None-Match value into `*` or (weak, opaque tag) pairs.
pub(crate) fn tags(value: &str) -> Result<Tags, ()> {
    if value.trim() == "*" {
        return Ok(Tags::Any);
    }
    let mut list = Vec::new();
    for part in value.split(',') {
        let part = part.trim();
        if part.is_empty() {
            continue;
        }
        let (weak, quoted) = match part.strip_prefix("W/") {
            Some(rest) => (true, rest),
            None => (false, part),
        };
        let opaque = quoted
            .strip_prefix('"')
            .and_then(|rest| rest.strip_suffix('"'))
            .ok_or(())?;
        if opaque.contains('"') {
            return Err(());
        }
        list.push((weak, format!("\"{opaque}\"")));
    }
    if list.is_empty() {
        Err(())
    } else {
        Ok(Tags::List(list))
    }
}

/// RFC 9110 §13.1.1: true when the request may proceed. Strong comparison; weak tags never match.
pub(crate) fn if_match(value: Option<&str>, current: Option<&str>) -> Result<bool, ()> {
    let Some(value) = value else { return Ok(true) };
    Ok(match (tags(value)?, current) {
        (_, None) => false,
        (Tags::Any, Some(_)) => true,
        (Tags::List(list), Some(current)) => list.iter().any(|(weak, tag)| !weak && tag == current),
    })
}

/// RFC 9110 §13.1.2: true when a listed tag (weak comparison) or `*` matches the current representation.
pub(crate) fn none_match_hit(value: Option<&str>, current: Option<&str>) -> Result<bool, ()> {
    let Some(value) = value else { return Ok(false) };
    Ok(match (tags(value)?, current) {
        (_, None) => false,
        (Tags::Any, Some(_)) => true,
        (Tags::List(list), Some(current)) => list.iter().any(|(_, tag)| tag == current),
    })
}

#[derive(Debug, PartialEq, Eq)]
enum Condition {
    Token { not: bool },
    Tag { not: bool, tag: String },
}

/// A parsed If header: lists of conditions, each optionally tagged with the resource path it applies to.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct If {
    lists: Vec<(Option<String>, Vec<Condition>)>,
}

/// The path of a resource tag or Destination: an absolute URI loses its scheme and authority.
pub(crate) fn path_of(reference: &str) -> &str {
    match reference.split_once("://") {
        Some((scheme, rest))
            if !scheme.is_empty()
                && scheme
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"+-.".contains(&b)) =>
        {
            rest.find('/').map(|index| &rest[index..]).unwrap_or("/")
        }
        _ => reference,
    }
}

pub(crate) fn parse_if(value: &str) -> Result<If, ()> {
    if value.len() > IF_LIMIT {
        return Err(());
    }
    let mut rest = value.trim_start();
    let mut lists = Vec::new();
    let mut tagged = None;
    let mut resource: Option<String> = None;
    while !rest.is_empty() {
        if let Some(after) = rest.strip_prefix('<') {
            // A resource tag starts a tagged list; it must be followed by at least one list.
            let end = after.find('>').ok_or(())?;
            if tagged == Some(false) {
                return Err(());
            }
            tagged = Some(true);
            resource = Some(path_of(&after[..end]).to_owned());
            rest = after[end + 1..].trim_start();
            if !rest.starts_with('(') {
                return Err(());
            }
            continue;
        }
        let after = rest.strip_prefix('(').ok_or(())?;
        if tagged.is_none() {
            tagged = Some(false);
        }
        let mut conditions = Vec::new();
        let mut inner = after.trim_start();
        loop {
            if let Some(after) = inner.strip_prefix(')') {
                inner = after;
                break;
            }
            let (not, after) = match inner.strip_prefix("Not") {
                Some(after) if after.starts_with([' ', '\t', '<', '[']) => {
                    (true, after.trim_start())
                }
                _ => (false, inner),
            };
            if let Some(token) = after.strip_prefix('<') {
                let end = token.find('>').ok_or(())?;
                if end == 0 || !token[..end].contains(':') {
                    return Err(());
                }
                conditions.push(Condition::Token { not });
                inner = token[end + 1..].trim_start();
            } else if let Some(quoted) = after.strip_prefix('[') {
                let end = quoted.find(']').ok_or(())?;
                let (weak, tag) = match tags(&quoted[..end])? {
                    Tags::List(mut list) if list.len() == 1 => list.remove(0),
                    _ => return Err(()),
                };
                // A weak tag can never satisfy the strong comparison used for state-changing requests.
                conditions.push(Condition::Tag {
                    not,
                    tag: if weak { String::new() } else { tag },
                });
                inner = quoted[end + 1..].trim_start();
            } else {
                return Err(());
            }
        }
        if conditions.is_empty() {
            return Err(());
        }
        lists.push((resource.clone(), conditions));
        rest = inner.trim_start();
    }
    if lists.is_empty() {
        return Err(());
    }
    Ok(If { lists })
}

impl If {
    /// True when at least one list holds. `etag` gives the current entity tag of a path, if it has one; untagged
    /// lists apply to `request`.
    pub(crate) fn holds(&self, request: &str, etag: impl Fn(&str) -> Option<String>) -> bool {
        self.lists.iter().any(|(resource, conditions)| {
            let current = etag(resource.as_deref().unwrap_or(request));
            conditions.iter().all(|condition| match condition {
                Condition::Token { not } => *not,
                Condition::Tag { not, tag } => {
                    (!tag.is_empty() && current.as_deref() == Some(tag.as_str())) != *not
                }
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn if_header_tokens_never_match_without_locks() {
        let header = parse_if("(<urn:uuid:181d4fae-7d8c-11d0-a765-00a0c91e6bf2>)").unwrap();
        assert!(!header.holds("/a", |_| None));
        assert!(
            parse_if("(Not <DAV:no-lock>)")
                .unwrap()
                .holds("/a", |_| None)
        );
    }

    #[test]
    fn if_header_etags_and_lists() {
        let current = |_: &str| Some("\"t1\"".to_owned());
        assert!(parse_if("([\"t1\"])").unwrap().holds("/a", current));
        assert!(!parse_if("([\"t2\"])").unwrap().holds("/a", current));
        assert!(
            parse_if("([\"t2\"]) ([\"t1\"])")
                .unwrap()
                .holds("/a", current)
        );
        assert!(
            !parse_if("(<urn:x:y> [\"t1\"])")
                .unwrap()
                .holds("/a", current)
        );
        assert!(parse_if("(Not [\"t2\"])").unwrap().holds("/a", current));
        assert!(!parse_if("([W/\"t1\"])").unwrap().holds("/a", current));
    }

    #[test]
    fn if_header_tagged_lists_use_their_resource() {
        let etag = |path: &str| (path == "/dav/b.vcf").then(|| "\"b\"".to_owned());
        let header = parse_if("<https://host.invalid/dav/b.vcf> ([\"b\"])").unwrap();
        assert!(header.holds("/dav/a.vcf", etag));
        assert!(
            !parse_if("</dav/a.vcf> ([\"b\"])")
                .unwrap()
                .holds("/dav/a.vcf", etag)
        );
    }

    #[test]
    fn if_header_malformed() {
        for value in [
            "",
            "(",
            "()",
            "([t1])",
            "(Not)",
            "<a> ",
            "<a>",
            "([\"a\"]) </b> ([\"c\"])",
            "(<>)",
            "x",
        ] {
            assert!(parse_if(value).is_err(), "{value}");
        }
        assert!(parse_if(&format!("([\"{}\"])", "a".repeat(2050))).is_err());
    }

    #[test]
    fn if_header_entity_tag_lists() {
        assert_eq!(tags("*"), Ok(Tags::Any));
        assert!(if_match(Some("\"a\", \"b\""), Some("\"b\"")).unwrap());
        assert!(!if_match(Some("W/\"b\""), Some("\"b\"")).unwrap());
        assert!(!if_match(Some("*"), None).unwrap());
        assert!(none_match_hit(Some("W/\"b\""), Some("\"b\"")).unwrap());
        assert!(if_match(Some("bare"), Some("\"b\"")).is_err());
    }
}
