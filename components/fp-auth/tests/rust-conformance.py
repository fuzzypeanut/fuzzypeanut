"""Real TLS password, MFA, recovery and canonical session integration for Rust fp_auth."""
from base64 import b32decode, b32encode, urlsafe_b64encode
from contextlib import ExitStack
import hashlib
import hmac
import json
import os
from pathlib import Path
import secrets
import ssl
import struct
import subprocess
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from uuid import uuid4

import cbor2
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat, PublicFormat

ORIGIN = os.environ.get("FP_TEST_BROWSER_ORIGIN", "https://fixture.example")
AUTH = "https://localhost:8443/api/v1/auth/local"
IDENTITY = "https://localhost:8444"
CERT = "/fixture/ca.crt"


def token():
    return urlsafe_b64encode(secrets.token_bytes(32)).decode().rstrip("=")


def totp(seed):
    step = int(time.time()) // 30
    code = hmac.digest(seed, struct.pack(">Q", step), hashlib.sha1)
    offset = code[-1] & 0xf
    return f"{(int.from_bytes(code[offset:offset+4], 'big') & 0x7fffffff) % 1_000_000:06d}"


def verify_passkey(request, seed, credentials, actor):
    """A fresh software authenticator signs a registration and assertion fixture."""
    endpoint = AUTH + "/passkeys"
    time.sleep(30 - time.time() % 30 + 0.25)
    credentials["code"] = totp(seed)

    def encode(value):
        return urlsafe_b64encode(value).rstrip(b"=").decode()

    def client_data(kind, challenge):
        return json.dumps({"type":kind,"challenge":challenge,"origin":ORIGIN,"crossOrigin":False}).encode()

    status, headers, enrollment = request(endpoint+"/enroll",credentials)
    assert status == 200, (status,enrollment)
    cookie = headers["Set-Cookie"].split(";",1)[0]
    assert enrollment["publicKey"]["authenticatorSelection"]["residentKey"] == "required"
    private = ec.generate_private_key(ec.SECP256R1())
    point = private.public_key().public_numbers()
    public = cbor2.dumps({1:2,3:-7,-1:1,-2:point.x.to_bytes(32),-3:point.y.to_bytes(32)})
    credential_id = secrets.token_bytes(32)
    common = {"id":encode(credential_id),"rawId":encode(credential_id),"type":"public-key",
              "clientExtensionResults":{}}
    rp_hash = hashlib.sha256(b"fixture.example").digest()
    authenticator = rp_hash + bytes([0x45]) + bytes(20) + len(credential_id).to_bytes(2) + credential_id + public
    registration = {"challengeId":enrollment["challengeId"],"credential":{
        **common,"response":{
            "clientDataJSON":encode(client_data("webauthn.create",enrollment["publicKey"]["challenge"])),
            "attestationObject":encode(cbor2.dumps({"fmt":"none","authData":authenticator,"attStmt":{}})),
            "transports":["internal"],
        },
    }}
    assert request(endpoint+"/enroll/finish",registration)[0] == 401
    assert request(endpoint+"/enroll/finish",registration,cookie=cookie)[0] == 200
    assert request(endpoint+"/enroll/finish",registration,cookie=cookie)[0] == 401
    status, headers, challenge = request(endpoint+"/begin",{})
    assert status == 200
    cookie = headers["Set-Cookie"].split(";",1)[0]
    client = client_data("webauthn.get",challenge["publicKey"]["challenge"])
    auth_data = rp_hash + bytes([0x05]) + (1).to_bytes(4)
    signature = private.sign(auth_data+hashlib.sha256(client).digest(),ec.ECDSA(hashes.SHA256()))
    proof = {"challengeId":challenge["challengeId"],"credential":{
        **common,"response":{"clientDataJSON":encode(client),"authenticatorData":encode(auth_data),
                           "signature":encode(signature),"userHandle":enrollment["publicKey"]["user"]["id"]},
    }}
    status, _, session = request(endpoint+"/finish",proof,cookie=cookie)
    assert status == 200 and session["actorId"] == actor, (status,session)
    assert request(endpoint+"/finish",proof,cookie=cookie)[0] == 401
    print("PASS WebAuthn resident passkey enrollment and assertion, required ceremony cookie, and replay rejection")


