//! Limits for connections. An unfinished request head costs memory before any other limit applies.
use axum_server::{Address, Server, tls_rustls::{RustlsAcceptor, RustlsConfig}};
use hyper_util::rt::TokioTimer;
use std::{net::SocketAddr, sync::Arc, time::Duration};

/// Time for a request head, and for a connection without one. Our clients keep an idle connection for 90 seconds.
const IDLE: Duration = Duration::from_secs(180);
/// The Gateway forwards at most 8 KiB of a callback's query. An unfinished head is held only by its size. The library compares the size only while the head is still
/// incomplete, so a head that does complete can be a little larger than this; the point is to bound one that never does. The
/// library's own default already caps the head near this size in the HTTP/1 path, so this pins the bound rather than lowering it.
const HEAD: usize = 32 * 1024;

pub fn bind(address: SocketAddr, tls: RustlsConfig) -> Server<SocketAddr, RustlsAcceptor> {
    let mut http1 = (*tls.get_inner()).clone();
    http1.alpn_protocols = vec![b"http/1.1".to_vec()];
    tls.reload_from_config(Arc::new(http1));
    limited(axum_server::bind_rustls(address, tls), IDLE)
}

/// Only HTTP/1: with both versions the time starts after the client has sent enough to tell them apart.
fn limited<A: Address, Acceptor>(server: Server<A, Acceptor>, idle: Duration) -> Server<A, Acceptor> {
    let mut server = server.http1_only();
    server.http_builder().http1().timer(TokioTimer::new()).header_read_timeout(idle).max_buf_size(HEAD);
    server
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    fn serve(idle: Duration) -> SocketAddr {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        let router = axum::Router::new().route("/", axum::routing::get(|| async { "answer" }));
        tokio::spawn(limited(axum_server::from_tcp(listener).unwrap(), idle).serve(router.into_make_service()));
        address
    }

    /// Everything the server sends until it ends the connection.
    async fn received(address: SocketAddr, sent: String) -> std::io::Result<Vec<u8>> {
        tokio::task::spawn_blocking(move || {
            let mut client = std::net::TcpStream::connect(address)?;
            client.set_read_timeout(Some(Duration::from_secs(20)))?;
            client.write_all(sent.as_bytes())?;
            let mut received = Vec::new();
            client.read_to_end(&mut received).map(|_| received)
        }).await.unwrap()
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_connection_without_a_complete_head_ends() {
        let address = serve(Duration::from_millis(500));
        for (sent, answered) in [
            ("", false),
            ("PRI ", false),
            ("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n\0\0\0\u{4}\0\0\0\0\0", false),
            ("GET / HTTP/1.1\r\nHost: loc", false),
            ("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n", true),
        ] {
            let received = received(address, sent.into()).await
                .unwrap_or_else(|error| panic!("{sent:?} stays open: {error}"));
            assert_eq!(received.ends_with(b"answer"), answered, "{sent:?}");
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_head_far_above_the_limit_is_not_answered() {
        let address = serve(Duration::from_secs(2));
        // A complete small head is answered.
        assert!(received(address, "GET / HTTP/1.1\r\nHost: localhost\r\n\r\n".into()).await.unwrap().ends_with(b"answer"));
        // A head far above the limit, in many fields, is not answered: the HTTP/1 read buffer stops before its end, so
        // the memory of the head is bounded. The ceiling is not sharp; a complete head a little above the limit can
        // still pass, which is why the head is well above it here. The end can arrive as a reset.
        let fill: String = (0..40).map(|i| format!("X-Fill-{i}: {}\r\n", "x".repeat(2000))).collect();
        let big = format!("GET / HTTP/1.1\r\nHost: localhost\r\n{fill}\r\n");
        let answered = received(address, big).await.map_or(false, |answer| answer.ends_with(b"answer"));
        assert!(!answered, "a head far above the limit is refused");
    }
}
