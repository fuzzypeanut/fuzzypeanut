//! Whether members may still use this application, for work it does without a member's request (PRD 0098).
//!
//! An answer holds for four seconds, counted from when the question was sent, so a withdrawal reaches the last side
//! effect within five. Ask directly before each side effect. Only [`Access::Denied`] is a withdrawal; keep the member's
//! work for when access returns. [`Access::Unknown`] means that the platform gave no usable answer: stop, but record
//! nothing about the member.
use std::{collections::HashMap, time::{Duration, Instant}};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::{digest, rand::{SecureRandom, SystemRandom}};
use serde_json::json;
use tokio::sync::Mutex;

use super::{ApplicationAccessCheck, Client, Error};

/// How long an answer may be used, from when its question was sent.
pub const ANSWER_VALID: Duration = Duration::from_secs(4);
/// An answer older than this is asked for again when it is next needed. A single failed question then does not interrupt work.
const REFRESH: Duration = Duration::from_secs(2);
/// The longest wait between two questions while the platform does not answer.
pub const RETRY_MAX: Duration = Duration::from_secs(15);
const RETRY_MIN: Duration = Duration::from_millis(500);
/// How often `lost` looks. The answers are shared, so this is not the number of questions.
const WATCH: Duration = Duration::from_secs(1);
const MEMBERS_PER_CHECK: usize = 100;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Access {
    Allowed,
    Denied,
    Unknown,
}

/// The application route whose access is asked for.
pub struct Route {
    pub action: String,
    pub route_id: String,
    pub capability_version: String,
}

/// What the platform last did, for the application's health data and log. It names no member.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Health {
    /// Questions without a usable answer since the last answer. Zero after an answer.
    pub failures: u32,
    /// The HTTP status of the last failure; 0 without a response. 404 means that the platform is older than this call.
    pub status: Option<u16>,
}

/// What is known about one organization.
#[derive(Default)]
struct Known {
    answers: HashMap<String, (Instant, bool)>,
    health: Health,
}

type Sign = Box<dyn Fn(&[u8]) -> Vec<u8> + Send + Sync>;

pub struct ApplicationAccess {
    principal: String,
    route: Route,
    sign: Sign,
    random: SystemRandom,
    /// Held while a question is open, so that there is one at a time. It has the time before which nobody asks about an organization again.
    asking: Mutex<HashMap<String, Instant>>,
    /// Never locked during a question: health and the end of an answer must be readable just then.
    known: std::sync::Mutex<HashMap<String, Known>>,
}

impl ApplicationAccess {
    /// `principal` is the workload's own name and `sign` its Ed25519 signature over the bytes.
    pub fn new(principal: impl Into<String>, route: Route, sign: impl Fn(&[u8]) -> Vec<u8> + Send + Sync + 'static) -> Self {
        Self { principal: principal.into(), route, sign: Box::new(sign), random: SystemRandom::new(), asking: Mutex::default(), known: Default::default() }
    }

    /// The organization with the most failures. Most applications serve one. This never waits for an open question.
    pub async fn health(&self) -> Health {
        self.known().values().map(|known| known.health).max_by_key(|health| health.failures).unwrap_or_default()
    }

    fn known(&self) -> std::sync::MutexGuard<'_, HashMap<String, Known>> {
        self.known.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Returns when the member's access has ended or can't be known any more, for dropping long work such as a download.
    /// That is at the latest when the last "yes" expires, even while the next question is still open. Without a "yes" that
    /// holds now it returns at once, so call [`check`](Self::check) first. It records nothing: ask again to learn the reason.
    pub async fn lost(&self, client: &Client, organization: &str, member: &str) {
        while let Some(left) = self.allowed_for(organization, member) {
            if tokio::time::timeout(left, self.check(client, organization, &[member])).await.is_err() { return }
            let Some(left) = self.allowed_for(organization, member) else { return };
            tokio::time::sleep(left.min(WATCH)).await;
        }
    }

    /// How much longer the last "yes" about this member may be used.
    fn allowed_for(&self, organization: &str, member: &str) -> Option<Duration> {
        let known = self.known();
        let (sent, allowed) = known.get(organization)?.answers.get(&canonical(member)?)?;
        ANSWER_VALID.checked_sub(sent.elapsed()).filter(|left| *allowed && !left.is_zero())
    }

