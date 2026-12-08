"""Exercise a real Dex authorization-code exchange and platform session over private HTTPS."""
import base64
from contextlib import ExitStack
import http.cookiejar
import json
import os
from pathlib import Path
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

ISSUER = "https://fp-client:5556/dex"
ORIGIN = "https://localhost:8443"
IDENTITY = "https://localhost:8444"
CA = "/fixture/ca.crt"


class CaptureCallback(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if newurl.startswith(ORIGIN + "/api/v1/auth/oidc/callback?"):
            return None
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def main():
    cookies = http.cookiejar.CookieJar()
    browser = build_opener(HTTPSHandler(context=ssl.create_default_context(cafile=CA)),
                           HTTPCookieProcessor(cookies), CaptureCallback())
    suffix = uuid4().hex
    provider, workload = "oidc-" + suffix, "oidc-wrapper-" + suffix
    with tempfile.TemporaryDirectory() as tmp, ExitStack() as stack:
        folder = Path(tmp)
        key = Ed25519PrivateKey.generate()
        pem = folder / "proof.key"
        pem.write_bytes(key.private_bytes(Encoding.PEM, PrivateFormat.PKCS8, NoEncryption()))
        pub = folder / "proof.pub"
        pub.write_bytes(key.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
        trust = folder / "trust.json"
        previous_key = Ed25519PrivateKey.generate()
        previous_pub = folder / "previous.pub"
        previous_pub.write_bytes(previous_key.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
        trust.write_text(json.dumps({
            workload: {"public_key_file": str(pub), "scopes": ["identity:establish"]},
            "previous-provider": {"public_key_file": str(previous_pub),
                                  "scopes": ["identity:establish", "identity:inspect"]},
        }))
        base = dict(os.environ, FP_WORKLOAD_TRUST_FILE=str(trust), FP_PROOF_PRIVATE_KEY_FILE=str(pem),
                    FP_PROOF_ISSUER=workload, FP_PROVIDER_ID=provider, FP_BROWSER_ORIGIN=ORIGIN,
                    FP_IDENTITY_ORIGIN=IDENTITY, FP_IDENTITY_CA_FILE=CA, FP_OIDC_CA_FILE=CA,
                    FP_OIDC_ISSUER=ISSUER, FP_OIDC_CLIENT_ID="fp-conformance", FP_IDENTITY_LISTEN="127.0.0.1:8444")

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

        def status(req):
            try:
                with browser.open(req, timeout=8) as reply:
                    return reply.status, json.load(reply)
            except HTTPError as failure:
                return failure.status, json.load(failure)

        def previous_workload(scope):
            now = int(time.time())
            claims = {"iss":"previous-provider","aud":"fp.identity","sub":"old-subject",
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
