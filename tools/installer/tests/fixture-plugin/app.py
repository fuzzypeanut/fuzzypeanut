"""Fixture plugin for PRD 0031 acceptance 1 (IN-8). Test use only; never published to a real source.

`migrate` (run by the deployment controller with FP_DATABASE_URL_FILE) creates one table and records that it ran,
with a random installation ID that only a fresh database gets (issue #124 tells a reattached database from a fresh one).
Without arguments it serves HTTPS with the credential bundle the controller enrolled at /run/fp/workload:
GET .../status reports the PostgreSQL role it is connected as from `databaseUrl` in application.json, whether the
migration ran and its installation ID, and the SHA-256 of the administrator secret delivered as
/run/fp/application/secrets/admin-token. The readiness challenge is signed with the enrolled readiness key. Only the
Python standard library and the image's OpenSSL are used: a minimal PostgreSQL client (TLS, SCRAM-SHA-256, simple query) is below.
"""
import base64
import hashlib
import hmac
import json
import os
from pathlib import Path
import secrets
import socket
import ssl
import struct
import subprocess
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlsplit, parse_qs
from uuid import UUID

PLUGIN = "net.example.ledger"
BUNDLE = Path("/run/fp/workload")
SECRET = Path("/run/fp/application/secrets/admin-token")


def query(url, ca, statements):
    """Runs each statement over one TLS connection and returns the rows of the last one."""
    parts = urlsplit(url)
    raw = socket.create_connection((parts.hostname, parts.port or 5432), timeout=10)
    raw.sendall(struct.pack("!ii", 8, 80877103))
    if raw.recv(1) != b"S":
        raise RuntimeError("PostgreSQL refused TLS")
    context = ssl.create_default_context(cafile=ca)
    sock = context.wrap_socket(raw, server_hostname=parts.hostname)

    def receive():
        header = b""
        while len(header) < 5:
            chunk = sock.recv(5 - len(header))
            if not chunk:
                raise RuntimeError("connection closed")
            header += chunk
        kind, length = header[:1], struct.unpack("!i", header[1:])[0]
        body = b""
        while len(body) < length - 4:
            chunk = sock.recv(length - 4 - len(body))
            if not chunk:
                raise RuntimeError("connection closed")
            body += chunk
        if kind == b"E":
            fields = dict((item[:1], item[1:].decode()) for item in body.split(b"\0") if item)
            raise RuntimeError(fields.get(b"C", "") + " " + fields.get(b"M", ""))
        return kind, body

    def send(kind, body):
        sock.sendall(kind + struct.pack("!i", len(body) + 4) + body)

    user, password = unquote(parts.username), unquote(parts.password)
    database = parts.path.lstrip("/")
    startup = b"user\0" + user.encode() + b"\0database\0" + database.encode() + b"\0\0"
    sock.sendall(struct.pack("!ii", len(startup) + 8, 196608) + startup)
    nonce = base64.b64encode(secrets.token_bytes(18)).decode()
    first_bare = f"n=,r={nonce}"
    while True:
        kind, body = receive()
        if kind == b"Z":
            break
        if kind != b"R":
            continue
        code = struct.unpack("!i", body[:4])[0]
        if code == 10:
            if b"SCRAM-SHA-256\0" not in body[4:]:
                raise RuntimeError("SCRAM-SHA-256 not offered")
            message = ("n,," + first_bare).encode()
            send(b"p", b"SCRAM-SHA-256\0" + struct.pack("!i", len(message)) + message)
        elif code == 11:
            server_first = body[4:].decode()
            fields = dict(item.split("=", 1) for item in server_first.split(","))
            if not fields["r"].startswith(nonce):
                raise RuntimeError("SCRAM nonce mismatch")
            salted = hashlib.pbkdf2_hmac("sha256", password.encode(), base64.b64decode(fields["s"]), int(fields["i"]))
            client_key = hmac.digest(salted, b"Client Key", "sha256")
            final_bare = f"c=biws,r={fields['r']}"
            auth = f"{first_bare},{server_first},{final_bare}".encode()
            signature = hmac.digest(hashlib.sha256(client_key).digest(), auth, "sha256")
            proof = base64.b64encode(bytes(a ^ b for a, b in zip(client_key, signature))).decode()
            expected = hmac.digest(hmac.digest(salted, b"Server Key", "sha256"), auth, "sha256")
            send(b"p", f"{final_bare},p={proof}".encode())
        elif code == 12:
            if dict(item.split("=", 1) for item in body[4:].decode().split(","))["v"] != base64.b64encode(expected).decode():
                raise RuntimeError("the server did not prove the password")
        elif code != 0:
            raise RuntimeError(f"unsupported authentication {code}")
    rows = []
    for statement in statements:
        send(b"Q", statement.encode() + b"\0")
        rows = []
        while True:
            kind, body = receive()
            if kind == b"D":
                count, offset, row = struct.unpack("!h", body[:2])[0], 2, []
                for _ in range(count):
                    size = struct.unpack("!i", body[offset:offset + 4])[0]
                    offset += 4
                    row.append(None if size < 0 else body[offset:offset + size].decode())
                    offset += max(size, 0)
                rows.append(row)
            elif kind == b"Z":
                break
    send(b"X", b"")
    sock.close()
    return rows


