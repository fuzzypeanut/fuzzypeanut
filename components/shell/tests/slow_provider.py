"""A provider that is slow to exchange a code: passes the adapter's requests on to Dex and holds the answer back."""
from http.client import HTTPSConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import socket
import ssl
from threading import Thread
import time

# Seconds, written by the browser test.
DELAY = Path("/fixture-ready/provider-delay")


def serve(address):
    """Listens where the adapter expects the provider. ADDRESS is that of Dex."""
    trust = ssl.create_default_context(cafile="/fixture/ca.crt")

    class Provider(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def forward(self):
            body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            upstream = HTTPSConnection("fp-client", 5556, timeout=10)
            upstream.sock = trust.wrap_socket(socket.create_connection((address, 5556), 10), server_hostname="fp-client")
            headers = {name:value for name, value in self.headers.items() if name.lower() not in ("connection", "content-length")}
            upstream.request(self.command, self.path, body or None, headers)
            answer = upstream.getresponse()
            content = answer.read()
            upstream.close()
            if self.command == "POST" and DELAY.exists():
                time.sleep(float(DELAY.read_text()))
            try:
                self.send_response(answer.status)
                self.send_header("Content-Type", answer.getheader("Content-Type", "application/json"))
                self.send_header("Content-Length", str(len(content)))
                self.end_headers()
                self.wfile.write(content)
            except OSError:
                self.close_connection = True  # The adapter gave up.

        do_GET = do_POST = forward

        def log_message(self, *_):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 5556), Provider)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain("/run/fp/tls.crt", "/run/fp/tls.key")
    server.socket = context.wrap_socket(server.socket, server_side=True)
    Thread(target=server.serve_forever, daemon=True).start()
    return "127.0.0.1"
