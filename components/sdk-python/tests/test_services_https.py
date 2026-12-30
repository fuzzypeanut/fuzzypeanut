"""The transport of calls between applications against a real TLS server, which ends connections in different ways."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import ssl
import subprocess
import tempfile
import threading
import time
import unittest
import unittest.mock
from uuid import uuid4

from fuzzypeanut_sdk import services
from fuzzypeanut_sdk.services import Retry, Services, Unknown

GRANT = str(uuid4())


class Platform(BaseHTTPRequestHandler):
    mode, seen = "keep", []

    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        type(self).seen.append(self.path)
        if self.path.endswith("/verify"):
            body = json.dumps({"callId": str(uuid4()), "depth": 1, "organizationId": "home", "callerPluginId": "a.b",
                               "interface": "fp.mail.receiver", "major": 1, "grant": {
                                   "grantId": GRANT, "revision": 1, "destinationId": "a", "direction": "call"}}).encode()
        elif self.path.endswith("/state"):
            body = b'{"applicationActive":true,"grants":[]}'
        else:
            body = b"x" * (services.MAX_ANSWER + 1 if self.mode == "large" else 100_000)
        if self.mode == "silent":
            time.sleep(1)
            return
        self.protocol_version = "HTTP/1.0" if self.mode == "old" else "HTTP/1.1"
        self.send_response(307 if self.mode == "redirect" else 200)
        self.send_header("X-FP-Service-Result", "provider")
        if self.mode == "redirect":
            self.send_header("Location", "/elsewhere")
        if self.mode in ("close", "short"):
            self.send_header("Connection", "close")
        if self.mode == "chunked":
            self.send_header("Transfer-Encoding", "chunked")
        else:
            self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.mode == "chunked":
            self.wfile.write(b"%x\r\n%s\r\n0\r\n\r\n" % (len(body), body))
        else:
            self.wfile.write(body[:-1] if self.mode == "short" else body)

    def log_message(self, *_):
        pass


class Quiet(ThreadingHTTPServer):
    def handle_error(self, *_):
        pass  # The client ends some connections on purpose.


class TransportTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        folder = tempfile.TemporaryDirectory()
        cls.addClassCleanup(folder.cleanup)
        key, certificate = Path(folder.name, "key.pem"), Path(folder.name, "cert.pem")
        subprocess.run(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
                        "-keyout", key, "-out", certificate, "-days", "1", "-subj", "/CN=localhost",
                        "-addext", "subjectAltName=DNS:localhost"], check=True, capture_output=True)
        server = Quiet(("127.0.0.1", 0), Platform)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(certificate, key)
        server.socket = context.wrap_socket(server.socket, server_side=True)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        cls.addClassCleanup(server.server_close)
        cls.addClassCleanup(server.shutdown)
        origin = f"https://localhost:{server.server_port}"
        cls.services = Services("fp.workload.a", lambda _: b"s" * 64, authorization_origin=origin, services_origin=origin,
                                cafile=str(certificate))

    def use(self, mode):
        Platform.mode, Platform.seen = mode, []

    def test_a_complete_answer_arrives_however_the_connection_ends(self):
        for mode in ("keep", "close", "old", "chunked"):
            self.use(mode)
            with self.subTest(mode):
                self.assertEqual(self.services.verify("t" * 43, "GET", "/a", b"").grant.grant_id, GRANT)
                self.assertTrue(self.services.grant_states([]).application_active)
                self.assertEqual(len(self.services.call(GRANT, "POST", "/a", body=b"{}").body), 100_000)

    def test_an_incomplete_or_too_large_answer_is_unknown(self):
        for mode in ("short", "large"):
            self.use(mode)
            with self.subTest(mode), self.assertRaises(Unknown):
                self.services.call(GRANT, "POST", "/a", body=b"{}")

    def test_a_redirect_is_not_followed(self):
        self.use("redirect")
        self.assertEqual(self.services.call(GRANT, "POST", "/a").status, 307)
        self.assertEqual(len(Platform.seen), 1)

    def test_the_time_limit_covers_the_whole_request(self):
        self.use("silent")
        started = time.monotonic()
        with unittest.mock.patch.object(services, "GRANT_SECONDS", 0.3), self.assertRaises(Unknown):
            self.services.call(GRANT, "POST", "/a")
        self.assertLess(time.monotonic() - started, 0.9)

    def test_nothing_was_sent_without_a_connection(self):
        with unittest.mock.patch.object(self.services, "_services", ("localhost", 1)), self.assertRaises(Retry):
            self.services.call(GRANT, "POST", "/a")


if __name__ == "__main__":
    unittest.main()
