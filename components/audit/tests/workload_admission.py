"""Controller writer-key admission (PRD 0031 increment 3) against HTTPS and a real TLS PostgreSQL database.

The deployment controller admits and withdraws the Audit writer key of a workload whose manifest declares
`audit: true`. The admission row binds the key to `audit:write` and the fence's organization, and alone authorizes
that workload's writes. Platform issuers, other scopes, unbound bodies and workload callers are refused, and
withdrawal leaves a tombstone.
"""
from base64 import urlsafe_b64encode
from datetime import datetime, timezone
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
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
import psycopg

BASE = "https://localhost:8443"
ADMISSION = "/internal/v1/workload-keys"
CONTROLLER = "fp.deployment-controller"
ORG = "org-admission"


def encode(value):
    return urlsafe_b64encode(value).rstrip(b"=")


def database(role, fixture):
    password = Path("/fixture", fixture).read_text().strip()
    return f"postgresql://fp_audit_{role}:{password}@postgres/fp_audit?sslmode=verify-full&sslrootcert=/fixture/ca.crt"


def pem(key):
    return key.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo).decode()


def token(key, claims, kid=None):
    header = {"alg": "EdDSA", "typ": "JWT", **({"kid": kid} if kid else {})}
    data = encode(json.dumps(header).encode()) + b"." + encode(json.dumps(claims).encode())
    return (data + b"." + encode(key.sign(data))).decode()


def main():
    executable = "/app/fp-audit"
    tls = ssl.create_default_context(cafile="/fixture/ca.crt")
    controller = Ed25519PrivateKey.generate()
    impostor = Ed25519PrivateKey.generate()
    writer = Ed25519PrivateKey.generate()
    workload = "fp.workload." + sha256(uuid4().bytes).hexdigest()
    with tempfile.TemporaryDirectory() as work:
        folder = Path(work)
        migration, runtime, trust_file = (folder / name for name in ("migration", "runtime", "trust.json"))
        migration.write_text(database("migration", "first-migration"))
        runtime.write_text(database("runtime", "first-runtime"))
        controller_pem = folder / "controller.pem"
        controller_pem.write_text(pem(controller))
        trust_file.write_text(json.dumps({CONTROLLER: {"keys": {"key-1": str(controller_pem)},
                                                        "scopes": ["audit:workload-admission"]}}))
        admin = dict(os.environ, FP_DATABASE_URL_FILE=str(migration))
        subprocess.run([executable, "migrate"], env=admin, check=True)
        subprocess.run([executable, "workload-key", "admit", "fixture", CONTROLLER, str(controller_pem)],
                       env=admin, check=True)

        refused = folder / "refused.json"
        refused.write_text(json.dumps({workload: {"public_key_file": str(controller_pem),
                                                  "scopes": ["audit:workload-admission"]}}))
        result = subprocess.run([executable], env=dict(os.environ, FP_DATABASE_URL_FILE=str(runtime),
                                FP_WORKLOAD_TRUST_FILE=str(refused)), capture_output=True, timeout=10)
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
            claims = {"iss": issuer, "sub": issuer, "aud": "fp.audit", "iat": now, "nbf": now, "exp": now + 5,
                      "jti": str(uuid4()), "scope": "audit:workload-admission", "organization_id": ORG,
                      "workload_key_digest": digest or sha256(raw).hexdigest(), **overrides}
            return call(ADMISSION, token(key, claims, kid), raw)

        def write(organization=ORG, key=writer, issuer=workload):
            event = {"id": str(uuid4()), "organizationId": organization, "actorId": issuer, "action": "test.write",
                     "outcome": "success", "target": str(uuid4()),
                     "occurredAt": datetime.now(timezone.utc).isoformat(), "requestId": str(uuid4())}
            now = int(time.time())
            proof = token(key, {"iss": issuer, "sub": issuer, "aud": "fp.audit", "iat": now, "nbf": now,
                                "exp": now + 5, "jti": str(uuid4()), "scope": "audit:write",
                                "organization_id": organization, "action": event["action"],
                                "target": event["target"], "event_id": event["id"]})
            return call("/api/v1/audit/records", proof, json.dumps(event).encode())[0]

        def rows(issuer):
            with psycopg.connect(migration.read_text()) as db:
                return db.execute("SELECT admitted_via, scopes, organization_id, withdrawn_at IS NOT NULL "
                                  "FROM workload_key_state WHERE issuer=%s ORDER BY admitted_at", (issuer,)).fetchall()

        admit = {"action": "admit", "issuer": workload, "scope": "audit:write", "publicKey": pem(writer)}
        env = dict(os.environ, FP_DATABASE_URL_FILE=str(runtime), FP_WORKLOAD_TRUST_FILE=str(trust_file))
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

                assert write() == 401
                for body in ({**admit, "issuer": "fp.identity"}, {**admit, "issuer": "fp.workload.abc"},
                             {**admit, "scope": "audit:read"}, {**admit, "scope": "audit:workload-admission"}):
                    status, reply = admission(body)
                    assert (status, reply["code"]) == (403, "WORKLOAD_KEY_REFUSED"), (body, status, reply)
                assert rows("fp.identity") == [] and rows(workload) == []
                print("PASS platform issuers, malformed workload issuers and other scopes are refused with no row")

                assert admission(admit, digest=sha256(b"other").hexdigest())[0] == 401
                assert admission(admit, key=impostor)[0] == 401
                assert admission(admit, key=writer, issuer=workload, kid=None)[0] == 401
                assert admission(admit, scope="audit:write")[0] == 401
                assert rows(workload) == []
                print("PASS an unbound body, an untrusted signer, a workload caller and a wrong proof scope are refused")

                status, reply = admission(admit)
                assert (status, reply) == (200, {"issuer": workload, "state": "admitted"}), (status, reply)
                assert rows(workload) == [("controller", ["audit:write"], ORG, False)]
                assert admission(admit)[0] == 200
                assert admission(admit, organization_id="org-other")[0] == 403
                print("PASS the controller admitted the writer key for its fence's organization only")

                assert write() == 201
                assert write(organization="org-other") == 401
                assert write(key=impostor) == 401
                print("PASS the admitted workload writes for its organization; another organization or key is refused")

                status, reply = admission({"action": "withdraw", "issuer": workload})
                assert (status, reply["withdrawn"]) == (200, 1), (status, reply)
                assert write() == 401
                status, reply = admission(admit)
                assert (status, reply["code"]) == (409, "WORKLOAD_KEY_WITHDRAWN"), (status, reply)
                assert rows(workload) == [("controller", ["audit:write"], ORG, True)]
                print("PASS withdrawal ends writes and keeps a tombstone that refuses re-admission")
            finally:
                process.terminate()
                process.wait(10)


if __name__ == "__main__":
    main()
