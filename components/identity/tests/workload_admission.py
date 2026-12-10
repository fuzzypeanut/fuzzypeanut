"""Controller workload-key admission (PRD 0031 increment 3) against HTTPS and a real TLS PostgreSQL database.

The deployment controller admits and withdraws readiness keys of fp.workload.* issuers through the signed API. A
workload it enrolled has no bundle entry: its admission row alone authorizes readiness. Platform issuers, other
scopes, unbound bodies, workload callers and replays are refused, and withdrawal leaves a tombstone.
"""
from base64 import urlsafe_b64encode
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
READINESS = "/internal/v1/identity/workloads/readiness-proof"
CONTROLLER = "fp.deployment-controller"


def encode(value):
    return urlsafe_b64encode(value).rstrip(b"=")


def database(role, fixture):
    password = Path("/fixture", fixture).read_text().strip()
    return f"postgresql://fp_identity_{role}:{password}@postgres/fp_identity?sslmode=verify-full&sslrootcert=/fixture/ca.crt"


def pem(key):
    return key.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo).decode()


def token(key, claims, kid=None):
    header = {"alg": "EdDSA", "typ": "JWT", **({"kid": kid} if kid else {})}
    data = encode(json.dumps(header).encode()) + b"." + encode(json.dumps(claims).encode())
    return (data + b"." + encode(key.sign(data))).decode()


