"""One-click installation from a configured source through the Registry API (PRD 0031 increment 6).

Runs after source_admin.py on the same database. `fp-registry serve-handoff` (the serving Registry, which never
fetches) and `fp-registry watch-fetches` (the fetcher) run as the Registry runtime role; a local directory source
under the sources root serves the signed index and packages. The administrative Gateway is represented by proofs
signed exactly as it signs them. The deployment controller is NOT exercised: a test adapter, marked below, writes the
running observation and activation the controller would report, so that the upgrade and the revoked flag can be
checked against an installed release, and a controller key takes and delivers sealed administrator inputs as the
controller's provisioning does (live_provisioning.sh opens them). Run by run-sources.sh as `source_install.py`.
"""
import base64
import copy
import hashlib
import http.server
import json
import ssl
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor

sys.argv = [sys.argv[0], "install"]
sys.path.insert(0, "/tests")
import sources as s  # noqa: E402  (the shared package and index helpers; the `install` phase runs no checks)

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey  # noqa: E402
from cryptography.hazmat.primitives.serialization import (  # noqa: E402
    Encoding, NoEncryption, PrivateFormat, PublicFormat)
from psycopg import connect  # noqa: E402
from psycopg.errors import RaiseException  # noqa: E402

ORG = "org-install"
ACTOR = str(uuid.uuid4())
ORIGIN = "https://localhost:8448"
SOURCE = "household"
KEY_ID = "org.example.install-key"
ADMIN = Ed25519PrivateKey.generate()
ACTIVATOR = Ed25519PrivateKey.generate()
GATEWAY = Ed25519PrivateKey.generate()
CONTROLLER = Ed25519PrivateKey.generate()
WITHDRAWN_CONTRACT = "/contracts/plugin-configuration/v1.openapi.yaml"
WORK = s.WORK / "install"
WORK.mkdir(exist_ok=True)


def sql(query, parameters=()):
    with connect(s.urls["migration"]) as db:
        cursor = db.execute(query, parameters)
        return cursor.fetchall() if cursor.description else None


