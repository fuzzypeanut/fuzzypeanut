//! Places among the requests that the Gateway serves at once. Clients that nobody has confirmed yet have a few of their
//! own, so however many there are, they do not take those of the members.
use super::*;

/// How long a confirmed session or device password counts as known. That only decides which places a request takes. Its
/// access is checked every time.
const KNOWN_TIME: Duration = Duration::from_secs(15 * 60);
const KNOWN: usize = 8192;
const MEMBERS: Limits = Limits { all: 64, organization: 64, account: 32, device: 0 };
/// They wait for a place, first come first served, and keep it only while the services are asked who they are.
pub(crate) const STRANGERS: usize = 32;

type Digest = [u8; 32];

pub(crate) struct Places {
    known: Mutex<BTreeMap<Digest, (Uuid, Instant)>>,
    members: Streams,
    strangers: Arc<Semaphore>,
}

fn key(secret: &str) -> Digest {
    digest(&SHA256, secret.as_bytes()).as_ref().try_into().expect("SHA-256 has 32 bytes")
}

/// What identifies a connected device.
pub(crate) fn device(id: Uuid, password: &str) -> String { format!("{id}:{password}") }

impl Places {
    pub(crate) fn new() -> Self {
        Self { known: Mutex::default(), members: Streams::new(MEMBERS), strangers: Arc::new(Semaphore::new(STRANGERS)) }
    }

    /// Remembers what the services just said about SECRET: the account it belongs to, or that it was refused.
    pub(crate) fn note(&self, secret: &str, account: Option<Uuid>) {
        let Ok(mut known) = self.known.lock() else { return };
        let (key, now) = (key(secret), Instant::now());
        let Some(account) = account else {
            known.remove(&key);
            return;
        };
        if known.len() >= KNOWN { known.retain(|_, (_, until)| *until > now); }
        if known.len() < KNOWN || known.contains_key(&key) { known.insert(key, (account, now + KNOWN_TIME)); }
    }

    pub(crate) fn account(&self, secret: &str) -> Option<Uuid> {
        let known = self.known.lock().ok()?;
        known.get(&key(secret)).filter(|(_, until)| *until > Instant::now()).map(|(account, _)| *account)
    }

    pub(crate) async fn open(&self, secret: &str) -> Result<Vec<OwnedSemaphorePermit>> {
        if let Some(account) = self.account(secret) { return self.members.wait(account, "").await; }
        let place = timeout(CHECK_TIMEOUT, self.strangers.clone().acquire_owned()).await;
        Ok(vec![place.map_err(|_| UNAVAILABLE)?.map_err(|_| UNAVAILABLE)?])
    }

    #[cfg(test)]
    pub(crate) fn free(&self) -> (usize, usize) {
        (self.members.all.available_permits(), self.strangers.available_permits())
    }
}
