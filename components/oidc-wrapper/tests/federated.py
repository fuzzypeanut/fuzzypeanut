"""PRD 0041 service tests: federated invitation acceptance and administrator step-up, against real IdPs.

Dex (pinned in run.sh) issues no auth_time, so it proves that a step-up without auth_time is refused. Keycloak, a
test-only fixture also pinned in run.sh, honours prompt=login and max_age and returns auth_time, so it proves the
accepted step-up. Every account, password and key here is a disposable test fixture.
"""
import base64
from hashlib import sha256
import html
import json
import re
import secrets
import time
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import Request
from uuid import uuid4


def run(t):
    """t: the conformance context (browser, status, execute, identity paths, keys and database)."""
    browser, status, execute, identity, admin, db = (t["browser"], t["status"], t["execute"], t["identity"],
                                                     t["admin"], t["identity_db"])

    def login(target, username, keycloak=False):
        """Signs in at the IdP and returns the platform callback URL it redirects to."""
        with browser.open(target, timeout=15) as page:
            url, body = page.url, page.read().decode()
        if keycloak:
            action = re.search(r'<form[^>]*id="kc-form-login"[^>]*action="([^"]+)"', body)
            assert action, "Keycloak served no login form (prompt=login must show one)"
            url, data = html.unescape(action.group(1)), {"username": username, "password": "password"}
        else:
            data = {"login": username, "password": "password"}
        try:
            browser.open(Request(url, data=urlencode(data).encode()), timeout=15)
        except HTTPError as redirect:
            assert redirect.status in (302, 303), redirect.status
            return redirect.headers["Location"]
        raise AssertionError("the IdP did not redirect to the platform callback")

    def merged(message):
        """Response headers as a dict, with every Set-Cookie kept (the callback also retires its flow cookie)."""
        headers = dict(message)
        headers["Set-Cookie"] = "\n".join(message.get_all("Set-Cookie") or [])
        return headers

    def callback(url, link_session=None):
        headers = {"x-fp-link-session": link_session} if link_session else {}
        try:
            with browser.open(Request(url, headers=headers), timeout=15) as reply:
                body = reply.read()
                return reply.status, merged(reply.headers), json.loads(body) if body else None
        except HTTPError as failure:
            body = failure.read()
            return failure.status, merged(failure.headers), json.loads(body) if body else None

    def invitation(origin, token):
        code, payload = status(Request(origin + "/internal/v1/oidc/invitation/begin", method="POST",
                                       headers={"Origin": origin, "x-fp-invitation": token}))
        assert code == 200, (code, payload)
        return payload["authorizationUrl"]

    def token_file():
        token = secrets.token_urlsafe(32)
        path = t["folder"] / f"invitation-{uuid4().hex}"
        path.write_text(token)
        return token, str(path)

    def bindings(actor):
        return sorted(db.execute("SELECT provider_id,subject,enabled FROM identity_binding WHERE user_id=%s",
                                 (actor,)).fetchall())

    def invitation_state(token):
        return db.execute("SELECT bound_at IS NOT NULL FROM account_invitation WHERE token_digest=%s",
                          (sha256(token.encode()).digest(),)).fetchone()[0]

    dex_origin, dex_provider = t["origin"], t["provider"]

    # Recovery invitation through Dex (IDP-R3, IDP-9 at service level).
    invitee = execute(identity, admin, "operator", "fixture", "create-user", "Federated invitee")
    token, path = token_file()
    execute(identity, admin, "operator", "fixture", "recover-account", invitee, dex_provider, path)
    url = invitation(dex_origin, token)
    assert parse_qs(urlsplit(url).query)["code_challenge_method"] == ["S256"]
    # admin@example.com is already bound to another account: refused, and the invitation stays unused.
    code, headers, payload = callback(login(url, "admin@example.com"))
    assert code == 403 and payload["code"] == "INVITATION_UNAVAILABLE", (code, payload)
    assert headers.get("x-fp-invitation-result") == "refused" and not invitation_state(token)
    assert bindings(invitee) == []
    code, headers, payload = callback(login(invitation(dex_origin, token), "invitee@example.com"))
    assert code == 200 and payload["actorId"] == invitee, (code, payload)
    assert "__Host-fp_session=" in headers.get("Set-Cookie", "") and invitation_state(token)
    [(bound_provider, invitee_subject, enabled)] = bindings(invitee)
    assert bound_provider == dex_provider and enabled
    # The consumed link is refused for any identity and changes nothing.
    for user in ("invitee@example.com", "migrate@example.com"):
        code, headers, payload = callback(login(invitation(dex_origin, token), user))
        assert code == 403 and payload["code"] == "INVITATION_UNAVAILABLE", (user, code, payload)
    assert bindings(invitee) == [(dex_provider, invitee_subject, True)]
    print("PASS federated recovery invitation through Dex: a bound identity is refused, the invitee binds once, "
          "the session names the invited actor, and reuse is refused")

    # Recovery of a federated account re-binds the identity that accepts it to the same actor.
    token, path = token_file()
    retired = execute(identity, admin, "operator", "fixture", "recover-account", invitee, dex_provider, path)
    assert retired.split() == [invitee_subject], retired
    assert bindings(invitee) == [(dex_provider, invitee_subject, False)]
    code, _, payload = callback(login(invitation(dex_origin, token), "invitee@example.com"))
    assert code == 200 and payload["actorId"] == invitee, (code, payload)
    assert bindings(invitee) == [(dex_provider, invitee_subject, True)]
    print("PASS recovery disables the federated binding and the recovery invitation re-binds the same identity and actor")

    # An expired invitation is refused.
    expired = execute(identity, admin, "operator", "fixture", "create-user", "Expired invitee")
    token, path = token_file()
    execute(identity, admin, "operator", "fixture", "recover-account", expired, dex_provider, path)
    db.execute("UPDATE account_invitation SET expires_at=clock_timestamp()-interval '1 second' WHERE token_digest=%s",
               (sha256(token.encode()).digest(),))
    code, _, payload = callback(login(invitation(dex_origin, token), "invitee2@example.com"))
    assert code == 403 and payload["code"] == "INVITATION_UNAVAILABLE" and bindings(expired) == [], (code, payload)
    print("PASS an expired invitation is refused and binds nothing")

    # Keycloak: bootstrap invitation of the anchor administrator, then an accepted step-up.
    kc_origin, kc_provider, kc_workload = t["keycloak_origin"], t["keycloak_provider"], t["keycloak_workload"]
    anchor = execute(identity, admin, "operator", "fixture", "create-user", "Keycloak anchor administrator")
    token, path = token_file()
    execute(identity, admin, "operator", "fixture", "bootstrap-enrollment", anchor, kc_provider, path)
    code, headers, payload = callback(login(invitation(kc_origin, token), "anchor", keycloak=True))
    assert code == 200 and payload["actorId"] == anchor, (code, payload)
    handle = re.search(r"__Host-fp_session=([A-Za-z0-9_-]{43})", headers["Set-Cookie"]).group(1)
    assert db.execute("SELECT operator_managed FROM account_administrator WHERE account_id=%s", (anchor,)).fetchone() == (True,)
    print("PASS bootstrap invitation through Keycloak binds the anchor administrator created by the operator")

    target = execute(identity, admin, "operator", "fixture", "create-user", "Appointed administrator")
    execute(identity, admin, "operator", "fixture", "link", kc_provider, "fixture-target-subject", target)
    session_digest = sha256(handle.encode()).hexdigest()

    def administrators():
        return [row[0] for row in db.execute("SELECT account_id::text FROM account_administrator ORDER BY 1").fetchall()]

    def step_up(origin, link_session, revision=1):
        code, payload = status(Request(origin + "/internal/v1/oidc/step-up/begin", method="POST",
            data=json.dumps({"accountId": target, "assigned": True, "revision": revision,
                             "requestId": str(uuid4())}).encode(),
            headers={"Origin": origin, "x-fp-link-session": link_session, "Content-Type": "application/json"}))
        assert code == 200, (code, payload)
        query = parse_qs(urlsplit(payload["authorizationUrl"]).query)
        assert query["prompt"] == ["login"] and query["max_age"] == ["300"], query
        return payload["authorizationUrl"]

    before = administrators()
    # Identity refuses a proof whose auth_time is missing or older than 300 s, before any change.
    for auth_time in (None, int(time.time()) - 301):
        body = json.dumps({"sessionDigest": session_digest, "accountId": target, "assigned": True, "revision": 1,
                           "requestId": str(uuid4())}).encode()
        claims = {"sub": "kc-anchor-is-irrelevant", "provider_id": kc_provider, "upstream_issuer": t["keycloak_issuer"],
                  "account_command_digest": base64.urlsafe_b64encode(sha256(body).digest()).rstrip(b"=").decode()}
        if auth_time is not None:
            claims["auth_time"] = auth_time
        code, payload = status(Request(t["identity_origin"] + "/internal/v1/identity/accounts/administrators/step-up",
                                       data=body, headers=t["sign"](kc_workload, "identity:step-up-account-administrators",
                                                                    claims)))
        assert code == 403 and payload["code"] == "STEP_UP_REQUIRED", (auth_time, code, payload)
    assert administrators() == before
    # Another session's digest at the callback is refused and changes nothing.
    code, _, _ = callback(login(step_up(kc_origin, session_digest), "anchor", keycloak=True), sha256(b"other").hexdigest())
    assert code == 403 and administrators() == before
    code, headers, _ = callback(login(step_up(kc_origin, session_digest), "anchor", keycloak=True), session_digest)
    assert code == 204 and headers.get("x-fp-step-up-result") == "saved", (code, headers)
    assert headers.get("x-fp-mfa") in ("reported", "unreported")
    assert sorted(before + [target]) == administrators()
    print(f"PASS Keycloak step-up with prompt=login, max_age=300 and a fresh auth_time appoints an administrator "
          f"(MFA {headers['x-fp-mfa']}); Identity refuses missing and stale auth_time and changes nothing")

    # Dex returns no auth_time: its step-up is refused before Identity is asked, and nothing changes.
    dex_admin = sha256(b"any session: the adapter refuses before asking Identity").hexdigest()
    code, headers, payload = callback(login(step_up(dex_origin, dex_admin), "admin@example.com"), dex_admin)
    assert code == 403 and payload["code"] == "STEP_UP_REQUIRED" and headers.get("x-fp-step-up-result") == "refused"
    assert sorted(before + [target]) == administrators()
    print("PASS a step-up whose ID token carries no auth_time (Dex v2.44) is refused with STEP_UP_REQUIRED")
