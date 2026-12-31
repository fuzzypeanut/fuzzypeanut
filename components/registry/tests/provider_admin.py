"""Capability provider administration through the Registry API (PRD 0054).

Runs last in run-sources.sh, on the same database. Signed packages and their activations are inserted directly; the
selection policy, the bindings and the consumer intents are the Registry's own. The connection test itself belongs to
the Gateway and is exercised by components/shell/tests/provider-switch.mjs; here its outcome is a signed input.
"""
import base64
import copy
import hashlib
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

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from psycopg import connect
from psycopg.types.json import Jsonb

REGISTRY = "/app/fp-registry"
WORK = Path("/work/providers")
WORK.mkdir(exist_ok=True)
ORG = "org-providers"
ACTOR = str(uuid.uuid4())
OWNER, MIRROR, CONSUMER = "net.switch.store", "net.switch.mirror", "net.switch.notes"
CAPABILITY = OWNER + ".data"

urls = {}
for role in ("migration", "runtime"):
    credential = Path(f"/fixture/first-{role}").read_text().strip()
    urls[role] = f"postgresql://fp_registry_{role}:{credential}@postgres/fp_registry?sslrootcert=/fixture/ca.crt"
    (WORK / f"{role}-url").write_text(urls[role])


def encoded(value):
    return base64.urlsafe_b64encode(value).rstrip(b"=").decode("ascii")


def catalog(*arguments, error=None):
    result = subprocess.run([REGISTRY, "catalog", *map(str, arguments)], capture_output=True, text=True,
                            env=dict(os.environ, FP_DATABASE_URL_FILE=str(WORK / "migration-url"),
                                     FP_REGISTRY_PACKAGE_BLOBS=str(WORK / "blobs")))
    assert result.returncode == int(error is not None), (arguments, result.stdout, result.stderr)
    if error is not None:
        assert result.stderr.strip().splitlines()[-1] == error, (arguments, result.stderr)
        return None
    return json.loads(result.stdout) if result.stdout.strip() else None


def sql(query, parameters=()):
    with connect(urls["migration"]) as db:
        cursor = db.execute(query, parameters)
        return cursor.fetchall() if cursor.description else None


def pem(key, path):
    path.write_bytes(key.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
    return path


ADMIN, ROUTE, PUBLISHER, RIVAL_PUBLISHER = (Ed25519PrivateKey.generate() for _ in range(4))
KEYS = {"net.switch": PUBLISHER, "net.rival": RIVAL_PUBLISHER}
catalog("controller-key", "admit-admin", "provider-admin", ORG, "default", pem(ADMIN, WORK / "admin.pub"))
catalog("controller-key", "admit-gateway", "provider-route", ORG, "default", pem(ROUTE, WORK / "route.pub"))
catalog("controller-key", "admit-activator", "provider-activator", ORG, "default", pem(ROUTE, WORK / "route.pub"))
(revision, trust), = sql("SELECT generation,trust FROM registry_authority")
# Two publishers, which the operator trusts for the same names.
for publisher, key in KEYS.items():
    trust[publisher + ".release"] = {"publisher": publisher, "namespace": "net.switch", "status": "active",
                                     "public_key": encoded(key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw))}
(WORK / "trust.json").write_text(json.dumps(trust))
catalog("trust", revision, WORK / "trust.json")

base = json.loads(Path("/contracts/fixtures/application.json").read_text())
declaration = json.loads(Path("/contracts/fixtures/provider-declaration.json").read_text())


def package(plugin, version="1.0.0"):
    manifest = json.loads(json.dumps(base).replace("org.fuzzypeanut.calendar", plugin))
    manifest.update(publisher="net.switch", version=version, name=plugin)
    manifest["services"] = manifest["services"][:1]
    manifest["services"][0].pop("migration", None)
    manifest["services"][0]["storage"] = {"database": False}
    manifest["capabilities"] = {"provided": [], "consumed": []}
    manifest["registrations"]["contributions"] = []
    manifest["events"] = {"published": [], "subscribed": []}
    return manifest


def provider(plugin, offered="1.0.0", version="1.0.0", **limits):
    manifest = package(plugin, version)
    manifest["category"] = "infrastructure-provider"
    manifest.pop("frontend")
    manifest["capabilities"]["provided"] = [{**base["capabilities"]["provided"][0], "id": plugin + ".data",
                                             "version": offered}]
    manifest["providerDeclarations"] = [{**json.loads(json.dumps(declaration).replace("org.fuzzypeanut.calendar", plugin)),
        "capability": plugin + ".data", "contractRange": ">=1.0.0 <3.0.0", **limits}]
    return manifest


def consumer(optional, version, wanted=">=1.0.0 <2.0.0"):
    manifest = package(CONSUMER, version)
    manifest["capabilities"]["consumed"] = [{**base["capabilities"]["consumed"][0], "id": CAPABILITY, "range": wanted,
                                             "optional": optional}]
    return manifest


