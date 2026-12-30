//! Client connections: how many there can be, what one can hold, and how one ends with a refusal.
//!
//! A response that has begun can only be cut short. By default the client would still receive what the Gateway, TLS
//! and the kernel had queued for it: several MiB, which takes a slow client far longer than the five seconds within
//! which a withdrawal must be effective.
use axum::{Extension, body::{Body, Bytes, HttpBody}, extract::Request, http::{StatusCode, Version}, middleware::Next, response::{IntoResponse, Response}};
use axum_server::accept::Accept;
use futures_util::task::AtomicWaker;
use http_body::{Frame, SizeHint};
use hyper_util::{rt::{TokioExecutor, TokioTimer}, server::conn::auto::Builder};
use socket2::SockRef;
use std::{
    cmp::Reverse,
    collections::BTreeMap,
    future::{Future, Ready, ready},
    io,
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
    pin::Pin,
    sync::{Arc, Mutex, Once, PoisonError, Weak, atomic::{AtomicBool, Ordering}},
    task::{Context, Poll},
    time::Duration,
};
use tokio::{io::{AsyncRead, AsyncWrite, ReadBuf}, net::TcpStream, sync::{OwnedSemaphorePermit, Semaphore}, time::{Instant, Sleep, sleep, timeout}};
use tower_layer::Layer;
use uuid::Uuid;
use crate::CHECK_TIMEOUT;

/// How much the kernel keeps for a client beyond what it can send at once. Data on its way does not count, so this does
/// not limit the speed of a distant client. It is the only bound for HTTP/2, whose connection other responses share.
const UNSENT_LIMIT: u32 = 128 * 1024;

/// How long the head of a request takes at most, from its first byte. A new connection has as long for its first request.
const HEAD_TIME: Duration = Duration::from_secs(30);
/// How long HTTP/1 keeps a connection without a request. Reverse proxies keep theirs for 60 to 120 seconds. The side that
/// sends requests has to give up first, because a request that meets the end of its connection is lost.
pub(crate) const KEPT_TIME: Duration = Duration::from_secs(180);
/// Connections on which no session or device password has been confirmed.
pub(crate) const STRANGERS: usize = 256;
/// An address with more of them than this is a crowd. While there is one, no other address loses a connection.
const CROWD: usize = 16;
/// A connection without a request for this long is idle. A new one needs a moment to send its first.
const IDLE: Duration = Duration::from_secs(2);
/// Requests that such a connection has at once. The others that HTTP/2 allows on it wait, and no other connection can
/// take their places.
pub(crate) const PARALLEL: usize = 4;
/// Fields in the head of a request. Browsers send about 20.
const FIELDS: usize = 64;
/// Requests that HTTP/2 allows on one connection.
const STREAMS: u32 = 16;
/// Connections of known members, for each account and in all. More of them count as strangers.
const ACCOUNT: usize = 32;
const MEMBERS: usize = 1024;

/// Files that the limits above and the requests to the services need, with room to spare.
const FILES: u64 = 4096;

/// Each connection is an open file. Containers often start with a limit of 1,024, which a process may raise itself.
pub(crate) fn raise_open_files() {
    let mut files = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    // SAFETY: both calls only access this struct, for as long as they run.
    let raised = unsafe {
        libc::getrlimit(libc::RLIMIT_NOFILE, &mut files) == 0 && {
            files.rlim_cur = files.rlim_max;
            libc::setrlimit(libc::RLIMIT_NOFILE, &files) == 0
        }
    };
    if !raised || files.rlim_max < FILES {
        eprintln!("Gateway may run out of open files (limit {}). Allow it at least {FILES}.", files.rlim_max);
    }
}

/// What one connection can hold.
pub(crate) fn limit(builder: &mut Builder<TokioExecutor>, kept_time: Duration) {
    // This time includes the wait for the first byte of a head. HEAD_TIME ends a head that has begun.
    builder.http1().timer(TokioTimer::new()).header_read_timeout(kept_time).max_buf_size(32 * 1024).max_headers(FIELDS);
    builder.http2().timer(TokioTimer::new()).keep_alive_interval(Duration::from_secs(30))
        .max_header_list_size(8 * 1024).max_concurrent_streams(STREAMS)
        // Enough for 40 Mbit/s to a client 100 ms away.
        .initial_stream_window_size(512 * 1024).initial_connection_window_size(512 * 1024)
        // For each request, on top of what the kernel keeps. Many answers can wait at once, and more makes none faster.
        .max_send_buf_size(16 * 1024);
}

