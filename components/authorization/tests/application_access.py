"""Background access of an application's members (PRD 0098) against HTTPS, a real TLS PostgreSQL and a fake Identity.

A workload asks with its own key which members may use its application now. The answer follows each withdrawal at the
next question. Another organization, another plugin's route and an unbound or foreign proof give nothing, and when the
policy or Identity cannot be read there is no answer at all, never a partial one that would look like a withdrawal.
"""
from base64 import urlsafe_b64encode
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import ssl
import subprocess
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from uuid import uuid4

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat, PublicFormat
import psycopg

BASE = "https://localhost:8443"
PATH = "/api/v1/authorization/application-access/check"
SCOPE = "authorization:application-access"
# conformance.py and workload_admission.py use the same database.
ORG = "background"
PLUGIN, ACTION, ROUTE = "org.fuzzypeanut.mail", "org.fuzzypeanut.mail.mailbox", "mailbox"
CALENDAR, CALENDAR_ACTION, CALENDAR_ROUTE = "org.fuzzypeanut.calendar", "org.fuzzypeanut.calendar.personal", "personal"


def encode(value):
    return urlsafe_b64encode(value).rstrip(b"=")


def database(role):
    password = Path("/fixture", f"first-{role}").read_text().strip()
    return (f"postgresql://fp_authorization_{role}:{password}@postgres/fp_authorization"
            "?sslmode=verify-full&sslrootcert=/fixture/ca.crt")


def pem(key):
    return key.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo).decode()


def token(key, claims):
    data = (encode(json.dumps({"alg": "EdDSA", "typ": "JWT"}).encode()) + b"." + encode(json.dumps(claims).encode()))
    return (data + b"." + encode(key.sign(data))).decode()


def identity_name():
    return "fp.workload." + sha256(uuid4().bytes).hexdigest()


