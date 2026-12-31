"""Grants and calls between applications (PRD 0100) against HTTPS and a real TLS PostgreSQL.

The test plays the Gateway, both applications and the administrators. A grant works only after an administrator confirmed
it on the administrative Gateway, only for its two installations, and never again after a withdrawal. Every proof and
every token works once.
"""
from base64 import urlsafe_b64decode
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import ssl
import subprocess
import tempfile
import threading
import time
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from uuid import uuid4

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat
import psycopg

from application_access import BASE, Identity, database, encode, identity_name, pem, token

ORG, MANAGE = "services", "platform.connections.manage"
MAIL, DESK, OTHER = "org.example.mail", "org.example.desk", "org.example.other"
INTERFACE = "fp.mail.receiver"
CALLS, GRANTS = "/internal/v1/authorization/service-calls/", "/internal/v1/authorization/service-grants"
VERIFY = "/api/v1/authorization/service-calls/verify"
EMPTY = "47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU"


def digest(value):
    return encode(sha256(value).digest()).decode()


def decode(value):
    return urlsafe_b64decode(value + "=" * (-len(value) % 4))


class Audit(BaseHTTPRequestHandler):
    """The stand-in checks the proof as components/audit does, and answers 503 while it is away."""
    away, key, records, refused, disliked = True, None, {}, 0, None

    def do_POST(self):
        event = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        head, claims, signature = self.headers["Authorization"].removeprefix("Bearer ").split(".")
        self.key.public_key().verify(decode(signature), f"{head}.{claims}".encode())
        claims = json.loads(decode(claims))
        assert self.path == "/api/v1/audit/records" and json.loads(decode(head))["kid"] == "default"
        assert (claims["iss"], claims["aud"], claims["scope"]) == ("services-audit", "fp.audit", "audit:write"), claims
        assert 0 < claims["exp"] - claims["iat"] <= 5
        assert [claims[name] for name in ("organization_id", "sub", "action", "target", "event_id")] == [
            event[name] for name in ("organizationId", "actorId", "action", "target", "id")]
        disliked = type(self).disliked in (event["id"], "every")
        if type(self).away:
            type(self).refused += 1
        elif disliked:
            pass
        else:
            type(self).records.setdefault(event["id"], event)
        self.send_response(503 if type(self).away else 400 if disliked else 201)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def log_message(self, *_):
        pass