def signed(manifest, unpublished=False):
    manifest = copy.deepcopy(manifest)
    manifest["integrity"] = {**manifest["integrity"], "keyId": manifest["publisher"] + ".release"}
    manifest["integrity"].pop("signature", None)
    (WORK / "manifest.json").write_text(json.dumps(manifest))
    canonical = json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode()
    manifest["integrity"]["signature"] = encoded(KEYS[manifest["publisher"]].sign(canonical))
    (WORK / "manifest.json").write_text(json.dumps(manifest))
    result = subprocess.run([REGISTRY, "validate-local", str(WORK / "manifest.json")], capture_output=True, text=True)
    assert (result.returncode == 0) != unpublished, result.stderr
    digest = "sha256:" + hashlib.sha256(canonical).hexdigest()
    sql("INSERT INTO registry_candidate VALUES (%s,'amd64',%s,%s,%s,%s) ON CONFLICT DO NOTHING",
        (digest, manifest["id"], manifest["version"], Jsonb(manifest),
         Jsonb({"api": "registry.example/fixture@sha256:" + "a" * 64})))
    return digest


def approve(manifest, unpublished=False):
    digest = signed(manifest, unpublished)
    grants = [item["id"] for item in manifest["permissions"]["requests"]]
    (WORK / "approval.json").write_text(json.dumps({"grants": grants, "frontend": "frontend" in manifest}))
    generation = (sql("SELECT generation FROM registry_organization WHERE organization=%s", (ORG,)) or [(0,)])[0][0]
    return digest, catalog("approve", ORG, digest, "amd64", generation, WORK / "approval.json")["generation"]


def activate(manifest, unpublished=False):
    digest, generation = approve(manifest, unpublished)
    request = "install-" + uuid.uuid4().hex
    plan = catalog("intent", ORG, digest, "amd64", generation, request)
    with connect(urls["migration"]) as db:
        db.execute("INSERT INTO registry_execution_fence (organization,request_id,nonce) VALUES (%s,%s,gen_random_uuid())",
                   (ORG, request))
        db.execute("INSERT INTO registry_execution_observation (organization,request_id,target,state) "
                   "VALUES (%s,%s,'compose','running')", (ORG, request))
        db.execute("INSERT INTO registry_active VALUES (%s,%s,%s,'amd64')", (ORG, manifest["id"], digest))
        db.execute("INSERT INTO registry_runtime_activation (organization,plugin,request_id,target,activator,key_id) "
                   "VALUES (%s,%s,%s,'compose','provider-activator','default')", (ORG, manifest["id"], request))
    return digest, plan


def withdraw(plugin):
    generation, = sql("SELECT generation FROM registry_organization WHERE organization=%s", (ORG,))[0]
    catalog("revoke-approval", ORG, plugin, generation)
    sql("DELETE FROM registry_runtime_activation WHERE organization=%s AND plugin=%s", (ORG, plugin))
    sql("DELETE FROM registry_active WHERE organization=%s AND plugin=%s", (ORG, plugin))


registry = subprocess.Popen([REGISTRY, "serve-handoff"], env=dict(os.environ,
    FP_DATABASE_URL_FILE=str(WORK / "runtime-url"), FP_REGISTRY_LISTEN="127.0.0.1:8447",
    FP_REGISTRY_PACKAGE_BLOBS=str(WORK)))
client = ssl.create_default_context(cafile="/fixture/ca.crt")