def migrate():
    url = Path(os.environ["FP_DATABASE_URL_FILE"]).read_text().strip()
    ca = parse_qs(urlsplit(url).query)["sslrootcert"][0]
    query(url, ca, ["CREATE TABLE IF NOT EXISTS ledger_migration (note text PRIMARY KEY, "
                    "installation text NOT NULL DEFAULT gen_random_uuid()::text)",
                    "INSERT INTO ledger_migration VALUES ('migrated') ON CONFLICT DO NOTHING"])


def encode(value):
    return base64.urlsafe_b64encode(value).rstrip(b"=")


class Workload(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def reply(self, status, document):
        body = json.dumps(document).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            self.reply(200, {"status": "ok"})
            return
        if self.path != f"/api/v1/plugins/{PLUGIN}/status" or not self.headers.get("Authorization", "").startswith("Bearer "):
            self.reply(403, {"code": "FORBIDDEN"})
            return
        try:
            role, note, installation = query(settings["databaseUrl"], str(BUNDLE / "gateway-ca.crt"),
                ["SELECT current_user, (SELECT note FROM ledger_migration), (SELECT installation FROM ledger_migration)"])[0]
            database = {"role": role, "migration": note, "installation": installation}
        except (OSError, RuntimeError, KeyError) as error:
            database = {"error": str(error)}
        secret = hashlib.sha256(SECRET.read_bytes()).hexdigest() if SECRET.exists() else None
        self.reply(200, {"database": database, "adminTokenSha256": secret})

    def do_POST(self):
        if self.path != "/.well-known/fp/readiness":
            self.reply(404, {"code": "NOT_FOUND"})
            return
        try:
            length = int(self.headers["Content-Length"])
            if not 0 < length <= 4096:
                raise ValueError("size")
            challenge = str(UUID(json.loads(self.rfile.read(length))["challenge"]))
        except (TypeError, ValueError, KeyError):
            self.reply(400, {"code": "INVALID_REQUEST"})
            return
        now = int(time.time())
        claims = {"iss": principal, "sub": principal, "aud": "fp.identity", "iat": now, "nbf": now, "exp": now + 5,
                  "jti": challenge, "scope": "identity:workload-readiness"}
        message = b".".join(encode(json.dumps(value).encode()) for value in ({"alg": "EdDSA", "typ": "JWT"}, claims))
        # pkeyutl's Ed25519 mode needs seekable input, and the root file system is read-only.
        with os.fdopen(os.memfd_create("readiness"), "wb+") as data:
            data.write(message)
            data.seek(0)
            signature = subprocess.run(
                ["openssl", "pkeyutl", "-sign", "-rawin", "-keyform", "DER", "-inkey", str(BUNDLE / "readiness.pk8"),
                 "-in", f"/proc/self/fd/{data.fileno()}"], pass_fds=(data.fileno(),), capture_output=True,
                check=True).stdout
        self.reply(200, {"proof": (message + b"." + encode(signature)).decode()})


if sys.argv[1:] == ["migrate"]:
    migrate()
    sys.exit()
settings = json.loads((BUNDLE / "application.json").read_text())
principal = settings["workloadIdentity"]
tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
tls.load_cert_chain(BUNDLE / "tls.crt", BUNDLE / "tls.key")
tls.load_verify_locations(BUNDLE / "gateway-ca.crt")
tls.verify_mode = ssl.CERT_REQUIRED
with ThreadingHTTPServer(("0.0.0.0", 8080), Workload) as server:
    server.socket = tls.wrap_socket(server.socket, server_side=True)
    server.serve_forever()
