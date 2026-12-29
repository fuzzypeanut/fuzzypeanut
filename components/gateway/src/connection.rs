//! Client connections: how many there can be, what one can hold, and how one ends with a refusal.
//!
//! A response that has begun can only be cut short. By default the client would still receive what the Gateway, TLS
//! and the kernel had queued for it: several MiB, which takes a slow client far longer than the five seconds within
//! which a withdrawal must be effective.
use axum::{Extension, body::{Body, Bytes, HttpBody}, extract::Request, http::StatusCode, middleware::Next, response::{IntoResponse, Response}};
use axum_server::accept::Accept;
use futures_util::task::AtomicWaker;
use http_body::{Frame, SizeHint};
use hyper_util::{rt::{TokioExecutor, TokioTimer}, server::conn::auto::Builder};
use socket2::SockRef;
use std::{
    cmp::Reverse,
    collections::BTreeMap,
    future::{Ready, ready},
    io,
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
    pin::Pin,
    sync::{Arc, Mutex, Once, PoisonError, Weak, atomic::{AtomicBool, Ordering}},
    task::{Context, Poll},
    time::Duration,
};
use tokio::{io::{AsyncRead, AsyncWrite, ReadBuf}, net::TcpStream, sync::{OwnedSemaphorePermit, Semaphore}, time::{Instant, timeout}};
use tower_layer::Layer;
use uuid::Uuid;
use crate::CHECK_TIMEOUT;

/// How much the kernel keeps for a client beyond what it can send at once. Data on its way does not count, so this does
/// not limit the speed of a distant client. It is the only bound for HTTP/2, whose connection other responses share.
const UNSENT_LIMIT: u32 = 128 * 1024;

/// How long HTTP/1 waits for the next request and its whole head.
pub(crate) const HEAD_TIME: Duration = Duration::from_secs(30);
/// Connections on which no session or device password has been confirmed.
const STRANGERS: usize = 256;
/// An address with more of them than this is a crowd. While there is one, no other address loses a connection.
const CROWD: usize = 16;
/// A connection without a request for this long is idle. A new one needs a moment to send its first.
const IDLE: Duration = Duration::from_secs(2);
/// Requests that such a connection has at once. More of them wait, in all as many as WAITING.
const PARALLEL: usize = 4;
const WAITING: usize = 256;
/// Fields in the head of a request. Browsers send about 20.
const FIELDS: usize = 64;
/// Requests that HTTP/2 allows on one connection.
const STREAMS: u32 = 16;
/// Connections of known members, for each account and in all. More of them count as strangers.
const ACCOUNT: usize = 32;
const MEMBERS: usize = 1024;

/// What one connection can hold.
pub(crate) fn limit(builder: &mut Builder<TokioExecutor>, head_time: Duration) {
    builder.http1().timer(TokioTimer::new()).header_read_timeout(head_time).max_buf_size(32 * 1024).max_headers(FIELDS);
    builder.http2().timer(TokioTimer::new()).keep_alive_interval(Duration::from_secs(30))
        .max_header_list_size(8 * 1024).max_concurrent_streams(STREAMS)
        // Enough for 40 Mbit/s to a client 100 ms away.
        .initial_stream_window_size(512 * 1024).initial_connection_window_size(512 * 1024)
        .max_send_buf_size(128 * 1024);
}

struct Stranger {
    address: IpAddr,
    state: Weak<State>,
    /// Requests whose answer has not ended.
    running: usize,
    /// When the last one ended, or the connection began.
    since: Instant,
}

struct Open {
    next: u64,
    strangers: BTreeMap<u64, Stranger>,
    members: BTreeMap<u64, Uuid>,
    waiting: Arc<Semaphore>,
}

impl Default for Open {
    fn default() -> Self {
        Self { next: 0, strangers: BTreeMap::new(), members: BTreeMap::new(), waiting: Arc::new(Semaphore::new(WAITING)) }
    }
}

struct State {
    refused: AtomicBool,
    task: AtomicWaker,
    number: u64,
    open: Arc<Mutex<Open>>,
    parallel: Arc<Semaphore>,
}

