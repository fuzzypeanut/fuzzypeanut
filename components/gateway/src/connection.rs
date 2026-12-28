//! Client connections that end with a refusal.
//!
//! A response that has begun can only be cut short. By default the client would still receive what the Gateway, TLS
//! and the kernel had queued for it: several MiB, which takes a slow client far longer than the five seconds within
//! which a withdrawal must be effective.
use axum::Extension;
use axum_server::accept::Accept;
use futures_util::task::AtomicWaker;
use hyper_util::{rt::{TokioExecutor, TokioTimer}, server::conn::auto::Builder};
use socket2::SockRef;
use std::{
    future::{Ready, ready},
    io,
    pin::Pin,
    sync::{Arc, Once, atomic::{AtomicBool, Ordering}},
    task::{Context, Poll},
    time::Duration,
};
use tokio::{io::{AsyncRead, AsyncWrite, ReadBuf}, net::TcpStream};
use tower_layer::Layer;

/// How much the kernel keeps for a client beyond what it can send at once. Data on its way does not count, so this does
/// not limit the speed of a distant client. It is the only bound for HTTP/2, whose connection other responses share.
const UNSENT_LIMIT: u32 = 128 * 1024;

/// Without a timer, hyper waits for the head of a request without end and lets it grow to 400 KiB.
pub(crate) fn limit(builder: &mut Builder<TokioExecutor>) {
    builder.http1().timer(TokioTimer::new()).header_read_timeout(Duration::from_secs(60)).max_buf_size(64 * 1024);
}

#[derive(Default)]
struct State {
    refused: AtomicBool,
    task: AtomicWaker,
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

    #[cfg(test)]
    pub(crate) fn is_reset(&self) -> bool { self.0.refused.load(Ordering::Acquire) }
}

#[derive(Clone)]
pub(crate) struct Connections;

impl<S> Accept<TcpStream, S> for Connections {
    type Stream = Connection;
    type Service = <Extension<Refusal> as Layer<S>>::Service;
    type Future = Ready<io::Result<(Self::Stream, Self::Service)>>;

    fn accept(&self, stream: TcpStream, service: S) -> Self::Future {
        let state = Arc::new(State::default());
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
