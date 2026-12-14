"""Seed real platform authorities and exercise the private ingress fixture."""
from hashlib import sha256
from http.client import HTTPSConnection, IncompleteRead
import json
import os
from pathlib import Path
import ssl
import shutil
import subprocess
import time
from tempfile import NamedTemporaryFile

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PrivateFormat, NoEncryption
from psycopg import connect

from forwarding import private_key, proof, public_key

STATE = Path("/live/state")
ORG = "org-live3"
PERMISSION = "org.fuzzypeanut.calendar.read"
ROUTE = "/api/v1/plugins/org.fuzzypeanut.calendar"


def save(filename, data):
    (STATE / filename).write_text(json.dumps(data))


def database(service, role, ordinal):
    password = Path(f"/fixture/{ordinal}-{role}").read_text().strip()
    return f"postgresql://fp_{service}_{role}:{password}@postgres/fp_{service}?sslrootcert=/fixture/ca.crt"


def cli(component, url, *args):
    with NamedTemporaryFile(mode="w") as credential:
        credential.write(url)
        credential.flush()
        return subprocess.check_output(
            [f"/live/bin/fp-{component}", *args],
            env=dict(os.environ, FP_DATABASE_URL_FILE=credential.name), text=True,
        ).strip()


def seed(route, workload_origin):
    identity = database("identity", "migration", "third")
    authz = database("authorization", "migration", "second")
    trust = json.loads((STATE / "identity-trust.json").read_text())
    for name, scope in (("ingress-auth", "identity:delegate"), ("ingress-provider", "identity:establish")):
        key = Ed25519PrivateKey.generate()
        public = public_key(key, STATE / f"{name}.pub")
        private_key(key, STATE / f"{name}.der", Encoding.DER)
        cli("identity", identity, "workload-key", "admit", "fixture", name, public)
        trust[name] = {"public_key_file": f"/state/{name}.pub", "scopes": [scope]}
    native_uninstall = os.environ.get("FP_TEST_LIVE_NATIVE_UNINSTALL") == "1"
    native_install = os.environ.get("FP_TEST_LIVE_NATIVE_INSTALL") == "1"
    browser = os.environ.get("FP_TEST_LIVE_BROWSER") == "1" or native_uninstall or native_install
    if browser:
        trust["ingress-auth"]["scopes"].append("identity:inspect")
    save("identity-trust.json", trust)
    actor = cli("identity", identity, "operator", "fixture", "create-user", "Ingress Fixture")
    for args in (("add-provider", "ingress", "urn:fp:ingress", "ingress-provider"),
                 ("link", "ingress", "fixture-user", actor), ("enable-provider", "ingress")):
        cli("identity", identity, "operator", "fixture", *args)
    key = Ed25519PrivateKey.generate()
    private_key(key, STATE / "ingress-delegation.pem", Encoding.PEM)
    public = public_key(key, STATE / "ingress-delegation.pub")
    cli("authorization", authz, "migrate")
    cli("authorization", authz, "workload-key", "admit", "fixture", "ingress-delegation", public)
    authz_trust = {
        "ingress-delegation": {"public_key_file": "/state/ingress-delegation.pub", "scopes": ["authorization:check"]}
    }
    if browser:
        authz_trust["ingress-auth"] = {"keys": {"key-1": "/state/ingress-auth.pub"},
                                       "scopes": ["authorization:list-organizations"]}
        cli("authorization", authz, "workload-key", "admit", "fixture", "ingress-auth", STATE / "ingress-auth.pub")
    save("ingress-authority-trust.json", authz_trust)
    permissions = [PERMISSION]
    if native_uninstall:
        permissions.extend(("platform.plugins.disable","platform.plugins.uninstall"))
    if native_uninstall and os.environ.get("FP_TEST_LIVE_PURGE") == "1":
        permissions.append("platform.plugins.purge")
    if native_install:
        permissions.extend(("platform.plugins.admit","platform.plugins.install","platform.plugins.disable"))
        if os.environ.get("FP_TEST_LIVE_NATIVE_RELEASES") == "1":
            permissions.extend(("platform.plugins.upgrade","platform.plugins.rollback","platform.plugins.enable"))
    save("ingress-ceiling.json", {"allow": permissions})
    policy = {"organization": {"allow": permissions}, "members": {actor: {"scopes": {"allow": permissions}}},
              "groups": {}, "entitlements": [{"actorId": actor, "effect": "allow", "action": PERMISSION,
                "resource": {"organizationId": ORG, "owner": "org.fuzzypeanut.calendar", "type": "platform.route",
                             "id": "calendar", "capabilityVersion": "1.0.0"}}]}
    if native_uninstall or native_install:
        for action in permissions[1:]:
            policy["entitlements"].append({"actorId":actor,"effect":"allow","action":action,
                "resource":{"organizationId":ORG,"owner":"fp.authorization","type":"platform.organization",
                            "id":ORG,"capabilityVersion":"1.0.0"}})
    save("ingress-policy.json", policy)
    cli("authorization", authz, "install-policy", "fixture", ORG, "0", str(STATE / "ingress-policy.json"))
    policy["entitlements"] = []
    save("ingress-deny.json", policy)
    (STATE / "authorization-url").write_text(
        database("authorization", "runtime", "second").replace("/fixture/", "/run/fp/"))
    key = Ed25519PrivateKey.from_private_bytes((STATE / "gateway.key").read_bytes())
    private_key(key, STATE / "ingress-registry.der", Encoding.DER)
    cfg = {"publicOrigin": "https://gateway:8446", "registry": {"origin": "https://client:8443", "caFile": "/state/ca.crt"},
           "identity": {"origin": "https://identity:8444", "caFile": "/state/ca.crt"},
           "authorization": {"origin": "https://authorization:8445", "caFile": "/state/ca.crt"},
           "registryKey": {"issuer": "gateway", "keyId": "key-1", "privateKeyFile": "/state/ingress-registry.der"},
           "identityKey": {"issuer": "ingress-auth", "keyId": "key-1", "privateKeyFile": "/state/ingress-auth.der"},
           "workloads": workload_bindings(route,workload_origin) if route else {}}
    if browser:
        cfg["sessionKey"] = cfg["membershipKey"] = cfg["identityKey"]
    gateway_files = ["ca.crt","ingress.json","ingress-auth.der","ingress-registry.der","activator-client.pem"]
    if native_uninstall or native_install:
        key = Ed25519PrivateKey.generate()
        private_key(key, STATE / "catalog-admin.der", Encoding.DER)
        public = public_key(key, STATE / "catalog-admin.pub")
        cli("registry",database("registry","migration","first"),"catalog","controller-key","admit-admin",
            "catalog-admin",ORG,"key-1",public)
        cfg.update({"administrationOnly":True,"applicationOrigin":"https://workspace.invalid",
            "registryCatalogKey":{"issuer":"catalog-admin","keyId":"key-1","privateKeyFile":"/state/catalog-admin.der"},
            "registryUninstallTarget":("kubernetes" if os.environ.get("FP_TEST_K3S") == "1" else "compose")
            if native_uninstall else None,
            "registryPackageAdmission":native_install})
        gateway_files.append("catalog-admin.der")
    trust["ingress-auth"]["keys"] = {"key-1": "/state/ingress-auth.pub"}
    save("identity-trust.json", trust)
    save("ingress.json", cfg)
    gateway_state = STATE / "gateway-state"
    gateway_state.mkdir(mode=0o700)
    for name in gateway_files:
        shutil.copyfile(STATE / name, gateway_state / name)
        (gateway_state / name).chmod(0o600)