impl Default for State {
    fn default() -> Self {
        Self { refused: AtomicBool::default(), task: AtomicWaker::default(), number: 0, open: Arc::default(),
            parallel: Arc::new(Semaphore::new(PARALLEL)) }
    }
}

/// Ends one connection at once. Every request carries that of its connection as an extension.
#[derive(Clone, Default)]
pub(crate) struct Refusal(Arc<State>);

impl Refusal {
    /// Resets the connection, even while the client takes nothing. The kernel drops what it has not sent.
    pub(crate) fn reset(&self) {
        self.0.refused.store(true, Ordering::Release);
        self.0.task.wake();
    }

    /// A member's session or device password was confirmed on this connection.
    pub(crate) fn member(&self, account: Uuid) {
        let Ok(mut open) = self.0.open.lock() else { return };
        if !open.strangers.contains_key(&self.0.number) || open.members.len() >= MEMBERS
            || open.members.values().filter(|other| **other == account).count() >= ACCOUNT { return; }
        open.strangers.remove(&self.0.number);
        open.members.insert(self.0.number, account);
        self.0.parallel.add_permits(STREAMS as usize);
    }

    /// Lets one request begin. Without a confirmed member only a few of a connection run at once.
    async fn turn(&self) -> Option<Turn> {
        let state = &self.0;
        let permit = match state.parallel.clone().try_acquire_owned() {
            Ok(permit) => permit,
            Err(_) => {
                let waiting = state.open.lock().ok()?.waiting.clone();
                let _waiting = waiting.try_acquire_owned().ok()?;
                timeout(CHECK_TIMEOUT, state.parallel.clone().acquire_owned()).await.ok()?.ok()?
            }
        };
        if let Some(stranger) = state.open.lock().ok()?.strangers.get_mut(&state.number) { stranger.running += 1; }
        Some(Turn { _permit: permit, running: Running(state.clone()) })
    }

    #[cfg(test)]
    pub(crate) fn is_reset(&self) -> bool { self.0.refused.load(Ordering::Acquire) }
}

#[derive(Clone, Default)]
pub(crate) struct Connections(Arc<Mutex<Open>>);

/// One client can have many IPv6 addresses, but they share a network of 64 bits.
fn network(address: IpAddr) -> IpAddr {
    match address.to_canonical() {
        IpAddr::V6(address) => Ipv6Addr::from_bits(address.to_bits() >> 64 << 64).into(),
        address => address,
    }
}

/// A request that may run, until its answer begins.
struct Turn { _permit: OwnedSemaphorePermit, running: Running }

/// Marks its connection as in use, until its answer has ended.
struct Running(Arc<State>);

impl Drop for Running {
    fn drop(&mut self) {
        let Ok(mut open) = self.0.open.lock() else { return };
        if let Some(stranger) = open.strangers.get_mut(&self.0.number) {
            stranger.running -= 1;
            stranger.since = Instant::now();
        }
    }
}

struct Answer { body: Body, _running: Running }

impl HttpBody for Answer {
    type Data = Bytes;
    type Error = axum::Error;

    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, axum::Error>>> {
        Pin::new(&mut self.body).poll_frame(cx)
    }

    fn is_end_stream(&self) -> bool { self.body.is_end_stream() }
    fn size_hint(&self) -> SizeHint { self.body.size_hint() }
}