def main():
    executable = "/app/fp-authorization"
    tls = ssl.create_default_context(cafile="/fixture/ca.crt")
    keys = {name: Ed25519PrivateKey.generate() for name in ("identity", "gateway", "pinned", MAIL, DESK, OTHER, "foreign")}
    names = {name: identity_name() for name in (MAIL, DESK, OTHER, "foreign")}
    pinned = identity_name()
    administrator, second, member = (str(uuid4()) for _ in range(3))
    resource = {"organizationId": ORG, "owner": "fp.authorization", "type": "platform.organization", "id": ORG,
                "capabilityVersion": "1.0.0"}

    with tempfile.TemporaryDirectory() as work:
        folder = Path(work)
        for role in ("migration", "runtime"):
            (folder / role).write_text(database(role))
        for name in ("identity", "gateway", "pinned"):
            (folder / f"{name}.pem").write_text(pem(keys[name]))
        trust = {"services-identity": {"public_key_file": str(folder / "identity.pem"), "scopes": ["authorization:check"]},
                 "services-gateway": {"public_key_file": str(folder / "gateway.pem"), "scopes": ["authorization:service-gateway"]}}
        (folder / "trust.json").write_text(json.dumps(trust))
        (folder / "ceiling.json").write_text(json.dumps({"allow": [MANAGE]}))
        (folder / "policy.json").write_text(json.dumps({
            "organization": {"allow": [MANAGE]}, "groups": {},
            "members": {**{item: {"groupIds": [], "scopes": {"allow": [MANAGE]}} for item in (administrator, second)},
                        member: {"groupIds": [], "scopes": {}}},
            "entitlements": [{"actorId": item, "action": MANAGE, "resource": resource, "effect": "allow"}
                             for item in (administrator, second)]}))
        admin = dict(os.environ, FP_DATABASE_URL_FILE=str(folder / "migration"))
        subprocess.run([executable, "migrate"], env=admin, check=True)
        for name, file in (("services-identity", "identity"), ("services-gateway", "gateway"), (pinned, "pinned")):
            subprocess.run([executable, "workload-key", "admit", "fixture", name, str(folder / f"{file}.pem")], env=admin, check=True)
        subprocess.run([executable, "install-policy", "fixture", ORG, "0", str(folder / "policy.json")], env=admin, check=True,
                       stdout=subprocess.DEVNULL)
        db = psycopg.connect(database("migration"), autocommit=True)
        for name in (MAIL, DESK, OTHER, "foreign"):
            assert db.execute("SELECT admit_controller_workload_key(%s,%s,'authorization:sharing-directory',%s,%s,'fixture')",
                              (names[name], "".join(pem(keys[name]).split()), "elsewhere" if name == "foreign" else ORG,
                               DESK if name == "foreign" else name)).fetchone() == ("ADMITTED",)

        env = dict(os.environ, FP_DATABASE_URL_FILE=str(folder / "runtime"), FP_WORKLOAD_TRUST_FILE=str(folder / "trust.json"),
                   FP_INSTALLATION_CEILING_FILE=str(folder / "ceiling.json"), FP_DELEGATION_ISSUER="services-identity",
                   FP_SETTINGS_GATEWAY_ISSUER="admin-gateway")
        Audit.key = Ed25519PrivateKey.generate()
        (folder / "audit.key").write_bytes(Audit.key.private_bytes(Encoding.PEM, PrivateFormat.PKCS8, NoEncryption()))
        audit = ThreadingHTTPServer(("127.0.0.1", 9443), Audit)
        served = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        served.load_cert_chain("/fixture/tls.crt", "/fixture/tls.key")
        audit.socket = served.wrap_socket(audit.socket, server_side=True)
        threading.Thread(target=audit.serve_forever, daemon=True).start()
        assert subprocess.run([executable], env=dict(env, FP_AUDIT_ORIGIN="https://localhost:9443"),
                              stderr=subprocess.DEVNULL, timeout=20).returncode != 0, "a part of the Audit configuration is refused"
        identity = ThreadingHTTPServer(("127.0.0.1", 9444), Identity)
        identity.socket = served.wrap_socket(identity.socket, server_side=True)
        threading.Thread(target=identity.serve_forever, daemon=True).start()
        (folder / "names.json").write_text("[]")
        (folder / "cursor.key").write_bytes(os.urandom(32))
        env.update(FP_SHARING_DIRECTORY_ADMISSION_FILE=str(folder / "names.json"), FP_SHARING_IDENTITY_ORIGIN="https://localhost:9444/",
                   FP_SHARING_IDENTITY_CA_FILE="/fixture/ca.crt", FP_SHARING_IDENTITY_KEY_FILE=str(folder / "audit.key"),
                   FP_SHARING_CURSOR_KEY_FILE=str(folder / "cursor.key"))
        env.update(FP_AUDIT_ORIGIN="https://localhost:9443", FP_AUDIT_CA_FILE="/fixture/ca.crt", FP_AUDIT_ISSUER="services-audit",
                   FP_AUDIT_KEY_FILE=str(folder / "audit.key"))

        for scopes, name in ((["authorization:service-gateway", "authorization:check"], "services-gateway"),
                             (["authorization:service-gateway"], pinned), (["authorization:service-call"], pinned)):
            (folder / "bad.json").write_text(json.dumps({name: {"public_key_file": str(folder / "pinned.pem"), "scopes": scopes}}))
            assert subprocess.run([executable], env=dict(env, FP_WORKLOAD_TRUST_FILE=str(folder / "bad.json")),
                                  stderr=subprocess.DEVNULL, timeout=20).returncode != 0, scopes
        print("PASS only a platform principal can carry calls, with no other scope, and nobody can pin the scope of a caller")

        def post(path, issuer, key, scope, body, *, raw=None, claims=None):
            raw = json.dumps(body).encode() if raw is None else raw
            now = int(time.time())
            proof = token(key, {"iss": issuer, "sub": issuer, "aud": "fp.authorization", "iat": now, "nbf": now, "exp": now + 5,
                                "jti": str(uuid4()), "scope": scope, "command_digest": digest(raw), **(claims or {})})
            request = Request(BASE + path, data=raw, method="POST",
                              headers={"Authorization": f"Bearer {proof}", "Content-Type": "application/json"})
            return send(request)

        def send(request):
            try:
                with urlopen(request, context=tls, timeout=8) as response:
                    return response.status, json.load(response)
            except HTTPError as error:
                return error.code, json.load(error).get("code")

        def gateway(what, body, **options):
            return post(CALLS + what, "services-gateway", keys["gateway"], "authorization:service-gateway", body, **options)

        def proof(who, method="POST", target="/x", content=EMPTY, delegation=None, parent=None, *, key=None, **claims):
            now = int(time.time())
            text = "\n".join(("fp.service-call.v1", method, target, content, delegation or "", parent or ""))
            return token(key or keys[who], {"iss": names[who], "sub": names[who], "aud": "fp.authorization", "iat": now, "nbf": now,
                                            "exp": now + 5, "jti": str(uuid4()), "scope": "authorization:service-call",
                                            "command_digest": digest(text.encode()), **claims})

        def admit(who, grant=None, *, method="POST", target="/x", content=EMPTY, delegation=None, parent=None, signed=None):
            body = {"proof": signed or proof(who, method, target, content, delegation, parent), "method": method, "target": target,
                    "contentDigest": content}
            body.update({key: value for key, value in (("delegationDigest", delegation), ("parentCall", parent),
                                                       ("grantId", grant)) if value is not None})
            return gateway("admit", body)

        def issue(call, callee=DESK, *, operation="/deliveries", now=(1, 1), **more):
            return gateway("issue", {"callId": call, "provider": callee, "interface": INTERFACE, "major": 1, "operation": operation,
                                     "consumerInstallation": now[0], "providerInstallation": now[1], **more})

        def verify(who, secret, *, method="POST", operation="/deliveries", content=EMPTY, **options):
            return post(VERIFY, names[who], keys[who], "authorization:service-check",
                        {"token": secret, "method": method, "operation": operation, "contentDigest": content}, **options)

        def called(who, grant, callee=DESK, **options):
            status, call = admit(who, grant, **options)
            assert status == 200, call
            status, issued = issue(call["callId"], callee)
            assert status == 200, issued
            return call, issued["token"]

        def manage(what, body, who=administrator, by="admin-gateway", raw=None, **claims):
            data = json.dumps(body).encode()
            return post(GRANTS + what, "services-identity", keys["identity"], "authorization:check", body, raw=raw, claims={
                "sub": who, "organization_id": ORG, "action": MANAGE, "resource_owner": "fp.authorization",
                "resource_type": "platform.organization", "resource_id": ORG, "capability_version": "1.0.0",
                "delegated_by": by, "command_digest": digest(data), **claims})

        def ask_for(destination="a", request=None, who=administrator, by="app-gateway", now=(1, 1), directions=("call",), **more):
            return manage("", {"requestId": request or str(uuid4()), "consumer": MAIL, "provider": DESK, "interface": INTERFACE,
                               "major": 1, "destinationId": destination, "directions": list(directions),
                               "consumerInstallation": now[0], "providerInstallation": now[1], **more}, who, by)

        def confirm(grant, now=(1, 1), revision=1, **options):
            return manage("/confirm", {"grantId": grant, "revision": revision, "consumerInstallation": now[0],
                                       "providerInstallation": now[1]}, **options)

        def granted(destination="a", now=(1, 1), **options):
            status, value = ask_for(destination, now=now, **options)
            assert status == 200, value
            status, value = confirm(value["grant"]["grantId"], now)
            assert (status, value["grant"]["state"]) == (200, "active"), value
            return value["grant"]["grantId"]

        def states(who, *grants):
            status, call = admit(who)
            assert status == 200, call
            status, value = gateway("grants", {"callId": call["callId"], "grantIds": list(grants)})
            assert status == 200, value
            return value["grants"]

        def lifecycle(plugin, event, installation):
            return db.execute("SELECT service_grants_lifecycle(%s,%s,%s,%s)", (ORG, plugin, event, installation)).fetchone()[0]

        def forget_limits():
            db.execute("DELETE FROM service_call_rate")

        with subprocess.Popen([executable], env=env) as process:
            try:
                for _ in range(80):
                    assert process.poll() is None
                    try:
                        urlopen(BASE + "/health/ready", context=tls, timeout=2)
                        break
                    except (URLError, ConnectionError):
                        time.sleep(.05)
                else:
                    raise AssertionError("readiness timeout")

                # Request and confirmation
                request = str(uuid4())
                status, first = ask_for(request=request)
                assert (status, first["grant"]["state"], first["grant"]["revision"]) == (200, "requested", 1), first
                grant = first["grant"]["grantId"]
                assert ask_for(request=request) == (200, first), "a repeat returns the first result"
                assert ask_for("b", request=request) == (409, "REQUEST_CONFLICT")
                assert admit(MAIL, grant) == (409, "NOT_CONFIRMED")
                assert ask_for(who=member)[0] == 403
                assert confirm(grant, who=member)[0] == 403
                assert confirm(grant, by="app-gateway")[0] == 403
                assert confirm(grant, delegated_by=None)[0] == 403
                assert manage("/confirm", {"grantId": grant, "revision": 1, "consumerInstallation": 1, "providerInstallation": 1},
                              raw=b'{"grantId":"%s","revision":1,"consumerInstallation":2,"providerInstallation":2}' % grant.encode())[0] == 403
                assert confirm(grant, revision=2) == (409, "REVISION_CONFLICT")
                assert confirm(grant, now=(2, 1)) == (409, "SET_ASIDE")
                assert confirm(str(uuid4())) == (404, "GRANT_UNKNOWN")
                status, active = confirm(grant)
                assert (status, active["grant"]["state"], active["grant"]["confirmedBy"]) == (200, "active", administrator), active
                assert confirm(grant) == (200, active), "a repeat returns the active grant"
                assert confirm(grant, who=second) == (409, "REVISION_CONFLICT")
                for wrong in (dict(consumer=DESK), dict(directions=[]), dict(directions=["return"]), dict(major=0), dict(extra=1),
                              dict(destinationId="a b"), dict(consumerInstallation=0)):
                    assert ask_for(**wrong)[0] == 400, wrong
                print("PASS a request allows nothing until the administrative Gateway confirms exactly what was shown")

                # A call by grant, from the proof to the provider's check
                content = digest(b"{}")
                target = f"/internal/v1/services/grants/{grant}/deliveries"
                signed = proof(MAIL, target=target, content=content)
                status, call = admit(MAIL, grant, target=target, content=content, signed=signed)
                assert (status, call["callerPluginId"], call["organizationId"], call["depth"], call["direction"]) == (
                    200, MAIL, ORG, 1, "call"), call
                assert (call["grant"]["provider"], call["grant"]["destinationId"]) == (DESK, "a"), call
                assert admit(MAIL, grant, target=target, content=content, signed=signed) == (409, "PROOF_REPLAYED")
                assert issue(call["callId"], OTHER) == (409, "CALL_DENIED")
                assert issue(call["callId"]) == (409, "CALL_DENIED"), "a refused admission is used up"
                status, call = admit(MAIL, grant, target=target, content=content)
                status, issued = issue(call["callId"])
                assert status == 200 and len(issued["token"]) == 43, issued
                assert issue(call["callId"]) == (409, "CALL_DENIED"), "one token for one admission"
                for who in (OTHER, MAIL, "foreign"):
                    assert verify(who, issued["token"], content=content) == (403, "CALL_DENIED"), who
                status, verified = verify(DESK, issued["token"], content=content)
                assert status == 200 and verified == {
                    "callId": call["callId"], "depth": 1, "organizationId": ORG, "callerPluginId": MAIL, "interface": INTERFACE,
                    "major": 1, "grant": {"grantId": grant, "revision": 2, "destinationId": "a", "direction": "call"}}, verified
                assert verify(DESK, issued["token"], content=content) == (403, "CALL_DENIED"), "a token works once"
                for wrong in (dict(method="PUT"), dict(operation="/deliveries?x=1"), dict(content=digest(b"other"))):
                    _, secret = called(MAIL, grant)
                    assert verify(DESK, secret, **wrong)[0] == 403, wrong
                    assert verify(DESK, secret)[0] == 403, "a wrong question uses the token up"
                _, secret = called(MAIL, grant)
                time.sleep(5.1)
                assert verify(DESK, secret)[0] == 403, "a token ends after five seconds"
                print("PASS a proof and a token work once, for one provider, method, operation and body")

                # Proofs
                for bad in (proof(MAIL, target="/y"), proof(MAIL, key=keys[DESK]), proof(MAIL, sub=member), proof(MAIL, jti="again"),
                            proof(MAIL, exp=int(time.time()) + 60), proof(MAIL, scope="authorization:service-check"),
                            proof(MAIL, iat=int(time.time()) - 9, nbf=int(time.time()) - 9, exp=int(time.time()) - 4), "nonsense", "a b"):
                    assert admit(MAIL, grant, signed=bad) == (409, "PROOF_INVALID"), bad[:20]
                assert admit(MAIL, grant, delegation=EMPTY)[0] == 400, "no member in a call by grant"
                body = {"proof": proof(MAIL), "method": "POST", "target": "/x", "contentDigest": EMPTY}
                assert post(CALLS + "admit", names[MAIL], keys[MAIL], "authorization:service-gateway", body)[0] == 401
                assert post(CALLS + "admit", "services-identity", keys["identity"], "authorization:check", body)[0] == 401
                assert gateway("admit", body, claims={"command_digest": digest(b"other")})[0] == 401
                assert post(VERIFY, pinned, keys["pinned"], "authorization:service-check", {})[0] == 401
                assert verify(DESK, "t" * 43, claims={"command_digest": digest(b"other")})[0] == 401
                print("PASS a foreign, unbound, long, expired or wrongly scoped proof gives nothing, and only the Gateway may ask")

                # Who may use a grant
                assert admit(OTHER, grant) == (409, "GRANT_UNKNOWN")
                assert admit("foreign", grant) == (409, "GRANT_UNKNOWN")
                assert admit(MAIL, str(uuid4())) == (409, "GRANT_UNKNOWN")
                assert admit(DESK, grant) == (409, "CALL_DENIED"), "no return without that direction"
                both = granted("b", directions=("return", "call"))
                _, secret = called(DESK, both, MAIL)
                status, verified = verify(MAIL, secret)
                assert (status, verified["callerPluginId"], verified["grant"]["direction"]) == (200, DESK, "return"), verified
                listed = states(MAIL, both, grant, str(uuid4()))
                assert [item["state"] for item in listed] == ["active", "active", "unknown"], listed
                assert (listed[0]["destinationId"], listed[0]["directions"], listed[1]["provider"]) == ("b", ["call", "return"], DESK)
                assert set(listed[2]) == {"grantId", "state"}
                assert [item["state"] for item in states(OTHER, grant)] == ["unknown"]
                assert [item["state"] for item in states("foreign", grant)] == ["unknown"]
                print("PASS a grant is known to its two sides only, in their organization, and a return needs its direction")

                # A call for a member
                status, call = admit(MAIL, delegation=EMPTY)
                assert status == 200 and "grant" not in call, call
                assert issue(call["callId"]) == (409, "CALL_DENIED"), "no grant and no member"
                status, call = admit(MAIL, delegation=EMPTY)
                status, issued = issue(call["callId"], memberId=member, depth=2)
                status, verified = verify(DESK, issued["token"])
                assert (status, verified["memberId"], verified["depth"], "grant" in verified) == (200, member, 2, False), verified
                status, call = admit(MAIL, delegation=EMPTY)
                assert issue(call["callId"], memberId=member, depth=4) == (409, "LOOP_LIMIT")
                print("PASS a call for a member names the member and the larger depth, and no grant")

                # Loops
                forget_limits()
                first_call, secret = called(MAIL, both)
                assert admit(DESK, both, parent=first_call["callId"]) == (409, "CALL_DENIED"), "not verified yet"
                assert verify(DESK, secret)[0] == 200
                assert admit(MAIL, both, parent=first_call["callId"]) == (409, "CALL_DENIED"), "only the one that was called"
                assert admit(DESK, both, parent=str(uuid4())) == (409, "CALL_DENIED")
                parent, who, other = first_call["callId"], DESK, MAIL
                for depth in (2, 3):
                    call, secret = called(who, both, other, parent=parent)
                    assert call["depth"] == depth, call
                    assert verify(other, secret)[1]["depth"] == depth
                    parent, who, other = call["callId"], other, who
                assert admit(who, both, parent=parent) == (409, "LOOP_LIMIT")
                db.execute("UPDATE service_call SET verified_at=verified_at-interval '15 minutes' WHERE call_id=%s", (parent,))
                assert admit(who, both, parent=parent) == (409, "CALL_DENIED")
                print("PASS a fourth call in a row is refused, and only a verified call can be a parent, for 15 minutes")

                # Withdrawal
                running, secret = called(MAIL, both)
                waiting = admit(MAIL, both)[1]
                assert gateway("check", {"callId": running["callId"]}) == (200, {
                    "callId": running["callId"], "consumerInstallation": 1, "providerInstallation": 1})
                assert manage("/withdraw", {"grantId": both, "revision": 1}) == (409, "REVISION_CONFLICT")
                assert manage("/withdraw", {"grantId": both, "revision": 2}, who=member)[0] == 403
                status, gone = manage("/withdraw", {"grantId": both, "revision": 2}, by="app-gateway")
                assert (status, gone["grant"]["state"]) == (200, "withdrawn"), gone
                assert manage("/withdraw", {"grantId": both, "revision": 2}, who=second) == (200, gone), "repeating changes nothing"
                assert gateway("check", {"callId": running["callId"]}) == (409, "GRANT_WITHDRAWN")
                assert verify(DESK, secret)[0] == 403
                assert issue(waiting["callId"]) == (409, "GRANT_WITHDRAWN")
                assert admit(MAIL, both) == (409, "GRANT_WITHDRAWN")
                assert confirm(both, revision=3) == (404, "GRANT_UNKNOWN")
                assert states(DESK, both)[0]["state"] == "withdrawn"
                print("PASS a withdrawal is final and ends a running call, an unread token and an admission")

                # Installations
                forget_limits()
                held = ask_for("held")[1]["grant"]["grantId"]
                assert lifecycle(DESK, "set-aside", 1) == 2 and lifecycle(DESK, "set-aside", 1) == 0
                assert admit(MAIL, grant) == (409, "SET_ASIDE")
                assert confirm(held) == (404, "GRANT_UNKNOWN"), "a request ends with the installation"
                assert lifecycle(DESK, "restore", 2) == 1 and lifecycle(DESK, "restore", 2) == 0
                assert confirm(held, now=(1, 2), revision=2) == (404, "GRANT_UNKNOWN")
                status, call = admit(MAIL, grant)
                assert (status, call["grant"]["providerInstallation"]) == (200, 2), call
                assert issue(call["callId"], now=(1, 1)) == (409, "SET_ASIDE")
                assert issue(admit(MAIL, grant)[1]["callId"], now=(1, 2))[0] == 200
                assert lifecycle(DESK, "set-aside", 1) == 0, "a late event of an earlier installation"
                assert lifecycle(DESK, "delete", 1) == 2, "the withdrawn grant and the ended request of installation 1"
                assert states(MAIL, grant)[0]["state"] == "active"
                # Uninstalled and installed again while the event is held back
                status, call = admit(MAIL, grant)
                assert issue(call["callId"], now=(1, 3)) == (409, "SET_ASIDE")
                assert lifecycle(MAIL, "set-aside", 1) == 1 and lifecycle(DESK, "set-aside", 2) == 1
                assert lifecycle(MAIL, "restore", 2) == 1
                assert admit(MAIL, grant) == (409, "SET_ASIDE"), "both sides must be restored"
                assert lifecycle(DESK, "restore", 3) == 1
                assert issue(admit(MAIL, grant)[1]["callId"], now=(2, 3))[0] == 200
                assert lifecycle(DESK, "set-aside", 3) == 1 and lifecycle(DESK, "delete", 3) == 1
                assert admit(MAIL, grant) == (409, "GRANT_UNKNOWN") and lifecycle(DESK, "restore", 4) == 0
                assert states(MAIL, grant)[0]["state"] == "unknown"
                for wrong in ((DESK, "purge", 1), (DESK, "delete", 0), (DESK, "delete", None), (DESK, None, 1)):
                    try:
                        lifecycle(*wrong)
                    except psycopg.errors.RaiseException:
                        continue
                    raise AssertionError(wrong)
                print("PASS a grant follows only a restored installation, on both sides, and a purge removes it")

                # Limits
                forget_limits()
                grant = granted("c", now=(2, 4))
                minute = "date_trunc('minute',clock_timestamp())"
                while time.time() % 60 > 50:
                    time.sleep(1)
                db.execute(f"INSERT INTO service_call_rate VALUES (%s,%s,{minute},299)", (ORG, f"grant:{grant}"))
                assert issue(admit(MAIL, grant)[1]["callId"], now=(2, 4))[0] == 200
                assert issue(admit(MAIL, grant)[1]["callId"], now=(2, 4)) == (409, "CALL_LIMIT")
                db.execute("UPDATE service_call_rate SET calls=1200 WHERE subject=%s", (f"application:{MAIL}",))
                signed = proof(MAIL)
                assert admit(MAIL, grant, signed=signed) == (409, "CALL_LIMIT")
                db.execute("DELETE FROM service_call_rate")
                assert admit(MAIL, grant, signed=signed)[0] == 200, "a limited proof was not used up"
                db.execute(f"INSERT INTO service_call_rate VALUES (%s,%s,{minute},1200) ON CONFLICT (organization_id,subject,minute) "
                           "DO UPDATE SET calls=1200", (ORG, f"application:{MAIL}"))
                assert admit(MAIL, grant, signed=signed) == (409, "PROOF_REPLAYED"), "never 'nothing was sent' for a repeated proof"
                assert admit(OTHER)[0] == 200, "another application has its own limit"
                forget_limits()
                signed = proof(MAIL)
                with ThreadPoolExecutor(8) as pool:
                    answers = sorted(str(item[0]) for item in pool.map(lambda _: admit(MAIL, grant, signed=signed), range(8)))
                assert answers == ["200"] + ["409"] * 7, answers
                for number in range(50):
                    assert ask_for(f"many-{number}", now=(2, 4))[0] == 200
                assert ask_for("one-more", now=(2, 4)) == (409, "GRANT_LIMIT")
                db.execute("UPDATE service_grant SET expires_at=clock_timestamp() WHERE state='requested'")
                late = ask_for("one-more", now=(2, 4))
                assert late[0] == 200, late
                ended = db.execute("SELECT grant_id::text FROM service_grant WHERE destination_id='many-1'").fetchone()[0]
                assert confirm(ended, now=(2, 4)) == (404, "GRANT_UNKNOWN"), "a request ends after seven days"
                db.execute("INSERT INTO service_grant(grant_id,organization_id,created_by,request_id,consumer,provider,interface,major,"
                           "destination_id,directions,consumer_installation,provider_installation,state,confirmed_at,confirmed_by) "
                           "SELECT gen_random_uuid(),%s,%s,gen_random_uuid(),%s,%s,%s,1,'x'||n,ARRAY['call'],2,4,'active',now(),%s "
                           "FROM generate_series(1,499) n", (ORG, administrator, MAIL, DESK, INTERFACE, administrator))
                assert confirm(late[1]["grant"]["grantId"], now=(2, 4)) == (409, "GRANT_LIMIT")
                db.execute("DELETE FROM service_grant WHERE destination_id LIKE 'x%'")
                print("PASS the limits for a grant, an application, requests and grants; one of eight equal proofs is accepted")

                # The end of a call, and the records
                call = admit(MAIL, grant)[1]
                assert issue(call["callId"], now=(2, 4))[0] == 200
                assert gateway("finish", {"callId": call["callId"]}) == (200, {})
                assert gateway("check", {"callId": call["callId"]}) == (409, "CALL_DENIED")
                failed = admit(MAIL, grant)[1]["callId"]
                assert gateway("finish", {"callId": failed, "code": "PROVIDER_UNAVAILABLE"}) == (200, {})
                for _ in range(3):
                    assert admit(MAIL, str(uuid4())) == (409, "GRANT_UNKNOWN")
                def listing(query="&names=true", **claims):
                    return send(Request(BASE + GRANTS + f"?consumer={MAIL}{query}", headers={"Authorization": "Bearer " + token(keys["identity"], {
                        "iss": "services-identity", "sub": administrator, "aud": "fp.authorization", "iat": int(time.time()),
                        "nbf": int(time.time()), "exp": int(time.time()) + 5, "jti": str(uuid4()), "scope": "authorization:check",
                        "organization_id": ORG, "action": MANAGE, "resource_owner": "fp.authorization",
                        "resource_type": "platform.organization", "resource_id": ORG, "capability_version": "1.0.0", **claims})}))
                status, listed = listing(delegated_by="app-gateway")
                assert "names" not in listed and "names" not in listing()[1] and not Identity.asked, "names are for the administrative Gateway"
                status, listed = listing(delegated_by="admin-gateway")
                creators = {item["createdBy"] for item in listed["grants"]}
                assert listed["names"] == {item: "Member" for item in creators} and set(Identity.asked[0]) == creators, (listed["names"], creators)
                assert "names" not in listing("", delegated_by="admin-gateway")[1]
                assert listing(delegated_by="admin-gateway", sub=member)[0] == 403
                Identity.disabled = {administrator}
                assert administrator not in listing(delegated_by="admin-gateway")[1]["names"]
                Identity.disabled, Identity.delay = set(), 3
                assert listing(delegated_by="admin-gateway") == (200, {**listed, "names": {}})
                Identity.delay = 0
                print("PASS the administrative Gateway learns the names of those who asked, nobody else does, and the list does not wait for them")
                mine = [item for item in listed["grants"] if item["grantId"] == grant]
                assert status == 200 and mine[0]["lastFailureCode"] == "PROVIDER_UNAVAILABLE" and "lastSuccessAt" in mine[0], mine
                assert all(item["state"] != "withdrawn" for item in listed["grants"])
                rows = db.execute("SELECT action,count(*) FROM service_event GROUP BY action").fetchall()
                assert {row[0] for row in rows} == {"fp.services.call"} | {f"fp.services.grant.{item}" for item in (
                    "request", "confirm", "withdraw", "set-aside", "restore", "delete")}, rows
                assert db.execute("SELECT max(n) FROM (SELECT count(*) n FROM service_event WHERE action='fp.services.call' "
                                  "GROUP BY consumer,grant_id,code,minute) x").fetchone()[0] == 1
                print("PASS successes and failures of a grant, one record a minute for the same refusal, every change recorded")

                # Delivery to Audit. A caller cannot fill the ledger with IDs that it invents.
                before = db.execute("SELECT count(*) FROM service_event").fetchone()[0]
                for _ in range(4):
                    assert admit(MAIL, str(uuid4()), parent=str(uuid4())) == (409, "CALL_DENIED")
                # A minute can end between two of them.
                assert db.execute("SELECT count(*) FROM service_event").fetchone()[0] - before <= 2
                assert Audit.refused > 0 and db.execute("SELECT count(*) FROM service_event WHERE delivered_at IS NOT NULL").fetchone() == (0,)
                # What the installer changed (PRD 0102) goes the same way. The row of the installed policy has no ID for Audit.
                journal = lambda revision: db.execute(
                    "INSERT INTO policy_operator_journal(organization_id,revision,actor,event_id,detail) VALUES (%s,%s,'fp.installer',"
                    "gen_random_uuid(),%s::jsonb) RETURNING event_id::text", (ORG, revision, json.dumps({"action": "fp.permissions.replace",
                    "target": MAIL, "release": "sha256:1", "replacements": [{"from": f"{MAIL}.use", "action": f"{MAIL}.read"}]}))).fetchone()[0]
                carried = journal(1_000_001)
                # A record that Audit refuses does not hold up the others.
                Audit.disliked = db.execute("SELECT event_id::text FROM service_events_waiting() LIMIT 1").fetchone()[0]
                waiting = lambda: db.execute("SELECT array_agg(event_id::text) FROM service_event WHERE delivered_at IS NULL").fetchone()[0]
                Audit.away = False
                for _ in range(200):
                    if waiting() == [Audit.disliked] and carried in Audit.records:
                        break
                    time.sleep(0.2)
                assert waiting() == [Audit.disliked], waiting()
                time.sleep(0.5)  # The last answer of Audit is recorded after it.
                assert db.execute("SELECT refusal FROM service_event WHERE refused_at IS NOT NULL").fetchall() == [(400,)]
                assert db.execute("SELECT count(*) FROM service_events_waiting()").fetchone() == (0,)
                Audit.disliked = None
                db.execute("UPDATE service_event SET refused_at=refused_at-interval '1 day' WHERE refused_at IS NOT NULL")
                for _ in range(150):
                    if db.execute("SELECT count(*) FROM service_event WHERE delivered_at IS NULL").fetchone() == (0,):
                        break
                    time.sleep(0.2)
                # Also the record of an application in another organization, which goes to the ledger of that one.
                stored = db.execute("SELECT event_id::text,action,grant_id::text,consumer,provider,actor::text,code,organization_id FROM service_event").fetchall()
                assert {row[7] for row in stored} == {ORG, "elsewhere"}
                assert {row[0] for row in stored} | {carried} == set(Audit.records), (len(stored), len(Audit.records))
                assert Audit.records[carried] == {"id": carried, "requestId": carried, "organizationId": ORG, "actorId": "fp.installer",
                    "action": "fp.permissions.replace", "outcome": "success", "target": MAIL, "occurredAt": Audit.records[carried]["occurredAt"]}
                for event, action, target, consumer, provider, actor, code, organization in stored:
                    call, record = action == "fp.services.call", Audit.records[event]
                    wanted = {"id": event, "requestId": event, "organizationId": organization, "action": action, "target": target or consumer,
                              "actorId": consumer if call else actor or "fp.authorization", "outcome": "denied" if call else "success",
                              "occurredAt": record["occurredAt"], **({"code": code} if call else {"consumer": consumer, "provider": provider})}
                    assert record == wanted, (record, wanted)
                print("PASS Audit gets every record once it is back, with the actor, the grant, both applications and the code")

                Audit.disliked = "every"
                refused = journal(1_000_002)
                delivery = lambda: db.execute("SELECT refusal,delivered_at IS NOT NULL FROM policy_operator_journal WHERE event_id=%s", (refused,)).fetchone()
                for wanted in ((400, False), (400, True)):
                    for _ in range(100):
                        if delivery() == wanted:
                            break
                        time.sleep(0.2)
                    assert delivery() == wanted, (delivery(), wanted)
                    assert db.execute("SELECT service_event_refused(gen_random_uuid(),400)").fetchone() == (0 if wanted[1] else 1,)
                    Audit.disliked = None
                    db.execute("UPDATE policy_operator_journal SET refused_at=refused_at-interval '1 day' WHERE event_id=%s", (refused,))
                print("PASS Audit gets what the installer changed, also after it refused the record once, and nothing about other changes")

                # Old records end, and what Audit does not have stays
                old = granted("old")
                assert manage("/withdraw", {"grantId": old, "revision": 2})[0] == 200
                db.execute("UPDATE service_grant SET withdrawn_at=clock_timestamp()-interval '91 days' WHERE grant_id=%s", (old,))
                Audit.away = True
                db.execute("UPDATE service_event SET occurred_at=clock_timestamp()-interval '1 year'")
                db.execute("UPDATE service_event SET delivered_at=clock_timestamp()-interval '8 days' WHERE delivered_at IS NOT NULL AND grant_id IS DISTINCT FROM %s", (old,))
                db.execute("UPDATE service_event SET delivered_at=NULL WHERE grant_id=%s", (old,))
                kept = db.execute("SELECT count(*) FROM service_grant WHERE grant_id<>%s", (old,)).fetchone()
                with psycopg.connect(database("runtime"), autocommit=True) as runtime:
                    assert runtime.execute("SELECT service_records_prune()").fetchone()[0] > 0
                    assert runtime.execute("SELECT service_records_prune()").fetchone() == (0,)
                assert db.execute("SELECT array_agg(DISTINCT grant_id::text) FROM service_event").fetchone() == ([old],)
                assert db.execute("SELECT count(*) FROM service_grant").fetchone() == kept
                assert db.execute("SELECT count(*) FROM policy_operator_journal WHERE event_id IS NOT NULL").fetchone() == (2,)
                Audit.away = False
                print("PASS delivered records end after 7 days and withdrawn grants after 90, and an undelivered record stays")

                # The runtime role reaches the tables only through the functions
                with psycopg.connect(database("runtime"), autocommit=True) as runtime:
                    for statement in ("SELECT * FROM service_grant", "SELECT * FROM service_call", "DELETE FROM service_event",
                                      f"SELECT service_grants_lifecycle('{ORG}','{DESK}','delete',9)", "SELECT service_grants_lock('x')",
                                      f"SELECT service_grant_states('{ORG}','{MAIL}',ARRAY[]::uuid[])"):
                        try:
                            runtime.execute(statement)
                        except psycopg.errors.InsufficientPrivilege:
                            continue
                        raise AssertionError(statement)

                # The caller's key
                running = admit(MAIL, grant)[1]
                unread = admit(MAIL, grant)[1]["callId"]
                secret = issue(unread, now=(2, 4))[1]["token"]
                assert db.execute("SELECT withdraw_controller_workload_keys(%s,'fixture')", (names[MAIL],)).fetchone() == (1,)
                assert verify(DESK, secret)[0] == 403
                assert gateway("check", {"callId": unread}) == (409, "CALL_DENIED")
                assert issue(running["callId"], now=(2, 4)) == (409, "CALL_DENIED")
                assert admit(MAIL, grant) == (409, "PROOF_INVALID")
                print("PASS the runtime role has no table, and a withdrawn key ends what its workload began")

                with psycopg.connect(database("migration"), autocommit=True) as other:
                    other.execute("ALTER TABLE service_grant RENAME TO service_grant_away")
                    try:
                        assert admit(DESK, grant)[0] == 503
                    finally:
                        other.execute("ALTER TABLE service_grant_away RENAME TO service_grant")
                print("PASS a failure of the database is no decision")
            finally:
                process.terminate()
                process.wait(10)
            # VACUUM locks a table against every request to give its empty pages back. It must leave them alone (0022).
            db.execute("TRUNCATE service_call,service_call_rate,service_event")
            for table, statement in {
                    "service_call": "INSERT INTO service_call(call_id,issuer,public_key,jti,organization_id,caller,depth,method,content_digest) "
                                    "SELECT gen_random_uuid(),'fixture','key',gen_random_uuid(),'vacuum','fixture',1,'GET','digest'",
                    "service_call_rate": "INSERT INTO service_call_rate SELECT 'vacuum','subject '||number,now(),1",
                    "service_event": "INSERT INTO service_event(organization_id,action,consumer) SELECT 'vacuum','fixture','fixture'"}.items():
                db.execute(f"{statement} FROM generate_series(1,3000) number")
                db.execute(f"DELETE FROM {table}")
                sizes = []
                # The second one gives them back on demand, and so shows that there was something to give back.
                for options in ("", "(TRUNCATE true) "):
                    db.execute(f"VACUUM {options}{table}")
                    sizes.append(db.execute("SELECT pg_relation_size(%s::regclass)", (table,)).fetchone()[0])
                assert sizes[0] > 100_000 and sizes[1] == 0, (table, sizes)
            print("PASS VACUUM leaves the empty pages of the tables that calls write to")


if __name__ == "__main__":
    main()