def main():
    executable = "/app/fp-identity"
    tls = ssl.create_default_context(cafile="/fixture/ca.crt")
    controller = Ed25519PrivateKey.generate()
    impostor = Ed25519PrivateKey.generate()
    workload_key = Ed25519PrivateKey.generate()
    workload = "fp.workload." + sha256(uuid4().bytes).hexdigest()
    with tempfile.TemporaryDirectory() as work:
        folder = Path(work)
        migration, runtime, trust_file = (folder / name for name in ("migration", "runtime", "trust.json"))
        migration.write_text(database("migration", "first-migration"))
        runtime.write_text(database("runtime", "first-runtime"))
        controller_pem = folder / "controller.pem"
        controller_pem.write_text(pem(controller))
        trust_file.write_text(json.dumps({CONTROLLER: {"keys": {"key-1": str(controller_pem)},
                                                        "scopes": ["identity:workload-admission"]}}))
        admin = dict(os.environ, FP_DATABASE_URL_FILE=str(migration))
        subprocess.run([executable, "migrate"], env=admin, check=True)
        subprocess.run([executable, "workload-key", "admit", "fixture", CONTROLLER, str(controller_pem)],
                       env=admin, check=True)

        # A workload may never hold the admission scope, and the scope is held alone.
        for entry in ({workload: {"public_key_file": str(controller_pem), "scopes": ["identity:workload-admission"]}},
                      {CONTROLLER: {"public_key_file": str(controller_pem),
                                    "scopes": ["identity:workload-admission", "identity:inspect"]}}):
            refused = folder / "refused.json"
            refused.write_text(json.dumps(entry))
            result = subprocess.run([executable], env=dict(os.environ, FP_DATABASE_URL_FILE=str(runtime),
                                    FP_WORKLOAD_TRUST_FILE=str(refused)), capture_output=True, timeout=10)
            assert result.returncode != 0, result
        print("PASS a trust bundle giving a workload, or a mixed entry, the admission scope is refused at startup")

        def call(path, proof, body, raw=None):
            data = raw if raw is not None else json.dumps(body, separators=(",", ":")).encode()
            req = Request(BASE + path, data=data, method="POST",
                          headers={"Authorization": f"Bearer {proof}", "Content-Type": "application/json"})
            try:
                with urlopen(req, context=tls, timeout=5) as response:
                    return response.status, json.load(response)
            except HTTPError as response:
                return response.status, json.load(response)

        def admission(body, *, key=controller, issuer=CONTROLLER, kid="key-1", digest=None, **overrides):
            raw = json.dumps(body, separators=(",", ":")).encode()
            now = int(time.time())
            claims = {"iss": issuer, "sub": issuer, "aud": "fp.identity", "iat": now, "nbf": now, "exp": now + 5,
                      "jti": str(uuid4()), "scope": "identity:workload-admission",
                      "workload_key_digest": digest or sha256(raw).hexdigest(), **overrides}
            proof = token(key, claims, kid)
            return call(ADMISSION, proof, None, raw), proof, raw

        def readiness(key=workload_key, issuer=workload):
            challenge = str(uuid4())
            now = int(time.time())
            proof = token(key, {"iss": issuer, "sub": issuer, "aud": "fp.identity", "iat": now, "nbf": now,
                                "exp": now + 5, "jti": challenge, "scope": "identity:workload-readiness"})
            return call(READINESS, proof, {"workload": issuer, "challenge": challenge})

        def rows(issuer):
            with psycopg.connect(migration.read_text()) as db:
                return db.execute("SELECT admitted_via, scopes, withdrawn_at IS NOT NULL FROM workload_key_state "
                                  "WHERE issuer=%s ORDER BY admitted_at", (issuer,)).fetchall()

        admit = {"action": "admit", "issuer": workload, "scope": "identity:workload-readiness",
                 "publicKey": pem(workload_key)}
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

                assert readiness()[0] == 401
                print("PASS a workload key without admission is refused")

                for body, code in (
                    ({**admit, "issuer": "fp.gateway"}, "WORKLOAD_KEY_REFUSED"),
                    ({**admit, "issuer": "fp.workload." + "A" * 64}, "WORKLOAD_KEY_REFUSED"),
                    ({**admit, "issuer": "fp.workload.abc"}, "WORKLOAD_KEY_REFUSED"),
                    ({**admit, "scope": "identity:delegate"}, "WORKLOAD_KEY_REFUSED"),
                    ({**admit, "scope": "identity:workload-admission"}, "WORKLOAD_KEY_REFUSED"),
                ):
                    (status, reply), _, _ = admission(body)
                    assert (status, reply["code"]) == (403, code), (body, status, reply)
                assert rows("fp.gateway") == [] and rows(workload) == []
                print("PASS platform issuers, malformed workload issuers and other scopes are refused with no row")

                (status, _), _, _ = admission(admit, digest=sha256(b"other").hexdigest())
                assert status == 401
                (status, _), _, _ = admission(admit, key=impostor)
                assert status == 401
                (status, _), _, _ = admission(admit, key=workload_key, issuer=workload, kid=None)
                assert status == 401
                (status, _), _, _ = admission(admit, scope="identity:workload-readiness")
                assert status == 401
                assert rows(workload) == []
                print("PASS an unbound body, an untrusted signer, a workload caller and a wrong proof scope are refused")

                (status, reply), proof, raw = admission(admit)
                assert (status, reply) == (200, {"issuer": workload, "state": "admitted"}), (status, reply)
                assert call(ADMISSION, proof, None, raw)[0] == 409
                assert rows(workload) == [("controller", ["identity:workload-readiness"], False)]
                (status, reply), _, _ = admission(admit)
                assert (status, reply["state"]) == (200, "admitted")
                print("PASS the controller admitted the readiness key once; a replayed proof is refused")

                status, reply = readiness()
                assert status == 200 and reply["workload"] == workload, (status, reply)
                assert readiness(key=impostor)[0] == 401
                print("PASS readiness verified with the admission row alone; another key for the issuer is refused")

                with psycopg.connect(runtime.read_text()) as db:
                    try:
                        db.execute("INSERT INTO workload_key_state (issuer,public_key,admitted_at,admitted_via,scopes) "
                                   "VALUES ('fp.gateway','x',now(),'operator',NULL)")
                        raise AssertionError("runtime wrote workload_key_state")
                    except psycopg.errors.InsufficientPrivilege:
                        db.rollback()
                with psycopg.connect(runtime.read_text()) as db:
                    assert db.execute("SELECT admit_controller_workload_key('fp.gateway',%s,"
                                      "'identity:workload-readiness','fixture')",
                                      ("x",)).fetchone() == ("INVALID",)
                print("PASS the runtime role reaches the table only through the pattern-checked functions")

                (status, reply), _, _ = admission({"action": "withdraw", "issuer": workload})
                assert (status, reply["withdrawn"]) == (200, 1), (status, reply)
                assert readiness()[0] == 401
                (status, reply), _, _ = admission(admit)
                assert (status, reply["code"]) == (409, "WORKLOAD_KEY_WITHDRAWN"), (status, reply)
                assert rows(workload) == [("controller", ["identity:workload-readiness"], True)]
                (status, reply), _, _ = admission({"action": "withdraw", "issuer": "fp.authorization"})
                assert (status, reply["code"]) == (403, "WORKLOAD_KEY_REFUSED")
                print("PASS withdrawal ends readiness and keeps a tombstone that refuses re-admission")

                operator_issuer = "fp.workload." + sha256(uuid4().bytes).hexdigest()
                operator_key = folder / "operator.pem"
                operator_key.write_text(pem(workload_key))
                subprocess.run([executable, "workload-key", "admit", "fixture", operator_issuer, str(operator_key)],
                               env=admin, check=True)
                (status, reply), _, _ = admission({**admit, "issuer": operator_issuer})
                assert (status, reply["code"]) == (409, "WORKLOAD_KEY_OPERATOR_OWNED"), (status, reply)
                (status, reply), _, _ = admission({"action": "withdraw", "issuer": operator_issuer})
                assert (status, reply["withdrawn"]) == (200, 0)
                assert rows(operator_issuer) == [("operator", None, False)]
                assert readiness(issuer=operator_issuer)[0] == 401
                print("PASS operator-admitted rows are neither taken over nor withdrawn, and still need their bundle entry")
            finally:
                process.terminate()
                process.wait(10)


if __name__ == "__main__":
    main()
