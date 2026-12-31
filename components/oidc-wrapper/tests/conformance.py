"""Exercise a real Dex authorization-code exchange and platform session over private HTTPS."""
import base64
from contextlib import ExitStack
from hashlib import sha256
import http.cookiejar
import json
import os
from pathlib import Path
import signal
import ssl
import subprocess
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import HTTPSHandler, HTTPCookieProcessor, HTTPRedirectHandler, Request, build_opener
from uuid import uuid4

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat, PublicFormat
import psycopg

import federated
import given_up

ISSUER = "https://fp-client:5556/dex"
ORIGIN = "https://localhost:8443"
IDENTITY = "https://localhost:8444"
CA = "/fixture/ca.crt"
# PRD 0041: a second adapter for the test-only Keycloak, which returns auth_time for the administrator step-up.
KEYCLOAK_ISSUER = "https://fp-keycloak:8443/realms/fuzzypeanut-test"
KEYCLOAK_ORIGIN = "https://localhost:8446"


class CaptureCallback(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if newurl.startswith((ORIGIN + "/api/v1/auth/oidc/callback?", KEYCLOAK_ORIGIN + "/api/v1/auth/oidc/callback?")):
            return None
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def main():
    cookies = http.cookiejar.CookieJar()
    browser = build_opener(HTTPSHandler(context=ssl.create_default_context(cafile=CA)),
                           HTTPCookieProcessor(cookies), CaptureCallback())
    suffix = uuid4().hex
    provider, workload = "oidc-" + suffix, "oidc-wrapper-" + suffix
    kc_provider, kc_workload = "keycloak-" + suffix, "keycloak-wrapper-" + suffix
    with tempfile.TemporaryDirectory() as tmp, ExitStack() as stack:
        folder = Path(tmp)
        key = Ed25519PrivateKey.generate()
        pem = folder / "proof.key"
        pem.write_bytes(key.private_bytes(Encoding.PEM, PrivateFormat.PKCS8, NoEncryption()))
        pub = folder / "proof.pub"
        pub.write_bytes(key.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
        kc_key = Ed25519PrivateKey.generate()
        kc_pem = folder / "keycloak-proof.key"
        kc_pem.write_bytes(kc_key.private_bytes(Encoding.PEM, PrivateFormat.PKCS8, NoEncryption()))
        kc_pub = folder / "keycloak-proof.pub"
        kc_pub.write_bytes(kc_key.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
        trust = folder / "trust.json"
        previous_key = Ed25519PrivateKey.generate()
        previous_pub = folder / "previous.pub"
        previous_pub.write_bytes(previous_key.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
        trust.write_text(json.dumps({
            workload: {"public_key_file": str(pub),
                       "scopes": ["identity:establish", "identity:migrate-federated-account",
                                  "identity:accept-federated-invitation", "identity:step-up-account-administrators"]},
            kc_workload: {"public_key_file": str(kc_pub),
                          "scopes": ["identity:establish", "identity:accept-federated-invitation",
                                     "identity:step-up-account-administrators"]},
            "previous-provider": {"public_key_file": str(previous_pub),
                                  "scopes": ["identity:establish", "identity:inspect"]},
        }))
        base = dict(os.environ, FP_WORKLOAD_TRUST_FILE=str(trust), FP_PROOF_PRIVATE_KEY_FILE=str(pem),
                    FP_PROOF_ISSUER=workload, FP_PROVIDER_ID=provider, FP_BROWSER_ORIGIN=ORIGIN,
                    FP_IDENTITY_ORIGIN=IDENTITY, FP_IDENTITY_CA_FILE=CA, FP_OIDC_CA_FILE=CA,
                    FP_OIDC_ISSUER=ISSUER, FP_OIDC_CLIENT_ID="fp-conformance", FP_IDENTITY_LISTEN="127.0.0.1:8444",
                    FP_OIDC_ACCOUNT_LINKING="1")

        def config(component, role):
            path = folder / f"{component}-{role}"
            secret = Path(f"/fixture/first-{role}").read_text().strip()
            path.write_text(f"postgresql://fp_{component}_{role}:{secret}@postgres/fp_{component}?sslrootcert={CA}")
            return dict(base, FP_DATABASE_URL_FILE=str(path))

        def execute(path, env, *args):
            return subprocess.check_output([path, *args], env=env, text=True).strip()

        identity, wrapper = "/app/fp-identity", "/app/fp-oidc-wrapper"
        admin = config("identity", "migration")
        execute(identity, admin, "migrate")
        execute(identity, admin, "workload-key", "admit", "fixture", workload, str(pub))
        execute(identity, admin, "workload-key", "admit", "fixture", "previous-provider", str(previous_pub))
        execute(wrapper, config("oidc_wrapper", "migration"), "migrate")
        # VACUUM locks the table against every sign-in to give empty pages back. It must leave them alone.
        with psycopg.connect((folder / "oidc_wrapper-migration").read_text(), autocommit=True) as db:
            db.execute("INSERT INTO authentication_flow(state_digest,nonce,verifier) "
                       "SELECT sha256(number::text::bytea),'nonce','verifier' FROM generate_series(1,2000) number")
            db.execute("DELETE FROM authentication_flow")
            sizes = []
            for statement in ("VACUUM authentication_flow", "VACUUM (TRUNCATE true) authentication_flow"):
                db.execute(statement)
                sizes += db.execute("SELECT pg_relation_size('authentication_flow')").fetchone()
            # The second one, which gives them back on demand, shows that there was something to give back.
            assert sizes[0] > 100_000 and sizes[1] == 0, sizes
        print("PASS VACUUM leaves the empty pages of the sign-in table alone")
        execute(wrapper, base, "validate-config")
        actor = execute(identity, admin, "operator", "fixture", "create-user", "OIDC test actor")
        execute(identity, admin, "operator", "fixture", "add-provider", provider, ISSUER, workload)
        # Dex v2.44 encodes the local fixture user ID and connector as its opaque subject.
        user = b"08a8684b-db88-4b73-90a9-3cd1661f5466"
        subject = base64.urlsafe_b64encode(bytes((10, len(user))) + user + b"\x12\x05local").decode().rstrip("=")
        execute(identity, admin, "operator", "fixture", "enable-provider", provider)
        old_provider, old_issuer = "previous-" + suffix, "urn:fp:fixture:" + suffix
        execute(identity, admin, "operator", "fixture", "add-provider", old_provider, old_issuer, "previous-provider")
        execute(identity, admin, "operator", "fixture", "link", old_provider, "old-subject", actor)
        execute(identity, admin, "operator", "fixture", "enable-provider", old_provider)

        for binary, db, origin in ((identity, "identity", IDENTITY), (wrapper, "oidc_wrapper", ORIGIN)):
            started = time.monotonic()
            process = stack.enter_context(subprocess.Popen([binary], env=config(db, "runtime")))
            stack.callback(process.terminate)
            for _ in range(80):
                assert process.poll() is None
                try:
                    with browser.open(origin + "/health/ready", timeout=2) as ready:
                        if ready.status == 200:
                            break
                except URLError:
                    time.sleep(.05)
            else:
                raise AssertionError("readiness timeout")
            print(f"MEASURE {db} startup to TLS readiness {(time.monotonic()-started)*1000:.1f}ms")
            if db == "oidc_wrapper":
                wrapper_pid = process.pid
                given_up.check(8443, CA, (folder / "oidc_wrapper-migration").read_text(), "authentication_flow")
            else:
                identity_process = process

        def status(req):
            try:
                with browser.open(req, timeout=8) as reply:
                    return reply.status, json.load(reply)
            except HTTPError as failure:
                return failure.status, json.load(failure)

        def previous_workload(scope, old_subject="old-subject"):
            now = int(time.time())
            claims = {"iss":"previous-provider","aud":"fp.identity","sub":old_subject,
                      "scope":scope,"iat":now,"nbf":now,"exp":now+5,"jti":str(uuid4()),
                      "provider_id":old_provider,"upstream_issuer":old_issuer}
            encode = lambda value: base64.urlsafe_b64encode(value).rstrip(b"=")
            message = encode(b'{"alg":"EdDSA","typ":"JWT"}') + b"." + encode(json.dumps(claims).encode())
            return {"Authorization": "Bearer " + (message + b"." + encode(previous_key.sign(message))).decode(),
                    "Content-Type": "application/json"}

        path = IDENTITY + "/internal/v1/identity/sessions"
        code, initial_session = status(Request(path, method="POST", headers=previous_workload("identity:establish")))
        assert code == 201 and initial_session["actorId"] == actor
        execute(identity, admin, "operator", "fixture", "migrate-binding",
                old_provider, "old-subject", provider, subject, actor)
        assert status(Request(path + "/lookup", data=json.dumps({"handle":initial_session["handle"]}).encode(),
                              headers=previous_workload("identity:inspect")))[0] == 401

        begin = ORIGIN + "/api/v1/auth/oidc/begin"
        assert status(Request(begin, method="POST", headers={"Origin": "https://unapproved.invalid"}))[0] == 403
        code, payload = status(Request(begin, method="POST", headers={"Origin": ORIGIN}))
        assert code == 200, (code, payload)
        target = payload["authorizationUrl"]
        args = parse_qs(urlsplit(target).query)
        assert args["response_type"] == ["code"] and args["code_challenge_method"] == ["S256"] and args["nonce"]
        with browser.open(target, timeout=8) as login:
            login_url = login.url
            assert "/auth/local" in login_url
        data = urlencode({"login": "admin@example.com", "password": "password"}).encode()
        try:
            browser.open(Request(login_url, data=data), timeout=8)
        except HTTPError as redirect:
            assert redirect.status in (302, 303), redirect.status
            callback = redirect.headers["Location"]
        else:
            raise AssertionError("Dex did not redirect to the platform callback")
        assert status(callback.replace(args["state"][0], "wrong-state"))[0] == 401
        result = status(callback)
        assert result[0] == 200 and result[1]["actorId"] == actor, result
        assert any(cookie.name == "__Host-fp_session" for cookie in cookies)
        assert status(callback)[0] == 401
        print("PASS Dex HTTPS discovery, code with S256 PKCE, canonical actor mapping, wrong state and callback replay rejection")

        # PRD 0019 browser binding migration: an account signed in through the previous provider proves an
        # unclaimed Dex identity; Identity moves its sign-in in one transaction and preserves the actor and history.
        def dex_callback(target, email):
            for cookie in [cookie for cookie in cookies if cookie.domain.lstrip(".").startswith("fp-client")]:
                cookies.clear(cookie.domain, cookie.path, cookie.name)
            with browser.open(target, timeout=8) as login:
                login_url = login.url
            try:
                browser.open(Request(login_url, data=urlencode({"login": email, "password": "password"}).encode()), timeout=8)
            except HTTPError as redirect:
                assert redirect.status in (302, 303), redirect.status
                return redirect.headers["Location"]
            raise AssertionError("Dex did not redirect to the platform callback")

        def sign_in(email):
            code, payload = status(Request(begin, method="POST", headers={"Origin": ORIGIN}))
            assert code == 200, (code, payload)
            code, payload = status(dex_callback(payload["authorizationUrl"], email))
            return code, payload.get("code")

        # Without an answer from Identity the session may exist. A refusal is an answer: this identity is not linked yet.
        identity_process.send_signal(signal.SIGSTOP)
        try:
            assert sign_in("admin@example.com") == (502, "RESULT_UNKNOWN")
        finally:
            identity_process.send_signal(signal.SIGCONT)
        assert sign_in("migrate@example.com") == (503, "AUTHENTICATION_UNAVAILABLE")
        assert sign_in("admin@example.com")[0] == 200
        print("PASS an Identity that does not answer is told apart from one that refuses")

        # A reload during the wait: the same return comes again with the cookie that no answer has retired yet.
        def returned(url, cookie):
            try:
                with browser.open(Request(url, headers={"Cookie": "__Host-fp_oidc=" + cookie}), timeout=8) as reply:
                    return reply.status, reply.headers.get("x-fp-flow-result")
            except HTTPError as failure:
                return failure.code, failure.headers.get("x-fp-flow-result")
        code, payload = status(Request(begin, method="POST", headers={"Origin": ORIGIN}))
        assert code == 200, (code, payload)
        callback = dex_callback(payload["authorizationUrl"], "admin@example.com")
        flow_state = parse_qs(urlsplit(callback).query)["state"][0]
        cookie = next(cookie.value for cookie in cookies if cookie.name == "__Host-fp_oidc")
        assert returned(callback, cookie) == (200, None)
        assert returned(callback, cookie) == (401, "used")
        unknown = "x" * len(flow_state)
        assert returned(callback.replace(flow_state, unknown), unknown) == (401, None)
        assert returned(callback, unknown) == (401, None)
        print("PASS a repeated return is told apart from an unknown one only with the cookie of its flow")

        def callback_result(url, link_session):
            try:
                with browser.open(Request(url, headers={"x-fp-link-session": link_session}), timeout=8) as reply:
                    return reply.status, reply.headers.get("x-fp-binding-result")
            except HTTPError as failure:
                return failure.status, failure.headers.get("x-fp-binding-result")

        def previous_session(old_subject):
            code, created = status(Request(path, method="POST", headers=previous_workload("identity:establish", old_subject)))
            assert code == 201, (code, created)
            return created["handle"], sha256(created["handle"].encode()).hexdigest()

        def session_valid(handle, old_subject):
            return status(Request(path + "/lookup", data=json.dumps({"handle": handle}).encode(),
                                  headers=previous_workload("identity:inspect", old_subject)))[0] == 200

        def migrate_begin(link_session):
            code, payload = status(Request(ORIGIN + "/internal/v1/oidc/migrate/begin", method="POST",
                                           headers={"Origin": ORIGIN, "x-fp-link-session": link_session}))
            assert code == 200, (code, payload)
            return payload["authorizationUrl"]

        identity_db = psycopg.connect((folder / "identity-migration").read_text(), autocommit=True)
        stack.callback(identity_db.close)
        def bindings(actor_id):
            return sorted(identity_db.execute("SELECT provider_id,subject,enabled FROM identity_binding WHERE user_id=%s",
                                              (actor_id,)).fetchall())
        def journal(actor_id):
            return identity_db.execute("SELECT id,action FROM identity_operator_journal WHERE user_id=%s ORDER BY created_at,id",
                                       (actor_id,)).fetchall()

        mover = execute(identity, admin, "operator", "fixture", "create-user", "Migrating actor")
        execute(identity, admin, "operator", "fixture", "link", old_provider, "old-subject-2", mover)
        handle, link_session = previous_session("old-subject-2")
        history = journal(mover)
        assert history
        other_session = sha256(uuid4().bytes).hexdigest()
        # A callback presented with another session's binding is refused and consumes the flow without changes.
        code, _ = callback_result(dex_callback(migrate_begin(link_session), "migrate@example.com"), other_session)
        assert code == 403, code
        assert bindings(mover) == [(old_provider, "old-subject-2", True)] and session_valid(handle, "old-subject-2")
        callback = dex_callback(migrate_begin(link_session), "migrate@example.com")
        assert callback_result(callback, link_session) == (204, "migrated")
        assert callback_result(callback, link_session)[0] == 401
        user = b"6c9b3f1e-6f1d-4a43-9a0b-2b8f7b3e9c21"
        destination = base64.urlsafe_b64encode(bytes((10, len(user))) + user + b"\x12\x05local").decode().rstrip("=")
        assert bindings(mover) == sorted([(old_provider, "old-subject-2", False), (provider, destination, True)])
        assert not session_valid(handle, "old-subject-2")
        after = journal(mover)
        assert set(history) <= set(after) and sorted(action for row, action in after if (row, action) not in history) \
            == ["migrate-federated-identity", "retire-migrated-binding"], after
        code, payload = status(Request(begin, method="POST", headers={"Origin": ORIGIN}))
        assert code == 200, (code, payload)
        signed_in = status(dex_callback(payload["authorizationUrl"], "migrate@example.com"))
        assert signed_in[0] == 200 and signed_in[1]["actorId"] == mover, signed_in
        print("PASS browser binding migration with proof of ownership, old session withdrawal, preserved actor and journal, and new sign-in")

        claimant = execute(identity, admin, "operator", "fixture", "create-user", "Claimed destination actor")
        execute(identity, admin, "operator", "fixture", "link", old_provider, "old-subject-3", claimant)
        claimant_handle, claimant_session = previous_session("old-subject-3")
        claimant_history = journal(claimant)
        callback = dex_callback(migrate_begin(claimant_session), "admin@example.com")
        assert callback_result(callback, claimant_session) == (409, "migrated")
        assert bindings(claimant) == [(old_provider, "old-subject-3", True)] and journal(claimant) == claimant_history
        assert session_valid(claimant_handle, "old-subject-3")
        # Identity consumes a migration proof once: the replay of a refused proof is denied, not retried.
        now = int(time.time())
        claims = {"iss": workload, "aud": "fp.identity", "sub": subject, "scope": "identity:migrate-federated-account",
                  "iat": now, "nbf": now, "exp": now + 5, "jti": str(uuid4()), "provider_id": provider,
                  "upstream_issuer": ISSUER, "link_session_digest": claimant_session}
        encode = lambda value: base64.urlsafe_b64encode(value).rstrip(b"=")
        message = encode(b'{"alg":"EdDSA","typ":"JWT"}') + b"." + encode(json.dumps(claims).encode())
        proof = {"Authorization": "Bearer " + (message + b"." + encode(key.sign(message))).decode()}
        migrate = IDENTITY + "/internal/v1/identity/bindings/migrate-federated"
        assert status(Request(migrate, method="POST", headers=proof))[0] == 409
        assert status(Request(migrate, method="POST", headers=proof))[0] == 403
        assert bindings(claimant) == [(old_provider, "old-subject-3", True)] and session_valid(claimant_handle, "old-subject-3")
        print("PASS claimed migration destination and replayed migration proof change nothing")

        # PRD 0041: a second adapter for the test-only Keycloak (step-up needs auth_time, which Dex does not issue).
        execute(identity, admin, "workload-key", "admit", "fixture", kc_workload, str(kc_pub))
        execute(identity, admin, "operator", "fixture", "add-provider", kc_provider, KEYCLOAK_ISSUER, kc_workload)
        execute(identity, admin, "operator", "fixture", "enable-provider", kc_provider)
        keycloak_env = dict(config("oidc_wrapper", "runtime"), FP_PROVIDER_ID=kc_provider, FP_PROOF_ISSUER=kc_workload,
                            FP_PROOF_PRIVATE_KEY_FILE=str(kc_pem), FP_BROWSER_ORIGIN=KEYCLOAK_ORIGIN,
                            FP_OIDC_LISTEN="127.0.0.1:8446", FP_OIDC_ISSUER=KEYCLOAK_ISSUER,
                            FP_OIDC_APPROVED_IP=os.environ["FP_KEYCLOAK_APPROVED_IP"], FP_OIDC_ACCOUNT_LINKING="0")
        execute(wrapper, keycloak_env, "validate-config")
        keycloak_adapter = stack.enter_context(subprocess.Popen([wrapper], env=keycloak_env))
        stack.callback(keycloak_adapter.terminate)
        for _ in range(80):
            assert keycloak_adapter.poll() is None
            try:
                if status(KEYCLOAK_ORIGIN + "/health/ready")[0] == 200:
                    break
            except URLError:
                time.sleep(.05)
        else:
            raise AssertionError("Keycloak adapter readiness timeout")

        def sign(issuer, scope, claims):
            signing = {workload: key, kc_workload: kc_key}[issuer]
            now = int(time.time())
            body = {"iss": issuer, "aud": "fp.identity", "scope": scope, "iat": now, "nbf": now, "exp": now + 5,
                    "jti": str(uuid4()), **claims}
            encode = lambda value: base64.urlsafe_b64encode(value).rstrip(b"=")
            message = encode(b'{"alg":"EdDSA","typ":"JWT"}') + b"." + encode(json.dumps(body).encode())
            return {"Authorization": "Bearer " + (message + b"." + encode(signing.sign(message))).decode(),
                    "Content-Type": "application/json"}

        federated.run({"browser": browser, "status": status, "execute": execute, "identity": identity, "admin": admin,
                       "identity_db": identity_db, "folder": folder, "origin": ORIGIN, "provider": provider,
                       "keycloak_origin": KEYCLOAK_ORIGIN, "keycloak_provider": kc_provider,
                       "keycloak_workload": kc_workload, "keycloak_issuer": KEYCLOAK_ISSUER,
                       "identity_origin": IDENTITY, "sign": sign})

        proc_dir = Path("/proc", str(wrapper_pid))
        def cpu_ticks():
            fields = (proc_dir / "stat").read_text().rsplit(")", 1)[1].split()
            return int(fields[11]) + int(fields[12])
        idle = cpu_ticks()
        time.sleep(2)
        rss = next(line.split()[1] for line in (proc_dir / "status").read_text().splitlines()
                   if line.startswith("VmRSS:"))
        with psycopg.connect((folder / "oidc_wrapper-migration").read_text()) as connection:
            connections, = connection.execute(
                "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND usename='fp_oidc_wrapper_runtime'"
            ).fetchone()
        print(f"MEASURE oidc_wrapper idle RSS {rss} KiB, {cpu_ticks()-idle} CPU ticks over 2s, {connections} PostgreSQL runtime connections")
        unavailable = stack.enter_context(subprocess.Popen([wrapper], env=dict(
            config("oidc_wrapper", "runtime"), FP_OIDC_APPROVED_IP="127.0.0.1",
            FP_OIDC_LISTEN="127.0.0.1:8445")))
        stack.callback(unavailable.terminate)
        endpoint = "https://localhost:8445"
        for _ in range(80):
            assert unavailable.poll() is None
            try:
                if status(endpoint + "/health/ready")[0] == 200:
                    break
            except URLError:
                time.sleep(.05)
        else:
            raise AssertionError("outage fixture readiness timeout")
        status_code, response = status(Request(endpoint + "/api/v1/auth/oidc/begin", method="POST",
                                               headers={"Origin": ORIGIN}))
        assert status_code == 503 and response["code"] == "AUTHENTICATION_UNAVAILABLE"
        assert not any(cookie.name == "__Host-fp_oidc" for cookie in cookies)
        print("PASS unreachable pinned provider fails closed without DNS fallback or a browser authentication transaction")


if __name__ == "__main__":
    main()
