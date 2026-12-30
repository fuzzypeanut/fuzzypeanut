"""Disposable HTTPS interoperability fixture. All proofs and responses are synthetic."""
import json
import ssl
import time
from base64 import urlsafe_b64decode, urlsafe_b64encode
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

FIXTURE = json.loads(Path("/work/contracts/shell/sdk-fixtures.json").read_text())
ERROR = {"code": "ACCESS_DENIED", "message": "Synthetic denial", "requestId": "fixture-request"}
PROOFS = {"Bearer fixture-proof", None}
OFFICE = "/api/v1/plugins/org.fuzzypeanut.documents"
PAGED = FIXTURE["cursorCases"][0]["pages"]
IDEMPOTENT = {f"{OFFICE}/resources": (201, FIXTURE["officeResource"]),
              "/api/v1/admin/accounts": (200, {"accountId": "00000000-0000-4000-8000-000000000002"})}
REPLAY = FIXTURE["idempotencyCases"]["replayConflict"]
ERRORS = {case["name"]: case for case in FIXTURE["errorCases"]}
SERVICE = "6f1c2b9e-0c55-4e0e-9a5e-2f0b8d6c4a11"
replays = {}
questions = {}
answered = set()


class Handler(BaseHTTPRequestHandler):
    def raw(self, status, body):
        data = body.encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def error_case(self, path):
        """Shared error envelope parity cases, answered for the case's own method."""
        case = ERRORS.get(path.removeprefix("/api/v1/fixture/error/"))
        if not path.startswith("/api/v1/fixture/error/") or case is None or case["method"] != self.command:
            return False
        self.raw(case["status"], case["body"])
        return True

    def body(self):
        size = int(self.headers.get("Content-Length", "0"))
        self.received = self.rfile.read(size) if 0 < size <= 16384 else b""
        return json.loads(self.received) if self.received else None

    def application_access(self, body):
        """The organization's name chooses the behaviour; members whose ID ends in 0 have no access."""
        organization = body["organizationId"]
        questions[organization] = questions.get(organization, 0) + 1
        proof = self.headers["Authorization"].removeprefix("Bearer ")
        if proof != "fixture-proof":
            claims = json.loads(urlsafe_b64decode(proof.split(".")[1] + "=="))
            digest = urlsafe_b64encode(sha256(self.received).digest()).rstrip(b"=").decode()
            assert claims["iss"] == claims["sub"] == "fp.workload.fixture" and claims["exp"] - claims["iat"] == 5
            assert (claims["aud"], claims["scope"]) == ("fp.authorization", "authorization:application-access")
            assert claims["command_digest"] == digest, "the proof binds other bytes"
        assert 1 <= len(body["memberIds"]) <= 100
        if organization == "slow":
            time.sleep(2)
        if organization == "hang":
            # Only the first question is answered in time.
            if organization in answered:
                time.sleep(6)
            answered.add(organization)
        if organization == "down" or organization == "failing" and questions[organization] > 1:
            self.emit(503, {"code": "POLICY_UNAVAILABLE", "requestId": "fixture-request"})
        elif organization == "foreign":
            self.emit(200, {"allowedMemberIds": ["00000000-0000-4000-8000-00000000ffff"], "policyRevision": 1})
        else:
            self.emit(200, {"allowedMemberIds": [item.lower() for item in body["memberIds"] if item[-1] != "0"], "policyRevision": 3})

    def access_holds(self, body):
        """As in application_access. The hold of a member has the member's ID."""
        assert self.headers["Authorization"] == "Bearer fixture-proof"
        foreign = "00000000-0000-4000-8000-00000000ffff"
        if self.path.endswith("/data-mark"):
            self.emit(200, {"dataMark": "A" * 64 if body["organizationId"] == "foreign" else "0a" * 32})
        elif self.path.endswith("/check"):
            holds = [{"holdId": item.lower(), "state": "ended" if item[-1] == "0" else "standing"} for item in body["holdIds"]]
            self.emit(200, {"holds": holds[1:] if body["organizationId"] == "foreign" else holds})
        else:
            members = [foreign] if body["organizationId"] == "foreign" else [item.lower() for item in body["memberIds"] if item[-1] != "0"]
            self.emit(200, {"holds": [{"memberId": item, "holdId": item} for item in members]})

    def idempotent(self, path, body):
        """Exact retries replay the stored outcome; a reused key with another request conflicts."""
        status, result = IDEMPOTENT[path]
        key = self.headers.get("Idempotency-Key")
        if not key:
            self.emit(428, {"code": "IDEMPOTENCY_KEY_REQUIRED", "requestId": "fixture-request"})
        elif replays.setdefault((path, key), body) != body:
            self.raw(REPLAY["status"], REPLAY["body"])
        else:
            self.emit(status, result)

    def emit(self, status, payload, headers=()):
        data = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        for name, value in headers:
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(data)

    def service_call(self, body):
        """Calls between applications (PRD 0100). The operation chooses how the answer ends."""
        proof = self.headers["Authorization"].removeprefix("Bearer ")
        claims = json.loads(urlsafe_b64decode(proof.split(".")[1] + "=="))
        digest = lambda data: urlsafe_b64encode(sha256(data).digest()).rstrip(b"=").decode()
        verifying = self.path.endswith("/service-calls/verify")
        if verifying:
            expected = digest(self.received)
        else:
            assert self.headers["X-FP-Content-Digest"] == digest(self.received)
            member = self.headers.get("X-FP-Delegation")
            expected = digest("\n".join(("fp.service-call.v1", self.command, self.path, digest(self.received),
                                         digest(member.encode()) if member else "", self.headers.get("X-FP-Parent-Call", ""))).encode())
        assert (claims["command_digest"], claims["scope"]) == (
            expected, "authorization:service-check" if verifying else "authorization:service-call"), "the proof binds something else"
        mode = urlsplit(self.path).path.rsplit("/", 1)[1]
        questions[mode] = questions.get(mode, 0) + 1
        call = {"callId": SERVICE, "depth": 1, "organizationId": "home", "callerPluginId": "org.example.mail", "interface": "fp.mail.receiver", "major": 1}
        grant = {"grantId": SERVICE, "revision": 2, "destinationId": "a", "direction": "call"}
        if verifying:
            answers = {"/grant": {**call, "grant": grant}, "/member": {**call, "memberId": SERVICE}, "/both": {**call, "grant": grant, "memberId": SERVICE},
                       "/deep": {**call, "depth": 4, "grant": grant}}
            if body["operation"] in answers:
                self.emit(200, answers[body["operation"]])
            else:
                self.emit(503 if body["operation"] == "/down" else 403, {"code": "CALL_DENIED"})
        elif mode == "state":
            self.emit(200, {"applicationActive": True, "grants": [
                {"grantId": item, "state": "unknown"} if number else {
                    "grantId": item, "state": "valid", "revision": 3, "consumer": "org.example.mail", "provider": "org.example.desk",
                    "interface": "fp.mail.receiver", "major": 1, "destinationId": "a", "directions": ["call", "return"]}
                for number, item in enumerate(body["grantIds"])]})
        elif mode == "providers":
            self.emit(401, {"class": "unknown", "code": "PROOF_REPLAYED"})
        elif mode in ("busy", "wrong"):
            self.emit(503, {"class": "retry" if mode == "busy" else "perhaps", "code": "CALL_LIMIT", "retryAfterSeconds": 15})
        elif mode == "redirect":
            self.emit(307, {}, [("Location", "/api/v1/fixture/no-forward"), ("X-FP-Service-Result", "provider")])
        else:
            data = {"large": bytes(4 * 1024 * 1024 + 1), "full": bytes(4 * 1024 * 1024)}.get(mode, json.dumps(
                {name: self.headers.get(name) for name in ("Accept", "Content-Type", "Idempotency-Key", "X-FP-Parent-Call", "Content-Length")}).encode())
            self.send_response(409)
            self.send_header("X-FP-Service-Result", "provider")
            self.send_header("Content-Range", "bytes 0-1/2")
            self.send_header("Content-Length", str(len(data) + (mode == "short")))
            self.end_headers()
            self.wfile.write(data)

    def do_GET(self):
        if self.path.startswith("/internal/v1/services/"):
            self.received = b""
            return self.service_call(None)
        target = urlsplit(self.path)
        query = parse_qs(target.query)
        if self.headers.get("Authorization") not in PROOFS:
            self.emit(400, {"code": "UNEXPECTED_AUTHORIZATION"})
        elif self.error_case(target.path):
            pass
        elif (target.path == f"{OFFICE}/resources" and set(query) <= {"after", "limit"}
                and query.get("limit") == ["2"] and len(query.get("after", [""])) == 1
                and query.get("after", [""])[0] in PAGED):
            self.emit(200, PAGED[query.get("after", [""])[0]])
        elif target.path == "/api/v1/fixture/page" and parse_qs(target.query) == {"cursor": ["opaque+page=/"]}:
            self.emit(200, {"items": [FIXTURE["resource"]], "nextCursor": "successor"})
        elif target.path == "/api/v1/fixture/questions":
            self.emit(200, questions)
        elif target.path == "/api/v1/fixture/deny":
            self.emit(403, ERROR)
        elif target.path == "/api/v1/fixture/redirect":
            self.emit(307, ERROR, [("Location", "/api/v1/fixture/no-forward")])
        elif target.path == "/api/v1/fixture/no-forward":
            self.emit(418, {"code": "REDIRECT_FOLLOWED"})
        else:
            self.emit(404, ERROR)

    def do_PUT(self):
        self.body()
        if not self.error_case(self.path):
            self.emit(400, {"code": "WIRE_MISMATCH"})

    def do_DELETE(self):
        self.body()
        if not self.error_case(self.path):
            self.emit(400, {"code": "WIRE_MISMATCH"})

    def do_POST(self):
        body = self.body()
        if self.path.startswith("/internal/v1/services/") or self.path.endswith("/service-calls/verify"):
            self.service_call(body)
        elif self.error_case(self.path):
            pass
        elif self.path in IDEMPOTENT and self.headers.get("Authorization") in PROOFS:
            self.idempotent(self.path, body)
        elif self.path == "/api/v1/authorization/settings/check":
            if (self.headers.get("Authorization") != "Bearer fixture-proof" or not isinstance(body, dict)
                    or body.get("check") != FIXTURE["request"]):
                self.emit(403, ERROR)
            elif body == {"check": FIXTURE["request"], "permission": "server"}:
                self.emit(200, {"decision": "deny", "policyRevision": 7, "validUntil": "2026-01-01T00:00:00Z"})
            elif body == {"check": FIXTURE["request"], "permission": "organization"}:
                self.emit(200, {"decision": "allow", "policyRevision": 0, "validUntil": "2026-01-01T00:00:00Z"})
            elif body == {"check": FIXTURE["request"], "permission": "diagnose",
                          "memberId": "ad15e5ce-660e-46d2-904b-2cc520acbde3"}:
                self.emit(200, {"decision": "allow", "policyRevision": 7, "validUntil": "2026-01-01T00:00:00Z"})
            else:
                self.emit(400, ERROR)
        elif self.path == "/api/v1/authorization/settings/diagnosis/group-access":
            if (self.headers.get("Authorization") == "Bearer fixture-proof"
                    and body == {"check": FIXTURE["request"], "memberId": "ad15e5ce-660e-46d2-904b-2cc520acbde3",
                                 "groupIds": ["family", "guests"]}):
                self.emit(200, {"decision": "allow", "policyRevision": 8, "validUntil": "2026-01-01T00:00:00Z"})
            else:
                self.emit(403, ERROR)
        elif self.path == "/api/v1/authorization/application-access/check":
            self.application_access(body)
        elif self.path in ("/api/v1/authorization/access-holds", "/api/v1/authorization/access-holds/check",
                           "/api/v1/authorization/data-mark"):
            self.access_holds(body)
        elif self.path == "/api/v1/authorization/group-membership/check":
            if (self.headers.get("Authorization") == "Bearer fixture-proof"
                    and body == {"check": FIXTURE["request"], "groupIds": ["family", "guests"]}):
                self.emit(200, {"matchedGroupIds": ["family"], "policyRevision": 7})
            else:
                self.emit(403, ERROR)
        elif self.path == "/api/v1/authorization/check":
            if self.headers.get("Authorization") != "Bearer fixture-proof" or not isinstance(body, dict):
                self.emit(403, ERROR)
            elif body == FIXTURE["request"]:
                self.emit(200, {"decision": "allow", "policyRevision": 7, "validUntil": "2026-01-01T00:00:00Z"})
            elif body == {**FIXTURE["request"], "action": "org.fuzzypeanut.contacts.denied"}:
                self.emit(200, {"decision": "deny", "policyRevision": 7, "validUntil": "2026-01-01T00:00:00Z"})
            elif body == {**FIXTURE["request"], "action": "org.fuzzypeanut.contacts.malformed"}:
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
