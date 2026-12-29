//! Places among the requests that the Gateway serves at once. Clients that nobody has confirmed yet have a few of their
//! own, so however many there are, they do not take those of the members.
use super::*;
use std::net::{IpAddr, Ipv4Addr};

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

/// Places for some requests at once, and for some more that wait for one.
struct Queue { running: Arc<Semaphore>, present: Arc<Semaphore> }

impl Queue {
    fn new((running, waiting): (usize, usize)) -> Self {
        Self { running: Arc::new(Semaphore::new(running)), present: Arc::new(Semaphore::new(running + waiting)) }
    }
}

/// Requests at the OIDC adapters. An adapter serves 16 at once and refuses more. They come from clients that nobody has
/// confirmed, and last as long as the identity provider takes.
const ADAPTERS: (usize, usize) = (16, 112);
/// Those of one client address, so that one alone does not keep everybody else from signing in.
const ADAPTERS_ADDRESS: (usize, usize) = (8, 16);

pub(crate) struct Adapters {
    all: Queue,
    addresses: Mutex<BTreeMap<IpAddr, Weak<Queue>>>,
}

/// Leaves the queues when it is dropped.
pub(crate) struct AtAdapter { _permits: Vec<OwnedSemaphorePermit>, _address: Arc<Queue> }

impl Adapters {
    pub(crate) fn new() -> Self { Self { all: Queue::new(ADAPTERS), addresses: Mutex::default() } }

    /// Waits for a place, first come first served, at most as long as LIMIT. Too many who wait are refused at once. Who waits
    /// for a place of the own address keeps none of the others from anybody.
    pub(crate) async fn open(&self, address: Option<IpAddr>, limit: Duration) -> Result<AtAdapter> {
        let network = connection::network(address.unwrap_or(Ipv4Addr::UNSPECIFIED.into()));
        let address = {
            let mut addresses = self.addresses.lock().map_err(|_| UNAVAILABLE)?;
            addresses.retain(|_, queue| queue.strong_count() > 0);
            addresses.get(&network).and_then(Weak::upgrade).unwrap_or_else(|| {
                let queue = Arc::new(Queue::new(ADAPTERS_ADDRESS));
                addresses.insert(network, Arc::downgrade(&queue));
                queue
            })
        };
        let mut permits = Vec::with_capacity(4);
        for queue in [&*address, &self.all] {
            permits.push(queue.present.clone().try_acquire_owned().map_err(|_| { refused(); UNAVAILABLE })?);
        }
        timeout(limit, async {
            for queue in [&*address, &self.all] {
                permits.push(queue.running.clone().acquire_owned().await.map_err(|_| UNAVAILABLE)?);
            }
            Result::Ok(())
        }).await.map_err(|_| { refused(); UNAVAILABLE })??;
        Ok(AtAdapter { _permits: permits, _address: address })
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

#[cfg(test)]
mod tests {
    use super::*;

    const SOON: Duration = Duration::from_millis(50);

    #[tokio::test]
    async fn one_address_leaves_places_at_the_adapters_for_others() {
        let adapters = Adapters::new();
        let open = |address: String| adapters.open(Some(address.parse().unwrap()), SOON);
        let mut busy = Vec::new();
        for number in 0..ADAPTERS_ADDRESS.0 {
            // Addresses of one IPv6 network are one client.
            busy.push(open(format!("2001:db8::{}", number + 1)).await.unwrap());
        }
        assert!(open("2001:db8::ffff".into()).await.is_err());
        let other = open("192.0.2.1".into()).await.unwrap();
        busy.pop();
        assert!(open("2001:db8::ffff".into()).await.is_ok());
        // All together do not take more than an adapter serves.
        for number in busy.len() + 1..ADAPTERS.0 {
            busy.push(open(format!("198.51.100.{number}")).await.unwrap());
        }
        assert!(open("192.0.2.2".into()).await.is_err());
        drop(other);
        assert!(open("192.0.2.2".into()).await.is_ok());
        drop(busy);
        drop(adapters.open(None, SOON).await.unwrap());
        // Nothing stays of an address without requests.
        assert_eq!(adapters.addresses.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn only_some_wait_for_an_adapter_and_the_others_are_refused_at_once() {
        let adapters = Arc::new(Adapters::new());
        let open = |address: String| {
            let adapters = adapters.clone();
            tokio::spawn(async move { adapters.open(Some(address.parse().unwrap()), Duration::from_secs(60)).await })
        };
        let refused_now = async |address: &str| timeout(SOON, adapters.open(Some(address.parse().unwrap()), Duration::from_secs(60)))
            .await.is_ok_and(|place| place.is_err());
        let (running, waiting) = ADAPTERS_ADDRESS;
        let mut requests = Vec::new();
        for network in 0..(ADAPTERS.0 + ADAPTERS.1) / (running + waiting) + 1 {
            assert!(!refused_now(&format!("192.0.2.{network}")).await || network == 5);
            requests.extend((0..running + waiting).map(|_| open(format!("192.0.2.{network}"))));
            tokio::time::sleep(SOON).await;
            assert!(refused_now(&format!("192.0.2.{network}")).await);
        }
        // Now everybody together has reached the limit.
        assert!(refused_now("198.51.100.1").await);
        for request in &requests { request.abort(); }
        for request in requests { drop(request.await); }
        assert!(adapters.open(Some("198.51.100.1".parse().unwrap()), SOON).await.is_ok());
    }
}