def workload_bindings(route, origin):
    destination = route["destination"]
    return {destination["workloadIdentity"]:{
        "origin":origin,"caFile":"/state/ca.crt","clientIdentityFile":"/state/activator-client.pem",
        "candidate":destination["candidate"],"image":destination["image"]}}


def workspace(route, origin):
    cfg = json.loads((STATE/"ingress.json").read_text())
    cfg["publicOrigin"] = "https://workspace:8446"
    cfg["administrationOnly"] = False
    cfg.pop("registryCatalogKey")
    cfg["registryPackageAdmission"] = False
    cfg["workloads"] = workload_bindings(route,origin)
    (STATE/"gateway-state"/"workspace.json").write_text(json.dumps(cfg))


def enrollment_trust():
    """PRD 0031 increment 3: the controller may admit workload readiness keys, and no workload key is projected."""
    identity = database("identity", "migration", "third")
    from cryptography.hazmat.primitives.serialization import load_der_private_key
    public_key(load_der_private_key((STATE / "controller.key").read_bytes(), None), STATE / "controller.pem")
    cli("identity", identity, "workload-key", "admit", "fixture", "controller", STATE / "controller.pem")
    trust = json.loads((STATE / "identity-trust.json").read_text())
    assert not any(issuer.startswith("fp.workload.") for issuer in trust), "no workload key may be preconfigured"
    trust["controller"] = {"keys": {"key-1": "/state/controller.pem"}, "scopes": ["identity:workload-admission"]}
    save("identity-trust.json", trust)