def verify_authenticator_replacement(request, local_account, database):
    """Self-service TOTP replacement: fresh verification, ceremony binding, atomic swap and containment."""
    import psycopg
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    replace = AUTH + "/authenticator/replace"
    owner = local_account("replace", 8)
    other = local_account("bystander", 2)

    def next_minute():
        # Each phase starts in a fresh rate-limit window and a fresh TOTP step.
        time.sleep(60 - time.time() % 60 + 0.3)

    def factors(account, code):
        return {"login":account["login"],"password":account["password"],"code":code}

    def session_valid(account, cookie):
        status = request(AUTH+"/passkeys/list",{"login":account["login"]},cookie=cookie)[0]
        assert status in (200,401), status
        return status == 200

    def events(subject):
        with psycopg.connect(database, autocommit=True) as db:
            return [row[0] for row in db.execute(
                "SELECT action FROM credential_event WHERE account_id=%s ORDER BY occurred_at", (subject,))]

    # Phase 1: fresh verification, CSRF, cross-account, superseded and cancelled ceremonies.
    next_minute()
    status, headers, _ = request(AUTH+"/login",factors(owner,totp(owner["seed"])))
    assert status == 200, status
    first = headers["Set-Cookie"].split(";",1)[0]
    status, headers, _ = request(AUTH+"/recover",factors(owner,owner["codes"][0]))
    assert status == 200, status
    second = headers["Set-Cookie"].split(";",1)[0]
    status, headers, _ = request(AUTH+"/login",factors(other,totp(other["seed"])))
    assert status == 200, status
    bystander = headers["Set-Cookie"].split(";",1)[0]
    fresh = factors(owner,owner["codes"][1])
    assert request(replace,fresh,origin="https://foreign.example",cookie=first)[0] == 403
    assert request(replace,fresh)[0] == 401
    assert request(replace,{**fresh,"password":"incorrect"},cookie=first)[0] == 401
    assert request(replace,factors(owner,totp(other["seed"])),cookie=first)[0] == 401
    assert request(replace,factors(owner,owner["codes"][3]),cookie=bystander)[0] == 401
    status, _, superseded = request(replace,fresh,cookie=first)
    assert status == 200, (status,superseded)
    assert len(superseded["seed"]) == 32 and set(superseded["seed"]) <= set("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567")
    time.sleep(30 - time.time() % 30 + 0.3)
    status, _, ceremony = request(replace,factors(owner,totp(owner["seed"])),cookie=first)
    assert status == 200 and ceremony["seed"] != superseded["seed"], (status,ceremony)
    pending = b32decode(ceremony["seed"])
    confirm = {"ceremonyId":ceremony["ceremonyId"],"code":totp(pending)}
    stale = {"ceremonyId":superseded["ceremonyId"],"code":totp(b32decode(superseded["seed"]))}
    assert request(replace+"/confirm",stale,cookie=first)[0] == 401
    assert request(replace+"/confirm",confirm,origin="https://foreign.example",cookie=first)[0] == 403
    assert request(replace+"/confirm",confirm)[0] == 401
    assert request(replace+"/confirm",confirm,cookie=bystander)[2]["code"] == "REPLACEMENT_UNAVAILABLE"
    assert request(replace+"/confirm",confirm,cookie=second)[2]["code"] == "REPLACEMENT_UNAVAILABLE"
    wrong = {**confirm,"code":totp(owner["seed"])}
    assert request(replace+"/confirm",wrong,cookie=first)[2]["code"] == "AUTHENTICATOR_VERIFICATION_FAILED"
    cancel = {"ceremonyId":ceremony["ceremonyId"]}
    assert request(replace+"/cancel",cancel,origin="https://foreign.example",cookie=first)[0] == 403
    assert request(replace+"/cancel",cancel,cookie=bystander)[0] == 401
    assert request(replace+"/cancel",cancel,cookie=first)[0] == 200
    assert request(replace+"/confirm",confirm,cookie=first)[0] == 401
    print("PASS authenticator replacement requires fresh password plus TOTP or recovery code, exact origin, "
          "the bound account session; superseded, cross-account, cross-session and cancelled ceremonies are denied")

    # Phase 2: expiry, then concurrent confirmation of a live ceremony.
    next_minute()
    status, _, expired = request(replace,factors(owner,owner["codes"][4]),cookie=first)
    assert status == 200, status
    with psycopg.connect(database, autocommit=True) as db:
        db.execute("UPDATE authenticator_replacement SET expires_at=clock_timestamp()-interval '1 second' WHERE id=%s",
                   (expired["ceremonyId"],))
    assert request(replace+"/confirm",{"ceremonyId":expired["ceremonyId"],
        "code":totp(b32decode(expired["seed"]))},cookie=first)[0] == 401
    status, headers, _ = request(AUTH+"/login",factors(owner,totp(owner["seed"])))
    assert status == 200, status
    third = headers["Set-Cookie"].split(";",1)[0]
    print("PASS cancelled and expired authenticator replacements leave the current authenticator usable")
    status, _, ceremony = request(replace,factors(owner,owner["codes"][5]),cookie=first)
    assert status == 200, status
    replacement_seed = b32decode(ceremony["seed"])
    confirm = {"ceremonyId":ceremony["ceremonyId"],"code":totp(replacement_seed)}
    gate = Barrier(3)

    def race(_):
        gate.wait()
        return request(replace+"/confirm",confirm,cookie=first)

    with ThreadPoolExecutor(3) as pool:
        results = list(pool.map(race,range(3)))
    winners = [payload for status, _, payload in results if status == 200]
    assert len(winners) == 1, [status for status, _, _ in results]
    assert all(status in (401,409) for status, _, _ in results if status != 200), [r[0] for r in results]
    new_codes = winners[0]["codes"]
    assert len(set(new_codes)) == 8 and all(len(code) == 43 for code in new_codes)
    assert request(replace+"/confirm",confirm,cookie=first)[0] == 401
    print("PASS concurrent authenticator confirmations commit exactly once and a replayed confirmation is denied")

    # Phase 3: containment and credential state over native sign-in.
    next_minute()
    assert session_valid(owner,first)
    assert not session_valid(owner,second) and not session_valid(owner,third)
    assert session_valid(other,bystander)
    assert request(AUTH+"/login",factors(owner,totp(owner["seed"])))[0] == 401
    assert request(AUTH+"/recover",factors(owner,owner["codes"][6]))[0] == 401
    status, _, signed_in = request(AUTH+"/login",factors(owner,totp(replacement_seed)))
    assert status == 200 and signed_in["actorId"] == owner["actor"], (status,signed_in)
    assert request(AUTH+"/recover",factors(owner,new_codes[0]))[0] == 200
    assert request(AUTH+"/recover",factors(owner,new_codes[0]))[0] == 401
    recorded = events(owner["subject"])
    for action in ("authenticator_replacement_started","authenticator_replacement_cancelled",
                   "authenticator_replacement_denied","authenticator_replaced"):
        assert action in recorded, (action,recorded)
    assert recorded.count("authenticator_replaced") == 1
    with psycopg.connect(database, autocommit=True) as db:
        assert db.execute("SELECT count(*) FROM authenticator_replacement WHERE account_id=%s",
                          (owner["subject"],)).fetchone()[0] == 0
    print("PASS authenticator replacement revokes other sessions of the account only, rejects the old seed and "
          "every prior recovery code, accepts the new seed and single-use codes, and records metadata-only events")


