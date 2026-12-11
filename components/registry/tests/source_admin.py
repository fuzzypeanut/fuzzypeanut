"""Source and publisher-trust administration through the Registry API (PRD 0031 increment 5).

Runs `fp-registry serve-handoff` as the Registry runtime role against the PostgreSQL that run-sources.sh started, after
the fetching phases, so it reads the current state instead of assuming an empty database. The administrative Gateway
is represented by proofs signed exactly as it signs them. A fixture Audit receiver on this container's loopback
verifies each delivered record's writer proof the way Audit does. Run by run-sources.sh as `source_admin.py`.
"""
import base64
import hashlib
import http.server
import json
import os
import ssl
import subprocess
import threading
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat, PublicFormat
from psycopg import connect

REGISTRY = "/app/fp-registry"
WORK = Path("/work/admin")
WORK.mkdir(exist_ok=True)
ORG = "org-admin"
ACTOR = str(uuid.uuid4())
ORIGIN = "https://localhost:8447"

urls = {}
for role in ("migration", "runtime"):
    credential = Path(f"/fixture/first-{role}").read_text().strip()
    urls[role] = f"postgresql://fp_registry_{role}:{credential}@postgres/fp_registry?sslrootcert=/fixture/ca.crt"
    (WORK / f"{role}-url").write_text(urls[role])
ENVIRONMENT = {role: dict(os.environ, FP_DATABASE_URL_FILE=str(WORK / f"{role}-url"), FP_SOURCES_ROOT="/work/sources")
               for role in urls}


def encoded(value):
    return base64.urlsafe_b64encode(value).rstrip(b"=").decode("ascii")


def decoded(value):
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def raw(key):
    return key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)


def fingerprint(key):
    return hashlib.sha256(raw(key)).hexdigest()


