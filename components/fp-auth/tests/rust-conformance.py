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


def jwt(signer, claims):
    """A compact EdDSA JWT signed by a fixture workload key (no key ID: the trust entry's single key)."""
    def part(value):
        return urlsafe_b64encode(json.dumps(value, separators=(",", ":")).encode()).rstrip(b"=").decode()
    message = part({"alg":"EdDSA","typ":"JWT"}) + "." + part(claims)
    return message + "." + urlsafe_b64encode(signer.sign(message.encode())).rstrip(b"=").decode()


def verify_admin_reset(request, admin, local_account, databases, fixture):
    """PRD 0008: administrator-authorized authenticator reset, organization invitations and federation continuity."""
    import psycopg
    reset_url = "https://localhost:8443/api/v1/admin/accounts/authenticator-reset"
    anchor = local_account("reset-anchor", 2)
    deputy = local_account("reset-deputy", 2)
    target = local_account("reset-target", 4)
    peer = local_account("reset-peer", 2)
    suspended = local_account("reset-suspended", 2)
    admin("identity","operator","fixture","admit-account-administrator",anchor["actor"])
    with psycopg.connect(databases["identity"], autocommit=True) as db:
        # Browser-appointed (non-anchor) administrators, as the administrative Shell appoints them.
        for account in (deputy, peer):
            db.execute("SELECT set_account_administrator(%s,true,false)", (account["actor"],))
    admin("identity","operator","fixture","disable-user",suspended["actor"])
    federated = "oidc-" + fixture["uid"]
    federated_issuer = "https://idp.example/" + fixture["uid"]
    admin("identity","operator","fixture","add-provider",federated,federated_issuer,fixture["oidc"])
    admin("identity","operator","fixture","enable-provider",federated)
    admin("identity","operator","fixture","link",federated,"federated-target",target["actor"])
    secrets_seen = []

    def call_identity(path, proof, raw):
        req = Request(IDENTITY+path, data=raw, method="POST",
                      headers={"Authorization":"Bearer "+proof,"Content-Type":"application/json"})
        try:
            with urlopen(req, context=fixture["tls"], timeout=4) as res:
                return res.status, json.load(res)
        except HTTPError as res:
            return res.status, json.load(res)

    def federated_sign_in(subject):
        now = int(time.time())
        proof = jwt(fixture["oidc_key"], {"iss":fixture["oidc"],"aud":"fp.identity","sub":subject,"iat":now,"nbf":now,
            "exp":now+30,"jti":uuid4().hex,"scope":"identity:establish","provider_id":federated,
            "upstream_issuer":federated_issuer})
        return call_identity("/internal/v1/identity/sessions", proof, b"")

    def administer(path, body):
        """The administrative Gateway's request-bound account administration proof."""
        raw = json.dumps(body, separators=(",", ":")).encode()
        now = int(time.time())
        proof = jwt(fixture["gateway_key"], {"iss":fixture["gateway"],"aud":"fp.identity","sub":fixture["gateway"],
            "iat":now,"nbf":now,"exp":now+5,"jti":uuid4().hex,"scope":"identity:administer-accounts",
            "account_command_digest":urlsafe_b64encode(hashlib.sha256(raw).digest()).rstrip(b"=").decode()})
        return call_identity(path, proof, raw)

    def next_step():
        time.sleep(30 - time.time() % 30 + 0.3)

    def next_minute():
        time.sleep(60 - time.time() % 60 + 0.3)

    def sign_in(account, seed=None, password=None):
        status, headers, payload = request(AUTH+"/login",{"login":account["login"],
            "password":password or account["password"],"code":totp(seed or account["seed"])})
        return status, (headers["Set-Cookie"].split(";",1)[0] if status == 200 else None), payload

    def session_valid(account, cookie):
        status = request(AUTH+"/passkeys/list",{"login":account["login"]},cookie=cookie)[0]
        assert status in (200,401), status
        return status == 200

    def reset(actor, account_id, *, cookie, key=None, invitation=None, password=None, code=None):
        body = {"login":actor["login"],"password":password or actor["password"],"code":code or totp(actor["seed"]),
                "accountId":account_id,"token":invitation or token()}
        return request(reset_url, body, cookie=cookie, headers={"Idempotency-Key":key or str(uuid4())})

    def lookup(cookie, account_id):
        return administer("/internal/v1/identity/accounts/administration",
                          {"handle":cookie.split("=",1)[1],"accountId":account_id})

    # Sessions held before the reset, and fixture rows standing for a passkey and a CardDAV device of the target.
    next_minute()
    sessions = {}
    for name, account in (("anchor",anchor),("deputy",deputy),("target",target),("peer",peer)):
        status, sessions[name], _ = sign_in(account)
        assert status == 200, (name, status)
    with psycopg.connect(databases["fp_auth"], autocommit=True) as db:
        db.execute("INSERT INTO passkey_credential (id,account_id,credential) VALUES (%s,%s,'{}'::jsonb)",
                   (secrets.token_bytes(16), target["subject"]))
    with psycopg.connect(databases["identity"], autocommit=True) as db:
        db.execute("""INSERT INTO device_credential (id,secret_digest,account,account_generation,provider,provider_revision,
                issuer,subject,organization,protocol,books,name)
            SELECT %s,%s,u.id,u.session_generation,b.provider_id,p.revision,b.issuer,b.subject,'fixture','carddav',
                ARRAY['personal'],'fixture device'
            FROM canonical_user u JOIN identity_binding b ON b.user_id=u.id JOIN provider p ON p.id=b.provider_id
            WHERE u.id=%s AND b.provider_id=%s""", (uuid4(), secrets.token_bytes(32), target["actor"], fixture["provider"]))
    status, signed = federated_sign_in("federated-target")
    assert status == 201 and signed["actorId"] == target["actor"], (status, signed)

    # The administrative lookup offers a reset only for another enabled, natively bound, non-anchor account.
    eligible = lambda cookie, account: lookup(cookie, account["actor"])[1]["resetEligible"]
    assert eligible(sessions["anchor"], target) and eligible(sessions["deputy"], peer)
    assert not eligible(sessions["anchor"], anchor) and not eligible(sessions["deputy"], anchor)
    assert not eligible(sessions["anchor"], suspended)
    assert not lookup(sessions["anchor"], target["actor"])[1]["enrollmentEligible"]
    print("PASS the account lookup offers a reset only for another enabled, natively bound account other than the anchor")

    # Denials. Each verified attempt spends that account's authenticator code, so each account acts once per step.
    next_step()
    assert reset(target, deputy["actor"], cookie=sessions["target"])[0] == 403, "a non-administrator reset an account"
    assert reset(anchor, anchor["actor"], cookie=sessions["anchor"])[0] == 403, "an administrator reset themselves"
    assert reset(deputy, anchor["actor"], cookie=sessions["deputy"])[0] == 403, "the anchor administrator was reset"
    assert reset(peer, target["actor"], cookie=sessions["target"])[0] == 403, "another account's session was accepted"
    assert reset(anchor, target["actor"], cookie=sessions["anchor"], password="incorrect password")[0] == 401
    assert reset(anchor, target["actor"], cookie=None)[0] == 401
    assert reset(anchor, target["actor"], cookie=sessions["anchor"], invitation="short")[0] == 400
    assert request(reset_url, {"login":anchor["login"],"password":anchor["password"],"code":"000000",
        "accountId":target["actor"],"token":token()}, cookie=sessions["anchor"])[0] == 400, "a reset without a request ID"
    assert reset(anchor, target["actor"], cookie=sessions["anchor"], code=f"{(int(totp(anchor['seed']))+1)%1_000_000:06d}")[0] == 401
    assert reset(anchor, target["actor"], cookie=sessions["anchor"], key="not-a-uuid")[0] == 400
    next_step()
    assert reset(anchor, suspended["actor"], cookie=sessions["anchor"])[0] == 403, "a suspended account was reset"
    peer_key, peer_token = str(uuid4()), token()
    status, _, peer_reset = reset(deputy, peer["actor"], cookie=sessions["deputy"], key=peer_key, invitation=peer_token)
    assert status == 200 and set(peer_reset) == {"expiresAt"}, (status, peer_reset)
    print("PASS reset is refused for a non-administrator, a self-target, the anchor administrator, another account's "
          "session, wrong factors, a missing or invalid request ID and a suspended account; a non-anchor administrator "
          "reset another non-anchor administrator")

    next_step()
    reset_key, reset_token = str(uuid4()), token()
    secrets_seen.append(reset_token)
    code = totp(anchor["seed"])
    status, _, issued = reset(anchor, target["actor"], cookie=sessions["anchor"], key=reset_key, invitation=reset_token,
                              code=code)
    assert status == 200 and set(issued) == {"expiresAt"}, (status, issued)
    assert reset(anchor, target["actor"], cookie=sessions["anchor"], key=reset_key, invitation=reset_token,
                 code=code)[0] == 401, "a replayed authenticator code was accepted"
    assert reset(deputy, peer["actor"], cookie=sessions["deputy"], key=peer_key)[0] == 409, \
        "a reused request ID with a different invitation was accepted"
    next_step()
    status, _, retried = reset(anchor, target["actor"], cookie=sessions["anchor"], key=reset_key, invitation=reset_token)
    assert status == 200 and retried == issued, (status, retried)
    print("PASS an administrator reset returns only the invitation expiry; a replayed code and a changed replay are "
          "refused and an exact retry returns the same result")

    # Containment of the target: sessions, factors, passkeys and devices; the canonical account and federation remain.
    next_minute()
    assert not session_valid(target, sessions["target"]) and not session_valid(peer, sessions["peer"])
    assert session_valid(anchor, sessions["anchor"]) and session_valid(deputy, sessions["deputy"])
    assert sign_in(target)[0] == 401
    assert request(AUTH+"/recover",{"login":target["login"],"password":target["password"],"code":target["codes"][0]})[0] == 401
    status, signed = federated_sign_in("federated-target")
    assert status == 201 and signed["actorId"] == target["actor"], (status, signed)
    with psycopg.connect(databases["identity"], autocommit=True) as db:
        bindings = dict(db.execute("SELECT provider_id,enabled FROM identity_binding WHERE user_id=%s",
                                   (target["actor"],)).fetchall())
        assert bindings == {fixture["provider"]:False, federated:True}, bindings
        assert db.execute("SELECT count(*) FROM device_credential WHERE account=%s AND revoked_at IS NULL",
                          (target["actor"],)).fetchone()[0] == 0
        assert db.execute("SELECT enabled FROM canonical_user WHERE id=%s", (target["actor"],)).fetchone()[0]
        events = sorted(db.execute("SELECT action,actor FROM identity_audit_outbox WHERE target=%s AND action LIKE %s",
                                   (target["actor"],"fp.identity.account.%")).fetchall())
        assert events == sorted((f"fp.identity.account.{action}",anchor["actor"]) for action in
            ("reset.request","reset.contain","sessions.revoke","devices.revoke")), events
        assert db.execute("SELECT count(*) FROM identity_audit_outbox WHERE target=%s AND actor=%s AND action=%s",
            (peer["actor"],deputy["actor"],"fp.identity.account.reset.request")).fetchone()[0] == 1
        db.execute("UPDATE account_invitation SET expires_at=clock_timestamp()-interval '1 second' WHERE request_id=%s",
                   (peer_key,))
    with psycopg.connect(databases["fp_auth"], autocommit=True) as db:
        enabled, login = db.execute("SELECT enabled,login FROM local_account WHERE id=%s", (target["subject"],)).fetchone()
        assert not enabled and login == "retired." + target["subject"], (enabled, login)
        for table in ("passkey_credential","recovery_code"):
            assert db.execute(f"SELECT count(*) FROM {table} WHERE account_id=%s", (target["subject"],)).fetchone()[0] == 0
        assert db.execute("SELECT action,actor FROM credential_event WHERE account_id=%s AND action LIKE %s",
            (target["subject"],"%retire")).fetchall() == [("admin_retire",anchor["actor"])]
    print("PASS a reset revokes the target's sessions, password, authenticator, recovery codes, passkeys and devices, "
          "keeps its canonical account and federated sign-in, and records attributed metadata-only events once")

    # The expired, the unknown and the reset invitation through the shared enrollment ceremony.
    assert request(AUTH+"/enrollment/setup",{"token":peer_token})[0] == 401, "an expired reset invitation opened"
    # A lapsed reset invitation is replaced by resetting again; nothing is left to retire.
    renewed = token()
    status, _, again = reset(deputy, peer["actor"], cookie=sessions["deputy"], invitation=renewed)
    assert status == 200 and set(again) == {"expiresAt"}, (status, again)
    assert request(AUTH+"/enrollment/setup",{"token":renewed})[0] == 200
    assert request(AUTH+"/enrollment/setup",{"token":token()})[0] == 401, "an unknown invitation opened"
    status, _, setup = request(AUTH+"/enrollment/setup",{"token":reset_token})
    assert status == 200, (status, setup)
    seed = b32decode(setup["seed"] + "=" * (-len(setup["seed"]) % 8))
    password = token()
    secrets_seen.extend([password, setup["seed"], *setup["recoveryCodes"]])
    finish = {"token":reset_token,"login":target["login"],"password":password,"setupToken":setup["setupToken"]}
    assert request(AUTH+"/enrollment/finish",{**finish,"code":f"{(int(totp(seed))+1)%1_000_000:06d}"})[0] == 401
    if time.time() % 30 > 28:
        time.sleep(2.1)
    status, _, result = request(AUTH+"/enrollment/finish",{**finish,"code":totp(seed)})
    assert status == 200, (status, result)
    assert request(AUTH+"/enrollment/finish",{**finish,"code":totp(seed)})[0] == 409
    assert request(AUTH+"/enrollment/setup",{"token":reset_token})[0] == 409
    next_step()
    status, _, signed = sign_in(target, seed=seed, password=password)
    assert status == 200 and signed["actorId"] == target["actor"], (status, signed)
    status, _, signed = request(AUTH+"/recover",{"login":target["login"],"password":password,"code":setup["recoveryCodes"][0]})
    assert status == 200 and signed["actorId"] == target["actor"], (status, signed)
    verify_passkey(request, seed, {"login":target["login"],"password":password,"code":""}, target["actor"])
    with psycopg.connect(databases["identity"], autocommit=True) as db:
        assert db.execute("SELECT actor FROM identity_audit_outbox WHERE target=%s AND action=%s",
            (target["actor"],"fp.identity.account.reset.complete")).fetchall() == [(target["actor"],)]
    print("PASS the reset invitation enrolls a verified new authenticator, fresh recovery codes and a passkey for the "
          "same canonical account; expired, unknown, consumed and replayed invitations and setups are refused")

    # A federated-only account adds native credentials through an organization invitation.
    member = admin("identity","operator","fixture","create-user","Federated member")
    admin("identity","operator","fixture","link",federated,"federated-member",member)
    status, current = lookup(sessions["anchor"], member)
    assert status == 200 and current["enrollmentEligible"] and not current["resetEligible"], (status, current)
    invite_key, invite_token = str(uuid4()), token()
    secrets_seen.append(invite_token)
    handle = sessions["anchor"].split("=",1)[1]
    invitation = {"handle":handle,"accountId":member,"token":invite_token,"requestId":invite_key,
                  "organizationId":"fixture-organization"}
    status, issued = administer("/internal/v1/identity/accounts/invitations", invitation)
    assert status == 200 and set(issued) == {"expiresAt"}, (status, issued)
    assert administer("/internal/v1/identity/accounts/invitations", invitation) == (200, issued)
    assert administer("/internal/v1/identity/accounts/invitations",
                      {**invitation,"organizationId":"other-organization"})[0] == 409
    assert administer("/internal/v1/identity/accounts/invitations", {"handle":handle,"accountId":target["actor"],
        "token":token(),"requestId":str(uuid4())})[0] == 409, "an invitation was issued to a natively bound account"
    status, _, setup = request(AUTH+"/enrollment/setup",{"token":invite_token})
    assert status == 200, (status, setup)
    member_seed = b32decode(setup["seed"] + "=" * (-len(setup["seed"]) % 8))
    member_login, member_password = "federated-member-" + fixture["uid"], token()
    secrets_seen.extend([member_password, setup["seed"]])
    if time.time() % 30 > 28:
        time.sleep(2.1)
    status, _, _ = request(AUTH+"/enrollment/finish",{"token":invite_token,"login":member_login,"password":member_password,
        "setupToken":setup["setupToken"],"code":totp(member_seed)})
    assert status == 200, status
    next_step()
    status, _, signed = request(AUTH+"/login",{"login":member_login,"password":member_password,"code":totp(member_seed)})
    assert status == 200 and signed["actorId"] == member, (status, signed)
    status, signed = federated_sign_in("federated-member")
    assert status == 201 and signed["actorId"] == member, (status, signed)
    with psycopg.connect(databases["identity"], autocommit=True) as db:
        assert db.execute("SELECT organization_id,account::text,inviter::text,delivered_at FROM membership_outbox "
            "WHERE invitation=%s", (invite_key,)).fetchall() == [("fixture-organization",member,anchor["actor"],None)]
        assert db.execute("SELECT actor FROM identity_audit_outbox WHERE target=%s AND action=%s",
            (member,"fp.identity.account.invitation.issue")).fetchall() == [(anchor["actor"],)]
        rows = [row[0] for row in db.execute("SELECT row_to_json(o)::text FROM identity_audit_outbox o")]
        rows += [row[0] for row in db.execute("SELECT row_to_json(m)::text FROM membership_outbox m")]
    with psycopg.connect(databases["fp_auth"], autocommit=True) as db:
        rows += [row[0] for row in db.execute("SELECT row_to_json(e)::text FROM credential_event e")]
    print("PASS a federated-only account enrolled native credentials through an organization invitation, kept federated "
          "sign-in, and owes exactly one membership of the inviting organization, attributed to the inviter")
    return secrets_seen, rows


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

    def request(url, payload=None, *, origin=ORIGIN, cookie=None, headers=None):
        headers = {"Origin":origin, **(headers or {})}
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
        enrollment = any(os.environ.get(mode) == "1" for mode in
                         ("FP_TEST_ENROLLMENT", "FP_TEST_ACCOUNT_RECOVERY", "FP_TEST_ADMIN_RESET"))
        if enrollment:
            trust_entries[workload]["scopes"].append("identity:enroll-local")
        administrator_reset = os.environ.get("FP_TEST_ADMIN_RESET") == "1"
        fixture = {"uid":uid,"provider":provider,"tls":ctx,"oidc":"fixture-oidc-"+uid,"gateway":"fixture-gateway-"+uid,
                   "oidc_key":Ed25519PrivateKey.generate(),"gateway_key":Ed25519PrivateKey.generate()}
        # The federated enrollment browser case (PRD 0008 AC7) resets the account's authenticator through the Shell.
        if administrator_reset or os.environ.get("FP_TEST_FEDERATED_ENROLLMENT") == "1":
            trust_entries[workload]["scopes"].append("identity:reset-account-authenticator")
        if administrator_reset:
            for name, scope in (("oidc","identity:establish"),("gateway","identity:administer-accounts")):
                path = folder/f"{name}.pub"
                path.write_bytes(fixture[name+"_key"].public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
                trust_entries[fixture[name]] = {"public_key_file":str(path),"scopes":[scope]}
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
        if administrator_reset and not browser:
            # Organization invitations need membership delivery configured. No Authorization runs in this fixture, so
            # completed memberships stay in Identity's outbox, where the test inspects them.
            delegate = Ed25519PrivateKey.generate()
            (folder/"delegate.pem").write_bytes(delegate.private_bytes(Encoding.PEM, PrivateFormat.PKCS8, NoEncryption()))
            base_env.update(FP_DELEGATION_ISSUER="fixture-delegate", FP_DELEGATION_KEY_FILE=str(folder/"delegate.pem"),
                            FP_AUTHORIZATION_ORIGIN="https://localhost:9", FP_AUTHORIZATION_CA_FILE=CERT)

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
        if administrator_reset:
            for name in ("oidc","gateway"):
                admin("identity", "workload-key", "admit", "fixture", fixture[name], str(folder/f"{name}.pub"))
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

        logs = []
        for service, component, base in (("identity","identity",IDENTITY),
                                         ("auth","fp_auth","https://localhost:8443")):
            started = time.monotonic()
            # Service output is kept so it can be searched for secrets, and replayed afterwards.
            log = folder/f"{service}.log"
            logs.append(log)
            output = stack.enter_context(open(log, "wb"))
            stack.callback(lambda log=log: print(log.read_text(errors="replace"), end=""))
            running = stack.enter_context(subprocess.Popen(["/app/fp-"+("auth" if service == "auth" else "identity")],
                env=env(component,"runtime"), stdout=output, stderr=subprocess.STDOUT))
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
        if administrator_reset:
            secrets_seen, records = verify_admin_reset(request, admin, local_account,
                {component: (folder/f"{component}-migration").read_text() for component in ("identity","fp_auth")}, fixture)
            output = "".join(log.read_text(errors="replace") for log in logs)
            leaked = [value for value in secrets_seen if value in output or any(value in row for row in records)]
            assert not leaked, "an invitation token, password, seed or recovery code reached a log or an outbox record"
            print(f"PASS {len(secrets_seen)} invitation tokens, passwords, seeds and recovery codes appear in no service "
                  "log and in no Audit or membership outbox record")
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