struct Stranger {
    address: IpAddr,
    state: Weak<State>,
    /// Requests whose answer has not ended.
    running: usize,
    /// When the last one ended, or the connection began.
    since: Instant,
}

#[derive(Default)]
struct Open {
    next: u64,
    strangers: BTreeMap<u64, Stranger>,
    members: BTreeMap<u64, Uuid>,
}

struct State {
    refused: AtomicBool,
    task: AtomicWaker,
    number: u64,
    open: Arc<Mutex<Open>>,
    parallel: Arc<Semaphore>,
    address: Option<IpAddr>,
    head_time: Duration,
    requests: Mutex<Requests>,
}

/// The requests of a connection so far.
#[derive(Default)]
struct Requests {
    begun: u64,
    /// Those whose answer has not ended.
    open: usize,
    /// The connection speaks HTTP/1, so between two requests its next bytes belong to a head.
    http1: bool,
}

impl Default for State {
    fn default() -> Self {
        Self { refused: AtomicBool::default(), task: AtomicWaker::default(), number: 0, open: Arc::default(),
            parallel: Arc::new(Semaphore::new(PARALLEL)), address: None,
            head_time: HEAD_TIME, requests: Mutex::default() }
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

    /// The client's address, which is that of its connection and nothing that it says.
    pub(crate) fn address(&self) -> Option<IpAddr> { self.0.address }

    /// A member's session or device password was confirmed on this connection.
    pub(crate) fn member(&self, account: Uuid) {
        let Ok(mut open) = self.0.open.lock() else { return };
        if !open.strangers.contains_key(&self.0.number) || open.members.len() >= MEMBERS
            || open.members.values().filter(|other| **other == account).count() >= ACCOUNT { return; }
        open.strangers.remove(&self.0.number);
        open.members.insert(self.0.number, account);
        self.0.parallel.add_permits(STREAMS as usize);
    }

    /// The head of a request is complete.
    fn begin(&self, version: Version) -> Begun {
        if let Ok(mut requests) = self.0.requests.lock() {
            requests.begun += 1;
            requests.open += 1;
            requests.http1 = version < Version::HTTP_2;
        }
        Begun(self.0.clone())
    }

    /// Lets one request run. Without a confirmed member only a few of a connection run at once.
    async fn turn(&self) -> Option<Turn> {
        let state = &self.0;
        let permit = timeout(CHECK_TIMEOUT, state.parallel.clone().acquire_owned()).await.ok()?.ok()?;
        if let Some(stranger) = state.open.lock().ok()?.strangers.get_mut(&state.number) { stranger.running += 1; }
        Some(Turn { _permit: permit, running: Running(state.clone()) })
    }

    #[cfg(test)]
    pub(crate) fn is_reset(&self) -> bool { self.0.refused.load(Ordering::Acquire) }
}

#[derive(Clone)]
pub(crate) struct Connections { open: Arc<Mutex<Open>>, head_time: Duration }

impl Default for Connections {
    fn default() -> Self { Self { open: Arc::default(), head_time: HEAD_TIME } }
}

impl Connections {
    /// For the listener of the workloads, whose heads are small and come at once.
    pub(crate) fn workloads() -> Self { Self { head_time: Duration::from_secs(5), ..Self::default() } }
}

/// One client can have many IPv6 addresses, but they share a network of 64 bits.
pub(crate) fn network(address: IpAddr) -> IpAddr {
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

/// A request whose answer has not ended.
struct Begun(Arc<State>);

impl Drop for Begun {
    fn drop(&mut self) { if let Ok(mut requests) = self.0.requests.lock() { requests.open -= 1; } }
}

struct Answer { body: Body, _running: Running, _begun: Begun }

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
    let Some(connection) = request.extensions().get::<Refusal>().cloned() else { return next.run(request).await };
    let begun = connection.begin(request.version());
    if request.headers().len() > FIELDS { return StatusCode::REQUEST_HEADER_FIELDS_TOO_LARGE.into_response(); }
    let Some(Turn { _permit, running }) = connection.turn().await else {
        crate::places::refused();
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    next.run(request).await.map(|body| Body::new(Answer { body, _running: running, _begun: begun }))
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
    fn add(&self, address: Option<IpAddr>) -> Arc<State> {
        let mut open = self.open.lock().unwrap_or_else(PoisonError::into_inner);
        open.next += 1;
        let state = Arc::new(State { number: open.next, open: self.open.clone(), address, head_time: self.head_time, ..State::default() });
        let oldest = open.crowded();
        open.strangers.insert(state.number, Stranger { address: network(address.unwrap_or(Ipv4Addr::UNSPECIFIED.into())), state: Arc::downgrade(&state), running: 0, since: Instant::now() });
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
        let state = self.add(stream.peer_addr().ok().map(|address| address.ip()));
        let service = Extension(Refusal(state.clone())).layer(service);
        if let Err(error) = SockRef::from(&stream).set_tcp_notsent_lowat(UNSENT_LIMIT) {
            static REPORTED: Once = Once::new();
            REPORTED.call_once(|| eprintln!("Gateway cannot limit the unsent data of a connection: {error}"));
        }
        let head = Some((0, Box::pin(sleep(self.head_time))));
        ready(Ok((Connection { stream, state, head }, service)))
    }
}

pub(crate) struct Connection {
    stream: TcpStream,
    state: Arc<State>,
    /// When the head on its way must be complete, and how many requests had begun before it.
    head: Option<(u64, Pin<Box<Sleep>>)>,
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
        let before = buffer.filled().len();
        let read = self.open(cx)?.poll_read(cx, buffer);
        let Connection { state, head, .. } = &mut *self;
        let Ok(requests) = state.requests.lock() else { return read };
        // The request that this head belonged to has begun.
        if head.as_ref().is_some_and(|(begun, _)| *begun < requests.begun) { *head = None; }
        if read.is_ready() {
            if head.is_none() && requests.http1 && requests.open == 0 && buffer.filled().len() > before {
                *head = Some((requests.begun, Box::pin(sleep(state.head_time))));
            }
            return read;
        }
        // Without its whole head in time, the connection ends as if the client had closed it.
        match head { Some((_, time)) => time.as_mut().poll(cx).map(Ok), None => Poll::Pending }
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
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    const SLOW: Duration = Duration::from_millis(300);

    fn frame(kind: u8, flags: u8, stream: u32, payload: &[u8]) -> Vec<u8> {
        let mut frame = (payload.len() as u32).to_be_bytes()[1..].to_vec();
        frame.extend([kind, flags]);
        frame.extend(stream.to_be_bytes());
        frame.extend(payload);
        frame
    }

    /// Requests for PATH on one new HTTP/2 connection from FROM, each with FIELDS more fields of SIZE bytes. Returns the
    /// server's settings and, for each request, its status and when it came. HTTP/2 refuses one above its limit with 0.
    async fn http2(address: std::net::SocketAddr, from: &str, path: &str, requests: u32, fields: usize, size: usize)
        -> (BTreeMap<u16, u32>, BTreeMap<u32, (u16, Duration)>) {
        let socket = tokio::net::TcpSocket::new_v4().unwrap();
        socket.bind(format!("{from}:0").parse().unwrap()).unwrap();
        let mut stream = socket.connect(address).await.unwrap();
        // GET, http, the path and the authority, from the static table of HPACK or as they are.
        let mut head = vec![0x82, 0x86, 0x04, path.len() as u8];
        head.extend(path.bytes().chain([0x01, 1, b'x']));
        for _ in 0..fields {
            head.extend([0x00, 1, b'a', size as u8]);
            head.extend(vec![b'v'; size]);
        }
        let mut data = b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n".to_vec();
        data.extend(frame(4, 0, 0, &[]));
        for number in 0..requests { data.extend(frame(1, 5, number * 2 + 1, &head)); }
        let start = Instant::now();
        stream.write_all(&data).await.unwrap();
        let (mut settings, mut answers) = (BTreeMap::new(), BTreeMap::new());
        while answers.len() < requests as usize {
            let mut head = [0; 9];
            timeout(Duration::from_secs(5), stream.read_exact(&mut head)).await.unwrap().unwrap();
            let mut payload = vec![0; u32::from_be_bytes([0, head[0], head[1], head[2]]) as usize];
            stream.read_exact(&mut payload).await.unwrap();
            let number = u32::from_be_bytes(head[5..].try_into().unwrap()) / 2;
            match head[3] {
                1 => {
                    // 431 and 503 are not in the static table. These are their Huffman codes.
                    let status = match payload[..] {
                        [0x88, ..] => 200,
                        [_, 0x83, 0x69, 0x90, 0xff, ..] => 431,
                        [_, 0x82, 0x6c, 0x0d | 0x0c, ..] | [_, 0x83, 0x6c, ..] => 503,
                        _ => panic!("{payload:02x?}"),
                    };
                    answers.insert(number, (status, start.elapsed()));
                }
                3 => { answers.insert(number, (0, start.elapsed())); }
                4 if head[4] & 1 == 0 => for setting in payload.chunks(6) {
                    settings.insert(u16::from_be_bytes([setting[0], setting[1]]), u32::from_be_bytes(setting[2..].try_into().unwrap()));
                },
                _ => {}
            }
        }
        (settings, answers)
    }

    fn with(answers: &BTreeMap<u32, (u16, Duration)>, status: u16) -> usize {
        answers.values().filter(|(other, _)| *other == status).count()
    }

    #[tokio::test]
    async fn http2_limits_the_head_and_the_number_of_requests() {
        let (address, _connections) = server(HEAD_TIME, KEPT_TIME).await;
        for (fields, size, status) in [(FIELDS, 1, 200), (FIELDS + 1, 1, 431), (57, 100, 200), (62, 100, 431)] {
            let (settings, answers) = http2(address, "127.0.0.1", "/", 1, fields, size).await;
            assert_eq!((settings.get(&3), settings.get(&6)), (Some(&STREAMS), Some(&(8 * 1024))));
            assert_eq!(with(&answers, status), 1, "{fields} fields of {size}: {answers:?}");
        }
        let (_, answers) = http2(address, "127.0.0.1", "/slow", STREAMS + 1, 0, 0).await;
        assert_eq!((with(&answers, 200), with(&answers, 0)), (STREAMS as usize, 1), "{answers:?}");
        // PARALLEL at once.
        for round in 1..=STREAMS / PARALLEL as u32 {
            let done = answers.values().filter(|(status, at)| *status == 200 && *at < SLOW * round + SLOW / 2).count();
            assert_eq!(done, round as usize * PARALLEL, "{answers:?}");
        }
    }

    #[tokio::test]
    async fn a_busy_client_does_not_take_the_requests_of_another() {
        let (address, _connections) = server(HEAD_TIME, KEPT_TIME).await;
        let busy: Vec<_> = (0..24).map(|_| tokio::spawn(http2(address, "127.0.0.2", "/slow", STREAMS, 0, 0))).collect();
        sleep(SLOW / 3).await;
        let (_, page) = http2(address, "127.0.0.1", "/slow", STREAMS, 0, 0).await;
        assert_eq!(with(&page, 200), STREAMS as usize, "{page:?}");
        for client in busy { client.await.unwrap(); }
    }

    /// The server's own limits, without TLS. A request for /member confirms its connection for one account.
    async fn server(head_time: Duration, kept_time: Duration) -> (std::net::SocketAddr, Connections) {
        let (connections, account) = (Connections { head_time, ..Connections::default() }, Uuid::new_v4());
        let router = Router::new().route("/", get(|| async { "x" })).route("/slow", get(|| async {
            sleep(SLOW).await;
            "x"
        })).route("/longer", get(|| async {
            sleep(Duration::from_millis(1200)).await;
            "x"
        })).route("/member", get(move |Extension(connection): Extension<Refusal>| async move {
            connection.member(account);
            "x"
        })).layer(axum::middleware::from_fn(bounded));
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        let mut server = axum_server::from_tcp(listener).unwrap().acceptor(connections.clone());
        limit(server.http_builder(), kept_time);
        tokio::spawn(async move { server.serve(router.into_make_service()).await.unwrap() });
        (address, connections)
    }

    async fn get_on(stream: &mut TcpStream, path: &str) -> bool {
        let mut answer = [0; 512];
        stream.write_all(format!("GET {path} HTTP/1.1\r\nHost: x\r\n\r\n").as_bytes()).await.is_ok()
            && timeout(Duration::from_secs(5), stream.read(&mut answer)).await.unwrap().is_ok_and(|size| answer[..size].starts_with(b"HTTP/1.1 200"))
    }

    fn counts(connections: &Connections) -> (usize, usize) {
        let open = connections.open.lock().unwrap();
        (open.strangers.len(), open.members.len())
    }

    #[tokio::test]
    async fn a_crowd_of_unknown_connections_loses_its_oldest_and_those_of_members_stay() {
        let (address, connections) = server(HEAD_TIME, KEPT_TIME).await;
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
        for _ in 0..STRANGERS {
            strangers.push(connect().await);
            // One that has lost its place by now.
            strangers.remove(1);
        }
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

    fn from(connections: &Connections, address: u32) -> Refusal { Refusal(connections.add(Some(Ipv4Addr::from_bits(address).into()))) }

    #[test]
    fn the_limit_of_open_files_is_raised() {
        raise_open_files();
        let limits = std::fs::read_to_string("/proc/self/limits").unwrap();
        let files: Vec<_> = limits.lines().find(|line| line.starts_with("Max open files")).unwrap().split_whitespace().collect();
        assert_eq!(files[3], files[4], "{limits}");
    }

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
        // On an unknown connection the others end after a while.
        let connection = from(&connections, 2);
        for _ in 0..PARALLEL { running.push(connection.turn().await.unwrap()); }
        assert!(connection.turn().await.is_none());
    }

    #[tokio::test]
    async fn http1_limits_the_head() {
        let (address, _connections) = server(HEAD_TIME, KEPT_TIME).await;
        for (fields, size, expected) in [(FIELDS - 1, 1, "HTTP/1.1 200"), (FIELDS, 1, "HTTP/1.1 431"), (1, 30 * 1024, "HTTP/1.1 200"), (1, 40 * 1024, "HTTP/1.1 431")] {
            let mut stream = TcpStream::connect(address).await.unwrap();
            let head = format!("GET / HTTP/1.1\r\nHost: x\r\n{}\r\n", format!("a: {}\r\n", "b".repeat(size)).repeat(fields));
            stream.write_all(head.as_bytes()).await.unwrap();
            let mut answer = [0; 64];
            let size = stream.read(&mut answer).await.unwrap();
            assert!(answer[..size].starts_with(expected.as_bytes()), "{fields}: {:?}", String::from_utf8_lossy(&answer[..size]));
        }
    }

    #[tokio::test]
    async fn a_connection_is_kept_between_requests_for_longer_than_a_head_may_take() {
        let (head_time, kept_time) = (Duration::from_millis(500), Duration::from_secs(2));
        let (address, connections) = server(head_time, kept_time).await;
        let ended = |mut stream: TcpStream| async move {
            let start = Instant::now();
            timeout(kept_time * 2, stream.read_to_end(&mut Vec::new())).await.unwrap().ok();
            start.elapsed()
        };
        for path in ["/", "/member"] {
            let mut kept = TcpStream::connect(address).await.unwrap();
            assert!(get_on(&mut kept, path).await);
            // A request after a pause is served, also one that takes longer than a head may.
            for path in ["/", "/longer", "/"] {
                sleep(head_time * 2).await;
                assert!(get_on(&mut kept, path).await, "{path}");
            }
            // The next head never ends, whether the client goes on sending or not.
            sleep(head_time * 2).await;
            kept.write_all(b"GET / HTTP/1.1\r\n").await.unwrap();
            sleep(head_time / 2).await;
            kept.write_all(b"Host: x\r\n").await.unwrap();
            assert!((head_time / 4..head_time).contains(&ended(kept).await));
        }
        // Without another request it ends too.
        let mut idle = TcpStream::connect(address).await.unwrap();
        assert!(get_on(&mut idle, "/").await);
        assert!((kept_time * 3 / 4..kept_time * 3 / 2).contains(&ended(idle).await));
        // A new connection has as long for its first request as for a head.
        assert!((head_time / 2..head_time * 2).contains(&ended(TcpStream::connect(address).await.unwrap()).await));
        sleep(Duration::from_millis(100)).await;
        assert_eq!(counts(&connections), (0, 0));
    }

    #[tokio::test]
    async fn http2_keeps_a_connection_after_its_first_request() {
        let (address, connections) = server(Duration::from_millis(500), Duration::from_secs(1)).await;
        let mut streams = Vec::new();
        for request in [true, false] {
            let mut stream = TcpStream::connect(address).await.unwrap();
            stream.write_all(b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n").await.unwrap();
            stream.write_all(&frame(4, 0, 0, &[])).await.unwrap();
            if request { stream.write_all(&frame(1, 5, 1, &[0x82, 0x86, 0x84, 0x01, 1, b'x'])).await.unwrap(); }
            streams.push(stream);
        }
        for _ in 0..4 {
            sleep(Duration::from_millis(500)).await;
            // A ping is not the head of a request.
            streams[0].write_all(&frame(6, 0, 0, &[0; 8])).await.unwrap();
        }
        assert_eq!(counts(&connections), (1, 0));
    }

    #[test]
    fn an_ipv6_client_is_its_network() {
        let network = |address: &str| super::network(address.parse().unwrap()).to_string();
        assert_eq!((network("2001:db8:1:2:3:4:5:6"), network("192.0.2.7"), network("::ffff:192.0.2.7")),
            ("2001:db8:1:2::".into(), "192.0.2.7".into(), "192.0.2.7".into()));
    }

    #[tokio::test]
    async fn a_head_that_never_ends_or_is_too_large_ends_the_connection() {
        let (address, _) = server(Duration::from_secs(1), KEPT_TIME).await;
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
