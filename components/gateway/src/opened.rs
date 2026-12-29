//! Tells a page that has an application open whether the application is gone or only could not be checked. The Gateway does
//! not know in the second case whether the member may use it, so it names only what the same session could use shortly
//! before. For every other application the answer is the same as for one that does not exist.
use super::*;
use std::collections::BTreeSet;

/// Much longer than the 4.5 seconds for which the Shell keeps an application open without a new confirmation.
const REMEMBERED: Duration = Duration::from_secs(10 * 60);
/// Without a free entry an application is not named, and the page closes it.
const ENTRIES: usize = 8192;
const NAMED: usize = 16;

type Digest = [u8; 32];

/// The applications that the page says it has open.
pub(crate) fn named(headers: &HeaderMap) -> Result<BTreeSet<String>> {
    if !headers.contains_key("x-fp-open-applications") { return Ok(BTreeSet::new()); }
    let list = unique_header(headers, "x-fp-open-applications").ok_or(INVALID)?;
    let named: Vec<&str> = list.split(',').map(str::trim).collect();
    if named.len() > NAMED || !named.iter().all(|plugin| identifier(plugin)) { return Err(INVALID); }
    Ok(named.into_iter().map(str::to_owned).collect())
}

#[derive(Default)]
pub(crate) struct Opened(Mutex<BTreeMap<Digest, Instant>>);

impl Opened {
    /// Remembers which of the NAMED applications are visible, forgets the refused and removed ones, and returns those
    /// whose check did not finish and that this session could use a short while ago.
    pub(crate) fn unchecked(&self, session: &str, organization: &str, named: BTreeSet<String>,
        visible: impl Fn(&str) -> bool, unfinished: &BTreeSet<String>) -> Vec<String>
    {
        self.at(Instant::now(), session, organization, named, visible, unfinished)
    }

    fn at(&self, now: Instant, session: &str, organization: &str, named: BTreeSet<String>,
        visible: impl Fn(&str) -> bool, unfinished: &BTreeSet<String>) -> Vec<String>
    {
        if named.is_empty() { return Vec::new(); }
        let Ok(mut entries) = self.0.lock() else { return Vec::new() };
        named.into_iter().filter(|plugin| {
            let key = key(session, organization, plugin);
            if visible(plugin) {
                if entries.len() >= ENTRIES { entries.retain(|_, until| *until > now); }
                if entries.len() < ENTRIES || entries.contains_key(&key) { entries.insert(key, now + REMEMBERED); }
                false
            } else if unfinished.contains(plugin) {
                entries.get(&key).is_some_and(|until| *until > now)
            } else {
                entries.remove(&key);
                false
            }
        }).collect()
    }
}

/// None of the three can hold a line break, so two different lists never give the same text.
fn key(session: &str, organization: &str, plugin: &str) -> Digest {
    digest(&SHA256, format!("{session}\n{organization}\n{plugin}").as_bytes()).as_ref().try_into()
        .expect("SHA-256 has 32 bytes")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn set(names: &[&str]) -> BTreeSet<String> { names.iter().map(|name| (*name).to_owned()).collect() }

    #[test]
    fn only_an_application_that_this_session_could_use_is_named_and_a_refusal_never_is() {
        let (opened, now) = (Opened::default(), Instant::now());
        let ask = |now, session, organization, named: &[&str], visible: &[&str], unfinished: &[&str]|
            opened.at(now, session, organization, set(named), |plugin| visible.contains(&plugin), &set(unfinished));
        // Never seen by this session: the same answer as for an application that does not exist.
        assert!(ask(now, "one", "home", &["mail", "none"], &[], &["mail"]).is_empty());
        assert!(ask(now, "one", "home", &["mail"], &["mail", "files"], &[]).is_empty());
        assert_eq!(ask(now, "one", "home", &["mail"], &["files"], &["mail"]), ["mail"]);
        // Visible, but the page did not say that it is open.
        assert!(ask(now, "one", "home", &["files"], &[], &["files"]).is_empty());
        assert!(ask(now, "one", "home", &[], &[], &["mail"]).is_empty());
        assert!(ask(now, "two", "home", &["mail"], &[], &["mail"]).is_empty());
        assert!(ask(now, "one", "work", &["mail"], &[], &["mail"]).is_empty());
        // An unfinished check does not extend the time.
        let last = now + REMEMBERED - Duration::from_millis(1);
        assert_eq!(ask(last, "one", "home", &["mail"], &[], &["mail"]), ["mail"]);
        assert!(ask(now + REMEMBERED, "one", "home", &["mail"], &[], &["mail"]).is_empty());
        // Refused or removed in between: later unfinished checks say nothing any more.
        assert!(ask(now, "one", "home", &["mail"], &["mail"], &[]).is_empty());
        assert!(ask(now, "one", "home", &["mail"], &["files"], &[]).is_empty());
        assert!(ask(now, "one", "home", &["mail"], &["files"], &["mail"]).is_empty());
    }

    #[test]
    fn a_full_memory_names_nothing_new_and_frees_what_is_over() {
        let (opened, now) = (Opened::default(), Instant::now());
        let see = |now, session: &str| opened.at(now, session, "home", set(&["mail"]), |_| true, &set(&[]));
        let ask = |now, session: &str| opened.at(now, session, "home", set(&["mail"]), |_| false, &set(&["mail"]));
        for session in 0..ENTRIES { see(now, &session.to_string()); }
        see(now, "late");
        assert!(ask(now, "late").is_empty());
        assert_eq!(ask(now, "0"), ["mail"]);
        let later = now + REMEMBERED;
        see(later, "late");
        assert_eq!(ask(later, "late"), ["mail"]);
        assert_eq!(opened.0.lock().unwrap().len(), 1);
    }

    #[test]
    fn a_list_of_open_applications_is_short_and_has_valid_names() {
        let headers = |values: &[&str]| {
            let mut headers = HeaderMap::new();
            for value in values { headers.append("x-fp-open-applications", value.parse().unwrap()); }
            headers
        };
        assert_eq!(named(&headers(&[])), Ok(set(&[])));
        assert_eq!(named(&headers(&["org.example.mail, org.example.files"])), Ok(set(&["org.example.files", "org.example.mail"])));
        assert_eq!(named(&headers(&[&vec!["org.example.mail"; NAMED].join(",")])), Ok(set(&["org.example.mail"])));
        for wrong in [vec![""], vec!["org.example.mail,"], vec!["../mail"], vec!["org.example.mail", "org.example.files"]] {
            assert_eq!(named(&headers(&wrong)), Err(INVALID), "{wrong:?}");
        }
        assert_eq!(named(&headers(&[&vec!["org.example.mail"; NAMED + 1].join(",")])), Err(INVALID));
    }
}