def verify_account_recovery(request, admin, local_account, folder, provider, databases):
    """Operator recovery of an operator-managed administrator after loss of every browser-held factor."""
    import psycopg
    owner = local_account("recovered-admin", 2)
    admin("identity","operator","fixture","admit-account-administrator",owner["actor"])

    def factors(code, password=None):
        return {"login":owner["login"],"password":password or owner["password"],"code":code}

    def session_valid(cookie):
        status = request(AUTH+"/passkeys/list",{"login":owner["login"]},cookie=cookie)[0]
        assert status in (200,401), status
        return status == 200

    status, headers, _ = request(AUTH+"/recover",factors(owner["codes"][0]))
    assert status == 200, status
    cookie = headers["Set-Cookie"].split(";",1)[0]
    assert session_valid(cookie)

    # Containment and a single-use recovery invitation, issued at the operator boundary only.
    invitation = folder/"recovery-invitation"
    invitation.write_text(token())
    admin("identity","operator","fixture","recover-account",str(uuid4()),provider,str(invitation),success=False)
    retired = admin("identity","operator","fixture","recover-account",owner["actor"],provider,str(invitation)).split()
    assert retired == [owner["subject"]], retired
    assert not session_valid(cookie)
    admin("fp_auth","operator","retire-account",*retired)
    admin("fp_auth","operator","retire-account",*retired)
    assert request(AUTH+"/recover",factors(owner["codes"][1]))[0] == 401
    print("PASS recovery containment revokes the administrator's sessions and retires every old factor; retry is safe")

    # The owner enrolls new credentials through the ordinary ceremony; nothing old is needed.
    code = invitation.read_text()
    status, _, setup = request(AUTH+"/enrollment/setup",{"token":code})
    assert status == 200, (status, setup)
    seed = b32decode(setup["seed"] + "=" * (-len(setup["seed"]) % 8))
    password = token()
    finish = {"token":code,"login":owner["login"],"password":password,"setupToken":setup["setupToken"]}
    wrong = f"{(int(totp(seed)) + 1) % 1_000_000:06d}"
    assert request(AUTH+"/enrollment/finish",{**finish,"code":wrong})[0] == 401
    if time.time() % 30 > 28:
        time.sleep(2.1)
    status, _, result = request(AUTH+"/enrollment/finish",{**finish,"code":totp(seed)})
    assert status == 200, (status, result)
    assert request(AUTH+"/enrollment/finish",{**finish,"code":totp(seed)})[0] == 409
    assert request(AUTH+"/enrollment/setup",{"token":code})[0] == 409
    status, _, result = request(AUTH+"/recover",factors(setup["recoveryCodes"][0], password))
    assert status == 200 and result["actorId"] == owner["actor"], (status, result)
    with psycopg.connect(databases["identity"], autocommit=True) as db:
        assert db.execute("SELECT EXISTS (SELECT FROM account_administrator WHERE account_id=%s)",
                          (owner["actor"],)).fetchone()[0]
        journal = [row[0] for row in db.execute(
            "SELECT action FROM identity_operator_journal WHERE user_id=%s", (owner["actor"],))]
        assert {"issue-recovery-invitation","accept-recovery-invitation"} <= set(journal), journal
        # AR-5: metadata-only Audit events wait in Identity's outbox (no Audit is configured in this fixture).
        events = sorted(db.execute("SELECT action, actor, delivered_at IS NULL FROM identity_audit_outbox WHERE target=%s",
                                   (owner["actor"],)).fetchall())
        assert events == sorted([("fp.identity.account.recovery.request","fixture",True),
                                 ("fp.identity.account.recovery.contain","fixture",True),
                                 ("fp.identity.account.sessions.revoke","fixture",True),
                                 ("fp.identity.account.recovery.complete",owner["actor"],True)]), events
    with psycopg.connect(databases["fp_auth"], autocommit=True) as db:
        assert db.execute("SELECT action FROM credential_event WHERE account_id=%s AND action='operator_retire'",
                          (owner["subject"],)).fetchall() == [("operator_retire",)]
        # AR-5: fp_auth learned both credentials' canonical account at sign-in, so the retirement and the new
        # enrollment target that account in Audit; with no Audit configured they wait undelivered.
        targets = db.execute("SELECT a.canonical_actor::text, e.action, e.audit_delivered_at IS NULL FROM credential_event e "
                             "JOIN local_account a ON a.id=e.account_id WHERE a.canonical_actor=%s "
                             "AND e.action IN ('operator_retire','initial_enrollment')", (owner["actor"],)).fetchall()
        assert {row[1] for row in targets} == {"operator_retire","initial_enrollment"} and all(row[2] for row in targets), targets
    print("PASS recovery enrollment verifies the new authenticator, issues fresh recovery codes, is single-use "
          "and restores the same canonical administrator")


