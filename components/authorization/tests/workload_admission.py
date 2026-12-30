"""Controller sharing-directory key admission (issue #125) against HTTPS and a real TLS PostgreSQL database.

The deployment controller admits the readiness key of each workload it enrolls, bound to the plugin and organization
of the workload's fence. A sharing admission entry without an issuer then admits every such workload of the plugin
that owns the entry's route, so a Shell re-enable, whose new request gives the plugin a new workload identity, keeps
its directory access with no operator step. Platform issuers, other scopes, unbound bodies, workload callers and other
plugins or organizations are refused, and withdrawal ends access and leaves a tombstone.
"""
from base64 import urlsafe_b64decode, urlsafe_b64encode
from hashlib import sha256
import json
import os
from pathlib import Path
import ssl
import subprocess
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from uuid import uuid4

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat, PublicFormat
import psycopg

BASE = "https://localhost:8443"
CONTROLLER = "fp.deployment-controller"
DELEGATE = "owner-delegate"
ORG = "household"
PLUGIN = "org.fuzzypeanut.calendar"
ACTION = "org.fuzzypeanut.calendar.personal"
# The controller asks for the first; the admission adds the second (PRD 0098).
SCOPES = ("authorization:sharing-directory", "authorization:application-access", "authorization:service-call",
          "authorization:service-check")
ROUTE = {"organizationId": ORG, "owner": PLUGIN, "type": "platform.route", "id": "personal",
         "capabilityVersion": "1.0.0"}


def encode(value):
    return urlsafe_b64encode(value).rstrip(b"=")


def database(role):
    password = Path("/fixture", f"first-{role}").read_text().strip()
    return (f"postgresql://fp_authorization_{role}:{password}@postgres/fp_authorization"
            "?sslmode=verify-full&sslrootcert=/fixture/ca.crt")


def pem(key):
    return key.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo).decode()


def token(key, claims, kid=None):
    header = {"alg": "EdDSA", "typ": "JWT", **({"kid": kid} if kid else {})}
    data = encode(json.dumps(header).encode()) + b"." + encode(json.dumps(claims).encode())
    return (data + b"." + encode(key.sign(data))).decode()


def workload_identity():
    return "fp.workload." + sha256(uuid4().bytes).hexdigest()