def dynamic_workspace():
    """A workspace Gateway that knows no workload: routes come from the Registry's destination host and port."""
    cfg = json.loads((STATE/"ingress.json").read_text())
    cfg["publicOrigin"] = "https://workspace:8446"
    cfg["administrationOnly"] = False
    cfg.pop("registryCatalogKey")
    cfg["registryPackageAdmission"] = False
    cfg["workloads"] = {}
    cfg["workloadCaFile"] = "/state/ca.crt"
    cfg["workloadClientIdentityFile"] = "/state/activator-client.pem"
    (STATE/"gateway-state"/"workspace.json").write_text(json.dumps(cfg))


def issue_session():
    from cryptography.hazmat.primitives.serialization import load_der_private_key

    tls = ssl.create_default_context(cafile="/fixture/ca.crt")
    key = load_der_private_key((STATE / "ingress-provider.der").read_bytes(), None)
    assertion = proof(key, iss="ingress-provider", sub="fixture-user", scope="identity:establish",
                      provider_id="ingress", upstream_issuer="urn:fp:ingress")
    identity = HTTPSConnection("identity", 8444, context=tls, timeout=5)
    identity.request("POST", "/internal/v1/identity/sessions", headers={"Authorization": "Bearer " + assertion})
    issued = identity.getresponse()
    assert issued.status == 201, issued.status
    handle = json.loads(issued.read())["handle"]
    identity.close()
    return handle


def verify():
    tls = ssl.create_default_context(cafile="/fixture/ca.crt")
    cookie = {"Cookie": "__Host-fp_session=" + issue_session(), "X-FP-Organization": ORG}
    gateway = HTTPSConnection("gateway", 8446, context=tls, timeout=5)
    gateway.request("GET", ROUTE, headers={"X-FP-Organization": ORG})
    assert gateway.getresponse().status == 401
    gateway.close()
    gateway.request("GET", ROUTE, headers=cookie)
    response = gateway.getresponse()
    assert response.status == 200, response.status
    assert response.read(15) == b"data: deployed\n"
    started = time.monotonic()
    authz = database("authorization", "migration", "second")
    cli("authorization", authz, "install-policy", "fixture", ORG, "1", str(STATE / "ingress-deny.json"))
    try:
        while response.read(15):
            assert time.monotonic() - started < 5
    except IncompleteRead:
        pass
    ended = time.time()
    elapsed = time.monotonic() - started
    gateway.close()
    with connect(authz) as db:
        committed = db.execute("SELECT pg_xact_commit_timestamp(xmin) FROM organization_policy WHERE organization_id=%s",
                               (ORG,)).fetchone()[0].timestamp()
    assert 0 <= ended - committed < 5
    gateway.request("GET", ROUTE, headers=cookie)
    assert gateway.getresponse().status == 403
    gateway.close()
    print(f"PASS authenticated ingress reached deployed application and terminated active stream {(ended-committed)*1000:.1f} ms "
          f"after commit, {elapsed*1000:.1f} ms after invocation")