def main():
    ctx = ssl.create_default_context(cafile=CERT)
    uid = uuid4().hex
    workload = "fp_auth-" + uid
    provider = "local-" + uid
    issuer = "urn:fp:local:" + uid
    login = "fixture-" + uid
    password = token()
    codes = [token(), token()]
    seed = secrets.token_bytes(20)

    def request(url, payload=None, *, origin=ORIGIN, cookie=None):
        headers = {"Origin":origin}
        if payload is not None:
            headers["Content-Type"] = "application/json"
        if cookie:
            headers["Cookie"] = cookie
        req = Request(url, headers=headers, data=None if payload is None else json.dumps(payload).encode())
        try:
            with urlopen(req, context=ctx, timeout=4) as res:
                return res.status, res.headers, json.load(res)
        except HTTPError as res:
            return res.status, res.headers, json.load(res)

    def wait(server, url):
        for _ in range(80):
            assert server.poll() is None
            try:
                if request(url+"/health/ready")[0] == 200:
                    return
            except URLError:
                time.sleep(.05)
        raise AssertionError("service never became ready")

    with tempfile.TemporaryDirectory() as tmp, ExitStack() as stack:
        folder = Path(tmp)
        for component in ("identity", "fp_auth"):
            for role in ("migration", "runtime"):
                secret = Path(f"/fixture/first-{role}").read_text().strip()
                (folder / f"{component}-{role}").write_text(
                    f"postgresql://fp_{component}_{role}:{secret}@postgres/fp_{component}?sslrootcert={CERT}")
        signer = Ed25519PrivateKey.generate()
        private, public = folder/"proof.key", folder/"proof.pub"
        private.write_bytes(signer.private_bytes(Encoding.PEM, PrivateFormat.PKCS8, NoEncryption()))
        public.write_bytes(signer.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
        trust = folder/"trust.json"
        trust_entries = {workload:{"public_key_file":str(public),
                      "scopes":["identity:establish","identity:revoke"]}}
        enrollment = any(os.environ.get(mode) == "1" for mode in ("FP_TEST_ENROLLMENT", "FP_TEST_ACCOUNT_RECOVERY"))
        if enrollment:
            trust_entries[workload]["scopes"].append("identity:enroll-local")
        if os.environ.get("FP_TEST_PROTECTED_ROLES") == "1":
            trust_entries[workload]["scopes"].append("identity:manage-account-administrators")
        browser = os.environ.get("FP_TEST_SHELL") == "1"
        if browser:
            from serve_browser import configure_browser
            trust_entries.update(configure_browser(folder, ORIGIN))
        trust.write_text(json.dumps(trust_entries))
        for key, data in (("envelope",token()),("password",password),("seed",b32encode(seed).decode()),
                          ("recovery","\n".join(codes))):
            (folder/key).write_text(data)
        base_env = dict(os.environ,FP_TOTP_KEY_FILE=str(folder/"envelope"),
            FP_WORKLOAD_TRUST_FILE=str(trust),FP_IDENTITY_LISTEN="127.0.0.1:8444",
            FP_PROOF_PRIVATE_KEY_FILE=str(private),FP_IDENTITY_ORIGIN=IDENTITY,
            FP_IDENTITY_CA_FILE=CERT,FP_BROWSER_ORIGIN=ORIGIN,FP_PROOF_ISSUER=workload,
            FP_PROVIDER_ID=provider,FP_LOCAL_ISSUER=issuer)
        if browser and any(os.environ.get(mode) == "1" for mode in ("FP_TEST_ADMIN_K3S", "FP_TEST_WORKSPACE_K3S")):
            base_env.update(FP_IDENTITY_LISTEN="0.0.0.0:8444", FP_AUTH_LISTEN="0.0.0.0:8443")
        if browser:
            base_env.update(FP_DELEGATION_ISSUER="fixture-delegate", FP_DELEGATION_KEY_FILE=str(folder/"delegate.pem"))
        if enrollment:
            base_env["FP_ENROLLMENT_PROVIDER_ID"] = provider

        def env(component, role):
            return dict(base_env,FP_DATABASE_URL_FILE=str(folder/f"{component}-{role}"))

        def admin(component, *args, success=True):
            executable = "/app/fp-" + component.replace("_","-").removeprefix("fp-")
            result = subprocess.run([executable,*args],env=env(component,"migration"),
                                    capture_output=True,text=True)
            assert (result.returncode == 0) == success, result.stderr
            return result.stdout.strip()

        admin("identity","migrate")
        admin("fp_auth","migrate")
        admin("identity", "workload-key", "admit", "fixture", workload, str(public))
        if browser:
            admin("identity", "workload-key", "admit", "fixture", "fixture-shell-session", str(folder/"shell.pub"))
        actor = admin("identity","operator","fixture","create-user","Local user")
        admin("identity","operator","fixture","add-provider",provider,issuer,workload)
        admin("identity","operator","fixture","enable-provider",provider)
        if os.environ.get("FP_TEST_BOOTSTRAP_ENROLLMENT") == "1":
            path = folder/"browser-bootstrap"
            path.write_text(token())
            admin("identity","operator","fixture","bootstrap-enrollment",actor,provider,str(path))
            admin("identity","operator","fixture","bootstrap-enrollment",actor,provider,str(path),success=False)
        else:
            bootstrap = ("bootstrap",login,str(folder/"password"),str(folder/"seed"),str(folder/"recovery"))
            subject = admin("fp_auth","operator",*bootstrap)
            admin("fp_auth","operator",*bootstrap,success=False)
            admin("identity","operator","fixture","link",provider,subject,actor)

        for service, component, base in (("identity","identity",IDENTITY),
                                         ("auth","fp_auth","https://localhost:8443")):
            started = time.monotonic()
            running = stack.enter_context(subprocess.Popen(["/app/fp-"+("auth" if service == "auth" else "identity")],env=env(component,"runtime")))
            stack.callback(running.terminate)
            wait(running,base)
            print(f"MEASURE {component} startup to TLS readiness {(time.monotonic()-started)*1000:.1f}ms")

        if browser:
            from serve_browser import run_browser
            run_browser(folder, stack, login, password, seed, codes[0], actor, provider, ctx)
            return

        credentials = {"login":login,"password":password,"code":totp(seed)}
        assert request(AUTH+"/login",credentials,origin="https://foreign.example")[0] == 403
        assert request(AUTH+"/login",{**credentials,"password":"incorrect"})[0] == 401
        if time.time()%30 > 28:
            time.sleep(2.1)
        credentials["code"] = totp(seed)
        status, headers, payload = request(AUTH+"/login",credentials)
        assert status == 200 and payload["actorId"] == actor, (status,payload)
        full_cookie = headers["Set-Cookie"]
        assert all(flag in full_cookie for flag in ("Path=/","HttpOnly","Secure","SameSite=Lax"))
        cookie = full_cookie.split(";",1)[0]
        assert request(AUTH+"/login",credentials)[0] == 401
        recovered = {**credentials,"code":codes[0]}
        assert request(AUTH+"/recover",recovered)[2]["actorId"] == actor
        assert request(AUTH+"/recover",recovered)[0] == 401
        assert request(AUTH+"/logout",{},cookie=cookie)[0] == 200
        if os.environ.get("FP_TEST_PASSKEYS") == "1":
            verify_passkey(request, seed, credentials, actor)
        def local_account(name, count):
            account = {"login":f"{name}-{uid}","password":token(),"seed":secrets.token_bytes(20),
                       "codes":[token() for _ in range(count)]}
            for key, data in (("password",account["password"]),("seed",b32encode(account["seed"]).decode()),
                              ("recovery","\n".join(account["codes"]))):
                (folder/f"{name}-{key}").write_text(data)
            account["subject"] = admin("fp_auth","operator","add-account",account["login"],
                *(str(folder/f"{name}-{key}") for key in ("password","seed","recovery")))
            account["actor"] = admin("identity","operator","fixture","create-user",name)
            admin("identity","operator","fixture","link",provider,account["subject"],account["actor"])
            return account
        if os.environ.get("FP_TEST_REPLACE_AUTHENTICATOR") == "1":
            verify_authenticator_replacement(request, local_account, (folder/"fp_auth-migration").read_text())
        if os.environ.get("FP_TEST_ACCOUNT_RECOVERY") == "1":
            verify_account_recovery(request, admin, local_account, folder, provider,
                {component: (folder/f"{component}-migration").read_text() for component in ("identity","fp_auth")})
        replacement_login = login + "-recovered"
        replacement_password = token()
        replacement_codes = [token(), token()]
        (folder/"replacement-password").write_text(replacement_password)
        (folder/"replacement-seed").write_text(b32encode(secrets.token_bytes(20)).decode())
        (folder/"replacement-recovery").write_text("\n".join(replacement_codes))
        replacement = admin("fp_auth", "operator", "add-account", replacement_login,
                            str(folder/"replacement-password"), str(folder/"replacement-seed"),
                            str(folder/"replacement-recovery"))
        admin("identity", "operator", "fixture", "migrate-binding",
              provider, subject, provider, replacement, actor)
        status, _, result = request(AUTH+"/recover", {"login":replacement_login,
                                     "password":replacement_password, "code":replacement_codes[0]})
        assert status == 200 and result["actorId"] == actor, (status,result)
        status, headers, _ = request(AUTH+"/recover", {**credentials, "code":codes[1]})
        assert status == 503 and headers.get("Set-Cookie") is None
        print("PASS operator recovery to replacement credentials preserves canonical actor; retired credentials cannot establish a session")
        for _ in range(8):
            code = request(AUTH+"/login",{**credentials,"login":"nonexistent"})[0]
            if code == 429:
                break
        assert request(AUTH+"/login",{**credentials,"login":"nonexistent"})[0] == 429
        print("PASS one-time bootstrap, canonical login, exact origin, password rejection, replay-resistant TOTP and recovery, cookie policy, logout and rate enforcement")


if __name__ == "__main__":
    main()