/// Runs a request within the limits for its connection.
pub(crate) async fn bounded(request: Request, next: Next) -> Response {
    if request.headers().len() > FIELDS { return StatusCode::REQUEST_HEADER_FIELDS_TOO_LARGE.into_response(); }
    let Some(connection) = request.extensions().get::<Refusal>().cloned() else { return next.run(request).await };
    let Some(Turn { _permit, running }) = connection.turn().await else {
        crate::places::refused();
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    next.run(request).await.map(|body| Body::new(Answer { body, _running: running }))
}

impl Open {
    /// The connection that gives way to a new one, if there must be one: first one that is idle, or at least without a
    /// request, and among equals the oldest. So nobody loses a sign-in while others are idle.
    fn crowded(&mut self) -> Option<Weak<State>> {
        if self.strangers.len() < STRANGERS { return None; }
        let mut counts: BTreeMap<IpAddr, usize> = BTreeMap::new();
        for stranger in self.strangers.values() { *counts.entry(stranger.address).or_default() += 1; }
        let most = *counts.values().max()?;
        let number = self.strangers.iter()
            .filter(|(_, stranger)| most <= CROWD || counts[&stranger.address] == most)
            .min_by_key(|(number, stranger)| {
                let use_ = if stranger.running > 0 { 2 } else { u8::from(stranger.since.elapsed() < IDLE) };
                (use_, Reverse(counts[&stranger.address]), **number)
            }).map(|(number, _)| *number)?;
        self.strangers.remove(&number).map(|stranger| stranger.state)
    }
}

impl Connections {
    fn add(&self, address: IpAddr) -> Arc<State> {
        let mut open = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        open.next += 1;
        let state = Arc::new(State { number: open.next, open: self.0.clone(), ..State::default() });
        let oldest = open.crowded();
        open.strangers.insert(state.number, Stranger { address: network(address), state: Arc::downgrade(&state), running: 0, since: Instant::now() });
        drop(open);
        if let Some(oldest) = oldest.and_then(|state| state.upgrade()) { Refusal(oldest).reset(); }
        state
    }
}

impl<S> Accept<TcpStream, S> for Connections {
    type Stream = Connection;
    type Service = <Extension<Refusal> as Layer<S>>::Service;
    type Future = Ready<io::Result<(Self::Stream, Self::Service)>>;

    fn accept(&self, stream: TcpStream, service: S) -> Self::Future {
        let state = self.add(stream.peer_addr().map_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED), |address| address.ip()));
        let service = Extension(Refusal(state.clone())).layer(service);
        if let Err(error) = SockRef::from(&stream).set_tcp_notsent_lowat(UNSENT_LIMIT) {
            static REPORTED: Once = Once::new();
            REPORTED.call_once(|| eprintln!("Gateway cannot limit the unsent data of a connection: {error}"));
        }
        ready(Ok((Connection { stream, state }, service)))
    }
}

pub(crate) struct Connection {
    stream: TcpStream,
    state: Arc<State>,
}

impl Connection {
    /// The stream, unless the connection was refused. Registers the task first, so no refusal is missed.
    fn open(&mut self, cx: &Context<'_>) -> io::Result<Pin<&mut TcpStream>> {
        self.state.task.register(cx.waker());
        if self.state.refused.load(Ordering::Acquire) { return Err(io::ErrorKind::ConnectionReset.into()); }
        Ok(Pin::new(&mut self.stream))
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        if let Ok(mut open) = self.state.open.lock() {
            open.strangers.remove(&self.state.number);
            open.members.remove(&self.state.number);
        }
        // Closing with a zero linger time sends a reset instead of the queued data.
        if self.state.refused.load(Ordering::Acquire) {
            let _ = SockRef::from(&self.stream).set_linger(Some(Duration::ZERO));
        }
    }
}

impl AsyncRead for Connection {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buffer: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        self.open(cx)?.poll_read(cx, buffer)
    }
}

