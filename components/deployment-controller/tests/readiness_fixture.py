"""Synthetic app that signs genuine readiness challenges with its mounted key."""
import base64
import json
import os
from pathlib import Path
import ssl
import subprocess
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from uuid import UUID


CREDENTIALS = Path("/run/fp/workload")
KEY = CREDENTIALS / "readiness.pk8"
CERTIFICATE = CREDENTIALS / "tls.crt"


def encode(value):
    return base64.urlsafe_b64encode(value).rstrip(b"=")


class Workload(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        if self.path != "/api/v1/plugins/org.fuzzypeanut.calendar" or not self.headers.get("Authorization", "").startswith("Bearer ") or self.headers.get("Cookie"):
            self.send_error(403)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        try:
            for _ in range(100):
                self.wfile.write(b"data: deployed\n")
                self.wfile.flush()
                time.sleep(.1)
        except (OSError, ssl.SSLError):
            self.close_connection = True

    def do_POST(self):
        if self.path != "/.well-known/fp/readiness":
            self.send_error(404)
            return
        try:
            length = int(self.headers["Content-Length"])
            if not 0 < length <= 4096:
                raise ValueError("size")
            challenge = str(UUID(json.loads(self.rfile.read(length))["challenge"]))
        except (TypeError, ValueError, KeyError):
            self.send_error(400)
            return
        now = int(time.time())
        header = {"alg":"EdDSA", "typ":"JWT"}
        claims = {"iss":principal,"sub":principal,"aud":"fp.identity","iat":now,"nbf":now,
                  "exp":now+5,"jti":challenge,"scope":"identity:workload-readiness"}
        message = b".".join(encode(json.dumps(value).encode()) for value in (header, claims))
        # pkeyutl's Ed25519 mode needs seekable input. Use an anonymous fixture-only file.
        with os.fdopen(os.memfd_create("readiness"), "wb+") as data:
            data.write(message)
            data.seek(0)
            signature = subprocess.run(
                ["openssl","pkeyutl","-sign","-rawin","-keyform","DER","-inkey",str(KEY),
                 "-in",f"/proc/self/fd/{data.fileno()}"],
                pass_fds=(data.fileno(),), capture_output=True, check=True).stdout
        body = json.dumps({"proof":(message+b"."+encode(signature)).decode()}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


subject = subprocess.check_output(
    ["openssl","x509","-in",str(CERTIFICATE),"-noout","-subject","-nameopt","RFC2253"], text=True)
principal = "fp.workload." + subject.strip().removeprefix("subject=CN=")
assert len(principal) == len("fp.workload.") + 64
tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
tls.load_cert_chain(CERTIFICATE, CREDENTIALS / "tls.key")
tls.load_verify_locations(CREDENTIALS / "gateway-ca.crt")
tls.verify_mode = ssl.CERT_REQUIRED
with ThreadingHTTPServer(("0.0.0.0", 8080), Workload) as server:
    server.socket = tls.wrap_socket(server.socket, server_side=True)
    server.serve_forever()