def pem(key, path):
    path.write_bytes(key.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
    return path


def catalog(*arguments, error=None):
    result = subprocess.run([REGISTRY, "catalog", *map(str, arguments)], capture_output=True, text=True,
                            env=ENVIRONMENT["migration"])
    assert result.returncode == int(error is not None), (arguments, result.stdout, result.stderr)
    if error is not None:
        assert result.stderr.strip().splitlines()[-1] == error, (arguments, result.stderr)
        return None
    return json.loads(result.stdout) if result.stdout.strip() else None


def sql(query, parameters=()):
    with connect(urls["migration"]) as db:
        cursor = db.execute(query, parameters)
        return cursor.fetchall() if cursor.description else None


catalog("migrate")
# Keys: the administrative Gateway's catalog key, a route-lookup key, the Registry's Audit writer key.
ADMIN = Ed25519PrivateKey.generate()
ROUTE = Ed25519PrivateKey.generate()
WRITER = Ed25519PrivateKey.generate()
(WORK / "audit.pem").write_bytes(WRITER.private_bytes(Encoding.PEM, PrivateFormat.PKCS8, NoEncryption()))
catalog("controller-key", "admit-admin", "fixture-catalog-admin", ORG, "default", pem(ADMIN, WORK / "admin.pub"))
catalog("controller-key", "admit-gateway", "fixture-route", ORG, "default", pem(ROUTE, WORK / "route.pub"))


class Audit(http.server.BaseHTTPRequestHandler):
    """Accepts a record only with a writer proof that Audit would accept for it."""
    records = []

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        token = self.headers["Authorization"].removeprefix("Bearer ")
        header, claims, signature = token.split(".")
        try:
            WRITER.public_key().verify(decoded(signature), f"{header}.{claims}".encode())
        except InvalidSignature:
            self.send_response(401)
            self.end_headers()
            return
        claims, header, record = json.loads(decoded(claims)), json.loads(decoded(header)), json.loads(body)
        now = int(time.time())
        valid = (header == {"alg": "EdDSA", "typ": "JWT", "kid": "default"} and claims["iss"] == "fixture-registry-audit"
                 and claims["aud"] == "fp.audit" and claims["scope"] == "audit:write" and claims["sub"] == record["actorId"]
                 and claims["organization_id"] == record["organizationId"] and claims["action"] == record["action"]
                 and claims["target"] == record["target"] and claims["event_id"] == record["id"]
                 and claims["iat"] <= now < claims["exp"] <= claims["iat"] + 5 and record["outcome"] == "success"
                 and set(record) == {"id", "organizationId", "actorId", "action", "outcome", "target", "occurredAt",
                                     "requestId"})
        if valid:
            Audit.records.append(record)
        self.send_response(201 if valid else 403)
        self.end_headers()

    def log_message(self, *_):
        pass


receiver = http.server.ThreadingHTTPServer(("127.0.0.1", 8450), Audit)
tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
tls.load_cert_chain("/run/fp/tls.crt", "/run/fp/tls.key")
receiver.socket = tls.wrap_socket(receiver.socket, server_side=True)
threading.Thread(target=receiver.serve_forever, daemon=True).start()

registry = subprocess.Popen([REGISTRY, "serve-handoff"], env=dict(ENVIRONMENT["runtime"],
    FP_REGISTRY_LISTEN="127.0.0.1:8447", FP_AUDIT_ORIGIN="https://localhost:8450", FP_AUDIT_CA_FILE="/fixture/ca.crt",
    FP_AUDIT_ISSUER="fixture-registry-audit", FP_AUDIT_KEY_FILE=str(WORK / "audit.pem")))
client = ssl.create_default_context(cafile="/fixture/ca.crt")


def proof(key, issuer, kind, body, organization=ORG):
    now = int(time.time())
    claims = {"iss": issuer, "sub": issuer, "aud": "fp.registry", "scope": "registry:catalog-admin", "org": organization,
              "request": kind, "fence": hashlib.sha256(body).hexdigest(), "iat": now, "exp": now + 4}
    content = ".".join(encoded(json.dumps(part).encode()) for part in ({"alg": "EdDSA", "kid": "default"}, claims))
    return content + "." + encoded(key.sign(content.encode()))


def call(path, change=None, *, key=ADMIN, issuer="fixture-catalog-admin", kind=None, signed_body=None,
         organization=ORG):
    """POST one Gateway command; returns (status, reply)."""
    kind = kind or ("source-admin" if path == "sources" else "publisher-admin")
    body = json.dumps({"organization": organization, "actor": ACTOR, "change": change}).encode()
    request = urllib.request.Request(f"{ORIGIN}/internal/v1/registry/{path}/administration", body, {
        "Authorization": "Bearer " + proof(key, issuer, kind, signed_body or body, organization),
        "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(request, context=client, timeout=5) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as failure:
        return failure.code, json.load(failure)


for _ in range(100):
    try:
        if call("sources")[0] == 200:
            break
    except urllib.error.URLError:
        assert registry.poll() is None
        time.sleep(.1)
else:
    raise AssertionError("Registry did not become ready")

try:
    # Only the admitted catalog-administration key, for this organization and this exact command, is accepted.
    assert call("sources", key=ROUTE, issuer="fixture-route") == (403, {"code": "ACCESS_DENIED"})
    assert call("sources", organization="org-other") == (403, {"code": "ACCESS_DENIED"})
    assert call("sources", kind="publisher-admin")[0] == 403
    assert call("sources", signed_body=b"{}")[0] == 403
    assert call("publishers", kind="source-admin")[0] == 403
    print("PASS only the admitted administrative key, bound to the organization, request kind and exact body")

    # Sources: add with a fingerprint, replay, conflicts and checks shared with `catalog source add`.
    status, listed = call("sources")
    assert status == 200 and isinstance(listed["revision"], int)
    revision = listed["revision"]
    INDEX = Ed25519PrivateKey.generate()
    key = fingerprint(INDEX)
    request = str(uuid.uuid4())
    add = {"operation": "add", "name": "admin-mirror", "url": "https://mirror.example.org/stable/",
           "fingerprint": key, "privateNetwork": False, "revision": revision, "requestId": request}
    assert call("sources", add) == (200, {"revision": revision + 1})
    assert call("sources", add) == (200, {"revision": revision + 1}), "replay returns its first result"
    assert call("sources", dict(add, name="admin-other")) == (409, {"code": "IDEMPOTENCY_CONFLICT"})
    again = dict(add, requestId=str(uuid.uuid4()))
    assert call("sources", again) == (409, {"code": "STALE_GENERATION"})
    assert call("sources", dict(again, revision=revision + 1)) == (409, {"code": "SOURCE_CONFLICT"})
    for url in ("http://mirror.example.org/", "https://192.0.2.10/", "file:///etc/", "https://mirror.example.org/x"):
        assert call("sources", dict(again, revision=revision + 1, name="admin-bad", url=url)) == \
            (400, {"code": "INVALID_SOURCE"}), url
    assert call("sources", dict(again, revision=revision + 1, fingerprint="F" * 64)) == (400, {"code": "INVALID_REQUEST"})
    status, listed = call("sources")
    entry = next(source for source in listed["sources"] if source["name"] == "admin-mirror")
    assert entry["fingerprint"] == key and entry["enabled"] and not entry["privateNetwork"] and not entry["busy"]
    assert sql("SELECT added_by FROM registry_source WHERE name='admin-mirror'") == [(ACTOR,)]
    revision = listed["revision"]
    print("PASS a source is added with its index key fingerprint, replayed exactly and checked like the CLI")

    def change(operation, revision, **fields):
        return {"operation": operation, "name": "admin-mirror", "fingerprint": key, "revision": revision,
                "requestId": str(uuid.uuid4()), **fields}

    assert call("sources", change("disable", revision, fingerprint="0" * 64)) == (409, {"code": "SOURCE_CONFLICT"})
    assert call("sources", change("disable", revision, url="https://x.example.org/")) == (400, {"code": "INVALID_REQUEST"})
    assert call("sources", change("disable", revision)) == (200, {"revision": revision + 1})
    assert call("sources", change("enable", revision + 1)) == (200, {"revision": revision + 2})
    revision += 2
    # Refresh (PRD 0031 IN-6): adding and enabling queued the source's first refresh for the fetcher. A refresh needs
    # the shown fingerprint and an enabled source, changes no revision, is journaled only when queued and is neither
    # audited nor given a receipt; it is queued at most hourly, or a minute apart while the source has no index.
    def refresh_state():
        return sql("SELECT state,code FROM registry_source_refresh WHERE source='admin-mirror'")
    assert refresh_state() == [("queued", None)]
    audited = sql("SELECT count(*) FROM registry_audit_outbox")
    assert call("sources", change("refresh", revision)) == (200, {"revision": revision, "queued": False}), \
        "a queued refresh is not queued again"
    sql("UPDATE registry_source_refresh SET state='refused',code='INDEX_UNREACHABLE',completed_at=clock_timestamp() "
        "WHERE source='admin-mirror'")
    entry = next(source for source in call("sources")[1]["sources"] if source["name"] == "admin-mirror")
    assert entry["refresh"] == {"state": "refused", "code": "INDEX_UNREACHABLE"}, entry
    assert call("sources", change("refresh", revision)) == (200, {"revision": revision, "queued": False}), \
        "a minute apart without a verified index"
    sql("UPDATE registry_source_refresh SET requested_at=requested_at - interval '2 minutes' WHERE source='admin-mirror'")
    assert call("sources", change("refresh", revision, fingerprint="0" * 64)) == (409, {"code": "SOURCE_CONFLICT"})
    assert call("sources", change("refresh", revision, url="https://x.example.org/")) == \
        (400, {"code": "INVALID_REQUEST"})
    assert call("sources", change("refresh", revision)) == (200, {"revision": revision, "queued": True})
    assert refresh_state() == [("queued", None)]
    assert next(source for source in call("sources")[1]["sources"]
                if source["name"] == "admin-mirror")["refresh"] == {"state": "queued", "code": None}
    assert call("sources", change("refresh", revision + 5)) == (409, {"code": "STALE_GENERATION"})
    assert call("sources", change("disable", revision)) == (200, {"revision": revision + 1})
    assert call("sources", change("refresh", revision + 1)) == (409, {"code": "SOURCE_DISABLED"})
    assert call("sources", change("enable", revision + 1)) == (200, {"revision": revision + 2})
    revision += 2
    assert sql("SELECT count(*) FROM registry_audit_outbox") == [(audited[0][0] + 2,)], "only disable and enable"
    print("PASS a refresh needs the shown fingerprint and an enabled source, changes nothing else and is rate limited")
    # An operator change through the CLI moves the revision too.
    catalog("source", "add", "admin-cli", "https://cli.example.org/", "b" * 64)
    assert call("sources", change("disable", revision)) == (409, {"code": "STALE_GENERATION"})
    revision = call("sources")[1]["revision"]
    job = str(uuid.uuid4())
    sql("INSERT INTO registry_fetch_job (id,source,plugin,version,architecture,state) "
        "VALUES (%s,'admin-mirror','org.example.fixture','1.0.0','amd64','queued')", (job,))
    assert next(source for source in call("sources")[1]["sources"] if source["name"] == "admin-mirror")["busy"]
    assert call("sources", change("remove", revision)) == (409, {"code": "SOURCE_BUSY"})
    sql("DELETE FROM registry_fetch_job WHERE id=%s", (job,))
    assert call("sources", change("remove", revision)) == (200, {"revision": revision + 1})
    assert not sql("SELECT 1 FROM registry_source WHERE name='admin-mirror'")
    assert call("sources", change("enable", revision + 1)) == (409, {"code": "SOURCE_UNKNOWN"})
    catalog("source", "remove", "admin-cli")
    journal = sql("SELECT action,subject FROM registry_journal WHERE operator=%s AND action LIKE 'source-%%' ORDER BY id",
                  (ACTOR,))
    assert journal == [("source-add", f"admin-mirror https://mirror.example.org/stable/ {key}"),
                       ("source-disable", f"admin-mirror {key}"), ("source-enable", f"admin-mirror {key}"),
                       ("source-refresh", f"admin-mirror {key}"), ("source-disable", f"admin-mirror {key}"),
                       ("source-enable", f"admin-mirror {key}"), ("source-remove", f"admin-mirror {key}")], journal
    print("PASS disable, enable and remove need the shown fingerprint, refuse a busy source and are journaled")

    # Publisher trust: list with fingerprints, trust for a namespace, carry unaffected approvals forward, revoke.
    status, trust = call("publishers")
    assert status == 200 and all(len(item["fingerprint"]) == 64 for item in trust["publishers"])
    generation = trust["revision"]
    assert generation == sql("SELECT generation FROM registry_authority")[0][0]
    KEEP = Ed25519PrivateKey.generate()
    NEW = Ed25519PrivateKey.generate()
    keep = {"operation": "trust", "keyId": "net.keep.release", "publisher": "net.keep", "namespace": "net.keep",
            "publicKey": encoded(raw(KEEP)), "fingerprint": fingerprint(KEEP), "revision": generation,
            "requestId": str(uuid.uuid4())}
    assert call("publishers", keep) == (200, {"revision": generation + 1})
    generation += 1
    # Approvals of packages signed by each key, at the current trust generation.
    sql("INSERT INTO registry_organization VALUES (%s,0) ON CONFLICT DO NOTHING", (ORG,))
    for plugin, key_id in (("net.keep.app", "net.keep.release"), ("net.new.app", "net.new.release")):
        digest = "sha256:" + hashlib.sha256(plugin.encode()).hexdigest()
        sql("INSERT INTO registry_candidate VALUES (%s,'amd64',%s,'1.0.0',%s,'[]')",
            (digest, plugin, json.dumps({"id": plugin, "integrity": {"keyId": key_id}})))
        sql("INSERT INTO registry_approval VALUES (%s,%s,%s,'amd64',%s,'[]',false)", (ORG, plugin, digest, generation))

    def approval_generations():
        return dict(sql("SELECT plugin,trust_generation FROM registry_approval WHERE organization=%s", (ORG,)))

    trusted = {"operation": "trust", "keyId": "net.new.release", "publisher": "net.new", "namespace": "net.new",
               "publicKey": encoded(raw(NEW)), "fingerprint": fingerprint(NEW), "revision": generation,
               "requestId": str(uuid.uuid4())}
    assert call("publishers", dict(trusted, fingerprint=fingerprint(KEEP))) == (409, {"code": "KEY_FINGERPRINT_MISMATCH"})
    assert call("publishers", dict(trusted, namespace=None)) == (400, {"code": "INVALID_REQUEST"})
    assert call("publishers", dict(trusted, keyId="net.keep.release")) == (409, {"code": "PUBLISHER_KEY_CONFLICT"})
    assert call("publishers", trusted) == (200, {"revision": generation + 1})
    assert call("publishers", trusted) == (200, {"revision": generation + 1}), "replay returns its first result"
    generation += 1
    entry = next(item for item in call("publishers")[1]["publishers"] if item["keyId"] == "net.new.release")
    assert entry == {"keyId": "net.new.release", "publisher": "net.new", "namespace": "net.new", "status": "active",
                     "publicKey": encoded(raw(NEW)), "fingerprint": fingerprint(NEW)}
    # net.new.app's approval predates its key, so its signature never verified; it is carried only because the key
    # its manifest names is now active, which is what a fresh verification would require.
    assert approval_generations() == {"net.keep.app": generation, "net.new.app": generation}
    print("PASS a publisher is trusted for one namespace with its confirmed fingerprint, without withdrawing other packages")

    revoke = {"operation": "revoke", "keyId": "net.new.release", "fingerprint": fingerprint(NEW), "revision": generation,
              "requestId": str(uuid.uuid4())}
    assert call("publishers", dict(revoke, fingerprint=fingerprint(KEEP))) == (409, {"code": "KEY_FINGERPRINT_MISMATCH"})
    assert call("publishers", dict(revoke, keyId="net.unknown.release")) == (409, {"code": "PUBLISHER_UNKNOWN"})
    assert call("publishers", revoke) == (200, {"revision": generation + 1})
    assert call("publishers", revoke) == (200, {"revision": generation + 1}), "replay returns its first result"
    generation += 1
    assert call("publishers", dict(revoke, revision=generation, requestId=str(uuid.uuid4()))) == \
        (409, {"code": "INVALID_TRUST_TRANSITION"})
    assert call("publishers", dict(trusted, revision=generation, requestId=str(uuid.uuid4()))) == \
        (409, {"code": "PUBLISHER_KEY_CONFLICT"}), "a revoked key cannot be trusted again"
    assert sql("SELECT trust->'net.new.release'->>'status' FROM registry_authority") == [("revoked",)]
    # The revoked key's package keeps the old generation and loses eligibility (ADR 008); the other is carried.
    assert approval_generations() == {"net.keep.app": generation, "net.new.app": generation - 1}
    journal = sql("SELECT action,subject FROM registry_journal WHERE operator=%s AND action LIKE 'publisher-%%' ORDER BY id",
                  (ACTOR,))
    assert journal == [
        ("publisher-trust", f"{generation - 2} net.keep.release net.keep net.keep {fingerprint(KEEP)}"),
        ("publisher-trust", f"{generation - 1} net.new.release net.new net.new {fingerprint(NEW)}"),
        ("publisher-revoke", f"{generation} net.new.release net.new net.new {fingerprint(NEW)}")], journal
    print("PASS revocation needs the shown fingerprint, happens once and withdraws only that key's packages")

    # The runtime role reaches receipts, the source revision and the outbox only through the functions.
    with connect(urls["runtime"]) as db:
        for statement in ("SELECT * FROM registry_trust_admin_receipt", "SELECT * FROM registry_source_state",
                          "INSERT INTO registry_audit_outbox(organization,actor,action,target,request_id) "
                          "VALUES ('o',gen_random_uuid(),'fp.registry.source.add','t',gen_random_uuid())",
                          "SELECT registry_carry_trust_forward(0,1,'{}')"):
            try:
                db.execute(statement)
                raise AssertionError(f"runtime role ran: {statement}")
            except Exception as failure:  # psycopg raises InsufficientPrivilege
                assert "permission denied" in str(failure), failure
                db.rollback()
    print("PASS the runtime role cannot read receipts, write Audit events or move approvals directly")

    # Every change reaches Audit in the administrator's organization, signed by the Registry's writer key.
    expected = [("fp.registry.source.add", f"admin-mirror:{key}"), ("fp.registry.source.disable", f"admin-mirror:{key}"),
                ("fp.registry.source.enable", f"admin-mirror:{key}"), ("fp.registry.source.disable", f"admin-mirror:{key}"),
                ("fp.registry.source.enable", f"admin-mirror:{key}"), ("fp.registry.source.remove", f"admin-mirror:{key}"),
                ("fp.registry.publisher.trust", fingerprint(KEEP)), ("fp.registry.publisher.trust", fingerprint(NEW)),
                ("fp.registry.publisher.revoke", fingerprint(NEW))]
    for _ in range(100):
        if len(Audit.records) >= len(expected):
            break
        assert registry.poll() is None
        time.sleep(.2)
    delivered = sorted(Audit.records, key=lambda record: record["occurredAt"])
    assert [(record["action"], record["target"]) for record in delivered] == expected, delivered
    assert {(record["organizationId"], record["actorId"]) for record in delivered} == {(ORG, ACTOR)}
    assert sql("SELECT count(*) FROM registry_audit_outbox WHERE delivered_at IS NULL") == [(0,)]
    print("PASS every source and trust change was delivered to Audit with actor, action and fingerprint")
finally:
    registry.terminate()
    registry.wait()
    receiver.shutdown()