def post(path, body, key, issuer, scope, request, fence):
    now = int(time.time())
    claims = {"iss": issuer, "sub": issuer, "aud": "fp.registry", "scope": scope, "org": ORG, "request": request,
              "fence": fence, "iat": now, "exp": now + 4}
    content = ".".join(encoded(json.dumps(part).encode()) for part in ({"alg": "EdDSA", "kid": "default"}, claims))
    message = urllib.request.Request(f"https://localhost:8447/internal/v1/registry/{path}", body, {
        "Authorization": "Bearer " + content + "." + encoded(key.sign(content.encode())),
        "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(message, context=client, timeout=5) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as failure:
        return failure.code, json.load(failure)


def administer(change=None, kind="provider-admin", key=ADMIN, issuer="provider-admin"):
    body = json.dumps({"organization": ORG, "actor": ACTOR, "change": change}).encode()
    return post("providers/administration", body, key, issuer, "registry:catalog-admin", kind,
                hashlib.sha256(body).hexdigest())


def listing():
    status, body = administer()
    assert status == 200, body
    return body


def change(operation, plugin=None, candidate=None, revision=None, request=None, **extra):
    command = {"operation": operation, "capability": CAPABILITY, "requestId": request or str(uuid.uuid4()),
               "revision": listing()["revision"] if revision is None else revision, **extra}
    if plugin:
        command.update(pluginId=plugin, candidate=candidate)
    return administer(command)


def bound(major=1, capability=CAPABILITY, fence=None):
    body = json.dumps({"organization": ORG, "capability": capability, "major": major}).encode()
    status, reply = post("capabilities/binding", body, ROUTE, "provider-route", "registry:resolve-capability",
                         capability, fence or f"v{major}")
    return reply["pluginId"] if status == 200 else (status, reply["code"])


def optional():
    return {row["pluginId"]: row["version"] for row in catalog("optional-capabilities", ORG)["bindings"]}


def refused(code, *arguments, **named):
    before = listing()["revision"]
    status, body = change(*arguments, **named)
    assert (status, body) == (409, {"code": code}), (code, status, body)
    assert listing()["revision"] == before


for _ in range(100):
    try:
        if administer()[0] == 200:
            break
    except urllib.error.URLError:
        assert registry.poll() is None
        time.sleep(.1)
else:
    raise AssertionError("Registry did not become ready")

try:
    assert administer(kind="source-admin")[0] == 403
    assert administer(key=ROUTE, issuer="provider-route")[0] == 403
    assert bound(fence="v2") == (403, "CAPABILITY_LOOKUP_DENIED")
    assert listing() == {"revision": 0, "capabilities": [], "history": []}
    owner, _ = activate(provider(OWNER))
    notes, plan = activate(consumer(True, "1.0.0"))
    mirror, _ = activate(provider(MIRROR, "1.1.0", implements=CAPABILITY))
    assert plan["bindings"] == {}
    assert bound() == OWNER and optional() == {OWNER: "1.0.0"}
    assert bound(2) == (404, "CAPABILITY_UNAVAILABLE")
    assert bound(capability=MIRROR + ".data") == MIRROR
    state = {item["capability"]: item for item in listing()["capabilities"]}
    assert [(item["pluginId"], item["native"], item["active"]) for item in state[CAPABILITY]["providers"]] \
        == [(OWNER, True, True), (MIRROR, False, False)]
    assert state[CAPABILITY]["consumers"] == [{"pluginId": CONSUMER, "name": CONSUMER, "range": ">=1.0.0 <2.0.0",
                                               "required": False, "status": "available"}]
    print("PASS an installed package that claims a capability binds nothing until an administrator selects it")

    refused("TEST_REQUIRED", "select", MIRROR, mirror)
    refused("PROVIDER_UNAVAILABLE", "test", MIRROR, "sha256:" + "0" * 64)
    refused("PROVIDER_UNCHANGED", "select", OWNER, owner)
    refused("PROVIDER_UNCHANGED", "reset")
    assert change("test", MIRROR, mirror, code="WORKLOAD_UNAVAILABLE")[0] == 200
    refused("TEST_REQUIRED", "select", MIRROR, mirror)
    assert change("test", MIRROR, mirror)[0] == 200
    sql("UPDATE registry_provider_test SET tested_at=tested_at-interval '61 minutes' WHERE organization=%s", (ORG,))
    refused("TEST_REQUIRED", "select", MIRROR, mirror)
    assert change("test", MIRROR, mirror)[0] == 200
    refused("STALE_GENERATION", "select", MIRROR, mirror, revision=0)
    current, request = listing()["revision"], str(uuid.uuid4())
    accepted = change("select", MIRROR, mirror, revision=current, request=request)
    assert accepted == (200, {"revision": current + 1})
    assert change("select", MIRROR, mirror, revision=current, request=request) == accepted
    assert change("select", OWNER, owner, revision=current, request=request) == (409, {"code": "IDEMPOTENCY_CONFLICT"})
    assert bound() == MIRROR and optional() == {MIRROR: "1.1.0"}
    assert sql("SELECT candidate FROM registry_active WHERE organization=%s AND plugin=%s", (ORG, CONSUMER)) == [(notes,)]
    print("PASS a selection needs a passed test of this release within the hour, the reviewed revision and one request ID")

    # The selected provider stops. The owner still runs and still does not serve the capability.
    withdraw(MIRROR)
    assert bound() == (404, "CAPABILITY_UNAVAILABLE") and optional() == {}
    assert listing()["capabilities"][0]["selected"] == MIRROR
    assert change("reset")[0] == 200
    assert bound() == OWNER and optional() == {OWNER: "1.0.0"}
    print("PASS a stopped selected provider leaves the capability unavailable until an administrator resets it")

    for version, code, limits in (("2.0.0", "STATEFUL_MIGRATION_REQUIRED", {"migration": "stateful",
                                      "exportContract": declaration["configurationSchema"],
                                      "importContract": declaration["configurationSchema"]}),
                                  ("3.0.0", "SCOPE_UNSUPPORTED", {"scopes": ["installation"]}),
                                  ("4.0.0", "CONSUMER_INCOMPATIBLE", {"offered": "2.0.0"})):
        candidate, _ = activate(provider(MIRROR, limits.pop("offered", "1.1.0"), version, implements=CAPABILITY, **limits))
        assert change("test", MIRROR, candidate)[0] == 200
        refused(code, "select", MIRROR, candidate)
        withdraw(MIRROR)
    print("PASS stored data, an unsupported scope and an incompatible consumer each refuse the selection")

    # A required consumer pins its provider at activation: change the provider while it is disabled.
    withdraw(CONSUMER)
    _, plan = activate(consumer(False, "2.0.0"))
    assert plan["bindings"][CAPABILITY]["plugin"] == OWNER
    mirror, _ = activate(provider(MIRROR, "1.2.0", "5.0.0", implements=CAPABILITY))
    assert change("test", MIRROR, mirror)[0] == 200
    refused("PROVIDER_IN_USE", "select", MIRROR, mirror)
    withdraw(CONSUMER)
    assert change("select", MIRROR, mirror)[0] == 200
    refused("PROVIDER_UNCHANGED", "select", MIRROR, mirror)
    same, plan = activate(consumer(False, "2.0.0"))
    assert plan["bindings"][CAPABILITY] == {"plugin": MIRROR, "candidate": mirror, "version": "1.2.0"}
    refused("PROVIDER_IN_USE", "reset")
    # A pin computed before a concurrent selection cannot be stored.
    snapshot, = sql("SELECT snapshot FROM registry_intent WHERE organization=%s AND candidate=%s "
                    "AND snapshot->'bindings'->%s->>'plugin'=%s", (ORG, same, CAPABILITY, OWNER))[0]
    try:
        sql("INSERT INTO registry_intent VALUES (%s,'late',%s,%s,'amd64',999,1,%s)", (ORG, CONSUMER, same, Jsonb(snapshot)))
        raise AssertionError("a stale provider pin was stored")
    except Exception as failure:
        assert "capability provider selection changed" in str(failure), failure
    print("PASS a required consumer re-enables the same release against the selected provider, and a stale pin is refused")

    history = listing()["history"]
    assert [(item["operation"], item["previous"], item["actorId"]) for item in history[:1]] == [("select", None, ACTOR)]
    assert {item["operation"] for item in history} == {"test", "select", "reset"}
    events = sql("SELECT action,target FROM registry_audit_outbox WHERE organization=%s ORDER BY occurred_at", (ORG,))
    pair = f"{CAPABILITY}:{MIRROR}"
    assert events[:5] == [("fp.registry.provider.testfailed", pair), ("fp.registry.provider.testpassed", pair),
                          ("fp.registry.provider.testpassed", pair), ("fp.registry.provider.select", pair),
                          ("fp.registry.provider.reset", CAPABILITY)], events
    assert len(events) == listing()["revision"]
    print("PASS every accepted change has one history entry and one Audit record, and refusals have none")

    # The owner is upgraded while the mirror is selected. A reset binds the owner again, so it meets the same conditions.
    withdraw(CONSUMER)
    activate(consumer(True, "3.0.0"))
    stateful = {"migration": "stateful", "exportContract": declaration["configurationSchema"],
                "importContract": declaration["configurationSchema"]}
    for version, code, offered, limits in (("2.0.0", "STATEFUL_MIGRATION_REQUIRED", "1.0.0", stateful),
                                           ("3.0.0", "CONSUMER_INCOMPATIBLE", "2.0.0", {})):
        withdraw(OWNER)
        activate(provider(OWNER, offered, version, **limits))
        refused(code, "reset")
        # Approved and not serving yet is refused too: it would bind as soon as it serves.
        withdraw(OWNER)
        approve(provider(OWNER, offered, version, **limits))
        refused(code, "reset")
        assert bound() == MIRROR and optional() == {MIRROR: "1.2.0"}
    # The way out: disable the owner, then reset. Enabling the owner again is a new reviewed approval.
    withdraw(OWNER)
    assert change("reset")[0] == 200
    assert bound() == (404, "CAPABILITY_UNAVAILABLE") and optional() == {}
    activate(provider(OWNER, "1.0.0", "4.0.0"))
    assert bound() == OWNER and optional() == {OWNER: "1.0.0"}
    print("PASS a reset to a stateful or incompatible owner is refused until that owner is disabled")

    # A consumer approved while a selection waits is part of what the selection is checked against. The approval holds
    # the organization's lock, as every approval does.
    withdraw(MIRROR)
    confirmed, _ = activate(provider(MIRROR, "1.2.0", "6.0.0", implements=CAPABILITY))
    assert change("test", MIRROR, confirmed)[0] == 200
    fitting, = sql("SELECT candidate FROM registry_approval WHERE organization=%s AND plugin=%s", (ORG, CONSUMER))[0]
    narrow = signed(consumer(True, "4.0.0", ">=1.0.0 <1.2.0"))
    before = listing()["revision"]
    answers = []
    with connect(urls["migration"]) as db:
        db.execute("SELECT FROM registry_organization WHERE organization=%s FOR UPDATE", (ORG,))
        selecting = threading.Thread(target=lambda: answers.append(change("select", MIRROR, confirmed, revision=before)))
        selecting.start()
        for _ in range(30):
            if sql("SELECT pid FROM pg_locks WHERE NOT granted"):
                break
            time.sleep(.1)
        else:
            raise AssertionError("the selection did not wait for the approval")
        db.execute("UPDATE registry_approval SET candidate=%s WHERE organization=%s AND plugin=%s", (narrow, ORG, CONSUMER))
    selecting.join()
    assert answers == [(409, {"code": "CONSUMER_INCOMPATIBLE"})], answers
    assert listing()["revision"] == before and bound() == OWNER
    sql("UPDATE registry_approval SET candidate=%s WHERE organization=%s AND plugin=%s", (fitting, ORG, CONSUMER))
    assert change("select", MIRROR, confirmed)[0] == 200
    assert bound() == MIRROR
    print("PASS a selection is checked against a consumer release approved while it waited")

    # The selection names a release. Each other release of the selected provider needs its own test and conditions.
    for version, code, limits in (("7.0.0", "SCOPE_UNSUPPORTED", {"scopes": ["installation"]}),
                                  ("8.0.0", "STATEFUL_MIGRATION_REQUIRED", stateful)):
        withdraw(MIRROR)
        newer, _ = activate(provider(MIRROR, "1.2.0", version, implements=CAPABILITY, **limits))
        assert bound() == (404, "CAPABILITY_UNAVAILABLE") and optional() == {}
        state = {item["capability"]: item for item in listing()["capabilities"]}[CAPABILITY]
        assert state["selected"] == MIRROR and not any(item["active"] for item in state["providers"])
        assert change("test", MIRROR, newer)[0] == 200
        refused(code, "select", MIRROR, newer)
        assert bound() == (404, "CAPABILITY_UNAVAILABLE")
    withdraw(MIRROR)
    upgraded, _ = activate(provider(MIRROR, "1.3.0", "9.0.0", implements=CAPABILITY))
    assert bound() == (404, "CAPABILITY_UNAVAILABLE") and optional() == {}
    refused("TEST_REQUIRED", "select", MIRROR, upgraded)
    # A required consumer cannot be planned against a release nobody selected.
    withdraw(CONSUMER)
    digest, generation = approve(consumer(False, "5.0.0"))
    catalog("intent", ORG, digest, "amd64", generation, "install-" + uuid.uuid4().hex, error="DEPENDENCY_MISSING")
    withdraw(CONSUMER)
    activate(consumer(True, "3.0.0"))
    assert change("test", MIRROR, upgraded)[0] == 200
    assert change("select", MIRROR, upgraded)[0] == 200
    refused("PROVIDER_UNCHANGED", "select", MIRROR, upgraded)
    assert bound() == MIRROR and optional() == {MIRROR: "1.3.0"}
    # Rolling back is a change of release too.
    withdraw(MIRROR)
    assert activate(provider(MIRROR, "1.2.0", "6.0.0", implements=CAPABILITY))[0] == confirmed
    assert bound() == (404, "CAPABILITY_UNAVAILABLE") and optional() == {}
    refused("TEST_REQUIRED", "select", MIRROR, confirmed)
    assert change("test", MIRROR, confirmed)[0] == 200
    assert change("select", MIRROR, confirmed)[0] == 200
    assert bound() == MIRROR and optional() == {MIRROR: "1.2.0"}
    print("PASS an upgrade or rollback of the selected provider binds nothing until that release is tested and selected")

    # The administrator sees before an upgrade which capabilities it interrupts.
    newer = signed(provider(MIRROR, "1.4.0", "10.0.0", implements=CAPABILITY))
    sql("INSERT INTO registry_admission VALUES (%s,%s,'amd64',%s) ON CONFLICT DO NOTHING", (ORG, newer, ACTOR))
    body = json.dumps({"organization": ORG, "actor": ACTOR, "operation": "upgrade"}).encode()
    status, upgrades = post("catalog/install", body, ADMIN, "provider-admin", "registry:catalog-admin", "catalog-install",
                            hashlib.sha256(body).hexdigest())
    assert status == 200, upgrades
    assert {item["candidate"]: item["reselection"] for item in upgrades["packages"]}[newer] == [CAPABILITY], upgrades
    print("PASS an upgrade of the selected provider names the capability that needs a new selection")

    # An update of several packages is refused as a whole before any is retired.
    def group(*staged, generation=None, error=None):
        current, = sql("SELECT generation FROM registry_organization WHERE organization=%s", (ORG,))[0]
        catalog("check-replacement-selections", ORG, "amd64", current if generation is None else generation,
                *(f"{plugin}={digest}" for plugin, digest in staged), error=error)

    requiring = signed(consumer(False, "6.0.0"))
    group((MIRROR, newer))
    group((CONSUMER, requiring))
    group((MIRROR, newer), (CONSUMER, requiring), error="PROVIDER_RESELECTION_REQUIRED")
    # MIRROR's selected release offers 1.2.0. Only a required range counts, and only of a package that will run.
    ahead = signed(consumer(False, "7.0.0", wanted=">=2.0.0 <3.0.0"))
    group((CONSUMER, ahead), error="CONSUMER_INCOMPATIBLE")
    group((MIRROR, confirmed), (CONSUMER, ahead), error="CONSUMER_INCOMPATIBLE")
    group((CONSUMER, signed(consumer(True, "8.0.0", wanted=">=2.0.0 <3.0.0"))))
    withdraw(CONSUMER)
    activate(consumer(False, "5.0.0"))
    group((MIRROR, newer), (CONSUMER, ""))
    group((MIRROR, ""), error="PROVIDER_RESELECTION_REQUIRED")
    group((MIRROR, newer), error="PROVIDER_RESELECTION_REQUIRED")
    group((MIRROR, confirmed), (CONSUMER, requiring))
    group((MIRROR, confirmed), generation=0, error="STALE_GENERATION")
    group((CONSUMER, newer), error="CANDIDATE_UNKNOWN")
    withdraw(CONSUMER)
    activate(consumer(True, "3.0.0"))
    print("PASS an update that would leave a requiring application without its selected provider is refused beforehand")

    # A device protocol follows the selection. BOOKS is an application that owns its capability, as Contacts does. An
    # application cannot declare its data, so another provider can be selected only while BOOKS holds none.
    BOOKS, SHELF = "net.switch.books", "net.switch.shelf"

    def device(name="cards"):
        body = json.dumps({"organization": ORG, "name": name, "range": ">=1.0.0 <2.0.0"}).encode()
        status, reply = post("capabilities/provider", body, ROUTE, "provider-route", "registry:resolve-capability",
                             "capability", name)
        return reply["pluginId"] if status == 200 else (status, reply["code"])

    def cards(plugin, version="1.0.0", **limits):
        manifest = json.loads(json.dumps(provider(plugin, "1.0.0", version, **limits)).replace(plugin + ".data", plugin + ".cards"))
        if plugin == BOOKS:
            manifest.update(category="application", frontend=copy.deepcopy(package(plugin)["frontend"]))
            manifest.pop("providerDeclarations")
        return manifest

    def choose(operation, plugin=None, candidate=None, error=None, capability=BOOKS + ".cards"):
        status, reply = administer({"operation": operation, "capability": capability, "requestId": str(uuid.uuid4()),
            "revision": listing()["revision"], **({"pluginId": plugin, "candidate": candidate} if plugin else {})})
        assert (status, reply.get("code")) == ((409, error) if error else (200, None)), reply

    shelf, _ = activate(cards(SHELF, implements=BOOKS + ".cards"))
    activate(cards(BOOKS))
    assert device() == BOOKS
    choose("test", SHELF, shelf)
    choose("select", SHELF, shelf, error="STATEFUL_MIGRATION_REQUIRED")
    withdraw(BOOKS)
    assert device() == (404, "CAPABILITY_UNAVAILABLE")
    choose("select", SHELF, shelf)
    assert device() == SHELF
    activate(cards(BOOKS))
    assert device() == SHELF
    # A selection for another capability with the same last word is not the protocol's: no application provides it.
    absent, other = "net.absent.thing.cards", "net.switch.other"
    unrelated, _ = activate(cards(other, implements=absent))
    choose("test", other, unrelated, capability=absent)
    choose("select", other, unrelated, capability=absent)
    assert device() == SHELF
    withdraw(SHELF)
    activate(cards(SHELF, "2.0.0", implements=BOOKS + ".cards"))
    assert device() == (404, "CAPABILITY_UNAVAILABLE")
    choose("reset", error="STATEFUL_MIGRATION_REQUIRED")
    withdraw(BOOKS)
    choose("reset")
    activate(cards(BOOKS))
    assert device() == BOOKS
    print("PASS a device protocol is served by the selected provider, and by nobody while that runs another release")

    # The page says so while the Registry does not know the application that owns a device protocol's capability.
    SYNC, LATER = "net.switch.sync", "net.switch.later"
    protocol = LATER + ".carddav"

    def unserved():
        return {item["capability"]: item["devicesUnserved"] for item in listing()["capabilities"]}

    sync, _ = activate(cards(SYNC, implements=protocol))
    choose("test", SYNC, sync, capability=protocol)
    assert not any(unserved().values())
    choose("select", SYNC, sync, capability=protocol)
    assert [capability for capability, missing in unserved().items() if missing] == [protocol]
    assert device("carddav") == (404, "CAPABILITY_UNAVAILABLE")
    owner = package(LATER)
    owner["capabilities"]["provided"] = [{**base["capabilities"]["provided"][0], "id": protocol, "version": "1.0.0"}]
    signed(owner)
    assert not any(unserved().values()) and device("carddav") == SYNC
    choose("reset", capability=protocol)
    withdraw(SYNC)
    print("PASS a selected provider of a device protocol is reported as not serving devices until the owner's package is known")

    # Audit accepts 128 characters: a longer pair is two events.
    long = "net.switch." + "m" * 60 + "." + "n" * 36
    distant, _ = activate({**provider(long, "1.0.0", implements=CAPABILITY), "name": "Long"})
    request = str(uuid.uuid4())
    assert change("test", long, distant, request=request)[0] == 200
    assert {row[0] for row in sql("SELECT target FROM registry_audit_outbox WHERE request_id=%s", (request,))} \
        == {CAPABILITY, long}
    withdraw(long)
    print("PASS the Audit record of a test or selection names the capability and the plugin, also when they are long")

    # The selected provider is upgraded to a stateful release: only a rollback or a completed purge helps.
    withdraw(MIRROR)
    _, plan = activate(provider(MIRROR, "1.2.0", "11.0.0", implements=CAPABILITY, **stateful))
    sql("INSERT INTO registry_activation_history (organization,plugin,candidate,architecture,request_id) "
        "VALUES (%s,%s,%s,'amd64',%s) ON CONFLICT DO NOTHING", (ORG, MIRROR, plan["candidate"], plan["requestId"]))
    refused("STATEFUL_MIGRATION_REQUIRED", "reset")
    withdraw(MIRROR)
    assert activate(provider(MIRROR, "1.2.0", "6.0.0", implements=CAPABILITY))[0] == confirmed
    assert bound() == MIRROR
    assert change("reset")[0] == 200
    assert bound() == OWNER
    assert change("test", MIRROR, confirmed)[0] == 200
    assert change("select", MIRROR, confirmed)[0] == 200
    print("PASS a rollback to the selected release ends the refusal that a stateful upgrade caused")
    withdraw(MIRROR)
    _, plan = activate(provider(MIRROR, "1.2.0", "11.0.0", implements=CAPABILITY, **stateful))
    sql("INSERT INTO registry_activation_history (organization,plugin,candidate,architecture,request_id) "
        "VALUES (%s,%s,%s,'amd64',%s) ON CONFLICT DO NOTHING", (ORG, MIRROR, plan["candidate"], plan["requestId"]))
    withdraw(MIRROR)
    sql("INSERT INTO registry_uninstall (organization,request_id,plugin,target,generation,completed_at) "
        "SELECT organization,'gone',%s,'compose',generation,clock_timestamp() FROM registry_organization "
        "WHERE organization=%s", (MIRROR, ORG))
    refused("STATEFUL_MIGRATION_REQUIRED", "reset")
    sql("INSERT INTO registry_purge (organization,request_id,plugin,uninstall,plan,confirmation_hash,confirmed_at) "
        "VALUES (%s,'purge',%s,'gone','{}','fixture',clock_timestamp())", (ORG, MIRROR))
    refused("STATEFUL_MIGRATION_REQUIRED", "reset")
    sql("UPDATE registry_purge SET completed_at=clock_timestamp() WHERE organization=%s AND request_id='purge'", (ORG,))
    assert change("reset")[0] == 200
    assert bound() == OWNER and optional() == {OWNER: "1.0.0"}
    print("PASS a stateful release of the selected provider blocks a change after an uninstall, until its purge completes")

    # An application that offers an interface of the platform is selected without a provider declaration (PRD 0103).
    TEXT, ASSIST, RIVAL, WRITER = "fp.ai.text-generation", "net.switch.assist", "net.switch.rival", "net.switch.writer"
    published, = [item["versions"][0] for item in json.loads(Path("/contracts/services/interfaces.json").read_text())["interfaces"]
                  if item["id"] == TEXT]
    contract = {"path": "/contracts/text.json", "digest": published["digest"]}
    # The lookup for services reads the operations from the package store.
    (WORK / "blobs").mkdir(exist_ok=True)
    (WORK / "blobs" / published["digest"].removeprefix("sha256:")).write_bytes(
        (Path("/contracts/services") / published["contract"]).read_bytes())

    def assistant(plugin, version="1.0.0", offered="1.0.0", publisher="net.switch"):
        manifest = package(plugin, version)
        # It holds data, which does not matter here.
        manifest["services"][0]["storage"] = {"database": True}
        manifest.update(publisher=publisher)
        if offered:
            manifest["capabilities"]["provided"] = [{"id": plugin + ".text", "version": offered, "interface": TEXT,
                "route": manifest["registrations"]["routes"][0]["id"], "contract": contract}]
        return manifest

    def writer(version="1.0.0", providers="one", wanted=">=1.0.0 <2.0.0", optional=True):
        manifest = package(WRITER, version)
        manifest["capabilities"]["consumed"] = [{"id": TEXT, "range": wanted, "contract": contract, "optional": optional,
                                                 "providers": providers}]
        return manifest

    def listed():
        return next((item for item in listing()["capabilities"] if item["capability"] == TEXT), None)

    def serves(expected, status=None):
        """The page, the lookup by capability, the lookup for services and the optional bindings say the same."""
        page = listed()
        assert [item["pluginId"] for item in page["providers"] if item["active"]] == ([expected] if expected else []), page
        assert [item["status"] for item in page["consumers"]] == [status or ("available" if expected else "unavailable")], page
        assert bound(capability=TEXT) == (expected or (404, "CAPABILITY_UNAVAILABLE"))
        found = catalog("service-providers", ORG, WRITER, TEXT, 1)["providers"]
        assert [item["pluginId"] for item in found if item["selected"]] == ([expected] if expected else []), found
        rows = [row for row in catalog("optional-capabilities", ORG)["bindings"] if row["capability"] == TEXT]
        assert [row["pluginId"] for row in rows] == ([expected] if expected and not status else []), rows
        return page

    def uninstall(plugin, request, replacing=False):
        withdraw(plugin)
        sql("INSERT INTO registry_uninstall (organization,request_id,plugin,target,generation,completed_at,replacing) "
            "SELECT organization,%s,%s,'compose',generation,clock_timestamp(),%s FROM registry_organization "
            "WHERE organization=%s", (request, plugin, replacing, ORG))

    def pick(operation, plugin=None, candidate=None, error=None):
        choose(operation, plugin, candidate, error, TEXT)

    signed(writer("0.9.0", optional=False), unpublished=True)
    first, _ = activate(assistant(ASSIST))
    activate(writer("0.9.1", providers="many"))
    assert listed() is None, "an interface that nobody uses with one provider needs no selection"
    withdraw(WRITER)
    activate(writer())
    page = serves(None)
    assert page["interface"] and page["selected"] is None and [item["pluginId"] for item in page["providers"]] == [ASSIST]
    pick("select", ASSIST, first, error="TEST_REQUIRED")
    pick("reset", error="PROVIDER_UNCHANGED")
    pick("test", ASSIST, first)
    pick("select", ASSIST, first)
    page = serves(ASSIST)
    assert (page["selectedName"], page["testedVersion"], page["selectedServing"]) == (ASSIST, "1.0.0", True)
    rights = sql("SELECT grants FROM registry_approval WHERE organization=%s AND plugin=%s", (ORG, WRITER))
    print("PASS an application that offers an interface serves a use with one provider only once selected, and then everywhere")

    # An update, a rollback, a pause and a replacement by the platform keep the selection. The test stays that of the release.
    withdraw(ASSIST)
    page = serves(None)
    assert page["selected"] == ASSIST and not page["selectedServing"] and page["providers"] == []
    newer, _ = activate(assistant(ASSIST, "1.1.0"))
    page = serves(ASSIST)
    assert (page["testedVersion"], page["providers"][0]["packageVersion"], page["providers"][0]["test"]["current"]) == ("1.0.0", "1.1.0", False)
    pick("select", ASSIST, newer, error="PROVIDER_UNCHANGED")
    withdraw(ASSIST)
    assert activate(assistant(ASSIST))[0] == first
    serves(ASSIST)
    uninstall(ASSIST, "text-replaced", replacing=True)
    activate(assistant(ASSIST, "1.2.0"))
    serves(ASSIST)
    status, upgrades = post("catalog/install", body, ADMIN, "provider-admin", "registry:catalog-admin", "catalog-install",
                            hashlib.sha256(body).hexdigest())
    assert status == 200 and all(TEXT not in item["reselection"] for item in upgrades["packages"]), upgrades
    print("PASS the selection of an application follows updates and rollbacks, and the page names the release that was tested")

    # A release without the interface, or with another major version, serves nobody. A second application does not step in.
    rival, _ = activate(assistant(RIVAL))
    for version, offered in (("1.3.0", None), ("2.0.0", "2.0.0")):
        withdraw(ASSIST)
        activate(assistant(ASSIST, version, offered), unpublished=offered == "2.0.0")
        page = serves(None)
        assert page["selected"] == ASSIST and page["selectedServing"]
    withdraw(ASSIST)
    activate(assistant(ASSIST, "1.2.0"))
    serves(ASSIST)
    # The range of the application that uses it must fit as well.
    withdraw(WRITER)
    activate(writer("1.1.0", wanted=">=1.0.0-dev.1 <1.0.1"))
    serves(ASSIST)
    pick("test", RIVAL, rival)
    pick("select", RIVAL, rival)
    serves(RIVAL)
    pick("reset")
    page = serves(None)
    assert page["selected"] is None
    print("PASS a selected application that no longer offers the interface is not replaced by another one, and a reset leaves none")

    # A new installation asks again, also for the same release, and an uninstallation wins over a selection that waits.
    current, = [item["candidate"] for item in listed()["providers"] if item["pluginId"] == ASSIST]
    pick("test", ASSIST, current)
    pick("select", ASSIST, current)
    serves(ASSIST)
    uninstall(ASSIST, "text-gone")
    assert serves(None)["selected"] is None
    assert activate(assistant(ASSIST, "1.2.0"))[0] == current
    assert serves(None)["selected"] is None
    pick("select", ASSIST, current)
    serves(ASSIST)
    uninstall(ASSIST, "text-gone-again")
    pick("select", ASSIST, current, error="PROVIDER_UNAVAILABLE")
    print("PASS an uninstallation ends the selection, and the same package installed again is not selected")

    # Another publisher ends it for good, also when a rollback brings the first one back.
    activate(assistant(ASSIST, "1.2.0"))
    pick("select", ASSIST, current)
    withdraw(ASSIST)
    activate(assistant(ASSIST, "1.4.0", publisher="net.rival"))
    assert serves(None)["selected"] is None
    withdraw(ASSIST)
    assert activate(assistant(ASSIST, "1.2.0"))[0] == current
    assert serves(None)["selected"] is None
    print("PASS a release of another publisher ends the selection for good")

    # An update that wants to reach more of the network needs its own approval, whatever is selected.
    pick("select", ASSIST, current)
    curious = assistant(ASSIST, "1.5.0")
    curious["services"][0]["egressProfiles"] = ["models"]
    digest = signed(curious)
    withdraw(ASSIST)
    generation, = sql("SELECT generation FROM registry_organization WHERE organization=%s", (ORG,))[0]
    # As the administration records an approval: with the bindings of the network, here none.
    approval = json.loads((WORK / "approval.json").read_text())
    (WORK / "approval.json").write_text(json.dumps({**approval, "inputs": {}}))
    catalog("approve", ORG, digest, "amd64", generation, WORK / "approval.json", error="EGRESS_BINDING_REQUIRED")
    assert serves(None)["selected"] == ASSIST
    activate(assistant(ASSIST, "1.2.0"))
    serves(ASSIST)
    # Nor does a selection change what any application may do.
    assert sql("SELECT grants FROM registry_approval WHERE organization=%s AND plugin=%s", (ORG, WRITER)) == rights
    assert [row[0] for row in sql("SELECT DISTINCT action FROM registry_audit_outbox WHERE target LIKE %s ORDER BY 1", (TEXT + "%",))] \
        == ["fp.registry.provider.reset", "fp.registry.provider.select", "fp.registry.provider.testpassed"]
    print("PASS a selection gives no right, and an update with new network access still needs its own approval")
finally:
    registry.terminate()
    registry.wait()