class Identity(BaseHTTPRequestHandler):
    disabled, delay, status, asked = set(), 0, 200, []

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        type(self).asked.append(body["accountIds"])
        time.sleep(self.delay)
        data = json.dumps({"accounts": [{"id": item, "displayName": "Member"} for item in body["accountIds"]
                                        if item not in self.disabled]}).encode()
        try:
            self.send_response(self.status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except OSError:
            pass  # the caller stopped waiting

    def log_message(self, *_):
        pass


def route(plugin, name, organization=ORG):
    return {"organizationId": organization, "owner": plugin, "type": "platform.route", "id": name,
            "capabilityVersion": "1.0.0"}


def main():
    executable = "/app/fp-authorization"
    tls = ssl.create_default_context(cafile="/fixture/ca.crt")
    mail_key, calendar_key, foreign_key, pinned_key, delegate_key, impostor = (Ed25519PrivateKey.generate() for _ in range(6))
    mail, calendar, foreign, pinned, unlisted = (identity_name() for _ in range(5))
    member, second, no_mail, stranger = (str(uuid4()) for _ in range(4))
    many = [str(uuid4()) for _ in range(150)]

    def policy(groups=("members",), members=None, deny=False, entitled=True):
        rules = [{"groupId": "members", "action": ACTION, "resource": route(PLUGIN, ROUTE), "effect": "allow"}] if entitled else []
        rules.append({"groupId": "members", "action": CALENDAR_ACTION, "resource": route(CALENDAR, CALENDAR_ROUTE), "effect": "allow"})
        if deny:
            rules.append({"actorId": member, "action": ACTION, "resource": route(PLUGIN, ROUTE), "effect": "deny"})
        everyone = [member, second, *many] if members is None else members
        return {"organization": {"allow": [ACTION, CALENDAR_ACTION]}, "groups": {"members": {}},
                "members": {**{item: {"groupIds": list(groups) if item == member else ["members"], "scopes": {}} for item in everyone},
                            no_mail: {"groupIds": [], "scopes": {}}},
                "entitlements": rules}

    with tempfile.TemporaryDirectory() as work:
        folder = Path(work)
        (folder / "migration").write_text(database("migration"))
        (folder / "runtime").write_text(database("runtime"))
        (folder / "pinned.pem").write_text(pem(pinned_key))
        (folder / "delegate.pem").write_text(pem(delegate_key))
        (folder / "trust.json").write_text(json.dumps({
            "access-delegate": {"public_key_file": str(folder / "delegate.pem"), "scopes": ["authorization:check"]},
            pinned: {"public_key_file": str(folder / "pinned.pem"), "scopes": [SCOPE]},
            unlisted: {"public_key_file": str(folder / "pinned.pem"), "scopes": [SCOPE]}}))
        (folder / "ceiling.json").write_text(json.dumps({"allow": [ACTION, CALENDAR_ACTION]}))
        (folder / "sharing-admission.json").write_text(json.dumps([
            {"issuer": pinned, "route": route(PLUGIN, ROUTE), "action": ACTION, "resourceType": "mailbox"}]))
        (folder / "identity.key").write_bytes(Ed25519PrivateKey.generate().private_bytes(
            Encoding.PEM, PrivateFormat.PKCS8, NoEncryption()))
        (folder / "cursor.key").write_bytes(os.urandom(32))
        admin = dict(os.environ, FP_DATABASE_URL_FILE=str(folder / "migration"))
        subprocess.run([executable, "migrate"], env=admin, check=True)
        for name, file in (("access-delegate", "delegate.pem"), (pinned, "pinned.pem"), (unlisted, "pinned.pem")):
            subprocess.run([executable, "workload-key", "admit", "fixture", name, str(folder / file)], env=admin, check=True)
        revision = 0

        def install(**change):
            """Commit another policy; returns when the commit is done."""
            nonlocal revision
            (folder / "policy.json").write_text(json.dumps(policy(**change)))
            subprocess.run([executable, "install-policy", "fixture", ORG, str(revision), str(folder / "policy.json")],
                           env=admin, check=True, stdout=subprocess.DEVNULL)
            revision += 1

        install()
        with psycopg.connect(database("migration"), autocommit=True) as db:
            for name, key, organization, plugin in ((mail, mail_key, ORG, PLUGIN), (calendar, calendar_key, ORG, CALENDAR),
                                                    (foreign, foreign_key, "elsewhere", PLUGIN)):
                assert db.execute("SELECT admit_controller_workload_key(%s,%s,'authorization:sharing-directory',%s,%s,'fixture')",
                                  (name, "".join(pem(key).split()), organization, plugin)).fetchone() == ("ADMITTED",)
                assert db.execute("SELECT scopes FROM workload_key_state WHERE issuer=%s", (name,)).fetchone() == (
                    ["authorization:sharing-directory", SCOPE, "authorization:service-call", "authorization:service-check"],)
        print("PASS the controller's unchanged admission gives a workload the background access scope")

        server = ThreadingHTTPServer(("127.0.0.1", 9443), Identity)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain("/fixture/tls.crt", "/fixture/tls.key")
        server.socket = context.wrap_socket(server.socket, server_side=True)
        threading.Thread(target=server.serve_forever, daemon=True).start()

        def call(path, proof, raw):
            request = Request(BASE + path, data=raw, method="POST",
                              headers={"Authorization": f"Bearer {proof}", "Content-Type": "application/json"})
            try:
                with urlopen(request, context=tls, timeout=8) as response:
                    return response.status, json.load(response)
            except HTTPError as response:
                return response.status, json.load(response)

        def ask(members, *, name=mail, key=mail_key, claims=None, signed=None, **body):
            raw = json.dumps({"organizationId": ORG, "action": ACTION, "routeId": ROUTE, "capabilityVersion": "1.0.0",
                              "memberIds": members, **body}).encode()
            now = int(time.time())
            proof = token(key, {"iss": name, "sub": name, "aud": "fp.authorization", "iat": now, "nbf": now, "exp": now + 5,
                                "jti": str(uuid4()), "scope": SCOPE,
                                "command_digest": encode(sha256(signed or raw).digest()).decode(), **(claims or {})})
            return call(PATH, proof, raw)

        def allowed(members, **options):
            status, reply = ask(members, **options)
            assert status == 200 and set(reply) == {"allowedMemberIds", "policyRevision"}, (status, reply)
            assert reply["policyRevision"] == revision, reply
            return reply["allowedMemberIds"]

        env = dict(os.environ, FP_DATABASE_URL_FILE=str(folder / "runtime"), FP_WORKLOAD_TRUST_FILE=str(folder / "trust.json"),
                   FP_INSTALLATION_CEILING_FILE=str(folder / "ceiling.json"),
                   FP_SHARING_DIRECTORY_ADMISSION_FILE=str(folder / "sharing-admission.json"),
                   FP_SHARING_IDENTITY_ORIGIN="https://localhost:9443/", FP_SHARING_IDENTITY_CA_FILE="/fixture/ca.crt",
                   FP_SHARING_IDENTITY_KEY_FILE=str(folder / "identity.key"),
                   FP_SHARING_CURSOR_KEY_FILE=str(folder / "cursor.key"), FP_DATA_MARK="0f" * 32)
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

                assert allowed([second, stranger, member, no_mail]) == [second, member]
                assert Identity.asked[-1] == [second, stranger, member, no_mail], "Identity is asked about every member"
                assert allowed([stranger]) == [] and Identity.asked[-1] == [stranger], "a stranger is answered without Identity"
                print("PASS entitled members in the order asked; a stranger and a member without the application are only absent")

                assert ask([member], signed=b"other")[0] == 401
                assert ask([member], key=impostor)[0] == 401
                assert ask([member], name="access-delegate", key=delegate_key)[0] == 401
                assert ask([member], claims={"scope": "authorization:sharing-directory"})[0] == 401
                assert ask([member], claims={"sub": member})[0] == 401
                assert ask([member], claims={"exp": int(time.time()) + 60})[0] == 401
                assert ask([member], claims={"iat": int(time.time()) - 9, "nbf": int(time.time()) - 9, "exp": int(time.time()) - 5})[0] == 401
                print("PASS an unbound, foreign, wrongly scoped, delegated, long or expired proof is refused")

                for body in ([], [member, member], many + [member], ["not-an-id"], [member, "00000000-0000-0000-0000-000000000000"]):
                    assert ask(body[:101])[0] == 400, body[:2]
                assert ask([member], pluginId=CALENDAR)[0] == 400
                assert len(allowed(many[:100])) == 100
                print("PASS one to 100 distinct members per question; the plugin cannot be named")

                assert ask([member], name=foreign, key=foreign_key)[0] == 403
                assert ask([member], name=foreign, key=foreign_key, organizationId="elsewhere")[0] == 503
                assert allowed([member], name=calendar, key=calendar_key) == [], "Calendar learned about Mail's route"
                assert allowed([member], name=calendar, key=calendar_key, action=CALENDAR_ACTION, routeId=CALENDAR_ROUTE) == [member]
                assert allowed([member], action=CALENDAR_ACTION, routeId=CALENDAR_ROUTE) == [], "Mail learned about Calendar's route"
                print("PASS another organization is refused and another plugin's route is never answered for")

                assert allowed([member], name=pinned, key=pinned_key) == [member]
                assert ask([member], name=pinned, key=pinned_key, routeId="other")[0] == 403
                assert ask([member], name=unlisted, key=pinned_key)[0] == 403
                print("PASS an operator-pinned workload asks only for the route that an admission entry binds it to")

                def mark(body=None, *, name=mail, key=mail_key, signed=None, scope=SCOPE):
                    raw = json.dumps(body or {"organizationId": ORG}).encode()
                    now = int(time.time())
                    return call("/api/v1/authorization/data-mark", token(key, {
                        "iss": name, "sub": name, "aud": "fp.authorization", "iat": now, "nbf": now, "exp": now + 5,
                        "jti": str(uuid4()), "scope": scope,
                        "command_digest": encode(sha256(signed or raw).digest()).decode()}), raw)

                assert mark() == (200, {"dataMark": "0f" * 32})
                assert mark(signed=b"other")[0] == mark(key=impostor)[0] == mark(scope="authorization:check")[0] == 401
                assert mark({"organizationId": "elsewhere"})[0] == mark(name=pinned, key=pinned_key)[0] == 403
                assert mark({"organizationId": ORG, "pluginId": PLUGIN})[0] == 400
                print("PASS an enrolled workload learns the mark of the data, and only with its own bound proof")

                def account(disabled):
                    Identity.disabled = {member} if disabled else set()

                for label, withdraw, restore in (
                    ("group membership", lambda: install(groups=()), install),
                    ("the group's grant", lambda: install(entitled=False), install),
                    ("an explicit denial", lambda: install(deny=True), install),
                    ("organization membership", lambda: install(members=[second]), install),
                    ("a disabled account", lambda: account(True), lambda: account(False)),
                ):
                    withdraw()
                    started = time.monotonic()
                    assert member not in allowed([member, second]), label
                    assert time.monotonic() - started < 1, label
                    restore()
                    assert allowed([member, second]) == [member, second], label
                print("PASS each withdrawal shows in the next answer, and so does its return")

                Identity.delay = 3
                started = time.monotonic()
                assert ask([member])[0] == 503
                assert time.monotonic() - started < 2.8
                now = int(time.time())
                delegation = token(delegate_key, {
                    "iss": "access-delegate", "sub": member, "aud": "fp.authorization", "iat": now, "nbf": now, "exp": now + 5,
                    "jti": str(uuid4()), "scope": "authorization:check", "organization_id": ORG, "action": ACTION,
                    "resource_owner": PLUGIN, "resource_type": "platform.route", "resource_id": ROUTE, "capability_version": "1.0.0"})
                with ThreadPoolExecutor(48) as pool:
                    waiting = [pool.submit(ask, [member]) for _ in range(40)]
                    time.sleep(.7)
                    status, reply = call("/api/v1/authorization/check", delegation, json.dumps(
                        {"organizationId": ORG, "action": ACTION, "resource": route(PLUGIN, ROUTE)}).encode())
                    assert (status, reply["decision"]) == (200, "allow"), (status, reply)
                    assert {item.result()[0] for item in waiting} == {503}
                    # Whoever is asked about: an outage must not tell a disabled account from a stranger.
                    for nobody in (stranger, no_mail):
                        assert ask([nobody])[0] == 503, nobody
                    Identity.delay = 1
                    waiting = [pool.submit(ask, [member]) for _ in range(40)]
                    time.sleep(.5)
                    assert allowed([member], name=calendar, key=calendar_key, action=CALENDAR_ACTION, routeId=CALENDAR_ROUTE) == [member]
                    answers = [item.result()[0] for item in waiting]
                    assert set(answers) == {200, 503}, answers
                print("PASS one application's slow questions leave room for another's")
                Identity.delay, Identity.status = 0, 500
                for anybody in (member, stranger, no_mail):
                    assert ask([anybody])[0] == 503, anybody
                Identity.disabled = {member}
                assert ask([member])[0] == 503
                Identity.disabled, Identity.status = set(), 200
                assert allowed([member]) == [member]
                print("PASS a slow or failing Identity gives no answer about anybody, stranger or not, and does not take members' own requests with it")

                with psycopg.connect(database("migration"), autocommit=True) as db:
                    db.execute("ALTER TABLE organization_policy RENAME TO organization_policy_away")
                    try:
                        assert ask([member])[0] == 503
                    finally:
                        db.execute("ALTER TABLE organization_policy_away RENAME TO organization_policy")
                    assert allowed([member]) == [member]
                    print("PASS an unreadable policy gives no answer")

                    spent = []
                    for _ in range(100):
                        started = time.monotonic()
                        allowed(many[:100])
                        spent.append((time.monotonic() - started) * 1000)
                    spent.sort()
                    print(f"MEASURED 100 members per question, new TLS connection each: median {spent[50]:.1f} ms, p95 {spent[95]:.1f} ms")

                    assert db.execute("SELECT withdraw_controller_workload_keys(%s,'fixture')", (mail,)).fetchone() == (1,)
                assert ask([member])[0] == 401
                print("PASS a withdrawn workload, such as that of a disabled application, gets no answer")
            finally:
                process.terminate()
                process.wait(10)


if __name__ == "__main__":
    main()
