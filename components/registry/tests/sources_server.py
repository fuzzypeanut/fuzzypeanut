"""Test-only HTTPS static source for components/registry/tests/sources.py. Records every request.

Hosts (one certificate, signed by the fixture CA):
- static.test, public.test, cdn.test: files under /srv. Blob paths under /cdn/<rest>, /evil/<rest> and /r<n>/<rest>
  redirect to https://cdn.test/<rest>, https://evil.test/<rest> and, n times on the same host, to /<rest>.
  /moved/<rest> redirects everything, including the index. /token issues the anonymous token for token-oci.test.
- token-oci.test: a minimal OCI Distribution endpoint serving /srv/token-registry/<hex> only with that token.
Hex digests listed in /srv/_slow are sent at about 1 MiB/s. Range requests of the form bytes=N- are honoured.
"""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import re
import ssl
import threading
import time
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

ROOT = Path("/srv")
RECORDS = Path("/records/requests.jsonl")
TOKEN = "fixture-token"
lock = threading.Lock()
OCI = re.compile(r"^/v2/([a-z0-9/._-]+)/(manifests|blobs)/sha256:([0-9a-f]{64})$")


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def record(self):
        entry = {"host": self.headers.get("Host", ""), "method": self.command, "path": self.path,
                 "headers": [[name.lower(), value] for name, value in self.headers.items()]}
        with lock, RECORDS.open("a") as records:
            records.write(json.dumps(entry) + "\n")

    def reply(self, status, body=b"", headers=()):
        self.send_response(status)
        for name, value in headers:
            self.send_header(name, value)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def redirect(self, location):
        self.reply(302, headers=[("Location", location)])

    def serve(self, path):
        path = path.resolve()
        if ROOT.resolve() not in path.parents or not path.is_file():
            return self.reply(404)
        data = path.read_bytes()
        start = 0
        match = re.fullmatch(r"bytes=(\d+)-", self.headers.get("Range", ""))
        if match:
            start = int(match.group(1))
            if start >= len(data):
                return self.reply(416, headers=[("Content-Range", f"bytes */{len(data)}")])
            self.send_response(206)
            self.send_header("Content-Range", f"bytes {start}-{len(data) - 1}/{len(data)}")
        else:
            self.send_response(200)
        self.send_header("Content-Length", str(len(data) - start))
        self.send_header("Content-Type", "application/octet-stream")
        self.end_headers()
        slow = (ROOT / "_slow").is_file() and path.name in (ROOT / "_slow").read_text().split()
        for offset in range(start, len(data), 65536):
            try:
                self.wfile.write(data[offset:offset + 65536])
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                return
            if slow:
                time.sleep(0.06)

    def do_GET(self):
        self.record()
        host = self.headers.get("Host", "").split(":")[0]
        url = urlsplit(self.path)
        path = url.path
        if host == "token-oci.test":
            match = OCI.match(path)
            if not match:
                return self.reply(404)
            if self.headers.get("Authorization") != f"Bearer {TOKEN}":
                challenge = (f'Bearer realm="https://static.test/token",service="token-oci.test",'
                             f'scope="repository:{match.group(1)}:pull"')
                return self.reply(401, headers=[("WWW-Authenticate", challenge)])
            return self.serve(ROOT / "token-registry" / match.group(3))
        if host not in ("static.test", "public.test", "cdn.test"):
            return self.reply(404)
        if path == "/token":
            query = parse_qs(url.query)
            if query.get("service") != ["token-oci.test"] or not query.get("scope", [""])[0].endswith(":pull"):
                return self.reply(400)
            return self.reply(200, json.dumps({"token": TOKEN}).encode(), [("Content-Type", "application/json")])
        parts = path.lstrip("/").split("/", 1)
        if len(parts) == 2 and parts[0] == "moved":
            return self.redirect(f"/{parts[1]}")
        if len(parts) == 2 and "/blobs/" in path:
            head, rest = parts
            if head == "cdn":
                return self.redirect(f"https://cdn.test/{rest}")
            if head == "evil":
                return self.redirect(f"https://evil.test/{rest}")
            hops = re.fullmatch(r"r(\d+)", head)
            if hops:
                remaining = int(hops.group(1))
                return self.redirect(f"/r{remaining - 1}/{rest}" if remaining > 1 else f"/{rest}")
        if len(parts) == 2 and (parts[0] in ("cdn", "evil") or re.fullmatch(r"r\d+", parts[0])):
            path = "/" + parts[1]
        return self.serve(ROOT / path.lstrip("/"))


server = ThreadingHTTPServer((os.environ.get("FP_FIXTURE_ADDRESS", "0.0.0.0"), 443), Handler)
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain("/tls/tls.crt", "/tls/tls.key")
server.socket = context.wrap_socket(server.socket, server_side=True)
server.serve_forever()
