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
/// How many of them wait. More are refused at once. All connections without a member together do not reach this, so one
/// client cannot take the waiting places of the others.
const WAITING: usize = connection::STRANGERS * connection::PARALLEL;

type Digest = [u8; 32];

pub(crate) struct Places {
    known: Mutex<BTreeMap<Digest, (Uuid, Instant)>>,
    members: Streams,
    strangers: Arc<Semaphore>,
    waiting: Semaphore,
}

/// The answer to a refused request is the same 503 as for a failed service, so the log tells them apart.
pub(crate) fn refused() {
    static LAST: Mutex<Option<Instant>> = Mutex::new(None);
    let Ok(mut last) = LAST.lock() else { return };
    if last.is_some_and(|last| last.elapsed() < Duration::from_secs(1)) { return; }
    *last = Some(Instant::now());
    eprintln!("Gateway refused a request: all of its places are taken");
}

fn key(secret: &str) -> Digest {
    digest(&SHA256, secret.as_bytes()).as_ref().try_into().expect("SHA-256 has 32 bytes")
}

/// SECRET as a name for its limits.
pub(crate) fn id(secret: &str) -> Uuid { Uuid::from_slice(&key(secret)[..16]).expect("a UUID has 16 bytes") }

/// What a request identifies its member with: a session, or a device's ID and password.
pub(crate) fn secret(headers: &HeaderMap) -> Option<String> {
    session(headers).or_else(|| carddav::reader(headers).map(|(id, password)| device(id, &password)))
}

pub(crate) fn device(id: Uuid, password: &str) -> String { format!("{id}:{password}") }

impl Places {
    pub(crate) fn new() -> Self {
        Self { known: Mutex::default(), members: Streams::new(MEMBERS), strangers: Arc::new(Semaphore::new(STRANGERS)),
            waiting: Semaphore::new(WAITING) }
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
        if let Some(account) = self.account(secret) { return self.members.wait(None, account, "").await; }
        let place = match self.waiting.try_acquire() {
            Ok(_waiting) => timeout(CHECK_TIMEOUT, self.strangers.clone().acquire_owned()).await.ok().and_then(|place| place.ok()),
            Err(_) => None,
        };
        place.map(|place| vec![place]).ok_or_else(|| { refused(); UNAVAILABLE })
    }

    /// Keeps the connection of a known member when there are too many others.
    pub(crate) fn recognize(&self, secret: &str, connection: Option<&connection::Refusal>) {
        if let (Some(connection), Some(account)) = (connection, self.account(secret)) { connection.member(account); }
    }

    #[cfg(test)]
    pub(crate) fn free(&self) -> (usize, usize) {
        (self.members.all.available_permits(), self.strangers.available_permits())
    }
}

/// Around every request, because the first one of a connection is what tells who its client is.
pub(crate) async fn recognize(State(app): State<Arc<App>>, request: Request, next: axum::middleware::Next) -> Response {
    let (secret, connection) = (secret(request.headers()), request.extensions().get().cloned());
    let recognize = || if let Some(secret) = &secret { app.places.recognize(secret, connection.as_ref()); };
    recognize();
    let response = next.run(request).await;
    recognize();
    response
}