    /// The access of every member asked for. Callers share the answers and wait for each other, so that many workers
    /// ask once. The result has the caller's spelling of each ID; one that is not a UUID is `Unknown`.
    /// After a failure nobody asks again before a growing, random wait has passed.
    pub async fn check(&self, client: &Client, organization: &str, members: &[&str]) -> HashMap<String, Access> {
        let mut asking = self.asking.lock().await;
        // One spelling per member. What is not a member ID is not asked for: it would spoil the question for the others.
        let asked: Vec<Option<String>> = members.iter().map(|id| canonical(id)).collect();
        let mut missing: Vec<String> = {
            let mut known = self.known();
            let answers = &mut known.entry(organization.to_owned()).or_default().answers;
            answers.retain(|_, (sent, _)| sent.elapsed() < ANSWER_VALID);
            asked.iter().flatten().filter(|id| answers.get(*id).is_none_or(|(sent, _)| sent.elapsed() >= REFRESH)).cloned().collect()
        };
        missing.sort_unstable();
        missing.dedup();
        for (number, batch) in missing.chunks(MEMBERS_PER_CHECK).enumerate() {
            if number > 0 {
                // Let the others in between: the "yes" of running work must not expire behind some thousands of members.
                drop(asking);
                asking = self.asking.lock().await;
            }
            if asking.get(organization).is_some_and(|at| Instant::now() < *at) { break }
            let sent = Instant::now();
            let answer = self.ask(client, organization, batch).await;
            let mut known = self.known();
            let known = known.entry(organization.to_owned()).or_default();
            match answer {
                Ok(allowed) => {
                    known.health = Health::default();
                    asking.remove(organization);
                    for id in batch { known.answers.insert(id.clone(), (sent, allowed.contains(id))); }
                }
                Err(error) => {
                    let status = match error { Error::Api { status, .. } => Some(status), _ => None };
                    let failures = known.health.failures.saturating_add(1);
                    known.health = Health { failures, status };
                    asking.insert(organization.to_owned(), Instant::now() + self.pause(failures));
                }
            }
        }
        // An answer that took too long, or that waited for the batches after it, is no longer one.
        let known = self.known();
        let answers = known.get(organization).map(|known| &known.answers);
        members.iter().zip(&asked).map(|(id, asked)| ((*id).to_owned(), match asked.as_ref().and_then(|asked| answers?.get(asked)) {
            Some((sent, allowed)) if sent.elapsed() < ANSWER_VALID => if *allowed { Access::Allowed } else { Access::Denied },
            _ => Access::Unknown,
        })).collect()
    }

    /// Between half and all of a wait that doubles, so that replicas do not return together.
    fn pause(&self, failures: u32) -> Duration {
        let longest = RETRY_MIN.saturating_mul(1 << failures.saturating_sub(1).min(8)).min(RETRY_MAX);
        let mut byte = [255];
        let _ = self.random.fill(&mut byte);
        longest / 2 + longest / 2 * u32::from(byte[0]) / 255
    }

    async fn ask(&self, client: &Client, organization: &str, members: &[String]) -> Result<Vec<String>, Error> {
        let check = ApplicationAccessCheck {
            organization_id: organization.to_owned(), action: self.route.action.clone(),
            route_id: self.route.route_id.clone(), capability_version: self.route.capability_version.clone(),
            member_ids: members.to_vec(),
        };
        let proof = self.proof(&check)?;
        Ok(client.check_application_access(&check, &proof).await?.allowed_member_ids)
    }

    fn proof(&self, check: &ApplicationAccessCheck) -> Result<String, Error> {
        // The digest covers the bytes that the client sends, which it serializes from the same value.
        let body = serde_json::to_value(check).and_then(|value| serde_json::to_vec(&value)).map_err(|_| Error::Argument("check"))?;
        let mut id = [0; 16];
        self.random.fill(&mut id).map_err(|_| Error::Argument("random"))?;
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_err(|_| Error::Argument("clock"))?.as_secs();
        let claims = json!({"iss": self.principal, "sub": self.principal, "aud": "fp.authorization", "iat": now, "nbf": now,
            "exp": now + 5, "jti": URL_SAFE_NO_PAD.encode(id), "scope": "authorization:application-access",
            "command_digest": URL_SAFE_NO_PAD.encode(digest::digest(&digest::SHA256, &body))});
        let message = format!("{}.{}", URL_SAFE_NO_PAD.encode(br#"{"alg":"EdDSA","typ":"JWT"}"#), URL_SAFE_NO_PAD.encode(claims.to_string()));
        let signature = URL_SAFE_NO_PAD.encode((self.sign)(message.as_bytes()));
        Ok(format!("{message}.{signature}"))
    }
}

/// The lowercase form in which the platform answers; None for the nil UUID, which it refuses, and for anything else.
pub(crate) fn canonical(id: &str) -> Option<String> {
    let valid = id.len() == 36 && id.bytes().enumerate().all(|(at, byte)| match at {
        8 | 13 | 18 | 23 => byte == b'-',
        _ => byte.is_ascii_hexdigit(),
    }) && id.bytes().any(|byte| !matches!(byte, b'0' | b'-'));
    valid.then(|| id.to_ascii_lowercase())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn access() -> ApplicationAccess {
        ApplicationAccess::new("fp.workload.x", Route { action: "org.example.use".into(), route_id: "main".into(),
            capability_version: "1.0.0".into() }, |_| vec![0; 64])
    }

    #[test]
    fn member_ids_have_one_spelling() {
        assert_eq!(canonical("AD15E5CE-660E-46D2-904B-2CC520ACBDE3").as_deref(), Some("ad15e5ce-660e-46d2-904b-2cc520acbde3"));
        for other in ["", "alice", "00000000-0000-0000-0000-000000000000", "ad15e5ce660e46d2904b2cc520acbde3",
            "ad15e5ce-660e-46d2-904b-2cc520acbdeg", "ad15e5ce-660e-46d2-904b2-cc520acbde3"] {
            assert_eq!(canonical(other), None, "{other}");
        }
    }

    #[test]
    fn waits_double_to_a_limit_and_differ() {
        let access = access();
        for (failures, longest) in [(1, 500), (2, 1000), (3, 2000), (4, 4000), (5, 8000), (6, 15000), (u32::MAX, 15000)] {
            let waits: Vec<Duration> = (0..64).map(|_| access.pause(failures)).collect();
            let longest = Duration::from_millis(longest);
            assert!(waits.iter().all(|wait| (longest / 2..=longest).contains(wait)), "{failures}: {waits:?}");
            assert!(waits.iter().any(|wait| *wait != waits[0]));
        }
    }
}