def main():
    executable = "/app/fp-authorization"
    tls = ssl.create_default_context(cafile="/fixture/ca.crt")
    controller, delegate, impostor = (Ed25519PrivateKey.generate() for _ in range(3))
    installed, reenabled, mail = (Ed25519PrivateKey.generate() for _ in range(3))
    first, second, mail_workload = workload_identity(), workload_identity(), workload_identity()
    actor = str(uuid4())
    with tempfile.TemporaryDirectory() as work:
        folder = Path(work)
        (folder / "migration").write_text(database("migration"))
        (folder / "runtime").write_text(database("runtime"))
        for name, key in (("controller", controller), ("delegate", delegate)):
            (folder / f"{name}.pem").write_text(pem(key))
        trust = folder / "trust.json"
        trust.write_text(json.dumps({
            CONTROLLER: {"keys": {"key-1": str(folder / "controller.pem")}, "scopes": ["authorization:workload-admission"]},
            DELEGATE: {"keys": {"default": str(folder / "delegate.pem")}, "scopes": ["authorization:check"]}}))
        (folder / "ceiling.json").write_text(json.dumps({"allow": [ACTION]}))
        (folder / "policy.json").write_text(json.dumps({
            "organization": {"allow": [ACTION]}, "groups": {"members": {}},
            "members": {actor: {"groupIds": ["members"], "scopes": {"allow": [ACTION]}}},
            "entitlements": [{"groupId": "members", "action": ACTION, "resource": ROUTE, "effect": "allow"}],
            "sharing_directory": {"visibleMemberGroups": ["members"], "visibleGroups": {"members": "Members"}}}))
        # The installer's entry for Calendar: no issuer, so it follows the plugin's controller-enrolled workloads.
        (folder / "sharing-admission.json").write_text(json.dumps([
            {"route": ROUTE, "action": ACTION, "resourceType": "calendar", "groupIds": ["members"]}]))
        (folder / "identity.key").write_bytes(Ed25519PrivateKey.generate().private_bytes(
            Encoding.PEM, PrivateFormat.PKCS8, NoEncryption()))
        (folder / "cursor.key").write_bytes(os.urandom(32))
        admin = dict(os.environ, FP_DATABASE_URL_FILE=str(folder / "migration"))
        subprocess.run([executable, "migrate"], env=admin, check=True)
        for name in (CONTROLLER, DELEGATE):
            file = folder / ("controller.pem" if name == CONTROLLER else "delegate.pem")
            subprocess.run([executable, "workload-key", "admit", "fixture", name, str(file)], env=admin, check=True)
        subprocess.run([executable, "install-policy", "fixture", ORG, "0", str(folder / "policy.json")],
                       env=admin, check=True)

        refused = folder / "refused.json"
        refused.write_text(json.dumps({first: {"public_key_file": str(folder / "controller.pem"),
                                               "scopes": ["authorization:workload-admission"]}}))
        base = dict(os.environ, FP_DATABASE_URL_FILE=str(folder / "runtime"),
                    FP_INSTALLATION_CEILING_FILE=str(folder / "ceiling.json"))
        result = subprocess.run([executable], env=dict(base, FP_WORKLOAD_TRUST_FILE=str(refused)),
                                capture_output=True, timeout=10)
        assert result.returncode != 0, result
        print("PASS a trust bundle giving a workload the admission scope is refused at startup")

        def call(path, proof, raw):
            req = Request(BASE + path, data=raw, method="POST",
                          headers={"Authorization": f"Bearer {proof}", "Content-Type": "application/json"})
            try:
                with urlopen(req, context=tls, timeout=5) as response:
                    return response.status, json.load(response)
            except HTTPError as response:
                return response.status, json.load(response)

        def admission(body, *, key=controller, issuer=CONTROLLER, kid="key-1", digest=None, **overrides):
            raw = json.dumps(body, separators=(",", ":")).encode()
            now = int(time.time())
            claims = {"iss": issuer, "sub": issuer, "aud": "fp.authorization", "iat": now, "nbf": now, "exp": now + 5,
                      "jti": str(uuid4()), "scope": "authorization:workload-admission", "organization_id": ORG,
                      "workload_key_digest": digest or sha256(raw).hexdigest(), **overrides}
            return call("/internal/v1/workload-keys", token(key, claims, kid), raw)

        def admit(identity, key, plugin=PLUGIN, **overrides):
            return {"action": "admit", "issuer": identity, "scope": "authorization:sharing-directory",
                    "publicKey": pem(key), "pluginId": plugin, **overrides}

        def lookup(identity, key, organization=ORG):
            """What Calendar sends: the member's route delegation and its own body-bound workload proof."""
            now = int(time.time())
            route = {**ROUTE, "organizationId": organization}
            delegation = token(delegate, {
                "iss": DELEGATE, "sub": actor, "aud": "fp.authorization", "iat": now, "nbf": now, "exp": now + 5,
                "jti": str(uuid4()), "scope": "authorization:check", "organization_id": organization,
                "action": ACTION, "resource_owner": PLUGIN, "resource_type": "platform.route",
                "resource_id": "personal", "capability_version": "1.0.0"}, "default")
            body = json.dumps({"delegation": delegation, "check": {"organizationId": organization, "action": ACTION,
                               "resource": route}, "resourceType": "calendar", "resourceId": str(uuid4()),
                               "operation": {"kind": "validate", "recipient": {"kind": "group", "id": "members"}}}
                              ).encode()
            delegation_id = json.loads(claims_of(delegation))["jti"]
            proof = token(key, {"iss": identity, "sub": identity, "aud": "fp.authorization", "iat": now, "nbf": now,
                                "exp": now + 5, "jti": str(uuid4()), "scope": "authorization:sharing-directory",
                                "delegation_id": delegation_id,
                                "command_digest": encode(sha256(body).digest()).decode()})
            return call("/api/v1/authorization/sharing-directory", proof, body)

        def rows(identity):
            with psycopg.connect(database("migration")) as db:
                return db.execute("SELECT admitted_via, scopes, organization_id, plugin_id, withdrawn_at IS NOT NULL "
                                  "FROM workload_key_state WHERE issuer=%s ORDER BY admitted_at", (identity,)).fetchall()

        env = dict(base, FP_WORKLOAD_TRUST_FILE=str(trust),
                   FP_SHARING_DIRECTORY_ADMISSION_FILE=str(folder / "sharing-admission.json"),
                   # A group recipient needs no Identity projection, so the origin is never contacted.
                   FP_SHARING_IDENTITY_ORIGIN="https://identity.invalid/", FP_SHARING_IDENTITY_CA_FILE="/fixture/ca.crt",
                   FP_SHARING_IDENTITY_KEY_FILE=str(folder / "identity.key"),
                   FP_SHARING_CURSOR_KEY_FILE=str(folder / "cursor.key"))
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

                assert lookup(first, installed)[0] == 403
                for body in (admit("fp.authorization", installed), admit("fp.workload.abc", installed),
                             admit(first, installed, scope="authorization:check"),
                             admit(first, installed, scope="authorization:workload-admission"),
                             admit(first, installed, plugin="not a plugin")):
                    status, reply = admission(body)
                    assert (status, reply["code"]) == (403, "WORKLOAD_KEY_REFUSED"), (body, status, reply)
                assert rows("fp.authorization") == [] and rows(first) == []
                print("PASS platform issuers, malformed issuers or plugins and other scopes are refused with no row")

                assert admission(admit(first, installed), digest=sha256(b"other").hexdigest())[0] == 401
                assert admission(admit(first, installed), key=impostor)[0] == 401
                assert admission(admit(first, installed), key=installed, issuer=first, kid=None)[0] == 401
                assert admission(admit(first, installed), scope="authorization:check")[0] == 401
                assert rows(first) == []
                print("PASS an unbound body, an untrusted signer, a workload caller and a wrong proof scope are refused")

                status, reply = admission(admit(first, installed))
                assert (status, reply) == (200, {"issuer": first, "state": "admitted"}), (status, reply)
                assert rows(first) == [("controller", [*SCOPES], ORG, PLUGIN, False)]
                assert admission(admit(first, installed))[0] == 200
                assert admission(admit(first, installed), organization_id="other")[0] == 403
                assert admission(admit(first, installed, plugin="org.fuzzypeanut.mail"))[0] == 403
                print("PASS the controller admitted the key for its fence's organization and plugin only")

                assert lookup(first, installed) == (200, {"eligible": True}), lookup(first, installed)
                assert lookup(first, impostor)[0] == 403
                assert lookup(first, installed, organization="other")[0] == 403
                assert admission(admit(mail_workload, mail, plugin="org.fuzzypeanut.mail"))[0] == 200
                assert lookup(mail_workload, mail)[0] == 403
                print("PASS the enrolled workload uses its own plugin's directory admission; another key, "
                      "organization or plugin is refused")

                # A Shell disable withdraws the workload; the re-enable's new request enrolls a new workload identity.
                status, reply = admission({"action": "withdraw", "issuer": first})
                assert (status, reply["withdrawn"]) == (200, 1), (status, reply)
                assert lookup(first, installed)[0] == 403
                assert admission(admit(second, reenabled))[0] == 200
                assert lookup(second, reenabled) == (200, {"eligible": True})
                status, reply = admission(admit(first, installed))
                assert (status, reply["code"]) == (409, "WORKLOAD_KEY_WITHDRAWN"), (status, reply)
                assert rows(first) == [("controller", [*SCOPES], ORG, PLUGIN, True)]
                print("PASS after withdrawal and a new enrollment the re-enabled workload's lookup succeeds with the "
                      "unchanged admission file; the withdrawn key stays a tombstone")
            finally:
                process.terminate()
                process.wait(10)


def claims_of(jwt):
    part = jwt.split(".")[1]
    return urlsafe_b64decode(part + "=" * (-len(part) % 4))


if __name__ == "__main__":
    main()
