"""Disposable HTTPS interoperability fixture. All proofs and responses are synthetic."""
import json
import ssl
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

FIXTURE = json.loads(Path("/work/contracts/shell/sdk-fixtures.json").read_text())
ERROR = {"code": "ACCESS_DENIED", "message": "Synthetic denial", "requestId": "fixture-request"}
PROOFS = {"Bearer fixture-proof", None}


class Handler(BaseHTTPRequestHandler):
    def emit(self, status, payload, headers=()):
        data = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        for name, value in headers:
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        target = urlsplit(self.path)
        if self.headers.get("Authorization") not in PROOFS:
            self.emit(400, {"code": "UNEXPECTED_AUTHORIZATION"})
        elif target.path == "/api/v1/fixture/page" and parse_qs(target.query) == {"cursor": ["opaque+page=/"]}:
            self.emit(200, {"items": [FIXTURE["resource"]], "nextCursor": "successor"})
        elif target.path == "/api/v1/fixture/deny":
            self.emit(403, ERROR)
        elif target.path == "/api/v1/fixture/redirect":
            self.emit(307, ERROR, [("Location", "/api/v1/fixture/no-forward")])
        elif target.path == "/api/v1/fixture/no-forward":
            self.emit(418, {"code": "REDIRECT_FOLLOWED"})
        else:
            self.emit(404, ERROR)

    def do_POST(self):
        size = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(size)) if 0 < size <= 16384 else None
        if self.path == "/api/v1/authorization/check":
            if self.headers.get("Authorization") != "Bearer fixture-proof" or not isinstance(body, dict):
                self.emit(403, ERROR)
            elif body == FIXTURE["request"]:
                self.emit(200, {"decision": "allow", "policyRevision": 7, "validUntil": "2026-01-01T00:00:00Z"})
            elif body == {**FIXTURE["request"], "action": "org.example.contacts.denied"}:
                self.emit(200, {"decision": "deny", "policyRevision": 7, "validUntil": "2026-01-01T00:00:00Z"})
            elif body == {**FIXTURE["request"], "action": "org.example.contacts.malformed"}:
                self.emit(200, {"decision": "allow", "policyRevision": 0, "validUntil": "2026-01-01T00:00:00Z"})
            else:
                self.emit(403, ERROR)
        elif (self.path == "/api/v1/fixture/mutation" and body == FIXTURE["request"]
                and self.headers.get("Idempotency-Key") == "sdk-fixture"
                and self.headers.get("Authorization") in PROOFS):
            self.emit(200, {"decision": "allow"})
        else:
            self.emit(400, {"code": "WIRE_MISMATCH"})


server = ThreadingHTTPServer(("0.0.0.0", 8443), Handler)
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain("/fixture/tls.crt", "/fixture/tls.key")
server.socket = context.wrap_socket(server.socket, server_side=True)
server.serve_forever()
