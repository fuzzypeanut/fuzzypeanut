"""Signed workload fixture for the real controller, Registry and Identity TLS paths."""
from base64 import urlsafe_b64encode
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from uuid import uuid4

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import (Encoding, NoEncryption, PrivateFormat, PublicFormat,
                                                          load_der_private_key)
from psycopg import connect


def verify(folder, tls, client_env, request, fence, identities, catalog, registry_url):
    identity = "/app/fp-identity"
    workload = identities["api"]
    keys, trust_bundle = {}, {}
    for service, principal in identities.items():
        key = Ed25519PrivateKey.generate()
        public = folder / f"workload-{service}.pem"
        public.write_bytes(key.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
        keys[principal] = key
        trust_bundle[principal] = {"public_key_file": str(public), "scopes": ["identity:workload-readiness"]}
    trust = folder / "identity-trust"
    trust.write_text(json.dumps(trust_bundle))

    def credential(role):
        password = Path(f"/fixture/second-{role}").read_text().strip()
        path = folder / f"identity-{role}-url"
        path.write_text(f"postgresql://fp_identity_{role}:{password}@postgres/fp_identity?sslrootcert=/fixture/ca.crt")
        return str(path)

    admin = dict(os.environ, FP_DATABASE_URL_FILE=credential("migration"))
    subprocess.run([identity, "migrate"], env=admin, check=True)
    for principal, entry in trust_bundle.items():
        subprocess.run([identity, "workload-key", "admit", "fixture", principal, entry["public_key_file"]],
                       env=admin, check=True)
    origin = "https://localhost:8444"
    service = dict(os.environ, FP_DATABASE_URL_FILE=credential("runtime"),
                   FP_WORKLOAD_TRUST_FILE=str(trust), FP_IDENTITY_LISTEN="127.0.0.1:8444")
    controller = dict(client_env, FP_IDENTITY_ORIGIN=origin, FP_IDENTITY_CA_FILE="/fixture/ca.crt")
    if os.environ.get("FP_TEST_GATEWAY") == "1":
        from forwarding import exercise, startup_config, public_key

        callers = startup_config(folder, trust_bundle, admin, service)
        stream_key = Ed25519PrivateKey.generate()
        stream_public = public_key(stream_key, folder / "stream.pub")
        trust_bundle[workload]["keys"] = {"stream":stream_public}
        trust.write_text(json.dumps(trust_bundle))
        subprocess.run([identity, "workload-key", "admit", "fixture", workload, stream_public], env=admin, check=True)

    def sign(challenge, principal=workload, *, streaming=False):
        now = int(time.time())
        header = {"alg": "EdDSA", "typ": "JWT"}
        if streaming:
            header["kid"] = "stream"
        claims = {"iss":principal, "sub":principal, "aud":"fp.identity", "scope":"identity:workload-readiness",
                  "iat":now, "nbf":now, "exp":now+5, "jti":challenge}

        def encode(data):
            return urlsafe_b64encode(data).rstrip(b"=")

        signed = b".".join(encode(json.dumps(value).encode()) for value in (header, claims))
        return (signed + b"." + encode((stream_key if streaming else keys[principal]).sign(signed))).decode()

    def command(challenge, target):
        return ["/app/fp-deployment-controller", "verify-workload-readiness",
                target, "org-a", request, fence, "api", challenge]

    def check(challenge, proof, target="compose", expected_error=None):
        result = subprocess.run(command(challenge, target), env=controller, input=proof, text=True, capture_output=True)
        assert result.returncode == int(expected_error is not None), result.stderr
        assert result.stderr.strip() == (expected_error or ""), result.stderr
        if expected_error is None:
            assert json.loads(result.stdout) == {"workload":workload, "challenge":challenge}

    with subprocess.Popen([identity], env=service) as process:
        try:
            for _ in range(80):
                assert process.poll() is None
                try:
                    with urlopen(origin+"/health/ready", context=tls, timeout=2) as ready:
                        if ready.status == 200:
                            break
                except URLError:
                    time.sleep(.05)
            else:
                raise AssertionError("readiness verification authority unavailable")
            challenge = str(uuid4())
            proof = sign(challenge)
            check(challenge, proof, target="kubernetes", expected_error="READINESS_DENIED")
            check(challenge, proof)
            check(challenge, proof, expected_error="READINESS_DENIED")
            activator = Ed25519PrivateKey.generate()
            activate_public, activate_private = (folder / name for name in ("activation-public", "activation-private"))
            activate_public.write_bytes(activator.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
            activate_private.write_bytes(activator.private_bytes(Encoding.DER, PrivateFormat.PKCS8, NoEncryption()))
            catalog("controller-key", "admit-activator", "activator", "org-a", "activator-key", activate_public)
            activation_env = dict(controller, FP_ACTIVATION_ISSUER="activator", FP_ACTIVATION_KEY_ID="activator-key",
                                  FP_ACTIVATION_PRIVATE_KEY_FILE=str(activate_private))

            gateway = Ed25519PrivateKey.generate()
            gateway_public = folder / "gateway-public"
            gateway_public.write_bytes(gateway.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
            catalog("controller-key", "admit-gateway", "gateway", "org-a", "gateway-key", gateway_public)
            route_prefix = "/api/v1/plugins/org.fuzzypeanut.calendar"

            def resolve_route(method, path, *, proof_method=None, role="gateway"):
                now = int(time.time())
                header = {"alg":"EdDSA", "typ":"JWT", "kid":"gateway-key" if role == "gateway" else "activator-key"}
                fields = {"iss":role, "sub":role, "aud":"fp.registry", "scope":"registry:resolve-route",
                          "org":"org-a","request":proof_method or method,"fence":sha256(path.encode()).hexdigest(),
                          "iat":now,"exp":now+5}
                signed = b".".join(urlsafe_b64encode(json.dumps(value).encode()).rstrip(b"=")
                                   for value in (header, fields))
                key = gateway if role == "gateway" else activator
                signature = urlsafe_b64encode(key.sign(signed)).rstrip(b"=")
                token = (signed+b"."+signature).decode()
                query = json.dumps({"organization":"org-a","method":method,"path":path}).encode()
                req = Request("https://localhost:8443/internal/v1/registry/routes/resolve", data=query,
                              headers={"Authorization":f"Bearer {token}","Content-Type":"application/json"})
                try:
                    with urlopen(req, context=tls, timeout=2) as result:
                        return result.status, json.load(result)
                except HTTPError as result:
                    return result.code, json.load(result)

            assert resolve_route("GET", route_prefix)[0] == 404
            assert resolve_route("GET", route_prefix, role="activator")[0] == 403

            def activate(environment, expected_error=None, subset=None):
                proofs = []
                for service, principal in (identities if subset is None else subset).items():
                    challenge = str(uuid4())
                    proofs.append({"service":service,"challenge":challenge,"proof":sign(challenge, principal)})
                result = subprocess.run(
                    ["/app/fp-deployment-controller", "activate-workloads", "compose", "org-a", request, fence],
                    env=environment, input=json.dumps(proofs), capture_output=True, text=True)
                assert result.returncode == int(expected_error is not None), result.stderr
                assert result.stderr.strip() == (expected_error or ""), result.stderr
                if expected_error is None:
                    assert json.loads(result.stdout) == {"state":"activated","target":"compose"}

            activate(activation_env, "INCOMPLETE_READINESS", {"api":workload})
            activate(activation_env, "HANDOFF_DENIED")

            # The controller's own reports. A proof can be made now and sent later, like a report that is delayed.
            controller_key = load_der_private_key(Path(client_env["FP_CONTROLLER_PRIVATE_KEY_FILE"]).read_bytes(), None)

            def signed(action, target="compose", *, operation=request, nonce=fence):
                now = int(time.time())
                header = {"alg":"EdDSA", "typ":"JWT", "kid":client_env["FP_CONTROLLER_KEY_ID"]}
                claims = {"iss":"controller", "sub":"controller", "aud":"fp.registry", "scope":f"registry:{action}:{target}",
                          "org":"org-a", "request":operation, "fence":nonce, "iat":now, "exp":now+5}
                message = b".".join(urlsafe_b64encode(json.dumps(value).encode()).rstrip(b"=") for value in (header, claims))
                return (message + b"." + urlsafe_b64encode(controller_key.sign(message)).rstrip(b"=")).decode()

            def send(path, proof, *, operation=request, nonce=fence):
                query = json.dumps({"organization":"org-a", "request":operation, "fence":nonce}).encode()
                req = Request(f"https://localhost:8443/internal/v1/registry/execution/{path}", data=query,
                              headers={"Authorization":f"Bearer {proof}", "Content-Type":"application/json"})
                try:
                    with urlopen(req, context=tls, timeout=2) as result:
                        return result.status, json.load(result)
                except HTTPError as result:
                    return result.code, json.load(result)

            def observed():
                with connect(registry_url) as database:
                    return database.execute("SELECT state FROM registry_execution_observation WHERE organization='org-a' "
                                            "AND request_id=%s AND target='compose'", (request,)).fetchone()[0]

            running = (200, {"target":"compose", "state":"running"})
            assert send("running/compose", signed("observe-running")) == running and observed() == "running"
            delayed = signed("observe-running")
            assert send("withdrawn/compose", signed("observe-running"))[0] == 403
            assert send("withdrawn/compose", signed("withdraw-running", "kubernetes"))[0] == 403
            assert send("withdrawn/compose", signed("withdraw-running", nonce="foreign"), nonce="foreign")[0] == 403
            assert observed() == "running"
            for _ in range(2):
                assert send("withdrawn/compose", signed("withdraw-running")) == (200, {"target":"compose", "state":"submitted"})
            activate(activation_env, "HANDOFF_DENIED")
            assert send("running/compose", delayed) == running and observed() == "submitted"
            activate(activation_env, "HANDOFF_DENIED")
            with connect(registry_url) as database:
                assert database.execute("SELECT count(*) FROM registry_journal WHERE action='withdraw-runtime-running'"
                                        ).fetchone() == (1,)
            print("PASS an execution that the controller has given up is not activated, also when an earlier running report comes late")
            time.sleep(1.1)
            assert send("running/compose", signed("observe-running")) == running and observed() == "running"
            assert send("withdrawn/compose", signed("withdraw-running")) == (200, {"target":"compose", "state":"submitted"})
            catalog("observe-execution", "org-a", request, fence, "compose", "running")
            unapproved = dict(controller, FP_ACTIVATION_ISSUER=controller["FP_CONTROLLER_ISSUER"],
                              FP_ACTIVATION_KEY_ID=controller["FP_CONTROLLER_KEY_ID"],
                              FP_ACTIVATION_PRIVATE_KEY_FILE=controller["FP_CONTROLLER_PRIVATE_KEY_FILE"])
            activate(unapproved, "HANDOFF_DENIED")
            activate(activation_env)
            activate(activation_env)
            assert send("withdrawn/compose", signed("withdraw-running")) == (200, {"target":"compose", "state":"activated"})
            assert observed() == "running"
            queue = {"operation":"native-install", "nonce":"queue"}
            assert send("native-queue/compose/active", signed("list-native-installs", **queue), **queue) == (
                200, {"organization":"org-a", "target":"compose", "installations":[]}) # The operator prepared this one.
            assert send("native-queue/compose/active", signed("activate-execution", **queue), **queue)[0] == 403
            print("PASS a withdrawal after the activation changes nothing and says so")
            with connect(registry_url) as database:
                assert database.execute("SELECT count(*) FROM registry_eligible_activation "
                                        "WHERE organization='org-a'").fetchone() == (1,)
                assert database.execute("SELECT count(*) FROM registry_journal "
                                        "WHERE action='activate-execution' AND operator='activator'").fetchone() == (1,)
            status, published = resolve_route("GET", route_prefix)
            assert status == 200 and published["route"]["destinationId"] == "api"
            assert published["target"] == "compose"
            assert published["destination"]["workloadIdentity"] == workload
            with connect(registry_url) as database:
                snapshot = database.execute("SELECT snapshot FROM registry_intent WHERE organization=%s AND request_id=%s",
                                            ("org-a", request)).fetchone()[0]
                assert published["destination"]["image"] == snapshot["workloads"]["api"]
                assert published["destination"]["candidate"] == snapshot["candidate"]
            assert resolve_route("HEAD", route_prefix+"/calendar")[0] == 200
            assert resolve_route("HEAD", route_prefix, proof_method="GET")[0] == 403
            assert resolve_route("POST", route_prefix)[0] == 404
            assert resolve_route("GET", route_prefix+"-other")[0] == 404
            assert resolve_route("GET", route_prefix+"/%2F")[0] == 400
            assert resolve_route("GET", "https://forged.internal/")[0] == 400
            with connect(registry_url) as database:
                database.execute("LOCK TABLE registry_runtime_activation IN ACCESS EXCLUSIVE MODE")
                unavailable = time.monotonic()
                assert resolve_route("GET", route_prefix)[0] == 503
                unavailable = time.monotonic() - unavailable
                assert unavailable < 5
            assert resolve_route("GET", route_prefix)[0] == 200
            print("PASS logical route lookup required active approval, matching signed method and canonical namespace")
            print(f"MEASURE unavailable route authority failed closed in {unavailable:.3f}s")
            if os.environ.get("FP_TEST_GATEWAY") == "1":
                def revoke_stream():
                    subprocess.run([identity, "workload-key", "withdraw", "fixture", workload, stream_public],
                                   env=admin, check=True)

                mode = os.environ.get("FP_GATEWAY_WITHDRAW", "workload")

                def revoke_publisher():
                    with connect(registry_url) as db:
                        generation, keys = db.execute("SELECT generation,trust FROM registry_authority").fetchone()
                    for key in keys.values():
                        key["status"] = "revoked"
                    replacement = folder / "revoked-trust.json"
                    replacement.write_text(json.dumps(keys))
                    catalog("trust", generation, replacement)

                def revoke_approval():
                    with connect(registry_url) as db:
                        generation = db.execute("SELECT generation FROM registry_organization "
                                                "WHERE organization='org-a'").fetchone()[0]
                    catalog("revoke-approval", "org-a", published["route"]["pluginId"], generation)

                withdraw = {"workload":revoke_stream, "publisher":revoke_publisher, "approval":revoke_approval}[mode]
                marker = {
                    "workload": (Path(admin["FP_DATABASE_URL_FILE"]).read_text(),
                                 "SELECT pg_xact_commit_timestamp(xmin) FROM workload_key_state "
                                 "WHERE issuer=%s AND withdrawn_at IS NOT NULL", (workload,)),
                    "publisher": (registry_url, "SELECT pg_xact_commit_timestamp(xmin) FROM registry_authority", ()),
                    "approval": (registry_url, "SELECT pg_xact_commit_timestamp(xmin) FROM registry_organization "
                                 "WHERE organization='org-a'", ()),
                }[mode]
                exercise(folder, tls, callers, admin, gateway, workload, published,
                         lambda challenge: sign(challenge, streaming=True), "/fixture/ca.crt", withdraw, registry_url,
                         marker)
                if mode != "workload":
                    return
            started = time.monotonic()
            catalog("controller-key", "withdraw", "activator", "org-a", "activator-key")
            acknowledged = time.monotonic()
            with connect(registry_url) as database:
                assert database.execute("SELECT count(*) FROM registry_eligible_activation "
                                        "WHERE organization='org-a'").fetchone() == (0,)
            assert resolve_route("GET", route_prefix)[0] == 404
            denied = time.monotonic()
            assert denied - started < 5
            print("PASS running state and separate activator gated catalog activation; key withdrawal removed eligibility")
            print(f"MEASURE logical route lookup denied {(denied-started)*1000:.2f} ms from request "
                  f"and {(denied-acknowledged)*1000:.2f} ms after acknowledgement")

            race_key = Ed25519PrivateKey.generate()
            race_public, race_private = (folder / name for name in ("race-public", "race-private"))
            race_public.write_bytes(race_key.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
            race_private.write_bytes(race_key.private_bytes(Encoding.DER, PrivateFormat.PKCS8, NoEncryption()))
            catalog("controller-key", "admit", "controller", "org-a", "readiness-race", race_public)
            challenge = str(uuid4())
            race_env = dict(controller, FP_CONTROLLER_KEY_ID="readiness-race",
                            FP_CONTROLLER_PRIVATE_KEY_FILE=str(race_private))
            args = command(challenge, "compose")
            with connect(Path(admin["FP_DATABASE_URL_FILE"]).read_text()) as database, subprocess.Popen(
                args, env=race_env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True
            ) as interrupted:
                database.execute("LOCK TABLE consumed_proof IN ACCESS EXCLUSIVE MODE")
                interrupted.stdin.write(sign(challenge))
                interrupted.stdin.close()
                interrupted.stdin = None
                for _ in range(50):
                    waiting = database.execute(
                        "SELECT count(*) FROM pg_locks WHERE relation='consumed_proof'::regclass AND NOT granted"
                    ).fetchone()[0]
                    if waiting:
                        break
                    time.sleep(.02)
                else:
                    raise AssertionError("proof verification did not reach the deliberately held database lock")
                catalog("controller-key", "withdraw", "controller", "org-a", "readiness-race")
                database.commit()
                output, error = interrupted.communicate(timeout=5)
                assert interrupted.returncode == 1 and not output and error.strip() == "HANDOFF_DENIED", error
            print("PASS controller rechecked signer authority after Identity verified the proof")
            challenge = str(uuid4())
            proof = sign(challenge)
            subprocess.run([identity, "workload-key", "withdraw", "fixture", workload,
                            trust_bundle[workload]["public_key_file"]], env=admin, check=True)
            check(challenge, proof, expected_error="READINESS_DENIED")
            print("PASS controller forwarded exact Registry-bound proof to Identity, denied another target, replay and withdrawn key")
        finally:
            process.terminate()