def pem(key, path):
    path.write_bytes(key.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
    return path


def package(plugin, version, *, database=False, secrets=(), key=None, dependencies=(), provider=False,
            key_id=KEY_ID, settings=(), configuration=False, defines=(), named=None, renamed=None, optional=()):
    def mutate(manifest):
        if renamed:
            changed = json.loads(json.dumps(manifest).replace(f'"{plugin}.read"', f'"{plugin}.{renamed}"'))
            manifest.clear()
            manifest.update(changed)
        manifest["permissions"]["definitions"][0].update(named or {})
        manifest["permissions"]["definitions"] += [
            {"id": f"{plugin}.{name}", "description": f"Fixture permission {name}"} for name in defines]
        manifest["permissions"]["requests"][:0] = [{**manifest["permissions"]["requests"][0], "id": permission,
                                                    "optional": True} for permission in optional]
        if settings is None:
            manifest.pop("settings", None)
        else:
            manifest["settings"] = [{"id": f"{plugin}.note", "title": "Note", "description": "A fixture setting.",
                                     "levels": list(levels), "type": "text", "rule": "override"}
                                    for levels in settings]
        if configuration:
            # As a package used the withdrawn application configuration v1: a second route beside the application's.
            routes = manifest["registrations"]["routes"]
            prefix = routes[0]["prefix"]
            routes[0]["prefix"] = prefix + "/summary"
            routes.append({**routes[0], "id": "settings", "prefix": prefix + "/settings", "methods": ["GET", "PUT"],
                           "contract": {**routes[0]["contract"], "path": WITHDRAWN_CONTRACT}})
        manifest["integrity"]["keyId"] = key_id
        manifest["dependencies"] = list(dependencies)
        if provider:
            declaration = json.loads((s.FIXTURES / "provider-declaration.json").read_text()
                                     .replace("org.fuzzypeanut.calendar", plugin))
            declaration["configurationSchema"]["digest"] = manifest["frontend"]["assets"][0]["digest"]
            manifest.update(category="infrastructure-provider", providerDeclarations=[declaration])
        for service in manifest["services"]:
            service["storage"]["database"] = database
            if not database:
                service.pop("migration", None)
        if secrets:
            manifest["services"][0]["secretRefs"] = list(secrets)
    return s.Package(version, plugin=plugin, key=key or s.PUBLISHER, mutate=mutate)


def write_index(packages, *, serial, revoked=()):
    """The household source: one signed index naming every package, and their blobs."""
    directory = s.SOURCES / SOURCE
    (directory / "blobs" / "sha256").mkdir(parents=True, exist_ok=True)
    plugins = {}
    for item in packages:
        entry = copy.deepcopy(item.entry)
        entry["revoked"] = (item.manifest["id"], item.version) in revoked
        plugins.setdefault(item.manifest["id"], []).append(entry)
        for hex_, data in item.blobs.items():
            (directory / "blobs" / "sha256" / hex_).write_bytes(data)
    index = {
        "schemaVersion": "1.0.0",
        "source": {"name": SOURCE, "serial": serial, "generatedAt": "2026-01-01T00:00:00Z",
                   "expiresAt": "2099-01-01T00:00:00Z"},
        "signingKey": {"keyId": "fixture-index", "publicKey": "A" * 43},
        "hosts": [],
        "plugins": [{"id": plugin, "publisher": s.TEMPLATE["publisher"], "name": plugin.rsplit(".", 1)[1].title(),
                     "versions": versions} for plugin, versions in sorted(plugins.items())],
        "integrity": {},
    }
    (WORK / "unsigned-index.json").write_text(json.dumps(index))
    signed = subprocess.run([s.REGISTRY, "sign-index", WORK / "unsigned-index.json", s.INDEX_KEY_FILE],
                            capture_output=True, check=True).stdout
    (directory / "index.json").write_bytes(signed.strip())


def proof(body, kind="source-install", organization=ORG):
    now = int(time.time())
    claims = {"iss": "fixture-install-admin", "sub": "fixture-install-admin", "aud": "fp.registry",
              "scope": "registry:catalog-admin", "org": organization, "request": kind,
              "fence": hashlib.sha256(body).hexdigest(), "iat": now, "exp": now + 4}
    content = ".".join(s.encoded(json.dumps(part).encode()) for part in ({"alg": "EdDSA", "kid": "default"}, claims))
    return content + "." + s.encoded(ADMIN.sign(content.encode()))


def call(change=None, *, kind="source-install", organization=ORG):
    return post("sources/install", {"change": change}, kind, organization)


def post(path, command, kind, organization):
    body = json.dumps({"organization": organization, "actor": ACTOR, **command}).encode()
    request = urllib.request.Request(f"{ORIGIN}/internal/v1/registry/{path}", body, {
        "Authorization": "Bearer " + proof(body, kind, organization), "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(request, context=client, timeout=5) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as failure:
        return failure.code, json.load(failure)


def applications():
    """The applications and the providers with settings, as the Gateway lists them."""
    now = int(time.time())
    claims = {"iss": "fixture-route-reader", "sub": "fixture-route-reader", "aud": "fp.registry",
              "scope": "registry:list-applications", "org": ORG, "request": "applications", "fence": "v1",
              "iat": now, "exp": now + 4}
    content = ".".join(s.encoded(json.dumps(part).encode()) for part in ({"alg": "EdDSA", "kid": "default"}, claims))
    request = urllib.request.Request(f"{ORIGIN}/internal/v1/registry/applications",
        json.dumps({"organization": ORG}).encode(), {"Content-Type": "application/json",
        "Authorization": "Bearer " + content + "." + s.encoded(GATEWAY.sign(content.encode()))})
    with urllib.request.urlopen(request, context=client, timeout=5) as response:
        return json.load(response)


def route_status(plugin, route=""):
    """Use the Gateway's signed route lookup and its two-second CHECK_TIMEOUT."""
    path = f"/api/v1/plugins/{plugin}{route}"
    now = int(time.time())
    claims = {"iss": "fixture-route-reader", "sub": "fixture-route-reader", "aud": "fp.registry",
              "scope": "registry:resolve-route", "org": ORG, "request": "GET",
              "fence": hashlib.sha256(path.encode()).hexdigest(), "iat": now, "exp": now + 4}
    content = ".".join(s.encoded(json.dumps(part).encode()) for part in ({"alg": "EdDSA", "kid": "default"}, claims))
    token = content + "." + s.encoded(GATEWAY.sign(content.encode()))
    body = json.dumps({"organization": ORG, "method": "GET", "path": path}).encode()
    request = urllib.request.Request(f"{ORIGIN}/internal/v1/registry/routes/resolve", body, {
        "Authorization": "Bearer " + token, "Content-Type": "application/json"})
    started = time.monotonic()
    try:
        with urllib.request.urlopen(request, context=client, timeout=2) as response:
            json.load(response)
            status = response.status
    except urllib.error.HTTPError as failure:
        status = failure.code
    elapsed = time.monotonic() - started
    assert elapsed < 2, (plugin, status, elapsed)
    print(f"MEASURE signed route lookup for {plugin} returned {status} in {elapsed*1000:.1f} ms")
    return status


def controller(path, organization, request, fence, *, key=None, scope=None):
    """A deployment controller handoff call, signed as the controller signs it."""
    now = int(time.time())
    claims = {"iss": "fixture-install-controller", "sub": "fixture-install-controller", "aud": "fp.registry",
              "scope": scope or f"registry:{path}:compose", "org": organization, "request": request, "fence": fence,
              "iat": now, "exp": now + 4}
    content = ".".join(s.encoded(json.dumps(part).encode()) for part in ({"alg": "EdDSA", "kid": "default"}, claims))
    token = content + "." + s.encoded((key or CONTROLLER).sign(content.encode()))
    route = {"take-inputs": "inputs", "deliver-inputs": "inputs-delivered", "inspect-execution": "inspect"}[path]
    body = json.dumps({"organization": organization, "request": request, "fence": fence}).encode()
    http = urllib.request.Request(f"{ORIGIN}/internal/v1/registry/execution/{route}/compose", body, {
        "Authorization": "Bearer " + token, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(http, context=client, timeout=5) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as failure:
        return failure.code, json.load(failure)


def until(check, what, timeout=60):
    deadline = time.time() + timeout
    while time.time() < deadline:
        value = check()
        if value:
            return value
        assert registry.poll() is None and fetcher.process.poll() is None
        time.sleep(.3)
    raise AssertionError(f"timed out waiting for {what}\n{(s.WORK / 'fetcher.log').read_text()[-4000:]}")


def listed():
    status, view = call()
    assert status == 200, view
    return view


def offer(plugin):
    return next((item for item in listed()["plugins"] if item["pluginId"] == plugin and item["source"] == SOURCE), None)


def ours(view):
    """This phase's source and its plugins; the earlier phases left other sources enabled."""
    return ([item for item in view["sources"] if item["name"] == SOURCE],
            [item for item in view["plugins"] if item["source"] == SOURCE])


def refresh():
    status, reply = call({"operation": "refresh", "revision": 0, "requestId": str(uuid.uuid4())})
    assert status == 200, reply
    return SOURCE in reply["queued"]


def change(operation, item, **fields):
    return {"operation": operation, "source": SOURCE, "pluginId": item.manifest["id"], "version": item.version,
            "architecture": "amd64", "revision": listed()["revision"], "requestId": str(uuid.uuid4()), **fields}


def review(item):
    def ready():
        status, summary = call(change("review", item))
        # The answer to the first request leaves before its queue row is on disk. While that commit takes longer than
        # the Registry's 1.5-second lock limit, a repeated review answers 503: ask again.
        if (status, summary) == (503, {"code": "CATALOG_UNAVAILABLE"}):
            return None
        assert status in (200, 409), summary
        return (status, summary) if status == 409 or summary["state"] == "ready" else None
    return until(ready, f"review of {item.manifest['id']} {item.version}")


def confirm(operation, item, summary, **fields):
    defaults = {"manifestDigest": summary["manifestDigest"], "frontend": True,
                "grants": [permission["id"] for permission in summary["permissions"] if not permission["optional"]]}
    return change(operation, item, **dict(defaults, **fields))


def sealed_token():
    # Shape only: the Registry stores and returns the ciphertext without opening it; only the controller holds the
    # key (live_provisioning.sh exercises the opening with the HPKE vectors).
    return {"reference": "api-token", "encapsulated": base64.b64encode(s.os.urandom(32)).decode(),
            "ciphertext": base64.b64encode(s.os.urandom(48)).decode()}


def unchanged():
    """What a refused confirmation must not have touched."""
    return (sql("SELECT count(*) FROM registry_source_install WHERE organization=%s", (ORG,)),
            sql("SELECT count(*) FROM registry_fetch_job"), sql("SELECT count(*) FROM registry_candidate"),
            sql("SELECT count(*) FROM registry_intent WHERE organization=%s", (ORG,)))


def request_state(request):
    return next((item for item in listed()["requests"] if item["requestId"] == request), None)


def activate(request, refused=False):
    # TEST ADAPTER (not the deployment controller): records the running observation the controller reports after
    # provisioning and reconciling, then activates with an activation-scoped controller key, as module_fixture.py
    # does for the Shell browser suite. Enrollment and provisioning are increments 3 and 4.
    fence = sql("SELECT nonce::text FROM registry_execution_fence WHERE organization=%s AND request_id=%s",
                (ORG, request))[0][0]
    sql("INSERT INTO registry_execution_observation (organization,request_id,target,state) "
        "VALUES (%s,%s,'compose','running') ON CONFLICT DO NOTHING", (ORG, request))
    public = sql("SELECT public_key FROM registry_controller_key WHERE issuer='fixture-install-activator' "
                 "AND organization=%s", (ORG,))[0][0]
    assert sql("SELECT registry_activate_runtime(%s,%s,%s,'compose','fixture-install-activator','default',%s,%s)",
               (ORG, request, fence, public, int(time.time()) + 5)) == [(not refused,)]


def executable(request):
    """Whether the deployment controller may still inspect, and so reconcile, REQUEST's fence (handoff 1.x)."""
    fence = sql("SELECT nonce::text FROM registry_execution_fence WHERE organization=%s AND request_id=%s",
                (ORG, request))[0][0]
    status, reply = controller("inspect-execution", ORG, request, fence)
    assert (status, reply.get("code")) in ((200, None), (403, "HANDOFF_DENIED")), (status, reply)
    return status == 200


def current(request):
    """REQUEST's intent is at the organization's generation, in the row and in its snapshot."""
    return sql("SELECT i.organization_generation=o.generation AND (i.snapshot->>'generation')::bigint=o.generation "
               "FROM registry_intent i JOIN registry_organization o USING (organization) "
               "WHERE i.organization=%s AND i.request_id=%s", (ORG, request)) == [(True,)]


s.catalog("migrate")
s.catalog("controller-key", "admit-gateway", "fixture-route-reader", ORG, "default", pem(GATEWAY, WORK / "gateway.pub"))
s.catalog("controller-key", "admit-admin", "fixture-install-admin", ORG, "default", pem(ADMIN, WORK / "admin.pub"))
s.catalog("controller-key", "admit-activator", "fixture-install-activator", ORG, "default",
          pem(ACTIVATOR, WORK / "activator.pub"))
s.catalog("controller-key", "admit", "fixture-install-controller", ORG, "default", pem(CONTROLLER, WORK / "controller.pub"))
generation, trust = sql("SELECT generation,trust FROM registry_authority")[0]
(WORK / "trust.json").write_text(json.dumps(dict(trust, **{KEY_ID: s.trust_entry(s.PUBLISHER)})))
s.catalog("trust", generation, WORK / "trust.json")

notes = package("org.example.notes", "1.0.0")
heavy = package("org.example.ledger", "1.0.0", database=True, secrets=["api-token"], provider=True)
forged = package("org.example.forged", "1.0.0", key=Ed25519PrivateKey.generate())
withdrawn = package("org.example.withdrawn", "1.0.0")
write_index([notes, heavy, forged, withdrawn], serial=1, revoked={("org.example.withdrawn", "1.0.0")})
s.catalog("source", "add", SOURCE, f"file://{s.SOURCES}/{SOURCE}/", s.FINGERPRINT)

REPORTER = Ed25519PrivateKey.generate()
(WORK / "reporter.pem").write_bytes(REPORTER.private_bytes(Encoding.PEM, PrivateFormat.PKCS8, NoEncryption()))


class Authorization(http.server.BaseHTTPRequestHandler):
    """Takes a report with the proof that Authorization requires for exactly this body, unless it is stopped."""
    events = []
    stopped = refusing = None

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        header, claims, signature = self.headers["Authorization"].removeprefix("Bearer ").split(".")
        REPORTER.public_key().verify(base64.urlsafe_b64decode(signature + "=="), f"{header}.{claims}".encode())
        claims, event = json.loads(base64.urlsafe_b64decode(claims + "==")), json.loads(body)
        now = int(time.time())
        valid = (self.path == "/internal/v1/authorization/permission-events" and claims["aud"] == "fp.authorization"
                 and claims["iss"] == claims["sub"] == "fixture-registry-permissions"
                 and claims["scope"] == "authorization:permission-lifecycle"
                 and claims["organization_id"] == event["organizationId"]
                 and claims["command_digest"] == s.encoded(hashlib.sha256(body).digest())
                 and claims["iat"] <= now < claims["exp"] <= claims["iat"] + 5)
        status = 503 if Authorization.stopped else 409 if event["pluginId"] == Authorization.refusing else 200
        if valid and status == 200:
            Authorization.events.append(event)
        self.send_response(status if valid else 401)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def log_message(self, *_):
        pass


authorization = http.server.ThreadingHTTPServer(("127.0.0.1", 8451), Authorization)
receiver_tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
receiver_tls.load_cert_chain("/run/fp/tls.crt", "/run/fp/tls.key")
authorization.socket = receiver_tls.wrap_socket(authorization.socket, server_side=True)
threading.Thread(target=authorization.serve_forever, daemon=True).start()


def serve():
    return subprocess.Popen([s.REGISTRY, "serve-handoff"], env=dict(s.ENVIRONMENT["runtime"],
        FP_REGISTRY_LISTEN="127.0.0.1:8448", FP_REGISTRY_NATIVE_INSTALL_TARGET="compose", FP_REGISTRY_PACKAGE_ARCH="amd64",
        FP_AUTHORIZATION_ORIGIN="https://localhost:8451", FP_AUTHORIZATION_CA_FILE="/fixture/ca.crt",
        FP_AUTHORIZATION_ISSUER="fixture-registry-permissions", FP_AUTHORIZATION_KEY_FILE=str(WORK / "reporter.pem")),
        stdout=open(WORK / "registry.log", "a"), stderr=subprocess.STDOUT)


def ready():
    for _ in range(100):
        try:
            if call()[0] == 200:
                return
        except urllib.error.URLError:
            assert registry.poll() is None
            time.sleep(.1)
    raise AssertionError("Registry did not become ready")


registry = serve()
fetcher = s.Fetcher()
fetcher.start()
client = s.ssl.create_default_context(cafile="/fixture/ca.crt")

ready()

try:
    # Only the admitted administrative key, for this exact command and request kind.
    assert call(kind="source-admin")[0] == 403
    assert call(organization="org-admin") == (403, {"code": "ACCESS_DENIED"}), "admitted only in its organization"
    # Every connection of the serving pool plans the reads a Shell waits for before a request needs one. A connection
    # gets this name only after all of them ran on it.
    def planned():
        with connect(s.urls["runtime"]) as db:
            return db.execute("""SELECT count(*) FROM pg_stat_activity WHERE usename=current_user AND state='idle'
                AND application_name='serving reads planned'""").fetchone()[0] == 4
    until(planned, "the plans of all four serving connections", timeout=60)
    print("PASS the serving reads are planned on all four database connections before a request needs them")
    # The Available view lists only what the fetcher verified: nothing before the first refresh.
    view = listed()
    mine, plugins = ours(view)
    assert len(mine) == 1 and plugins == [], view
    assert refresh()
    assert not refresh(), "a queued refresh is not queued again"
    # The other phases' sources are refreshed too; their HTTPS hosts are unreachable from here and are refused.
    until(lambda: offer("org.example.notes"), "the refreshed index", timeout=240)
    assert not refresh(), \
        "a source refreshed in the last hour is not refreshed again"
    offered = {item["pluginId"]: item for item in ours(listed())[1]}
    assert set(offered) == {"org.example.notes", "org.example.ledger", "org.example.forged"}, offered
    assert offered["org.example.notes"] == {
        "source": SOURCE, "pluginId": "org.example.notes", "name": "Notes", "publisher": "org.example",
        "trusted": True, "version": "1.0.0", "architectures": ["amd64"], "installedVersion": None,
        "installedRevoked": False, "disabled": False, "operation": "install"}, offered["org.example.notes"]
    assert sql("SELECT count(*) FROM registry_journal WHERE operator=%s AND action='source-refresh' AND subject LIKE %s",
               (ACTOR, SOURCE + " %")) == [(1,)]
    print("PASS the Available view lists the latest installable versions of the verified index, refreshed at most hourly")

    # Review downloads and verifies only the signed manifest.
    files = sorted(path.name for path in s.STORE.iterdir())
    status, summary = review(notes)
    assert status == 200, summary
    assert summary["state"] == "ready" and summary["candidate"] == notes.candidate, summary
    assert summary["manifestDigest"] == notes.entry["manifest"]["digest"] and summary["frontend"] is True
    assert summary["permissions"] == [{"id": "org.example.notes.read", "optional": False,
                                       "description": "Read calendars", "name": None, "replaces": []}], summary["permissions"]
    assert summary["providers"] == []
    assert summary["provisioning"] == {"required": False, "available": True}
    assert summary["routes"] and summary["egress"] == [] and summary["secrets"] == []
    assert sorted(path.name for path in s.STORE.iterdir()) == files, "review stages nothing"
    assert notes.candidate not in s.candidates()
    print("PASS review verified only the signed manifest and shows permissions, frontend consent, egress and secrets")

    # Refusals: stable codes, nothing recorded, nothing staged.
    before = unchanged()
    status, refusal = review(forged)
    assert (status, refusal) == (409, {"code": "SIGNATURE_INVALID"}), refusal
    assert call(change("review", withdrawn)) == (409, {"code": "VERSION_REVOKED"})
    assert call(dict(change("review", notes), version="9.9.9")) == (409, {"code": "VERSION_UNKNOWN"})
    status, refusal = call(dict(change("review", notes), architecture="arm64"))
    assert status == 409 and refusal["code"] not in ("", None), refusal
    assert call(dict(change("review", notes), source="nowhere")) == (409, {"code": "SOURCE_DISABLED"})
    assert call(confirm("install", notes, summary, grants=[])) == (409, {"code": "GRANT_REQUIRED"})
    assert call(confirm("install", notes, summary, frontend=False)) == (409, {"code": "FRONTEND_UNAPPROVED"})
    assert call(confirm("install", notes, summary, manifestDigest="sha256:" + "0" * 64)) == \
        (409, {"code": "STALE_GENERATION"})
    assert call(dict(confirm("install", notes, summary), revision=99)) == (409, {"code": "STALE_GENERATION"})
    assert call(confirm("install", notes, summary, secrets={"x": "administrator"})) == \
        (409, {"code": "INVALID_INPUTS"}), "only declared secret references are accepted"
    assert call(confirm("upgrade", notes, summary)) == (409, {"code": "OPERATION_CONFLICT"})
    status, ledger = review(heavy)
    assert status == 200 and ledger["provisioning"] == {"required": True, "available": True}, ledger
    declaration, = heavy.manifest["providerDeclarations"]
    assert ledger["providers"] == [dict(declaration, version="1.0.0")], ledger
    print("PASS provider review matches the signed limitations, configuration and migration declaration")
    assert call(confirm("install", heavy, ledger)) == (409, {"code": "INPUT_REQUIRED"}), "every reference names a source"
    assert call(confirm("install", heavy, ledger, secrets={"api-token": "administrator"})) == \
        (409, {"code": "INPUT_REQUIRED"}), "an administrator secret arrives sealed"
    assert call(confirm("install", heavy, ledger, secrets={"api-token": "generated"})) == \
        (409, {"code": "INVALID_INPUTS"}), "only declared generated secrets are generated"
    assert call(confirm("install", heavy, ledger, secrets={"api-token": "operator"}, sealed=[sealed_token()])) == \
        (409, {"code": "INPUT_REQUIRED"}), "a sealed value is accepted only for an administrator secret"
    assert unchanged() == before
    print("PASS refusals return stable codes and record, fetch and stage nothing")

    # One confirmation: the request is recorded, then fetched, staged, approved and given an intent automatically.
    confirmed = confirm("install", notes, summary)
    request = confirmed["requestId"]
    assert call(confirmed) == (200, {"requestId": request, "accepted": True})
    assert call(confirmed) == (200, {"requestId": request, "accepted": True}), "replay returns its first result"
    assert call(dict(confirmed, revision=confirmed["revision"] + 5)) == (409, {"code": "IDEMPOTENCY_CONFLICT"})
    assert offer("org.example.notes")["operation"] is None, "a plugin with a pending request offers nothing"
    seen = set()

    def approved():
        state = request_state(request)
        seen.add(state["state"])
        return state if state["state"] in ("pending", "refused") else None
    state = until(approved, "the confirmed installation")
    assert state["state"] == "pending" and state["operation"] == "install" and state["version"] == "1.0.0", state
    assert seen <= {"queued", "fetching", "installing", "pending"}, seen
    assert notes.needed() <= set(s.store_files()) and notes.candidate in s.candidates()
    receipt = sql("SELECT actor::text,command FROM registry_install_receipt WHERE organization=%s AND request_id=%s",
                  (ORG, request))
    assert receipt and receipt[0][0] == ACTOR and receipt[0][1]["target"] == "compose", receipt
    assert receipt[0][1]["grants"] == ["org.example.notes.read"] and receipt[0][1]["frontend"] is True
    assert sql("SELECT plugin,candidate FROM registry_intent WHERE organization=%s AND request_id=%s", (ORG, request)) \
        == [("org.example.notes", notes.candidate)]
    assert sql("SELECT count(*) FROM registry_admission WHERE organization=%s AND candidate=%s", (ORG, notes.candidate)) \
        == [(1,)]
    print("PASS one confirmation recorded the request and continued through fetch, staging, approval and intent")

    # A reload resumes by request ID: the state is the Registry's, not the page's.
    assert request_state(request) == state
    activate(request)
    assert until(lambda: request_state(request)["state"] == "active", "activation")
    item = offer("org.example.notes")
    assert (item["installedVersion"], item["installedRevoked"], item["operation"]) == ("1.0.0", False, None), item
    print("PASS progress is read by request ID and reaches active after the (test adapter) activation")

    # Upgrade: a new index revokes the installed version and offers 1.1.0.
    notes2 = package("org.example.notes", "1.1.0", named={"name": "Read notes", "replaces": ["org.example.notes.use"]})
    write_index([notes, notes2, heavy, forged, withdrawn], serial=2,
                revoked={("org.example.withdrawn", "1.0.0"), ("org.example.notes", "1.0.0")})
    # Harness marker: the hourly refresh limit is moved back instead of waiting an hour.
    sql("UPDATE registry_source_refresh SET requested_at=requested_at - interval '2 hours'")
    assert refresh()
    until(lambda: offer("org.example.notes")["version"] == "1.1.0", "the second index", timeout=240)
    item = offer("org.example.notes")
    assert (item["installedVersion"], item["installedRevoked"], item["operation"]) == ("1.0.0", True, "upgrade"), item
    print("PASS a revoked installed version is flagged and the newer version is offered as an upgrade")
    status, summary2 = review(notes2)
    assert status == 200 and summary2["candidate"] == notes2.candidate, summary2
    assert call(confirm("install", notes2, summary2)) == (409, {"code": "OPERATION_CONFLICT"})
    upgrade = confirm("upgrade", notes2, summary2)
    assert call(upgrade) == (200, {"requestId": upgrade["requestId"], "accepted": True})
    state = until(lambda: (request_state(upgrade["requestId"]) or {}).get("state") in ("pending", "refused")
                  and request_state(upgrade["requestId"]), "the upgrade")
    assert state["state"] == "pending" and state["operation"] == "upgrade", state
    assert sql("SELECT command->>'operation' FROM registry_install_receipt WHERE request_id=%s", (upgrade["requestId"],)) \
        == [("upgrade",)]
    assert sql("SELECT count(*) FROM registry_release_transition WHERE organization=%s AND plugin='org.example.notes'",
               (ORG,)) == [(1,)]
    print("PASS an upgrade is recorded with operation upgrade and continues to an intent for the new version")

    # A plugin with a database and an administrator secret installs through provisioning (PRD 0031 IN-1, IN-2): the
    # approval carries the confirmed inputs, and the sealed value waits for the controller holding this fence.
    status, ledger = review(heavy)
    assert status == 200, ledger
    assert ledger["secrets"] == [{"reference": "api-token", "generated": False}], ledger["secrets"]
    token = sealed_token()
    provisioned = confirm("install", heavy, ledger, secrets={"api-token": "administrator"}, sealed=[token])
    assert call(provisioned) == (200, {"requestId": provisioned["requestId"], "accepted": True})
    state = until(lambda: (request_state(provisioned["requestId"]) or {}).get("state") in ("pending", "refused")
                  and request_state(provisioned["requestId"]), "the provisioned installation")
    assert state["state"] == "pending", state
    assert sql("SELECT inputs FROM registry_approval WHERE organization=%s AND plugin='org.example.ledger'", (ORG,)) \
        == [({"egress": {}, "secrets": {"api-token": "administrator"}},)]
    intent = sql("SELECT snapshot FROM registry_intent WHERE organization=%s AND request_id=%s",
                 (ORG, provisioned["requestId"]))[0][0]
    assert intent["inputs"] == {"egress": {}, "secrets": {"api-token": "administrator"}}, intent
    assert intent["provisioning"] and all(service["database"] for service in intent["provisioning"].values()), intent
    assert sql("SELECT inputs FROM registry_approval WHERE organization=%s AND plugin='org.example.notes'", (ORG,)) \
        == [(None,)], "a plugin without provisioning declarations keeps an approval without inputs"
    assert sql("SELECT count(*) FROM registry_pending_input WHERE organization=%s AND request_id=%s",
               (ORG, provisioned["requestId"])) == [(1,)]
    fence = sql("SELECT nonce::text FROM registry_execution_fence WHERE organization=%s AND request_id=%s",
                (ORG, provisioned["requestId"]))[0][0]
    request_id = provisioned["requestId"]
    for refused, why in ((controller("take-inputs", ORG, request_id, fence, key=Ed25519PrivateKey.generate()),
                          "an unadmitted key takes nothing"),
                         (controller("take-inputs", ORG, request_id, str(uuid.uuid4())), "a stale fence takes nothing"),
                         (controller("take-inputs", ORG, request_id, fence, scope="registry:take-inputs:kubernetes"),
                          "a key signing for another target takes nothing")):
        assert refused == (403, {"code": "HANDOFF_DENIED"}), (why, refused)
    assert controller("take-inputs", ORG, request_id, fence) == (200, {"target": "compose", "inputs": [
        {"pluginId": "org.example.ledger", **token}]})
    assert controller("deliver-inputs", ORG, request_id, fence) == (200, {"target": "compose", "delivered": 1})
    assert sql("SELECT count(*) FROM registry_pending_input WHERE organization=%s AND request_id=%s",
               (ORG, request_id)) == [(0,)]
    assert sql("SELECT count(*) FROM registry_journal WHERE operator='fixture-install-controller' "
               "AND action='deliver-inputs' AND subject=%s", (f"{ORG}/{request_id}/1",)) == [(1,)]
    assert controller("take-inputs", ORG, request_id, fence) == (200, {"target": "compose", "inputs": []})
    print("PASS a plugin needing a database and an administrator secret is approved with its inputs; only the "
          "admitted controller holding the fence takes the sealed value, and delivery deletes it")

    # Review the very same staged and signed packages as admitted candidates in a second fixture
    # organization, before any approval. Their available-source and admitted summaries must agree.
    review_org = "org-review"
    s.catalog("controller-key", "admit-admin", "fixture-install-admin", review_org, "default", WORK / "admin.pub")
    for candidate in (notes.candidate, heavy.candidate):
        sql("INSERT INTO registry_admission(organization,candidate,architecture,actor) VALUES (%s,%s,'amd64',%s)",
            (review_org, candidate, ACTOR))
    status, admitted = post("catalog/install", {}, "catalog-install", review_org)
    assert status == 200 and admitted["installations"] == [], admitted
    assert {pkg["candidate"]: pkg["providers"] for pkg in admitted["packages"]} == {
        notes.candidate: summary["providers"], heavy.candidate: ledger["providers"]}
    status, unrelated = post("catalog/install", {"operation":"upgrade"}, "catalog-install", review_org)
    assert status == 200 and unrelated["packages"] == [], unrelated
    print("PASS signed provider declarations match across release reviews and stay scoped to eligible packages")

    # Owner decision 2026-12-12: advancing the organization generation carries the intents of every plugin whose
    # approval did not change. The upgrade of Notes stays executable after Ledger's install advanced the generation;
    # Notes 1.0.0, whose own approval the upgrade replaced, stays fenced.
    assert executable(upgrade["requestId"]) and current(upgrade["requestId"]), "another plugin's install fences nothing"
    assert executable(request_id) and current(request_id)
    assert not executable(request), "a replaced approval leaves the earlier intent stale"
    # Concurrent installs of two plugins: each confirmation is continued against the generation the other advanced,
    # and every untouched intent ends at the final generation.
    alpha = package("org.example.alpha", "1.0.0")
    dependency = {"id": alpha.manifest["id"], "range": ">=1.0.0 <2.0.0"}
    beta = package("org.example.beta", "1.0.0", dependencies=[dict(dependency, optional=True)])
    reader = package("org.example.reader", "1.0.0", dependencies=[dict(dependency, optional=False)],
                     settings=[("server", "organization", "personal")])
    report = package("org.example.report", "1.0.0", dependencies=[
        {"id": reader.manifest["id"], "range": ">=1.0.0 <2.0.0", "optional": False}])
    # Ten mandatory consumers including the two-hop Report. Optional Beta must retain its route.
    readers = [package(f"org.example.reader{i}", "1.0.0", dependencies=[dict(dependency, optional=False)])
               for i in range(8)]
    # Like Documents: a database alone, no secret and no egress profile.
    pages = package("org.example.pages", "1.0.0", database=True)
    current_packages = [notes, notes2, heavy, forged, withdrawn, alpha, beta, reader, report, pages, *readers]
    write_index(current_packages, serial=3,
                revoked={("org.example.withdrawn", "1.0.0"), ("org.example.notes", "1.0.0")})
    sql("UPDATE registry_source_refresh SET requested_at=requested_at - interval '2 hours'")
    assert refresh()
    until(lambda: offer("org.example.alpha") and offer("org.example.beta"), "the third index", timeout=240)
    pair = [confirm("install", item, review(item)[1]) for item in (alpha, beta)]
    replies = [None, None]

    def send(index):
        replies[index] = call(pair[index])
    threads = [threading.Thread(target=send, args=(index,)) for index in (0, 1)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    for index, confirmed in enumerate(pair):
        if replies[index][0] == 409 and replies[index][1] == {"code": "STALE_GENERATION"}:
            # The other confirmation advanced the Available view's revision first; the Shell reloads and confirms.
            pair[index] = confirmed = dict(confirmed, revision=listed()["revision"], requestId=str(uuid.uuid4()))
            replies[index] = call(confirmed)
        assert replies[index] == (200, {"requestId": confirmed["requestId"], "accepted": True}), replies[index]
    for confirmed in pair:
        state = until(lambda: (request_state(confirmed["requestId"]) or {}).get("state") in ("pending", "refused")
                      and request_state(confirmed["requestId"]), "the concurrent installation")
        assert state["state"] == "pending", state
    for each in [confirmed["requestId"] for confirmed in pair] + [upgrade["requestId"], request_id]:
        assert executable(each) and current(each), each
    print("PASS installing other plugins, concurrently too, carries every unchanged plugin's intent to the new "
          "generation; the intent of a replaced approval stays fenced")
    # Withdrawing Ledger's approval fences Ledger's intent and nothing else.
    generation = sql("SELECT generation FROM registry_organization WHERE organization=%s", (ORG,))[0][0]
    s.catalog("revoke-approval", ORG, "org.example.ledger", generation)
    assert not executable(request_id), "a withdrawn approval fences its intent"
    for each in [confirmed["requestId"] for confirmed in pair] + [upgrade["requestId"]]:
        assert executable(each) and current(each), each
    print("PASS withdrawing one plugin's approval fences its intent and carries the others")
    # Issue #115: a disabled plugin keeps its data and can only be re-enabled, so the Available view lists it as
    # disabled and offers no second installation, which the Registry would refuse.
    generation = sql("SELECT generation FROM registry_organization WHERE organization=%s", (ORG,))[0][0]

    # The Shell sends the listed generation back with the re-enablement, so a list read during a disablement must be
    # wholly before or wholly after it. The lock holds the read between its generation and its packages.
    def reenablements():
        status, view = post("catalog/install", {"operation": "enable"}, "catalog-install", ORG)
        assert status == 200, view
        return view["generation"], "org.example.notes" in {item["pluginId"] for item in view["packages"]}

    assert reenablements() == (generation, False)
    with ThreadPoolExecutor(1) as pool, connect(s.urls["migration"]) as db:
        db.execute("LOCK TABLE registry_execution_observation IN ACCESS EXCLUSIVE MODE")
        during = pool.submit(reenablements)
        until(lambda: during.done() or sql("SELECT 1 FROM pg_locks WHERE NOT granted "
                                           "AND relation='registry_execution_observation'::regclass"), "the held read", 4)
        assert not during.done(), "the read did not wait"
        disabled = s.catalog("revoke-approval", ORG, "org.example.notes", generation)["generation"]
        db.rollback()
        assert during.result() == (generation, False), (during.result(), generation, disabled)
    assert reenablements() == (disabled, True)
    print("PASS a list read during a disablement does not pair the disabled plugin with the earlier generation")
    item = offer("org.example.notes")
    assert (item["disabled"], item["installedVersion"], item["operation"]) == (True, None, None), item
    assert offer("org.example.alpha")["disabled"] is False
    status, summary2 = review(notes2)
    assert status == 200, summary2
    assert call(confirm("install", notes2, summary2)) == (409, {"code": "OPERATION_CONFLICT"}), \
        "a disabled plugin is not installed a second time"
    print("PASS a disabled plugin is listed as disabled and offers no installation")

    # Issue #124: an uninstalled plugin is installed again from the Available view, after a retained uninstall (the
    # reinstall reattaches the data its provisioned database kept) and after a completed purge (a fresh installation).
    # The earlier intents stay as history. A confirmed purge still holds the plugin until its receipt is verified.
    def cleaned(plugin):
        # TEST ADAPTER (not the deployment controller): records that the controller removed the workload of every
        # fence of the plugin on Compose, as it reports after a disablement.
        sql("INSERT INTO registry_execution_observation (organization,request_id,target,state) "
            "SELECT f.organization,f.request_id,'compose','cleaned' FROM registry_execution_fence f "
            "JOIN registry_intent i USING (organization,request_id) WHERE i.organization=%s AND i.plugin=%s "
            "ON CONFLICT (organization,request_id,target) DO UPDATE SET state='cleaned'", (ORG, plugin))

    def reported(plugin):
        """What Authorization learned about the plugin, once nothing is waiting, without releases that withdraw nothing."""
        until(lambda: not sql("SELECT 1 FROM registry_permission_event WHERE plugin=%s AND delivered_at IS NULL", (plugin,)),
              f"the delivery of the permission events of {plugin}", timeout=20)
        return [(event["kind"], event["installation"], event["withdrawn"], event["defined"])
                for event in Authorization.events if event["pluginId"] == plugin
                and (event["kind"] != "released" or event["withdrawn"])]

    def uninstall(plugin, request, *options):
        cleaned(plugin)
        generation = sql("SELECT generation FROM registry_organization WHERE organization=%s", (ORG,))[0][0]
        assert s.catalog("uninstall-retain", ORG, plugin, request, "compose", generation, *options) == \
            {"state": "uninstalled", "data": "retained"}
        if not Authorization.stopped:
            reported(plugin)

    def reinstall(refused=False):
        item = offer("org.example.notes")
        assert (item["disabled"], item["installedVersion"], item["operation"]) == (False, None, "install"), item
        status, reviewed = review(notes2)
        assert status == 200, reviewed
        confirmed = confirm("install", notes2, reviewed)
        reply = call(confirmed)
        if refused:
            return reply
        assert reply == (200, {"requestId": confirmed["requestId"], "accepted": True}), reply
        state = until(lambda: (request_state(confirmed["requestId"]) or {}).get("state") in ("pending", "refused")
                      and request_state(confirmed["requestId"]), "the reinstallation")
        assert state["state"] == "pending" and state["operation"] == "install", state
        activate(confirmed["requestId"])
        until(lambda: request_state(confirmed["requestId"])["state"] == "active", "the reinstallation's activation")
        item = offer("org.example.notes")
        assert (item["installedVersion"], item["operation"]) == ("1.1.0", None), item
        return confirmed["requestId"]

    def history():
        return sql("SELECT count(*) FROM registry_intent WHERE organization=%s AND plugin='org.example.notes'",
                   (ORG,))[0][0]
    # PRD 0102: with Authorization stopped, the uninstallation completes and nothing can be installed until it knows.
    Authorization.stopped = True
    uninstall("org.example.notes", "notes-retained")
    item = offer("org.example.notes")
    assert (item["installedVersion"], item["operation"]) == (None, None), item
    status, reviewed = review(notes2)
    assert call(confirm("install", notes2, reviewed)) == (409, {"code": "OPERATION_CONFLICT"})
    (WORK / "early.json").write_text(json.dumps({"grants": ["org.example.notes.read"], "frontend": True}))
    s.catalog("approve", ORG, notes2.candidate, "amd64",
              sql("SELECT generation FROM registry_organization WHERE organization=%s", (ORG,))[0][0],
              WORK / "early.json", error="PERMISSIONS_PENDING")
    try:
        sql("INSERT INTO registry_intent SELECT organization,'early',plugin,candidate,architecture,organization_generation+1,"
            "trust_generation,snapshot FROM registry_intent WHERE organization=%s AND plugin='org.example.notes' LIMIT 1", (ORG,))
        raise AssertionError("an intent was written before Authorization knew of the uninstallation")
    except RaiseException:
        pass
    assert not [event for event in Authorization.events if event["pluginId"] == "org.example.notes"]
    # A plugin whose report is refused holds back only itself.
    Authorization.stopped, Authorization.refusing = None, "org.example.notes"
    sql("INSERT INTO registry_permission_event(organization,plugin,kind,installation,withdrawn,defined) "
        "VALUES(%s,'org.example.other','purged',1,'{org.example.other.read}','{}')", (ORG,))
    assert reported("org.example.other") == [("purged", 1, ["org.example.other.read"], [])]
    Authorization.refusing = None
    assert reported("org.example.notes") == [("uninstalled", 1, ["org.example.notes.read"], [])]
    print("PASS an uninstallation is reported to Authorization, also after it was stopped, and until then every way to "
          "install the plugin again is refused")

    # The Shell's own Install names no inputs. After an uninstall it is offered for a package that was never provisioned
    # and not for one that was, whether it ever ran (Ledger) or not (Pages). Those come back from the Available view.
    def install_named(item):
        status, view = post("catalog/install", {}, "catalog-install", ORG)
        assert status == 200, view
        offered = item.candidate in {entry["candidate"] for entry in view["packages"]}
        reply = post("catalog/install", {"change": {
            "requestId": str(uuid.uuid4()), "candidate": item.candidate, "architecture": "amd64",
            "generation": view["generation"], "frontend": True, "grants": []}}, "catalog-install", ORG)
        return offered, reply

    # No permission is granted, so this offered package is refused for that and stays uninstalled.
    assert install_named(notes2) == (True, (409, {"code": "GRANT_REQUIRED"})), "a package without provisioning"
    confirmed = confirm("install", pages, review(pages)[1])
    assert call(confirmed) == (200, {"requestId": confirmed["requestId"], "accepted": True})
    until(lambda: request_state(confirmed["requestId"])["state"] == "pending", "the installation of Pages")
    generation = sql("SELECT generation FROM registry_organization WHERE organization=%s", (ORG,))[0][0]
    s.catalog("revoke-approval", ORG, "org.example.pages", generation)
    for item, name in ((heavy, "ledger"), (pages, "pages")):
        plugin = item.manifest["id"]
        assert sql("SELECT bool_and(snapshot ? 'provisioning') FROM registry_intent WHERE organization=%s AND plugin=%s",
                   (ORG, plugin)) == [(True,)]
        uninstall(plugin, name + "-retained")
        assert install_named(item) == (False, (409, {"code": "CANDIDATE_UNKNOWN"})), plugin
        assert offer(plugin)["operation"] == "install", plugin
    print("PASS after an uninstall, a provisioned plugin is offered in the Available view alone, and a package that was "
          "never provisioned keeps the Shell's own Install")
    before = history()
    retained = reinstall()
    assert history() == before + 1, "the earlier intents stay as history"
    assert sql("SELECT candidate FROM registry_approval WHERE organization=%s AND plugin='org.example.notes'", (ORG,)) \
        == [(notes2.candidate,)]
    print("PASS after a retained uninstall, the Available view offers the plugin again and its reinstallation is "
          "approved, given an intent and activated; the earlier intents stay")

    # PRD 0102 PP-01: the permissions of the installed plugins, also of a disabled one, and of no uninstalled one.
    def permissions(plugin):
        status, answer = post("catalog/permissions", {}, "permission-catalog", ORG)
        assert status == 200, answer
        return next((item for item in answer["plugins"] if item["pluginId"] == plugin), None)
    described = {"pluginId": "org.example.notes", "name": notes2.manifest["name"], "version": "1.1.0", "state": "active",
                 "candidate": notes2.candidate,
                 "permissions": [{"id": "org.example.notes.read", "name": "Read notes", "description": "Read calendars",
                                  "replaces": ["org.example.notes.use"], "routes": [route["id"] for route in notes2.manifest["registrations"]["routes"]]}]}
    assert permissions("org.example.notes") == described, permissions("org.example.notes")
    assert post("catalog/permissions", {}, "catalog-admin", ORG)[0] == 403
    assert post("catalog/permissions", {}, "permission-catalog", "another-org")[0] == 403
    # The confirmed release says from its signed package which permission replaces which.
    reported("org.example.notes")
    status, release = post("catalog/permissions", {"release": "org.example.notes"}, "permission-catalog", ORG)
    assert (status, release) == (200, {"candidate": notes2.candidate, "reported": True, "defined": ["org.example.notes.read"], "replacements": [
        {"from": "org.example.notes.use", "action": "org.example.notes.read", "routeId": route}
        for route in described["permissions"][0]["routes"]]}), release
    # While Authorization has yet to learn an event, the release says so.
    Authorization.stopped = True
    late = sql("UPDATE registry_permission_event SET delivered_at=NULL WHERE plugin='org.example.notes' RETURNING id")
    assert late and post("catalog/permissions", {"release": "org.example.notes"}, "permission-catalog", ORG)[1]["reported"] is False
    sql("UPDATE registry_permission_event SET delivered_at=clock_timestamp() WHERE plugin='org.example.notes'")
    Authorization.stopped = None
    assert post("catalog/permissions", {"release": "org.example.absent"}, "permission-catalog", ORG)[0] == 404
    assert post("catalog/permissions", {"release": "org.example.notes"}, "catalog-admin", ORG)[0] == 403
    generation = sql("SELECT generation FROM registry_organization WHERE organization=%s", (ORG,))[0][0]
    s.catalog("revoke-approval", ORG, "org.example.notes", generation)
    assert permissions("org.example.notes") == {**described, "state": "disabled"}
    status, view = post("catalog/install", {"operation": "enable"}, "catalog-install", ORG)
    [listed_] = [item["permissions"] for item in view["packages"] if item["pluginId"] == "org.example.notes"]
    assert listed_ == [{"id": "org.example.notes.read", "optional": False, "description": "Read calendars", "name": "Read notes",
                        "replaces": ["org.example.notes.use"], "routes": described["permissions"][0]["routes"]}], listed_
    print("PASS the permissions of installed and disabled plugins are listed with their names and routes, for one organization")
    uninstall("org.example.notes", "notes-purged")
    assert permissions("org.example.notes") is None
    owner = Ed25519PrivateKey.generate()
    public = s.encoded(owner.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw))
    assert s.catalog("purge", "bind-owner", ORG, "registration", "org.example.notes", "notes-scope", public) == \
        {"state": "bound"}
    prepared = s.catalog("purge", "prepare", ORG, "notes-purge", "org.example.notes", "notes-purged", "notes-scope")
    (WORK / "purge.json").write_text(json.dumps(prepared))
    assert s.catalog("purge", "confirm", ORG, "notes-purge", WORK / "purge.json")["state"] == "confirmed"
    assert reported("org.example.notes")[1:] == [("uninstalled", 2, ["org.example.notes.read"], []),
                                                 ("purged", 2, ["org.example.notes.read"], [])]
    assert reinstall(refused=True) == (409, {"code": "OPERATION_CONFLICT"}), "a confirmed purge holds the plugin"
    signature = owner.sign(f"fp.retained-purge.v1/deleted/{prepared['planHash']}".encode())
    (WORK / "receipt.json").write_text(json.dumps({"planHash": prepared["planHash"], "signature": s.encoded(signature)}))
    assert s.catalog("purge", "complete", ORG, "notes-purge", WORK / "receipt.json")["state"] == "purged"
    fresh = reinstall()
    assert fresh != retained and executable(fresh) and current(fresh)
    print("PASS after a purge, the plugin is refused until the data owner's receipt is verified, then installed "
          "afresh from the Available view")

    # A required dependency outlives disablement. An optional consumer and a completed
    # uninstall must not pin it. Use the real signed source and both uninstall interfaces.
    def install_dependent(package):
        status, reviewed = review(package)
        assert status == 200, reviewed
        command = confirm("install", package, reviewed)
        request = command["requestId"]
        assert call(command) == (200, {"requestId": request, "accepted": True})
        state = until(lambda: (request_state(request) or {}).get("state") in ("pending", "refused")
                      and request_state(request), "the dependent installation")
        assert state["state"] == "pending", state
        activate(request)
        return package.manifest["id"]

    # A published or approved provider alone cannot satisfy a required dependency.
    # Refuse the installation without an approval or intent, then retry the same
    # signed consumer below once its provider has actually activated.
    status, reviewed = review(reader)
    assert status == 200, reviewed
    premature = confirm("install", reader, reviewed)
    request = premature["requestId"]
    before = sql("SELECT coalesce(max(generation), 0) FROM registry_organization WHERE organization=%s", (ORG,))
    assert call(premature) == (200, {"requestId": request, "accepted": True})
    state = until(lambda: (request_state(request) or {}).get("state") in ("pending", "refused")
                  and request_state(request), "the missing provider refusal")
    assert state["state"] == "refused" and state["code"] == "DEPENDENCY_MISSING", state
    assert sql("SELECT coalesce(max(generation), 0) FROM registry_organization WHERE organization=%s", (ORG,)) == before
    assert not sql("SELECT 1 FROM registry_approval WHERE organization=%s AND plugin=%s",
                   (ORG, reader.manifest["id"]))
    assert not sql("SELECT 1 FROM registry_intent WHERE organization=%s AND request_id=%s", (ORG, request))
    print("PASS a consumer needs its active provider and a refused attempt writes no approval or intent")

    activate(pair[0]["requestId"])
    activate(pair[1]["requestId"])
    target = alpha.manifest["id"]
    optional = beta.manifest["id"]
    dependent = install_dependent(reader)
    indirect = install_dependent(report)
    siblings = [install_dependent(pkg) for pkg in readers]
    chain = {target, dependent, indirect, *siblings}
    assert route_status(dependent) == route_status(indirect) == 200

    # The confirmation uses the same organization catalog and generation as the disable command.
    status, catalog = post("catalog/administration", {}, "catalog-admin", ORG)
    assert status == 200, catalog
    affected = {p["pluginId"]: p["requiredBy"] for p in catalog["plugins"]}
    assert affected[target] == sorted([dependent, indirect, *siblings]), affected
    assert affected[dependent] == [indirect]
    assert affected[indirect] == affected[optional] == []
    assert post("catalog/administration", {}, "catalog-admin", "another-org")[0] == 403
    print("PASS disablement shows required dependents in this organization and omits optional users")

    def visible(db):
        return {row[0] for row in db.execute("SELECT plugin FROM registry_browser_applications WHERE organization=%s",
                                             (ORG,))}

    def declaring_settings(db):
        return {row[0] for row in db.execute("SELECT plugin FROM registry_browser_settings WHERE organization=%s", (ORG,))}

    with connect(s.urls["migration"]) as db:
        assert chain | {optional} <= visible(db)
        assert declaring_settings(db) == {dependent}
        # Simulate a quarantined provider inside a rolled-back fixture transaction.
        db.execute("UPDATE registry_execution_observation SET state='quarantined' "
                   "WHERE organization=%s AND request_id=%s", (ORG, pair[0]["requestId"]))
        assert not chain.intersection(visible(db)) and optional in visible(db)
        db.rollback()
        assert chain | {optional} <= visible(db)
    # The provider's own signed upgrade range accepts 1.0.0. Reader requires Alpha <2.0.0:
    # the Registry must reject the upgrade before changing approvals or losing any live route.
    future = package(target, "2.0.0")
    write_index([*current_packages, future], serial=4,
                revoked={("org.example.withdrawn", "1.0.0"), ("org.example.notes", "1.0.0")})
    sql("UPDATE registry_source_refresh SET requested_at=requested_at - interval '2 hours'")
    assert refresh()
    until(lambda: offer(target)["version"] == future.version, "the provider upgrade", timeout=240)
    status, reviewed = review(future)
    assert status == 200, reviewed
    command = confirm("upgrade", future, reviewed)
    request = command["requestId"]
    generation = sql("SELECT generation FROM registry_organization WHERE organization=%s", (ORG,))[0][0]
    assert catalog["generation"] == generation
    assert call(command) == (200, {"requestId": request, "accepted": True})
    state = until(lambda: (request_state(request) or {}).get("state") in ("pending", "refused")
                  and request_state(request), "the upgrade outside the consumer's range")
    assert state["state"] == "refused" and state["code"] == "DEPENDENCY_MISSING", state
    assert offer(target)["installedVersion"] == alpha.version
    assert current(pair[0]["requestId"]) and executable(pair[0]["requestId"])
    with connect(s.urls["runtime"]) as db:
        assert chain | {optional} <= visible(db)
    print("PASS upgrading beyond a required consumer's range leaves the provider and dependents serving")
    generation = s.catalog("revoke-approval", ORG, target, generation)["generation"]
    with connect(s.urls["runtime"]) as db:
        assert not chain.intersection(visible(db)) and optional in visible(db)
        assert not declaring_settings(db)
        assert not db.execute("SELECT 1 FROM registry_serving_activation WHERE organization=%s AND plugin=%s",
                              (ORG, dependent)).fetchall()
    assert route_status(dependent) == route_status(indirect) == 404
    assert route_status(optional) == 200
    print("PASS signed route lookup with ten mandatory consumers stays within the Gateway deadline")
    assert sql("SELECT 1 FROM registry_approval WHERE organization=%s AND plugin=%s", (ORG, dependent))
    print("PASS provider loss withdraws direct and transitive dependents and their settings without removing approvals "
          "or optional users")
    removal = {"plugin": target, "requestId": str(uuid.uuid4()), "generation": generation}
    assert post("catalog/administration", {"uninstall": {"target": "compose", "change": removal}},
                "catalog-admin", ORG) == (409, {"code": "DEPENDENCY_IN_USE"})
    generation = s.catalog("revoke-approval", ORG, indirect, generation)["generation"]

    # The dialogs name what blocks an uninstallation: also disabled plugins, which no longer appear as required dependents.
    def named(*packages):
        return sorted(({"pluginId": p.manifest["id"], "name": p.manifest["name"]} for p in packages),
                      key=lambda item: item["pluginId"])

    def blockers():
        status, disabled = post("catalog/administration", {"uninstall": {"target": "compose"}}, "catalog-admin", ORG)
        assert status == 200, disabled
        return {p["pluginId"]: p["dependents"] for p in disabled["plugins"]}

    status, catalog = post("catalog/administration", {}, "catalog-admin", ORG)
    assert status == 200, catalog
    shown = {p["pluginId"]: (p["requiredBy"], p["disabledDependents"]) for p in catalog["plugins"]}
    assert shown[dependent] == ([], named(report)), shown
    assert shown[siblings[0]] == shown[optional] == ([], [])
    assert blockers()[target] == named(reader, *readers)
    assert post("catalog/administration", {"uninstall": {"target": "compose"}}, "catalog-admin", "another-org")[0] == 403
    print("PASS disablement names disabled dependents of an approved plugin in this organization")
    generation = s.catalog("revoke-approval", ORG, dependent, generation)["generation"]
    s.catalog("uninstall-retain", ORG, target, "remove-provider", "compose", generation, error="DEPENDENCY_IN_USE")
    assert not sql("SELECT 1 FROM registry_uninstall WHERE organization=%s AND plugin=%s", (ORG, target))
    for plugin in siblings:
        generation = s.catalog("revoke-approval", ORG, plugin, generation)["generation"]
    names = blockers()
    assert names[target] == named(reader, *readers), names
    assert names[dependent] == named(report)
    assert names[indirect] == []
    for plugin in siblings:
        uninstall(plugin, f"remove-{plugin}")
    uninstall(indirect, "remove-indirect")
    names = blockers()
    assert names[target] == named(reader) and names[dependent] == [], names
    uninstall(dependent, "remove-consumer")
    assert blockers()[target] == []
    uninstall(target, "remove-provider")
    print("PASS the uninstall catalog names exactly the direct dependents that are not uninstalled yet")
    assert current(pair[1]["requestId"])
    print("PASS required dependencies block uninstall until the disabled consumer is uninstalled; "
          "optional dependencies and retained history do not")

    # A refused refresh keeps the last verified index and shows its code.
    (s.SOURCES / SOURCE / "index.json").write_bytes(b"{}")
    sql("UPDATE registry_source_refresh SET requested_at=requested_at - interval '2 hours'")
    assert refresh()
    source = until(lambda: next((item for item in listed()["sources"] if item["name"] == SOURCE
                                         and item["refresh"]["state"] == "refused"), None),
                   "the refused refresh", timeout=240)
    assert source["serial"] == 4 and source["refresh"]["code"], source
    assert offer("org.example.notes")["version"] == "1.1.0", "the previous verified index still offers its plugins"
    print("PASS a refused refresh keeps the previous verified index and shows its code")

    # PRD 0095 R-18: an administrator revoked the publisher key in the Shell because it was stolen. Every application it
    # signed is withdrawn at once. The installer must still be able to replace them with packages signed with a new
    # key, and the revoked key must stay revoked.
    def operator_install(item, *options, error=None):
        request = str(uuid.uuid4())
        s.catalog("source-install", ORG, ACTOR, "fixture-install-admin", "default", request, SOURCE,
                  item.manifest["id"], item.version, "amd64", *options, error=error)
        if error:
            return None
        state = until(lambda: next((found for found in [s.catalog("source-install-status", ORG, request)]
                                    if found["state"] in ("pending", "refused")), None), "the operator's installation")
        assert state["state"] == "pending", state
        activate(request)
        return request

    def change_trust(change):
        generation, trust = sql("SELECT generation,trust FROM registry_authority")[0]
        path = WORK / "trust.json"
        path.write_text(json.dumps(change(trust)))
        s.catalog("trust", generation, path)

    def replacement(*plugins, error=None):
        return s.catalog("replacement-plan", ORG, "compose", "amd64", *plugins, error=error)

    new_key = Ed25519PrivateKey.generate()
    needs_vault = [{"id": "org.example.vault", "range": ">=1.0.0 <2.0.0", "optional": False}]
    vault = package("org.example.vault", "1.0.0")
    vault_reader = package("org.example.vaultreader", "1.0.0", dependencies=needs_vault)
    vault2 = package("org.example.vault", "1.0.1", key=new_key, key_id="org.example.install-key-2")
    vault_reader2 = package("org.example.vaultreader", "1.0.1", dependencies=needs_vault, key=new_key,
                            key_id="org.example.install-key-2")
    write_index([vault, vault_reader, vault2, vault_reader2], serial=4)
    sql("UPDATE registry_source_refresh SET requested_at=requested_at - interval '2 hours'")
    assert refresh()
    until(lambda: offer("org.example.vaultreader"), "the fourth index", timeout=240)
    installed = {item.manifest["id"]: operator_install(item) for item in (vault, vault_reader)}
    order = ["org.example.vaultreader", "org.example.vault"]
    serving = replacement("org.example.vault")
    assert [(item["pluginId"], item.get("withdrawn", False)) for item in serving["retire"]] == [(name, False) for name in order]
    # An application that does not run for any other reason is still not replaced.
    sql("UPDATE registry_execution_observation SET state='quarantined' WHERE organization=%s AND request_id=%s",
        (ORG, installed["org.example.vault"]))
    replacement("org.example.vault", error="ACTIVATION_REQUIRED")
    sql("UPDATE registry_execution_observation SET state='running' WHERE organization=%s AND request_id=%s",
        (ORG, installed["org.example.vault"]))

    change_trust(lambda trust: dict(trust, **{KEY_ID: dict(trust[KEY_ID], status="revoked")}))
    assert not any(executable(request) for request in installed.values()), "a revoked key withdraws what it signed"
    change_trust(lambda trust: dict(trust, **{"org.example.install-key-2": s.trust_entry(new_key)}))
    plan = replacement("org.example.vault")
    assert plan["retire"] == [dict(item, withdrawn=True) for item in serving["retire"]], plan
    grants = {item["pluginId"]: json.dumps(item["grants"]) for item in plan["retire"]}
    revision = plan["generation"]
    staged = {}
    for item in (vault2, vault_reader2):
        name, fetch = item.manifest["id"], str(uuid.uuid4())
        s.catalog("source-fetch", SOURCE, name, item.version, "amd64", fetch)
        staged[name] = s.wait_job(SOURCE, name, item.version, fetch)["candidate"]
        s.catalog("check-replacement", ORG, name, staged[name], "amd64", revision)
    # The withdrawn package itself is no replacement: the Registry refuses its key.
    s.catalog("check-replacement", ORG, "org.example.vault", vault.candidate, "amd64", revision,
              error="PUBLISHER_UNTRUSTED")
    for name in order:
        revision = s.catalog("revoke-approval", ORG, name, revision)["generation"]
        uninstall(name, f"replace-{name}")
    for item in (vault2, vault_reader2):
        name = item.manifest["id"]
        installed[name] = operator_install(item, "--replacement", staged[name], grants[name])
    assert all(executable(request) for request in installed.values())
    assert sql("SELECT trust->%s->>'status' FROM registry_authority", (KEY_ID,)) == [("revoked",)]
    assert [(item["version"], item["withdrawn"]) for item in replacement("org.example.vault")["retire"]] == \
        [("1.0.1", False)] * 2
    print("PASS applications withdrawn by revoking their publisher key are replaced, consumers included, with packages "
          "signed with a new key; the revoked key stays revoked, and an application that stopped for another reason is refused")

    # PRD 0095 R-20: an update changes the version of applications that an administrator disabled, uninstalled or never
    # installed. It must neither fail nor switch them on, and a disabled one must be enabled at the new release. That
    # also holds in the emergency of R-18, when the publisher key of the earlier release was revoked after the disablement.
    third_key = Ed25519PrivateKey.generate()
    third = {"key": third_key, "key_id": "org.example.install-key-3"}
    vault3 = package("org.example.vault", "1.0.2", **third, renamed="open", named={"replaces": ["org.example.vault.read"]})
    vault_reader3 = package("org.example.vaultreader", "1.0.2", dependencies=needs_vault, secrets=["api-token"], **third)
    vault_early = package("org.example.vault", "0.9.0", **third)
    unrelated = package("org.example.unrelated", "1.0.0", **third)
    vault_report = package("org.example.vaultreport", "1.0.0", **third, dependencies=[
        {"id": "org.example.vaultreader", "range": ">=1.0.0 <2.0.0", "optional": False}])
    vault_next = package("org.example.vault", "2.0.0", **third)
    write_index([vault, vault_reader, vault2, vault_reader2, vault_early, vault3, vault_reader3, unrelated, vault_report,
                 vault_next], serial=5)
    change_trust(lambda trust: dict(trust, **{"org.example.install-key-3": s.trust_entry(third_key)}))
    sql("UPDATE registry_source_refresh SET requested_at=requested_at - interval '2 hours'")
    assert refresh()
    until(lambda: offer("org.example.vaultreader")["version"] == "1.0.2", "the fifth index", timeout=240)

    def disable(name):
        generation = sql("SELECT generation FROM registry_organization WHERE organization=%s", (ORG,))[0][0]
        revision = s.catalog("revoke-approval", ORG, name, generation)["generation"]
        cleaned(name)
        return revision

    def stage(item):
        fetch = str(uuid.uuid4())
        s.catalog("source-fetch", SOURCE, item.manifest["id"], item.version, "amd64", fetch)
        return s.wait_job(SOURCE, item.manifest["id"], item.version, fetch)["candidate"]

    def enabling(name):
        status, view = post("catalog/install", {"operation": "enable"}, "catalog-install", ORG)
        assert status == 200, view
        return view["generation"], [item for item in view["packages"] if item["pluginId"] == name]

    def enable(name, *approved):
        generation, [item] = enabling(name)
        request = str(uuid.uuid4())
        change = {"candidate": item["candidate"], "architecture": "amd64", "generation": generation, "requestId": request,
                  "grants": [permission["id"] for permission in item["permissions"]], "frontend": item["frontend"]}
        if approved:
            change["approvedInputs"] = list(approved)
        reply = post("catalog/install", {"operation": "enable", "change": change}, "catalog-install", ORG)
        return request, reply

    reader_id, vault_id = order
    revision = disable(reader_id)
    ordinary = replacement(reader_id, vault_id, dependent, "org.example.never")
    change_trust(lambda trust: dict(trust, **{"org.example.install-key-2":
                                              dict(trust["org.example.install-key-2"], status="revoked")}))
    assert enable(reader_id)[1] == (409, {"code": "PUBLISHER_UNTRUSTED"})
    plan = replacement(reader_id, vault_id, dependent, "org.example.never")
    assert [(item["pluginId"], item["withdrawn"]) for item in ordinary["retire"] + plan["retire"]] == \
        [(vault_id, False), (vault_id, True)], plan
    assert ordinary["disabled"] == plan["disabled"] and ordinary["absent"] == plan["absent"], (ordinary, plan)
    assert plan["disabled"] == [{"pluginId": reader_id, "version": "1.0.1", "candidate": vault_reader2.candidate}], plan
    assert (plan["absent"], plan["generation"]) == ([dependent, "org.example.never"], revision), plan
    for item in (vault3, vault_reader3, vault_early):
        assert stage(item) == item.candidate
    # The permission that replaces an approved one is approved with it.
    checked = s.catalog("check-replacement", ORG, vault_id, vault3.candidate, "amd64", revision)
    assert checked == {"candidate": vault3.candidate, "grants": [f"{vault_id}.open"], "requires": [], "missing": []}, checked
    # PRD 0102: what the update may carry over, once Authorization knows every earlier event of the plugin.
    routes = [route["id"] for route in vault3.manifest["registrations"]["routes"]]
    carried = {"review": False, "replacements": [{"from": f"{vault_id}.read", "fromRouteId": route,
                                                  "action": f"{vault_id}.open", "routeId": route} for route in routes]}
    reported(vault_id)
    assert s.catalog("carried-permissions", ORG, vault_id, vault3.candidate, "amd64") == carried
    s.catalog("carried-permissions", ORG, vault_id, vault_reader3.candidate, "amd64", error="CANDIDATE_UNKNOWN")
    Authorization.stopped = True
    assert sql("UPDATE registry_permission_event SET delivered_at=NULL WHERE plugin=%s RETURNING id", (vault_id,))
    s.catalog("carried-permissions", ORG, vault_id, vault3.candidate, "amd64", error="PERMISSIONS_PENDING")
    sql("UPDATE registry_permission_event SET delivered_at=clock_timestamp() WHERE plugin=%s", (vault_id,))
    Authorization.stopped = None
    s.catalog("replace-disabled", ORG, vault_id, vault3.candidate, "amd64", error="DISABLE_REQUIRED")
    s.catalog("replace-disabled", ORG, dependent, vault3.candidate, "amd64", error="OPERATION_UNKNOWN")
    s.catalog("replace-disabled", ORG, reader_id, vault3.candidate, "amd64", error="CANDIDATE_UNKNOWN")
    assert s.catalog("replace-disabled", ORG, reader_id, vault_reader3.candidate, "amd64") == \
        {"candidate": vault_reader3.candidate}
    # The disabled consumer requires the provider, which this update replaces.
    revision = s.catalog("revoke-approval", ORG, vault_id, revision)["generation"]
    s.catalog("uninstall-retain", ORG, vault_id, "update-vault", "compose", revision, error="DEPENDENCY_IN_USE")
    known = reported(vault_id)
    uninstall(vault_id, "update-vault", "--replacing")
    assert reported(vault_id) == known, "nobody loses access by a platform update"
    operator_install(vault3, "--replacement", vault3.candidate, json.dumps(checked["grants"]))
    # The Shell can still offer the replacement.
    assert sql("SELECT grants FROM registry_approval WHERE organization=%s AND plugin=%s", (ORG, vault_id)) == \
        [([f"{vault_id}.open"],)]
    status, offered = post("catalog/permissions", {"release": vault_id}, "permission-catalog", ORG)
    assert status == 200 and offered["replacements"] == [
        {key: item[key] for key in ("from", "action", "routeId")} for item in carried["replacements"]], offered
    assert not sql("SELECT 1 FROM registry_approval WHERE organization=%s AND plugin=%s", (ORG, reader_id)), \
        "the update does not switch a disabled application on"
    assert offer(reader_id)["disabled"] is True
    [reviewed] = enabling(reader_id)[1]
    assert (reviewed["version"], reviewed["newInputs"]) == \
        ("1.0.2", [{"kind": "secret", "name": "api-token", "binding": "operator"}]), reviewed
    # The new release's secret is approved by name, and only that. A refusal approves nothing.
    for wrong in ([], ["secret:other"], ["egress:api-token"], ["secret:api-token", "egress:other"]):
        reply = enable(reader_id, *wrong)[1]
        assert reply == (409, {"code": "INPUTS_UNAPPROVED"}), (wrong, reply)
    assert enable(reader_id, "api-token")[1] == (400, {"code": "INVALID_REQUEST"})
    assert not sql("SELECT 1 FROM registry_approval WHERE organization=%s AND plugin=%s", (ORG, reader_id))
    request, reply = enable(reader_id, "secret:api-token")
    assert reply == (200, {"requestId": request, "accepted": True}), reply
    activate(request)
    assert executable(request)
    assert sql("SELECT candidate,inputs FROM registry_approval WHERE organization=%s AND plugin=%s", (ORG, reader_id)) == \
        [(vault_reader3.candidate, {"egress": {}, "secrets": {"api-token": "operator"}})]
    assert sql("SELECT snapshot->'inputs' FROM registry_intent WHERE organization=%s AND request_id=%s", (ORG, request)) == \
        [({"egress": {}, "secrets": {"api-token": "operator"}},)]
    print("PASS after the publisher key of a disabled application was revoked, an update replaces the provider that it "
          "requires; the disabled application stays disabled and is enabled at the new release, signed with the new key, "
          "once the administrator has approved the secret that this release declares for the first time; "
          "an uninstalled one and one that was never installed are skipped")

    # The other way round: with its required provider disabled, a consumer cannot be installed again.
    revision = disable(vault_id)
    assert s.catalog("check-replacement", ORG, reader_id, vault_reader3.candidate, "amd64", revision) == \
        {"candidate": vault_reader3.candidate, "grants": [f"{reader_id}.read"], "requires": [vault_id], "missing": [vault_id]}
    s.catalog("replace-disabled", ORG, vault_id, vault_early.candidate, "amd64", error="INCOMPATIBLE_UPGRADE")
    s.catalog("replace-disabled", ORG, vault_id, vault2.candidate, "amd64", error="PUBLISHER_UNTRUSTED")
    # The consumer stays enabled without serving. That stops neither an unrelated installation nor its provider.
    def serving_now(name):
        return bool(sql("SELECT 1 FROM registry_serving_activation WHERE organization=%s AND plugin=%s", (ORG, name)))

    def check_group(*packages, error=None):
        s.catalog("check-replacement-requirements", ORG, "amd64", sql(
            "SELECT generation FROM registry_organization WHERE organization=%s", (ORG,))[0][0], *packages, error=error)

    def refused_install(item):
        request = str(uuid.uuid4())
        s.catalog("source-install", ORG, ACTOR, "fixture-install-admin", "default", request, SOURCE,
                  item.manifest["id"], item.version, "amd64")
        state = until(lambda: next((found for found in [s.catalog("source-install-status", ORG, request)]
                                    if found["state"] in ("pending", "refused")), None), "the refused installation")
        assert (state["state"], state.get("code")) == ("refused", "DEPENDENCY_MISSING"), state
        assert not sql("SELECT 1 FROM registry_approval WHERE organization=%s AND plugin=%s",
                       (ORG, item.manifest["id"])) and not serving_now(item.manifest["id"])

    assert sql("SELECT 1 FROM registry_approval WHERE organization=%s AND plugin=%s", (ORG, reader_id))
    assert not serving_now(reader_id)
    unrelated_id, report_id = unrelated.manifest["id"], vault_report.manifest["id"]
    for item in (unrelated, vault_report, vault_next):
        assert stage(item) == item.candidate
    check_group(f"{unrelated_id}={unrelated.candidate}")
    operator_install(unrelated)
    assert serving_now(unrelated_id) and not serving_now(reader_id)
    disable(unrelated_id)
    request, reply = enable(unrelated_id)
    assert reply == (200, {"requestId": request, "accepted": True}), reply
    activate(request)
    assert serving_now(unrelated_id) and not serving_now(reader_id)
    # A package that requires the missing provider, itself or through the enabled consumer, is refused; so is the
    # provider in a version that its enabled consumer does not accept.
    refused_install(vault_report)
    check_group(f"{report_id}={vault_report.candidate}", error="DEPENDENCY_MISSING")
    check_group(f"{reader_id}={vault_reader3.candidate}", error="DEPENDENCY_MISSING")
    check_group(f"{vault_id}={vault_next.candidate}", error="DEPENDENCY_MISSING")
    check_group(f"{vault_id}={vault3.candidate}", f"{reader_id}={vault_reader3.candidate}",
                f"{report_id}={vault_report.candidate}")
    check_group(f"{reader_id}=", f"{vault_id}={vault_next.candidate}")
    check_group(f"{vault_id}={vault_next.candidate}", f"{reader_id}={vault_reader3.candidate}", error="DEPENDENCY_MISSING")
    check_group(f"{reader_id}={unrelated.candidate}", error="CANDIDATE_UNKNOWN")
    s.catalog("check-replacement-requirements", ORG, "amd64", 0, error="STALE_GENERATION")
    unchanged_generation = sql("SELECT generation FROM registry_organization WHERE organization=%s", (ORG,))[0][0]
    assert s.catalog("generation", ORG) == {"generation": unchanged_generation}, "a check changes nothing"
    request, reply = enable(vault_id)
    assert reply == (200, {"requestId": request, "accepted": True}), reply
    activate(request)
    assert serving_now(vault_id) and serving_now(reader_id), "the consumer serves again with its provider"
    disable(vault_id)
    print("PASS an enabled application whose provider is disabled stops no unrelated installation and does not serve; what "
          "requires the provider, directly or through it, is refused, also by the check of a whole update; the provider is "
          "enabled beside it and it serves again")
    disable(reader_id)
    assert enable(reader_id)[1] == (409, {"code": "DEPENDENCY_MISSING"})
    # Without a replacement, and after a later activation replaced the recorded one, enabling starts the last release.
    # Its inputs were approved before, so none is new.
    for name in (vault_id, reader_id):
        assert enabling(name)[1][0]["newInputs"] == []
        request, reply = enable(name)
        assert reply == (200, {"requestId": request, "accepted": True}), reply
        activate(request)
        assert executable(request)
    disable(reader_id)
    assert [item["version"] for item in enabling(reader_id)[1]] == ["1.0.2"]
    uninstall(reader_id, "remove-reader")
    assert enabling(reader_id)[1] == [] and replacement(reader_id)["absent"] == [reader_id]
    s.catalog("replace-disabled", ORG, reader_id, vault_reader3.candidate, "amd64", error="OPERATION_UNKNOWN")
    print("PASS a consumer names the disabled provider it misses; an older or untrusted release never replaces a disabled "
          "one; provider and consumer are enabled in order, and an uninstalled application is not enabled")

    # The runtime role reaches the new tables only through the functions.
    with connect(s.urls["runtime"]) as db:
        for table in ("registry_source_install", "registry_pending_input", "registry_source_manifest",
                      "registry_source_refresh", "registry_disabled_replacement"):
            try:
                db.execute(f"SELECT 1 FROM {table}")
                raise AssertionError(f"runtime role read {table}")
            except Exception as failure:  # psycopg raises InsufficientPrivilege
                assert "permission denied" in str(failure), failure
                db.rollback()
    print("PASS the runtime role cannot read source installations, sealed inputs, reviews or refreshes directly")
    # PRD 0066 S-2 and S-3: a package admitted without a settings declaration and with a route on the withdrawn
    # configuration contract keeps its whole life cycle, while no route admits another one with either. Only the third
    # key is still trusted here.
    legacy = package("org.example.legacy", "1.0.0", settings=None, configuration=True, defines=["share"], **third)
    declaring = package("org.example.legacy", "1.1.0", **third)
    silent = package("org.example.legacy", "1.2.0", settings=None, **third)
    configured = package("org.example.legacy", "1.3.0", configuration=True, **third)
    personal = package("org.example.legacy", "1.4.0", provider=True, settings=[("organization", "personal")], **third)
    for item in (legacy, declaring, silent, configured, personal):
        for hex_ in item.needed():
            if not (s.STORE / hex_).exists():
                (s.STORE / hex_).write_bytes(item.blobs[hex_])

    def admit(item):
        return post("catalog/admission", {"manifest": item.manifest_bytes.decode()}, "catalog-admission", ORG)

    def admitted():
        return {row[0] for row in sql("SELECT digest FROM registry_candidate UNION SELECT candidate FROM registry_admission")}
    held = admitted()
    for serial, item, code in ((6, silent, "SETTINGS_DECLARATION_REQUIRED"),
                               (7, configured, "CONFIGURATION_CONTRACT_WITHDRAWN"),
                               (8, personal, "PROVIDER_PERSONAL_SETTING")):
        assert admit(item) == (409, {"code": code})
        (WORK / "refused.json").write_bytes(item.manifest_bytes)
        s.catalog("stage", WORK / "refused.json", s.STORE, "amd64", error=code)
        write_index([vault, vault_reader, vault2, vault_reader2, vault_early, vault3, vault_reader3, item], serial=serial)
        sql("UPDATE registry_source_refresh SET requested_at=requested_at - interval '2 hours'")
        assert refresh()
        until(lambda: (offer("org.example.legacy") or {}).get("version") == item.version, f"index {serial}", timeout=240)
        assert review(item) == (409, {"code": code})
        fetched = str(uuid.uuid4())
        s.catalog("source-fetch", SOURCE, "org.example.legacy", item.version, "amd64", fetched)
        job = s.wait_job(SOURCE, "org.example.legacy", item.version, fetched)
        assert (job["state"], job["code"]) == ("refused", code), job
        assert admitted() == held
    print("PASS a package without a settings declaration, with the withdrawn configuration contract, or of a provider "
          "with a personal setting, is refused by upload, command line, review and source fetch, and nothing is stored")

    # The database as it was before settings v1 replaced configuration v1. Migration 0046 runs again below, after later
    # ones that replaced the same function (0050, 0058), so the current one is put back then.
    current = sql("SELECT pg_get_functiondef('registry_browser_providers'::regproc)")[0][0]
    migrations = Path("/migrations")
    before = (migrations / "0042_provider_administration.sql").read_text()
    start = before.index("CREATE FUNCTION registry_browser_providers(")
    serving = (migrations / "0039_required_plugin_serving.sql").read_text()
    view = serving.index("CREATE OR REPLACE VIEW registry_browser_settings AS")
    sql(serving[view:serving.index(";", view) + 1])
    sql(before[start:before.index("$$;", start) + 3].replace("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION", 1))
    sql("DROP VIEW registry_provider_settings_routes")
    assert sql("DELETE FROM _sqlx_migrations WHERE description='one settings contract' RETURNING success") == [(True,)]

    # Store the candidate with the function an earlier Registry admitted it with. The verified workloads come from a
    # probe that declares settings and names the same images.
    probe = copy.deepcopy(legacy.manifest)
    probe.update(version="0.9.0", settings=[])
    del probe["registrations"]["routes"][1:]
    del probe["integrity"]["signature"]
    probe["integrity"]["signature"] = s.encoded(third_key.sign(s.canonical(probe)))
    (WORK / "probe.json").write_text(json.dumps(probe))
    verified = s.catalog("stage", WORK / "probe.json", s.STORE, "amd64")["candidate"]
    assert sql("SELECT registry_stage_browser_package(%s,%s::uuid,k.issuer,k.key_id,k.public_key,a.generation,%s,'amd64',"
               "'org.example.legacy','1.0.0',%s::jsonb,p.workloads) FROM registry_controller_key k, registry_authority a, "
               "registry_candidate p WHERE k.issuer='fixture-install-admin' AND k.organization=%s AND p.digest=%s",
               (ORG, ACTOR, legacy.candidate, json.dumps(legacy.manifest), ORG, verified)) == [("STAGED",)]

    def run_change(operation, item, previous=None, refused=False):
        """Confirm OPERATION as the Shell does and activate it once the previous release's workload is removed."""
        plugin = item.manifest["id"]
        named = {} if operation == "install" else {"operation": operation}
        status, view = post("catalog/install", named, "catalog-install", ORG)
        assert status == 200, view
        offered = next(entry for entry in view["packages"] if entry["candidate"] == item.candidate)
        command = {"requestId": str(uuid.uuid4()), "candidate": item.candidate, "architecture": "amd64",
                   "generation": view["generation"], "frontend": True,
                   # The Shell names the required permissions first and then the optional ones that were ticked.
                   "grants": [permission["id"] for permission in sorted(offered["permissions"],
                                                                        key=lambda entry: entry["optional"])]}
        reply = post("catalog/install", {**named, "change": command}, "catalog-install", ORG)
        assert reply == (200, {"requestId": command["requestId"], "accepted": True}), (operation, reply)
        if previous:
            # TEST ADAPTER (not the deployment controller): the previous release's workload was removed.
            sql("UPDATE registry_execution_observation SET state='cleaned' WHERE organization=%s AND request_id=%s",
                (ORG, previous))
        activate(command["requestId"], refused)
        assert sql("SELECT candidate FROM registry_eligible_activation WHERE organization=%s AND plugin=%s",
                   (ORG, plugin)) == ([] if refused else [(item.candidate,)])
        return command["requestId"]

    def disable_legacy(plugin="org.example.legacy"):
        generation = sql("SELECT generation FROM registry_organization WHERE organization=%s", (ORG,))[0][0]
        disabling = {"plugin": plugin, "requestId": str(uuid.uuid4()), "generation": generation}
        status, reply = post("catalog/administration", {"disable": disabling}, "catalog-admin", ORG)
        assert status == 200, reply
        assert not sql("SELECT 1 FROM registry_eligible_activation WHERE organization=%s AND plugin=%s", (ORG, plugin))

    def unaffected():
        """The application is listed once, without the withdrawn route, and both of its routes still resolve."""
        view = applications()
        ours_ = [route for route in view["routes"] if route["pluginId"] == "org.example.legacy"]
        assert [route["path"] for route in ours_] == ["/api/v1/plugins/org.example.legacy/summary"], view
        assert ours_[0]["entryDigest"] and "hasSettings" not in ours_[0] and "configuration" not in ours_[0], view
        assert all(provider["pluginId"] != "org.example.legacy" for provider in view["providers"]), view
        assert [route_status("org.example.legacy", route) for route in ("/summary", "/settings")] == [200, 200]
        # The migration keeps this view. A rollback does not read it: it restores the backup from before the update.
        assert sql("SELECT path,configuration FROM registry_browser_applications WHERE organization=%s "
                   "AND plugin='org.example.legacy' ORDER BY path", (ORG,)) == [
            ("/api/v1/plugins/org.example.legacy/settings", True), ("/api/v1/plugins/org.example.legacy/summary", False)]

    running = run_change("install", legacy)
    # The platform update: the migration runs beside the serving Registry, which then restarts.
    s.catalog("migrate")
    sql(current, None)
    registry.terminate()
    registry.wait()
    registry = serve()
    ready()
    unaffected()
    disable_legacy()
    running = run_change("enable", legacy, running)
    status, reply = admit(declaring)
    assert status == 200 and reply["candidate"] == declaring.candidate, reply
    running = run_change("upgrade", declaring, running)
    running = run_change("rollback", legacy, running)
    read, share = "org.example.legacy.read", "org.example.legacy.share"
    assert reported("org.example.legacy") == [("released", 1, [share], [read]), ("rolledBack", 1, [], [read, share])]
    # An upgrade that withdraws nothing says what the new release defines.
    assert any(event["kind"] == "released" and event["withdrawn"] == [] and event["defined"] == [f"{reader_id}.read"]
               for event in Authorization.events if event["pluginId"] == reader_id), Authorization.events
    # Upgrade or rollback is told by the precedence of the versions, not by their text.
    ascending = ["1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11",
                 "1.0.0-dev.9", "1.0.0-dev.10", "1.0.0-rc.1", "1.0.0-rc-1", "1.0.0", "1.8.0", "1.9.0", "1.10.0", "2.0.0-1", "2.0.0"]
    order = sql("SELECT a,b,registry_version_newer(a,b) FROM unnest(%s::text[]) a, unnest(%s::text[]) b", (ascending, ascending))
    assert len(order) == len(ascending) ** 2
    assert all(newer == (ascending.index(a) > ascending.index(b)) for a, b, newer in order), order
    print("PASS a change of the release is an upgrade or a rollback by the precedence of Semantic Versioning")
    unaffected()
    disable_legacy()
    run_change("enable", legacy, running)
    unaffected()

    # After an uninstallation its source still offers exactly the stored package: every route takes that one again, and
    # still refuses another package under the same version.
    other = package("org.example.legacy", "1.0.0", settings=None, **third)
    for hex_ in other.needed():
        if not (s.STORE / hex_).exists():
            (s.STORE / hex_).write_bytes(other.blobs[hex_])
    disable_legacy()
    uninstall("org.example.legacy", "remove-legacy")
    assert reported("org.example.legacy")[2:] == [("uninstalled", 1, [read, share], [])]
    print("PASS an upgrade reports the permissions that it drops, a rollback those that return, and disabling nothing")

    def offered_again(item, serial):
        write_index([vault, vault_reader, vault2, vault_reader2, vault_early, vault3, vault_reader3, item], serial=serial)
        sql("UPDATE registry_source_refresh SET requested_at=requested_at - interval '2 hours'")
        assert refresh()
        until(lambda: next(row for row in ours(listed())[0])["serial"] == serial, f"index {serial}", timeout=240)
        fetched = str(uuid.uuid4())
        s.catalog("source-fetch", SOURCE, "org.example.legacy", item.version, "amd64", fetched)
        return s.wait_job(SOURCE, "org.example.legacy", item.version, fetched)
    code = "SETTINGS_DECLARATION_REQUIRED"
    job = offered_again(other, 9)
    assert (job["state"], job["code"]) == ("refused", code), job
    assert review(other) == (409, {"code": code}) and admit(other) == (409, {"code": code})
    (WORK / "again.json").write_bytes(other.manifest_bytes)
    s.catalog("stage", WORK / "again.json", s.STORE, "amd64", error=code)
    assert offered_again(legacy, 10)["state"] == "staged"
    status, reply = admit(legacy)
    assert status == 200 and reply["candidate"] == legacy.candidate, reply
    (WORK / "again.json").write_bytes(legacy.manifest_bytes)
    assert s.catalog("stage", WORK / "again.json", s.STORE, "amd64")["candidate"] == legacy.candidate
    status, reviewed = review(legacy)
    assert status == 200 and reviewed["candidate"] == legacy.candidate, reviewed
    again = confirm("install", legacy, reviewed)
    assert call(again) == (200, {"requestId": again["requestId"], "accepted": True})
    until(lambda: request_state(again["requestId"])["state"] in ("pending", "refused"), "the installation of the stored package")
    assert request_state(again["requestId"])["state"] == "pending", request_state(again["requestId"])
    activate(again["requestId"])
    unaffected()
    print("PASS a stored package without a settings declaration is installed again from its source, and also taken by upload "
          "and command line; another package under its version is still refused")
    print("PASS a package admitted before declarations were required and configuration v1 was withdrawn keeps running over the migration "
          "and a restart, and is disabled, enabled, upgraded and rolled back")

    # An approval names its permissions in the Shell's order, which is not the sorted order of the intent.
    several_id = "org.example.several"
    several, newer = (package(several_id, version, optional=["org.example.several.administer", "org.example.several.audit"],
                              **third) for version in ("1.0.0", "1.1.0"))
    for item in (several, newer):
        for hex_ in item.needed():
            if not (s.STORE / hex_).exists():
                (s.STORE / hex_).write_bytes(item.blobs[hex_])
        status, reply = admit(item)
        assert status == 200 and reply["candidate"] == item.candidate, reply

    def approved():
        return sql("SELECT p.grants,i.snapshot->'grants' FROM registry_approval p JOIN registry_intent i "
                   "USING (organization,plugin) WHERE p.organization=%s AND p.plugin=%s "
                   "ORDER BY i.organization_generation DESC LIMIT 1", (ORG, several_id))[0]

    running = run_change("install", several)
    named, requested = approved()
    assert named != requested and sorted(named) == requested and len(named) == 3, (named, requested)
    disable_legacy(several_id)
    running = run_change("enable", several, running)
    running = run_change("upgrade", newer, running)
    running = run_change("rollback", several, running)
    route = f"/{several.manifest['registrations']['routes'][0]['prefix'].split(several_id, 1)[1].strip('/')}".rstrip("/")
    assert route_status(several_id, route) == 200

    # As it was before migration 0048: refused, until the platform update runs the migration.
    history = (migrations / "0011_release_history.sql").read_text()
    for opening, closing in (("CREATE OR REPLACE VIEW registry_eligible_activation", ";"),
                             ("CREATE OR REPLACE FUNCTION registry_activate_runtime(", "$$;")):
        start = history.index(opening)
        sql(history[start:history.index(closing, start) + len(closing)], None)  # The function contains a %.
    sql("DROP FUNCTION registry_same_permissions(jsonb,jsonb)")
    assert sql("DELETE FROM _sqlx_migrations WHERE description='permission order' RETURNING success") == [(True,)]
    disable_legacy(several_id)
    running = run_change("enable", several, running, refused=True)
    activate(running, refused=True)
    s.catalog("migrate")

    # Any other set of permissions is refused still, before the activation and after it.
    def approve(grants):
        sql("UPDATE registry_approval SET grants=%s::jsonb WHERE organization=%s AND plugin=%s",
            (json.dumps(grants), ORG, several_id))

    def serves():
        return bool(sql("SELECT 1 FROM registry_eligible_activation WHERE organization=%s AND plugin=%s", (ORG, several_id)))
    first, second, third_ = named
    different = ([], [first, second], [*named, "org.example.several.other"], [*named, first], [first, first, second],
                 [first, second, "org.example.several.other"], {}, None, first)
    for grants in different:
        approve(grants)
        activate(running, refused=True)
        assert not serves(), grants
    approve(named)
    activate(running)
    assert serves() and route_status(several_id, route) == 200
    for grants in different:
        approve(grants)
        assert not serves(), grants
    approve([third_, first, second])
    assert serves()
    print("PASS an application with several permissions is installed, enabled, upgraded and rolled back in whatever order "
          "the approval names them; one that was refused for the order activates after the migration, and a missing, "
          "additional, doubled or exchanged permission is refused")
finally:
    fetcher.stop()
    registry.terminate()
    registry.wait()