impl AsyncWrite for Connection {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, data: &[u8]) -> Poll<io::Result<usize>> {
        self.open(cx)?.poll_write(cx, data)
    }

    fn poll_write_vectored(
        mut self: Pin<&mut Self>, cx: &mut Context<'_>, data: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        self.open(cx)?.poll_write_vectored(cx, data)
    }

    fn is_write_vectored(&self) -> bool { self.stream.is_write_vectored() }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.open(cx)?.poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.open(cx)?.poll_shutdown(cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Router, routing::get};
    use tokio::{io::{AsyncReadExt, AsyncWriteExt}, time::sleep};

    /// The server's own limits, without TLS. A request for /member confirms its connection for one account.
    async fn server(head_time: Duration) -> (std::net::SocketAddr, Connections) {
        let (connections, account) = (Connections::default(), Uuid::new_v4());
        let router = Router::new().route("/", get(|| async { "x" })).route("/member", get(move |Extension(connection): Extension<Refusal>| async move {
            connection.member(account);
            "x"
        }));
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        let mut server = axum_server::from_tcp(listener).unwrap().acceptor(connections.clone());
        limit(server.http_builder(), head_time);
        tokio::spawn(async move { server.serve(router.into_make_service()).await.unwrap() });
        (address, connections)
    }

    async fn get_on(stream: &mut TcpStream, path: &str) -> bool {
        let mut answer = [0; 512];
        stream.write_all(format!("GET {path} HTTP/1.1\r\nHost: x\r\n\r\n").as_bytes()).await.is_ok()
            && timeout(Duration::from_secs(5), stream.read(&mut answer)).await.unwrap().is_ok_and(|size| answer[..size].starts_with(b"HTTP/1.1 200"))
    }

    fn counts(connections: &Connections) -> (usize, usize) {
        let open = connections.0.lock().unwrap();
        (open.strangers.len(), open.members.len())
    }

    #[tokio::test]
    async fn a_crowd_of_unknown_connections_loses_its_oldest_and_those_of_members_stay() {
        let (address, connections) = server(HEAD_TIME).await;
        let connect = || async { TcpStream::connect(address).await.unwrap() };
        let mut members = Vec::new();
        for _ in 0..ACCOUNT + 1 {
            members.push(connect().await);
            assert!(get_on(members.last_mut().unwrap(), "/member").await);
        }
        assert_eq!(counts(&connections), (1, ACCOUNT));
        let mut strangers = Vec::new();
        for _ in 0..STRANGERS + 20 { strangers.push(connect().await); }
        sleep(Duration::from_millis(300)).await;
        assert_eq!(counts(&connections), (STRANGERS, ACCOUNT));
        // A client from elsewhere keeps its connection while the crowd renews itself.
        let elsewhere = tokio::net::TcpSocket::new_v4().unwrap();
        elsewhere.bind("127.0.0.2:0".parse().unwrap()).unwrap();
        let mut elsewhere = elsewhere.connect(address).await.unwrap();
        for _ in 0..STRANGERS { strangers.push(connect().await); }
        sleep(Duration::from_millis(300)).await;
        assert!(get_on(&mut elsewhere, "/").await);
        // The members are served too, except on the one connection above their limit.
        for (number, member) in members.iter_mut().enumerate() { assert_eq!(get_on(member, "/").await, number < ACCOUNT, "{number}"); }
        assert!(!get_on(&mut strangers[0], "/").await);
        assert!(get_on(strangers.last_mut().unwrap(), "/").await);
        drop((members, strangers, elsewhere));
        sleep(Duration::from_millis(300)).await;
        assert_eq!(counts(&connections), (0, 0));
    }

    fn from(connections: &Connections, address: u32) -> Refusal { Refusal(connections.add(Ipv4Addr::from_bits(address).into())) }

    #[tokio::test]
    async fn a_connection_in_use_stays_while_others_are_idle() {
        let connections = Connections::default();
        // Two for each of many addresses, and the oldest are signing in.
        let mut signing_in = Vec::new();
        for address in 0..100 {
            let connection = from(&connections, address);
            signing_in.push((connection.turn().await.unwrap(), connection));
        }
        let others: Vec<_> = (0..300).map(|number| from(&connections, number % 200)).collect();
        assert!(signing_in.iter().all(|(_, connection)| !connection.is_reset()));
        assert_eq!(others.iter().filter(|connection| connection.is_reset()).count(), 400 - STRANGERS);
        // Among equals the oldest gives way.
        assert!(others[0].is_reset() && !others[299].is_reset());
        // A crowd at one address costs nobody else a connection, not even an idle one.
        let crowd: Vec<_> = (0..STRANGERS).map(|_| from(&connections, 1000)).collect();
        let before = others.iter().filter(|connection| connection.is_reset()).count();
        for _ in 0..STRANGERS { from(&connections, 1000); }
        assert_eq!(others.iter().filter(|connection| connection.is_reset()).count(), before);
        assert!(signing_in.iter().all(|(_, connection)| !connection.is_reset()));
        assert!(crowd[STRANGERS - 1].is_reset());
    }

    #[tokio::test]
    async fn an_unknown_connection_runs_a_few_requests_at_once() {
        let connections = Connections::default();
        let connection = from(&connections, 1);
        let mut running = Vec::new();
        for _ in 0..PARALLEL { running.push(connection.turn().await.unwrap()); }
        let next = |connection: &Refusal| { let connection = connection.clone(); tokio::spawn(async move { connection.turn().await }) };
        let waiting = next(&connection);
        sleep(Duration::from_millis(100)).await;
        assert!(!waiting.is_finished());
        running.pop();
        running.push(waiting.await.unwrap().unwrap());
        // All of them go on once it belongs to a member.
        let waiting: Vec<_> = (PARALLEL..STREAMS as usize).map(|_| next(&connection)).collect();
        sleep(Duration::from_millis(100)).await;
        connection.member(Uuid::new_v4());
        for request in waiting { running.push(request.await.unwrap().unwrap()); }
        // No more than WAITING wait on all connections together.
        let full: Vec<_> = (0..STRANGERS as u32 / 2).map(|number| from(&connections, number + 2)).collect();
        for connection in &full { for _ in 0..PARALLEL { running.push(connection.turn().await.unwrap()); } }
        let waiting: Vec<_> = full.iter().cycle().take(WAITING).map(next).collect();
        sleep(Duration::from_millis(100)).await;
        let start = Instant::now();
        assert!(full[0].turn().await.is_none());
        assert!(start.elapsed() < Duration::from_millis(100));
        for request in waiting { assert!(request.await.unwrap().is_none()); }
    }

    #[tokio::test]
    async fn a_head_has_a_limited_number_of_fields() {
        let router = Router::new().route("/", get(|| async { "x" })).layer(axum::middleware::from_fn(bounded));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        for (fields, expected) in [(FIELDS - 1, "HTTP/1.1 200"), (FIELDS, "HTTP/1.1 431")] {
            let mut stream = TcpStream::connect(address).await.unwrap();
            let head = format!("GET / HTTP/1.1\r\nHost: x\r\n{}\r\n", "a: b\r\n".repeat(fields));
            stream.write_all(head.as_bytes()).await.unwrap();
            let mut answer = [0; 64];
            let size = stream.read(&mut answer).await.unwrap();
            assert!(answer[..size].starts_with(expected.as_bytes()), "{fields}: {:?}", String::from_utf8_lossy(&answer[..size]));
        }
    }

    #[test]
    fn an_ipv6_client_is_its_network() {
        let network = |address: &str| super::network(address.parse().unwrap()).to_string();
        assert_eq!((network("2001:db8:1:2:3:4:5:6"), network("192.0.2.7"), network("::ffff:192.0.2.7")),
            ("2001:db8:1:2::".into(), "192.0.2.7".into(), "192.0.2.7".into()));
    }

    #[tokio::test]
    async fn a_head_that_never_ends_or_is_too_large_ends_the_connection() {
        let (address, _) = server(Duration::from_secs(1)).await;
        let mut slow = TcpStream::connect(address).await.unwrap();
        let start = Instant::now();
        slow.write_all(b"GET / HTTP/1.1\r\nHost: x\r\n").await.unwrap();
        let mut rest = Vec::new();
        timeout(Duration::from_secs(5), slow.read_to_end(&mut rest)).await.unwrap().ok();
        assert!((Duration::from_millis(900)..Duration::from_secs(3)).contains(&start.elapsed()), "{:?}", start.elapsed());
        let mut large = TcpStream::connect(address).await.unwrap();
        large.write_all(b"GET / HTTP/1.1\r\nHost: x\r\nX: ").await.unwrap();
        large.write_all(&vec![b'a'; 40 * 1024]).await.unwrap();
        let mut answer = [0; 64];
        let size = timeout(Duration::from_millis(500), large.read(&mut answer)).await.unwrap().unwrap();
        assert!(answer[..size].starts_with(b"HTTP/1.1 431"), "{:?}", String::from_utf8_lossy(&answer[..size]));
    }
}
