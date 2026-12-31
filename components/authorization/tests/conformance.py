"""Policy, tenant isolation and committed-revision checks over private HTTPS."""
from base64 import urlsafe_b64encode
from concurrent.futures import ThreadPoolExecutor
import hashlib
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
import given_up
import psycopg


def main():
    executable = "/app/fp-authorization"
    tls = ssl.create_default_context(cafile="/fixture/ca.crt")
    org, actor, foreign_actor = str(uuid4()), str(uuid4()), str(uuid4())
    action = "contacts.read"
    resource = {"organizationId":org,"owner":"fp.contacts","type":"platform.route",
                "id":"opaque-id","capabilityVersion":"1.0.0"}
    body = {"organizationId":org,"action":action,"resource":resource}
    other_route = {**resource, "id":"unadmitted-route"}
    policy = {"organization":{"allow":[action]},
              "members":{actor:{"groupIds":["readers"],"scopes":{"allow":[action]}}},
              "groups":{"readers":{"allow":[action]}},
              "entitlements":[{"actorId":actor,"action":action,"resource":route,"effect":"allow"}
                              for route in (resource,other_route)]}

    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        urls = {}
        for role in ("migration", "runtime"):
            password = Path(f"/fixture/first-{role}").read_text().strip()
            urls[role] = f"postgresql://fp_authorization_{role}:{password}@postgres/fp_authorization?sslrootcert=/fixture/ca.crt"
            (folder / role).write_text(urls[role])
        key = Ed25519PrivateKey.generate()
        public = folder / "public.pem"
        public.write_bytes(key.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
        (folder / "trust.json").write_text(json.dumps(
            {"caller":{"public_key_file":str(public),"scopes":["authorization:check"]}}))
        manage, write = "platform.application-access.manage", "contacts.write"
        (folder / "ceiling.json").write_text(json.dumps({"allow":[action, manage, write]}))
        admission = folder / "group-check.json"
        admission.write_text(json.dumps([{**body,"groupIds":["readers","unassigned"]}]))
        admin = dict(os.environ, FP_DATABASE_URL_FILE=str(folder / "migration"))
        runtime = dict(os.environ, FP_DATABASE_URL_FILE=str(folder / "runtime"),
                       FP_WORKLOAD_TRUST_FILE=str(folder / "trust.json"),
                       FP_INSTALLATION_CEILING_FILE=str(folder / "ceiling.json"),
                       FP_GROUP_CHECK_POLICY_FILE=str(admission))
        def install(expected, *, allowed=True, name=None, target=org, snapshot=None, binary=executable, preview=False):
            path = folder / "policy.json"
            path.write_text(json.dumps(policy if snapshot is None else snapshot))
            result = subprocess.run([binary,"install-policy",*(["--preview"] if preview else []),
                                     "fixture-operator",target,str(expected),str(path),
                                     *([name] if name is not None else [])], env=admin, capture_output=True)
            assert (result.returncode == 0) == allowed, result.returncode
            if allowed and expected == 0 and binary == executable:
                return json.loads(result.stdout)
            assert not result.stdout

        def check(payload=body, *, endpoint="check", base="api", method="POST", **overrides):
            now = int(time.time())
            claims = {"iss":"caller","aud":"fp.authorization","sub":actor,"iat":now,"nbf":now,"exp":now+5,
                      "jti":str(uuid4()),"scope":"authorization:check","organization_id":org,
                      "action":action,"resource_owner":resource["owner"],"resource_type":resource["type"],
                      "resource_id":resource["id"],"capability_version":resource["capabilityVersion"],**overrides}
            data = b".".join(urlsafe_b64encode(chunk).rstrip(b"=") for chunk in
                             (b'{"alg":"EdDSA","typ":"JWT"}',json.dumps(claims).encode()))
            proof = (data+b"."+urlsafe_b64encode(key.sign(data)).rstrip(b"=")).decode()
            url = endpoint if endpoint.startswith("/") else f"/{base}/v1/authorization/{endpoint}"
            req = Request(f"https://localhost:8443{url}", data=json.dumps(payload).encode(), method=method,
                          headers={"Content-Type":"application/json","Authorization":f"Bearer {proof}"})
            try:
                with urlopen(req, context=tls, timeout=5) as res:
                    assert res.headers["Cache-Control"] == "no-store"
                    return res.status, json.load(res)
            except HTTPError as res:
                return res.status, json.load(res)

        def decision():
            result = check()[1]
            return result["decision"], result["policyRevision"]

        def wait_ready(server):
            for _ in range(80):
                assert server.poll() is None
                try:
                    with urlopen("https://localhost:8443/health/ready", context=tls, timeout=1):
                        return
                except URLError:
                    time.sleep(.05)
            raise AssertionError("readiness timeout")

        def branding(name, allowed):
            return {"branding":{"schemaVersion":1, "name":name, "font":"serif",
                                "light":{"accent":"#234e70","onAccent":"#ffffff"},
                                "dark":{"accent":"#a8c9ef","onAccent":"#132c46"}},
                    "allowOverrides":allowed}

        previous = os.environ.get("FP_UPGRADE_FROM")
        if previous:
            # Use a real pre-0017 server, including its original policy writer and signed HTTPS mutation.
            legacy = str(uuid4())
            theme = branding("Retained", False)
            profile_action = "platform.organizations.profile.manage"
            legacy_resource = {"organizationId":legacy, "id":legacy, "owner":"fp.authorization",
                               "type":"platform.organization", "capabilityVersion":"1.0.0"}
            saved = {"organizationId":legacy, "revision":1, "appearance":theme, "requestId":str(uuid4())}
            saved_result = (200, {"revision":2, "appearance":theme})

            def retained_rows():
                with psycopg.connect(urls["migration"], autocommit=True) as db:
                    return db.execute("""SELECT to_jsonb(p), to_jsonb(r), to_jsonb(j)
                        FROM organization_policy p JOIN organization_appearance_receipt r USING (organization_id)
                        JOIN policy_operator_journal j ON j.organization_id=p.organization_id AND j.revision=r.revision
                        WHERE p.organization_id=%s""", (legacy,)).fetchall()

            def nothing_lost():
                # Later migrations added these columns to the journal. A row from before has nothing in them.
                added = ("event_id", "detail", "delivered_at", "refused_at", "refusal")
                after = retained_rows()
                assert [{name: row[2].pop(name) for name in added} for row in after] == [dict.fromkeys(added)], after
                assert after == before, (after, before)

            subprocess.run([previous, "migrate"], env=admin, check=True)
            with psycopg.connect(urls["migration"], autocommit=True) as db:
                assert db.execute("SELECT max(version), to_regclass('server_appearance') FROM _sqlx_migrations "
                                  "WHERE success").fetchone() == (16, None)
                enrolled = "fp.workload." + "a" * 64
                assert db.execute("SELECT admit_controller_workload_key(%s,%s,'authorization:sharing-directory','home',"
                                  "'org.fuzzypeanut.mail','fixture')",
                                  (enrolled, "".join(public.read_text().split()))).fetchone() == ("ADMITTED",)
            subprocess.run([previous, "workload-key", "admit", "fixture", "caller", str(public)], env=admin, check=True)
            install(0, target=legacy, binary=previous, snapshot={
                "organization":{"allow":[profile_action]}, "groups":{},
                "members":{actor:{"groupIds":[],"scopes":{"allow":[profile_action]}}},
                "entitlements":[{"actorId":actor,"action":profile_action,"effect":"allow","resource":legacy_resource}]})
            legacy_ceiling = folder / "legacy-ceiling.json"
            legacy_ceiling.write_text(json.dumps({"allow":[profile_action]}))
            with subprocess.Popen([previous], env=dict(runtime, FP_INSTALLATION_CEILING_FILE=str(legacy_ceiling))) as old:
                try:
                    wait_ready(old)
                    assert check(saved, base="internal", endpoint="organization-appearance", method="PUT",
                                 organization_id=legacy, action=profile_action, resource_owner="fp.authorization",
                                 resource_type="platform.organization", resource_id=legacy) == saved_result
                finally:
                    old.terminate()
            before = retained_rows()
            assert len(before) == 1 and before[0][0]["appearance"] == theme

        for _ in range(2):
            subprocess.run([executable,"migrate"], env=admin, check=True)

        subprocess.run([executable,"workload-key","admit","fixture","caller",str(public)], env=admin, check=True)

        if previous:
            nothing_lost()
            with psycopg.connect(urls["migration"], autocommit=True) as db:
                assert db.execute("SELECT scopes, withdrawn_at FROM workload_key_state WHERE issuer=%s", (enrolled,)).fetchone() == (
                    ["authorization:sharing-directory", "authorization:application-access", "authorization:service-call",
                     "authorization:service-check"], None)
            refused = subprocess.run([previous, "migrate"], env=admin, capture_output=True, text=True)
            assert refused.returncode != 0 and "previously applied but is missing" in refused.stderr, refused
            print("PASS the upgrade gives enrolled workloads background access; the previous release alone refuses this database")

        (folder / "trust.json").write_text(json.dumps({"caller":{"public_key_file":str(public),
            "scopes":["authorization:check","authorization:list-organizations"]}}))

        def memberships(member):
            return check(endpoint="organizations", base="internal", method="GET",
                         scope="authorization:list-organizations", sub=member)

        with subprocess.Popen([executable], env=runtime) as server:
            try:
                wait_ready(server)
                given_up.check(8443, "/fixture/ca.crt", urls["migration"], "organization_policy")
                assert check()[1]["decision"] == "deny"
                if previous:
                    assert memberships(actor) == (200, {"organizations":[legacy], "organizationLabels":{},
                                                       "multipleOrganizations":False})
                install(0)
                assert check()[1]["decision"] == "allow"
                visible = sorted([legacy, org]) if previous else [org]
                expected = {"organizations":visible, "organizationLabels":{}}
                assert memberships(actor) == (200, {**expected, "multipleOrganizations":bool(previous)})
                install(0, target=str(uuid4()), name="Hidden", snapshot={
                    "organization":{"allow":[action]}, "members":{}, "groups":{}, "entitlements":[]})
                assert memberships(actor) == (200, {**expected, "multipleOrganizations":True})
                assert memberships(foreign_actor) == (200, {"organizations":[], "organizationLabels":{}})
                print("PASS installation settings level without disclosing other organizations")
                group_check = {"check":body,"groupIds":["readers","unassigned"]}
                group_api = "group-membership/check"
                assert check(group_check, endpoint=group_api) == (
                    200, {"matchedGroupIds":["readers"],"policyRevision":1})
                assert check(group_check, endpoint=group_api, sub=foreign_actor)[0] == 403
                assert check(group_check, endpoint=group_api, organization_id="foreign")[0] == 403
                assert check(group_check, endpoint=group_api, iss="untrusted")[0] == 401
                assert check({**group_check,"groupIds":["unapproved"]}, endpoint=group_api)[0] == 403
                assert check({**group_check,"check":{**body,"resource":other_route}}, endpoint=group_api,
                             resource_id=other_route["id"])[0] == 403
                assert check(sub=foreign_actor)[1]["decision"] == "deny"
                assert check({**body,"resource":{**resource,"organizationId":"foreign"}})[1]["decision"] == "deny"
                for field, value in (("organization_id","foreign"),("resource_owner","fp.other"),
                                     ("resource_type","contacts.other"),("resource_id","different"),
                                     ("capability_version","2.0.0"),("action","contacts.write")):
                    assert check(**{field:value})[0] == 403
                assert check(aud="other")[0] == 401
                assert check(exp=int(time.time())-1)[0] == 401
                assert check(exp=int(time.time())+30)[0] == 401
                install(0, allowed=False)
                policy["members"][actor]["groupIds"] = []
                install(1)
                assert check(group_check, endpoint=group_api) == (
                    200, {"matchedGroupIds":[],"policyRevision":2})
                assert check()[1]["decision"] == "allow"
                print("PASS scoped current-subject membership, nonmembership, cross-organization and unauthorized route denial, immediate membership withdrawal")
                policy["members"][actor]["groupIds"] = ["readers"]
                policy["groups"]["readers"]["deny"] = [action]
                install(2)
                started = time.monotonic()
                with ThreadPoolExecutor(max_workers=8) as pool:
                    results = list(pool.map(lambda _: check()[1], range(32)))
                delay = time.monotonic()-started
                assert delay < 5 and all(
                    result["decision"] == "deny" and result["policyRevision"] == 3 for result in results)
                with psycopg.connect(urls["runtime"], autocommit=True) as db:
                    try:
                        db.execute("UPDATE organization_policy SET revision=revision+1")
                    except psycopg.errors.InsufficientPrivilege:
                        pass
                    else:
                        raise AssertionError("runtime role can change policy")
                print(f"PASS default deny, tenant and delegation binding, stale revision rejection, 32 post-commit denials in {delay:.3f}s, isolated runtime role")
            finally:
                server.terminate()
        with subprocess.Popen([executable], env=runtime) as restarted:
            try:
                wait_ready(restarted)
                status, result = check()
                assert status == 200 and result["decision"] == "deny" and result["policyRevision"] == 3
                assert check(exp=int(time.time())-1)[0] == 401
                print("PASS authorization restart preserves committed policy denial and rejects expired credentials")
                policy["groups"] = {"household":{}, "spare":{}}
                policy["members"][actor] = {"groupIds":["household"],"scopes":{}}
                policy["entitlements"] = [{"groupId":"household","action":action,"resource":resource,"effect":"allow"}]
                install(3)
                assert decision() == ("allow", 4)
                assert check(sub=foreign_actor)[1]["decision"] == "deny"
                policy["members"][actor]["groupIds"] = []
                install(4)
                assert decision() == ("deny", 5)
                for rule in ({"groupId":"household","action":"platform.audit.read","resource":resource,"effect":"allow"},
                             {"groupId":"missing","action":action,"resource":resource,"effect":"allow"},
                             {"groupId":"household","actorId":actor,"action":action,"resource":resource,"effect":"allow"}):
                    policy["entitlements"].append(rule)
                    install(5, allowed=False)
                    policy["entitlements"].pop()
                deadline = int(time.time()) + 30
                with psycopg.connect(urls["runtime"], autocommit=True) as db:
                    remove = "SELECT remove_empty_group(%s,%s,%s,%s,5,%s,5)"
                    assert db.execute(remove, (org, actor, uuid4(), "household", deadline)).fetchone()[0] is None
                    assert db.execute(remove, (org, actor, uuid4(), "spare", deadline)).fetchone()[0] == 6
                print("PASS group entitlements follow current membership, stay application-only and keep their group")
                for name in (" Padded", "", "x" * 121, "Line\nbreak"):
                    install(6, allowed=False, name=name)
                install(6, name="Synthetic Household")
                install(7)
                with psycopg.connect(urls["runtime"], autocommit=True) as db:
                    assert db.execute("SELECT display_name FROM organization_policy WHERE organization_id=%s",
                                      (org,)).fetchone()[0] == "Synthetic Household"
                print("PASS install-policy sets a validated organization display name and later installs keep it")
                # PRD 0018: rules of an assigned application role, edited through the owning authority.
                holder = foreign_actor
                organization_resource = {"organizationId":org,"owner":"fp.authorization","type":"platform.organization",
                                         "id":org,"capabilityVersion":"1.0.0"}
                policy["organization"] = {"allow":[action, manage, write]}
                policy["groups"] = {"readers":{}, "own":{}, "privileged":{"allow":[manage]}}
                policy["members"] = {actor:{"groupIds":["own"],"scopes":{"allow":[action, manage]}},
                                     holder:{"groupIds":["readers","privileged"],"scopes":{}}}
                policy["entitlements"] = [
                    {"actorId":actor,"action":manage,"resource":organization_resource,"effect":"allow"},
                    {"actorId":actor,"action":action,"resource":resource,"effect":"allow"},
                    {"actorId":holder,"action":action,"resource":resource,"effect":"allow"},
                    {"actorId":holder,"action":action,"resource":other_route,"effect":"allow"}]
                install(8)
                api = "/internal/v1/authorization/application-access"
                scope = {"action":manage,"resource_owner":"fp.authorization","resource_type":"platform.organization",
                         "resource_id":org}
                def change(command, revision, request=None, **overrides):
                    payload = {"organizationId":org,"revision":revision,"requestId":request or str(uuid4()),
                               "change":command}
                    return check(payload, endpoint=api, method="PUT", **{**scope, **overrides})
                def rule(group, permission, effect, assigned):
                    return {"kind":"rule","groupId":group,"action":permission,"effect":effect,"assigned":assigned}
                def receipts():
                    with psycopg.connect(urls["migration"], autocommit=True) as db:
                        return db.execute("""SELECT r.revision,j.actor,r.actor::text FROM access_change_receipt r
                            JOIN policy_operator_journal j USING (organization_id,revision)
                            WHERE r.organization_id=%s ORDER BY r.revision""", (org,)).fetchall()
                def holder_decision():
                    return check(sub=holder)[1]["decision"]
                status, catalog = check(endpoint=api, method="GET", **scope)
                assert status == 200 and catalog["editableRoles"] == ["readers"] and catalog["assignedRoles"] == ["readers"]
                assert holder_decision() == "deny"
                grant = rule("readers", action, "allow", True)
                # The holder could also reach other_route, which the actor cannot: widening would expose it.
                assert change(grant, 9)[0] == 403
                policy["entitlements"].pop()
                install(9)
                assert holder_decision() == "deny"
                request = str(uuid4())
                assert change(grant, 10, request) == (200, {"revision":11})
                assert holder_decision() == "allow"
                assert change(grant, 10, request) == (200, {"revision":11})
                assert change({**grant,"effect":"deny"}, 10, request)[0] == 409
                assert change(grant, 9, request)[0] == 409
                assert change(rule("readers", action, "deny", True), 10)[0] == 409
                for denied in (rule("readers", write, "allow", True), rule("own", action, "deny", True),
                               rule("privileged", action, "deny", True), rule("readers", manage, "deny", True),
                               rule("readers", "contacts.outside", "deny", True)):
                    assert change(denied, 11)[0] == 403, denied
                assert check({"organizationId":"foreign","revision":11,"requestId":str(uuid4()),"change":grant},
                             endpoint=api, method="PUT", **scope)[0] == 403
                assert change(rule("readers", write, "deny", True), 11) == (200, {"revision":12})
                assert change(rule("readers", write, "deny", False), 12)[0] == 403
                deny = rule("readers", action, "deny", True)
                assert change(deny, 12) == (200, {"revision":13})
                assert holder_decision() == "deny"
                assert change({**deny,"assigned":False}, 13) == (200, {"revision":14})
                assert holder_decision() == "allow"
                assert receipts() == [(revision, actor, actor) for revision in (11, 12, 13, 14)]
                deadline = int(time.time()) + 30
                with psycopg.connect(urls["runtime"], autocommit=True) as db:
                    direct = "SELECT change_application_access(%s,%s,%s,%s::jsonb,14,%s,14)"
                    command = json.dumps(rule("readers", write, "allow", True))
                    assert db.execute(direct, (org, holder, uuid4(), command, deadline)).fetchone()[0] is None
                    command = json.dumps(rule("readers", "platform.audit.read", "allow", True))
                    assert db.execute(direct, (org, actor, uuid4(), command, deadline)).fetchone()[0] is None
                assert len(receipts()) == 4
                print("PASS assigned role rules: live decision change, exact replay, changed intent, stale revision, "
                      "escalation and exposure refusal, tenant binding and one attributed receipt per edit")
            finally:
                restarted.terminate()

        # PRD 0008: Identity delivers the account that completed an organization invitation, naming the inviter.
        add = "platform.organizations.members.add"
        (folder / "ceiling.json").write_text(json.dumps({"allow":[action, manage, write, add]}))
        organization = {"organizationId":org,"owner":"fp.authorization","type":"platform.organization",
                        "id":org,"capabilityVersion":"1.0.0"}
        # A self-contained policy, installed over the revision the role-rule edits above left (14).
        policy["organization"] = {"allow":[action, add]}
        policy["groups"] = {}
        policy["members"] = {actor:{"groupIds":[],"scopes":{"allow":[add]}}}
        policy["entitlements"] = [{"actorId":actor,"action":add,"resource":organization,"effect":"allow"}]
        install(14)
        invitee, outsider = str(uuid4()), str(uuid4())

        def admit(member, request, *, proof_member=None, **overrides):
            claims = {"action":add,"resource_owner":"fp.authorization","resource_type":"platform.organization",
                      "resource_id":org,"membership":{"accountId":proof_member or member,"requestId":request,
                                                      "revision":1,"eligible":True},**overrides}
            return check({"organizationId":org,"memberId":member,"requestId":request},
                         base="internal", endpoint="invited-members", **claims)

        def member_entry(account):
            with psycopg.connect(urls["runtime"], autocommit=True) as db:
                return db.execute("SELECT snapshot->'members'->%s, revision FROM organization_policy "
                                  "WHERE organization_id=%s", (account, org)).fetchone()

        with subprocess.Popen([executable], env=runtime) as invited:
            try:
                wait_ready(invited)
                request = str(uuid4())
                assert admit(invitee, request, iss="untrusted")[0] == 401
                assert admit(invitee, request, proof_member=outsider)[0] == 403
                assert admit(invitee, request, organization_id="foreign")[0] == 403
                assert member_entry(invitee) == (None, 15)
                status, result = admit(invitee, request)
                assert status == 200 and result == {"revision":16,"memberId":invitee}, (status, result)
                assert member_entry(invitee) == ({"scopes":{},"groupIds":[]}, 16)
                assert admit(invitee, request) == (200, result)
                assert admit(outsider, request)[0] == 409
                assert admit(invitee, str(uuid4())) == (200, result)
                assert member_entry(invitee)[1] == 16
                print("PASS an invited account is admitted once as a plain member; retries and later deliveries for an "
                      "existing member change nothing, and mismatched, foreign or untrusted deliveries are refused")
                policy["members"][actor]["scopes"] = {}
                install(16)
                assert admit(outsider, str(uuid4()))[0] == 403
                assert member_entry(outsider) == (None, 17)
                print("PASS an invitation completed after the inviter lost member addition admits nobody")
            finally:
                invited.terminate()

        # PRD 0066. Exercise the installation policy through the real HTTPS handlers and runtime role.
        anchor, later = str(uuid4()), str(uuid4())
        server_action = "platform.settings.server.manage"
        profile = "platform.organizations.profile.manage"
        runtime["FP_SETTINGS_ADMIN_ORGANIZATION"] = anchor
        runtime["FP_SETTINGS_GATEWAY_ISSUER"] = "admin-gateway"
        runtime["FP_DELEGATION_ISSUER"] = "caller"
        (folder / "ceiling.json").write_text(json.dumps({"allow":[server_action, profile]}))
        (folder / "trust.json").write_text(json.dumps({"caller":{"public_key_file":str(public),
            "scopes":["authorization:check","authorization:list-organizations"]}}))

        def appearance_policy(tenant, revision=0, *, allow_server=True, preview=False, allowed=True):
            permissions = [server_action, profile] if allow_server else [profile]
            target = {**organization, "organizationId":tenant, "id":tenant}
            snapshot = {"organization":{"allow":permissions}, "groups":{},
                        "members":{actor:{"groupIds":[], "scopes":{"allow":permissions}}},
                        "entitlements":[{"actorId":actor,"action":permission,"effect":"allow","resource":target}
                                        for permission in permissions]}
            return install(revision, target=tenant, snapshot=snapshot, preview=preview, allowed=allowed)

        def appearance_api(payload=None, *, tenant=anchor, local=False, **overrides):
            path = "organization-appearance" if local else "server-appearance"
            claims = {**scope, "organization_id":tenant, "resource_id":tenant,
                      "action":profile if local else server_action}
            if payload is not None:
                digest = hashlib.sha256(json.dumps(payload).encode()).digest()
                claims["command_digest"] = urlsafe_b64encode(digest).rstrip(b"=").decode()
            return check(payload, endpoint=path, base="internal", method="GET" if payload is None else "PUT",
                         **{**claims, **overrides})

        def sign_in_access(tenant=anchor, **overrides):
            command = {"restricted":True,"allowedProviders":["sign-in-provider"],"revision":0,"requestId":str(uuid4())}
            digest = urlsafe_b64encode(hashlib.sha256(json.dumps(command).encode()).digest()).rstrip(b"=").decode()
            claims = {**scope, "organization_id":tenant, "resource_id":tenant, "action":server_action,
                      "command_digest":digest, "delegated_by":"admin-gateway", **overrides}
            return check(command, endpoint="server-sign-in-access", base="internal", **claims)

        def effective(tenant, member=actor, *, sources=False):
            view = "&view=sources" if sources else ""
            return check(endpoint=f"/internal/v1/authorization/appearance?organization={tenant}{view}",
                         method="GET", scope="authorization:list-organizations", sub=member)

        def mutation(revision, appearance):
            return {"revision":revision, "appearance":appearance, "requestId":str(uuid4())}

        empty = {"inheritedServerSettings":{"appearance":None}, "serverAppearanceRevision":0,
                 "settingsAdministrators":[]}
        assert appearance_policy(anchor, preview=True) == empty
        assert appearance_policy(anchor) == empty
        appearance_policy(anchor, preview=True, allowed=False)
        appearance_policy(anchor, 1, preview=True, allowed=False)
        unconfigured = runtime.copy()
        del unconfigured["FP_SETTINGS_ADMIN_ORGANIZATION"]
        with subprocess.Popen([executable], env=unconfigured) as service:
            try:
                wait_ready(service)
                assert appearance_api()[0] == 403
                assert appearance_api(mutation(0, None))[0] == 403
                assert sign_in_access()[0] == 403
            finally:
                service.terminate()
        unconfigured = runtime.copy()
        del unconfigured["FP_SETTINGS_GATEWAY_ISSUER"]
        with subprocess.Popen([executable], env=unconfigured) as service:
            try:
                wait_ready(service)
                assert sign_in_access()[0] == 403
                assert sign_in_access(delegated_by=None)[0] == 403
            finally:
                service.terminate()
        base_theme = branding("Server", True)
        local_theme = branding("Local", True)
        locked = branding("Locked", False)
        first = mutation(0, base_theme)
        local_change = dict(mutation(1, local_theme), organizationId=anchor)
        with subprocess.Popen([executable], env=runtime) as service:
            try:
                wait_ready(service)
                assert appearance_api() == (200, {"revision":0,"appearance":None})
                assert sign_in_access() == (200, {"decision":"allow"})
                for altered in (dict(sub=foreign_actor),dict(command_digest="wrong"),dict(delegated_by=None),
                                dict(delegated_by="workspace-gateway"),dict(delegated_by="admin-gateway-extra"),
                                dict(action=profile),dict(device_protocol="carddav"),dict(resource_id=later)):
                    assert sign_in_access(**altered)[0] == 403, altered
                assert effective(anchor) == (200, {"branding":None,"allowOverrides":True})
                assert effective(anchor, sources=True) == (200, {"branding":None, "allowOverrides":True,
                                                                  "brandingSource":"default", "lockedBy":"none"})
                if previous:
                    assert effective(legacy) == (200, theme)
                    assert appearance_api(tenant=legacy, local=True) == saved_result
                    assert appearance_api(saved, tenant=legacy, local=True) == saved_result
                    assert appearance_api(dict(saved,appearance=base_theme), tenant=legacy, local=True)[0] == 409
                    nothing_lost()
                assert appearance_api(first, command_digest="unbound")[0] == 403
                assert appearance_api(first, action=profile)[0] == 403
                assert appearance_api(first, sub=foreign_actor)[0] == 403
                assert appearance_api(dict(first, organizationId=later))[0] == 400
                assert appearance_api(mutation(0, {"branding":None,"allowOverrides":False}))[0] == 400
                assert appearance_api(mutation(0, dict(base_theme, branding={"css":"url(external)"})))[0] == 400
                with ThreadPoolExecutor(max_workers=2) as workers:
                    results = list(workers.map(appearance_api, [first, mutation(0, base_theme)]))
                assert sorted(status for status, _ in results) == [200,409], results
                assert effective(anchor) == (200, base_theme)
                preview = appearance_policy(later, preview=True)
                assert preview == {"inheritedServerSettings":{"appearance":base_theme}, "serverAppearanceRevision":1,
                                   "settingsAdministrators":[]}
                assert effective(later)[0] == 403
                with psycopg.connect(urls["migration"]) as db:
                    for table in ("organization_policy", "policy_operator_journal"):
                        assert db.execute(f"SELECT count(*) FROM {table} WHERE organization_id=%s",
                                          (later,)).fetchone() == (0,)
                assert appearance_policy(later) == preview
                assert sign_in_access(later)[0] == 403
                print("PASS server sign-in access requires interactive, command-bound authority from the designated organization")
                assert effective(later) == (200, base_theme)
                assert effective(later, foreign_actor)[0] == 403
                assert effective(later, foreign_actor, sources=True)[0] == 403
                assert effective(later, sources=True) == (200, dict(base_theme, brandingSource="server", lockedBy="none"))
                # An organization can keep the server branding while locking individual overrides.
                inherited = str(uuid4())
                appearance_policy(inherited, allow_server=False)
                local_lock = dict(mutation(1, {"branding":None,"allowOverrides":False}), organizationId=inherited)
                assert appearance_api(local_lock, tenant=inherited, local=True)[0] == 200
                assert effective(inherited, sources=True) == (
                    200, dict(base_theme, allowOverrides=False, brandingSource="server", lockedBy="organization"))
                assert appearance_api(tenant=later)[0] == 403
                assert appearance_api(mutation(1,locked), tenant=later)[0] == 403
                assert appearance_api(local_change,local=True) == (200, {"revision":2,"appearance":local_theme})
                assert effective(anchor) == (200, local_theme)
                assert effective(anchor, sources=True) == (200, dict(local_theme, brandingSource="organization", lockedBy="none"))
                assert effective(later) == (200, base_theme)
                new_org = str(uuid4())
                assert appearance_policy(new_org, preview=True) == preview
                lock = mutation(1, locked)
                assert appearance_api(lock) == (200, {"revision":2,"appearance":locked})
                assert appearance_policy(new_org) == {
                    "inheritedServerSettings":{"appearance":locked}, "serverAppearanceRevision":2,
                    "settingsAdministrators":[]}
                assert effective(new_org) == (200, locked)
                assert appearance_api(tenant=new_org, local=True) == (
                    200, {"revision":1,"appearance":{"branding":None,"allowOverrides":True}})
                with psycopg.connect(urls["migration"]) as db:
                    assert db.execute("SELECT appearance FROM organization_policy WHERE organization_id=%s",
                                      (new_org,)).fetchone() == (None,)
                print("PASS organization preview is read-only and creation lists the current server defaults without copying them")
                assert effective(anchor) == (200, locked)
                assert effective(later) == (200, locked)
                for tenant in (anchor, later, inherited):
                    assert effective(tenant, sources=True) == (200, dict(locked, brandingSource="server", lockedBy="server"))
                if previous:
                    assert effective(legacy) == (200, locked)
                    assert appearance_api(saved, tenant=legacy, local=True) == saved_result
                assert appearance_api(local=True) == (200, {"revision":2,"appearance":local_theme})
                assert appearance_api(local_change,local=True)[0] == 200
                assert appearance_api(dict(mutation(2,base_theme),organizationId=anchor),local=True)[0] == 409
            finally:
                service.terminate()

        with subprocess.Popen([executable], env=runtime) as service:
            try:
                wait_ready(service)
                assert effective(anchor) == (200, locked)
                assert appearance_api(lock) == (200, {"revision":2,"appearance":locked})
                assert appearance_api(dict(lock,appearance=base_theme))[0] == 409
                assert appearance_api(dict(lock,revision=2))[0] == 409
                clear = mutation(2, None)
                assert appearance_api(clear) == (200, {"revision":3,"appearance":None})
                assert appearance_api(clear) == (200, {"revision":3,"appearance":None})
                assert effective(anchor) == (200, local_theme)
                assert effective(later) == (200, {"branding":None,"allowOverrides":True})
                assert effective(inherited, sources=True) == (200, {"branding":None, "allowOverrides":False,
                                                                     "brandingSource":"default", "lockedBy":"organization"})
                assert effective(anchor, sources=True) == (200, dict(local_theme, brandingSource="organization", lockedBy="none"))
                print("PASS appearance sources distinguish inherited branding and locks without leaking another policy")
                if previous:
                    assert effective(legacy) == (200, theme)
                    nothing_lost()
                    change_theme = dict(mutation(2, local_theme), organizationId=legacy)
                    assert appearance_api(change_theme, tenant=legacy, local=True) == (
                        200, {"revision":3,"appearance":local_theme})
                    assert effective(legacy) == (200, local_theme)
                    print("PASS populated 0016 upgrade retains policy, theme, receipt and journal through lock and restart")
                assert appearance_api(lock) == (200, {"revision":2,"appearance":locked})
                assert appearance_api() == (200, {"revision":3,"appearance":None})
                appearance_policy(anchor, 2, allow_server=False)
                assert appearance_api(lock)[0] == 403
                assert appearance_api()[0] == 403
                assert appearance_api(local=True)[0] == 200
                with psycopg.connect(urls["migration"], autocommit=True) as db:
                    assert db.execute("SELECT actor::text, revision FROM server_appearance_receipt ORDER BY revision"
                                      ).fetchall() == [(actor, n) for n in (1, 2, 3)]
                with psycopg.connect(urls["runtime"], autocommit=True) as db:
                    direct = "SELECT update_server_appearance(%s,%s,%s,NULL,3,%s,3)"
                    assert db.execute(direct, (anchor,actor,uuid4(),int(time.time())+5)).fetchone() == (None,)
                    for sql in ("UPDATE server_appearance SET appearance=NULL",
                                "SELECT * FROM server_appearance_receipt",
                                "SELECT update_unlocked_organization_appearance(NULL,NULL,NULL,NULL,NULL,NULL,NULL)"):
                        try:
                            db.execute(sql)
                        except psycopg.errors.InsufficientPrivilege:
                            continue
                        raise AssertionError(sql)
                print("PASS server appearance across organizations, lock, restart, restoration, CAS, replay and revocation")
            finally:
                service.terminate()

        # A plugin receives only the interactive Identity route proof. It cannot choose an
        # actor, obtain a general platform grant or select a different organization.
        home, away, target = str(uuid4()), str(uuid4()), str(uuid4())
        use = "org.example.notes.use"
        permissions = {"server": server_action, "organization": "platform.settings.organization.manage",
                       "diagnose": "platform.settings.diagnose"}
        actions = [use, *permissions.values()]
        administer = "org.example.notes.administer"
        runtime.update(FP_SETTINGS_ADMIN_ORGANIZATION=home, FP_DELEGATION_ISSUER="caller",
                       FP_SETTINGS_GATEWAY_ISSUER="gateway")
        (folder / "ceiling.json").write_text(json.dumps({"allow": [*actions, administer, manage]}))
        other_signer = "fp.workload." + "b" * 64
        (folder / "trust.json").write_text(json.dumps({
            name: {"public_key_file": str(public), "scopes": ["authorization:check"]}
            for name in ("caller", other_signer)}))
        subprocess.run([executable, "workload-key", "admit", "fixture", other_signer, str(public)],
                       env=admin, check=True)

        def route(tenant):
            return {"organizationId": tenant, "owner": "org.example.notes", "type": "platform.route",
                    "id": "notes", "capabilityVersion": "1.0.0"}

        def store(tenant, revision, grants, *, usable=True, target_groups=None, target_route=True):
            org_resource = {**organization, "organizationId": tenant, "id": tenant}
            resources = [(permissions[name], org_resource) for name in grants]
            if usable:
                resources.append((use, route(tenant)))
            members = {actor: {"groupIds": [], "scopes": {"allow": actions}},
                       target if tenant == home else foreign_actor: {"groupIds": [], "scopes": {}}}
            snapshot = {"organization": {"allow": actions}, "groups": {}, "members": members,
                        "entitlements": [{"actorId": actor, "effect": "allow", "action": name, "resource": ref}
                                         for name, ref in resources]}
            if target_groups is not None:
                snapshot["groups"] = {"readers": {}, "other": {}, "administrators": {}}
                members[actor]["groupIds"] = ["administrators"]
                members[target] = {"groupIds": target_groups, "scopes": {"allow": [use]}}
                if target_route:
                    snapshot["entitlements"].append({"actorId": target, "effect": "allow", "action": use,
                                                     "resource": route(tenant)})
            install(revision, target=tenant, snapshot=snapshot)

        def authorize(name, tenant=home, *, extra=None, **changes):
            request = {"check": {"organizationId": tenant, "action": use, "resource": route(tenant)},
                       "permission": name}
            if name == "diagnose":
                request["memberId"] = target
            signed = dict(organization_id=tenant, action=use, resource_owner="org.example.notes",
                          resource_type="platform.route", resource_id="notes", delegated_by="gateway")
            return check({**request, **(extra or {})}, endpoint="settings/check", **{**signed, **changes})

        def group_access(ids=("readers",), *, member=target, extra=None, **changes):
            request = {"check": {"organizationId": home, "action": use, "resource": route(home)},
                       "memberId": member, "groupIds": list(ids)}
            signed = dict(organization_id=home, action=use, resource_owner="org.example.notes",
                          resource_type="platform.route", resource_id="notes", delegated_by="gateway")
            return check({**request, **(extra or {})}, endpoint="settings/diagnosis/group-access", **{**signed, **changes})

        store(home, 0, permissions)
        store(away, 0, permissions)
        for missing in ("FP_DELEGATION_ISSUER", "FP_SETTINGS_GATEWAY_ISSUER", "FP_SETTINGS_ADMIN_ORGANIZATION"):
            env = {k: v for k, v in runtime.items() if k != missing}
            with subprocess.Popen([executable], env=env) as service:
                try:
                    wait_ready(service)
                    assert authorize("server")[0] == 403
                    for name in ("organization", "diagnose"):
                        assert authorize(name)[0] == (200 if missing == "FP_SETTINGS_ADMIN_ORGANIZATION" else 403)
                    assert authorize("server", delegated_by=None)[0] == 403
                finally:
                    service.terminate()

        with subprocess.Popen([executable], env=runtime) as service:
            try:
                wait_ready(service)
                for mask in range(8):
                    grants = [name for i, name in enumerate(permissions) if mask & (1 << i)]
                    store(home, mask + 1, grants)
                    for name in permissions:
                        status, result = authorize(name)
                        assert status == 200 and result["policyRevision"] == mask + 2, (status, result)
                        assert set(result) == {"decision", "policyRevision", "validUntil"}
                        assert result["decision"] == ("allow" if name in grants else "deny")
                print("PASS interactive settings route with every subset of independently revocable permissions")
                for name in permissions:
                    assert authorize(name)[1]["decision"] == "allow"
                    assert authorize(name, delegated_by="workspace-gateway")[0] == 403
                print("PASS workspace delegations refused all three operations for the same fully authorized actor")
                assert authorize("server", away)[0] == 403
                assert authorize("organization", away)[1]["decision"] == "allow"
                assert authorize("diagnose", away)[1]["decision"] == "deny"
                assert authorize("diagnose", away, extra={"memberId": foreign_actor})[1]["decision"] == "allow"
                for member in (foreign_actor, str(uuid4())):
                    assert authorize("diagnose", extra={"memberId": member})[1]["decision"] == "deny"
                assert authorize("diagnose", extra={"memberId": None})[0] == 400
                assert authorize("diagnose", extra={"memberId": "bad"})[0] == 400
                for extra in ({"actorId": actor}, {"organizationId": away}, {"memberId": target},
                              {"memberId": None}, {"permission": "platform.plugins.install"}):
                    assert authorize("server", extra=extra)[0] == 400
                print("PASS server anchor, organization isolation, diagnostic membership and actor override refusal")

                # S-5. A new organization's administrator starts with organization settings and diagnosis.
                fresh = str(uuid4())
                manager = {**organization, "organizationId": fresh, "id": fresh}
                created = {"organization": {"allow": [use, manage]}, "groups": {},
                           "members": {actor: {"groupIds": [], "scopes": {"allow": [use, manage]}},
                                       target: {"groupIds": [], "scopes": {"allow": [use]}}},
                           "entitlements": [{"actorId": actor, "effect": "allow", "action": manage, "resource": manager},
                                            *({"actorId": who, "effect": "allow", "action": use, "resource": route(fresh)}
                                              for who in (actor, target))]}
                shown = install(0, target=fresh, snapshot=created, preview=True)
                assert shown["settingsAdministrators"] == [{"actorId":actor, "skipped":{},
                    "granted":[permissions["organization"], permissions["diagnose"]]}]
                assert install(0, target=fresh, snapshot=created) == shown
                for name in ("organization", "diagnose"):
                    assert authorize(name, fresh)[1]["decision"] == "allow"
                    assert authorize(name, fresh, sub=target)[1]["decision"] == "deny"
                assert authorize("server", fresh)[0] == 403
                # Later installs store the operator's file as written, so leaving the permissions out withdraws them.
                install(1, target=fresh, snapshot=created)
                for name in ("organization", "diagnose"):
                    assert authorize(name, fresh)[1]["decision"] == "deny"
                # A deny in the first file keeps the permission away from the start.
                withheld = str(uuid4())
                refused = json.loads(json.dumps(created).replace(fresh, withheld))
                refused["organization"]["deny"] = [permissions["diagnose"]]
                install(0, target=withheld, snapshot=refused)
                assert authorize("organization", withheld)[1]["decision"] == "allow"
                assert authorize("diagnose", withheld)[1]["decision"] == "deny"
                print("PASS a new organization gives its administrator settings and diagnosis, and an operator can withhold or withdraw both")
                for invalid in (dict(organization_id=away), dict(action=server_action), dict(resource_owner="org.other"),
                                dict(resource_type="platform.organization"), dict(resource_id="other"),
                                dict(capability_version="2.0.0"), dict(delegated_by=None), dict(delegated_by=other_signer),
                                dict(iss=other_signer), dict(device_protocol="carddav"), dict(device_books=[]),
                                dict(delegation_id=str(uuid4()))):
                    assert authorize("server", **invalid)[0] == 403, invalid
                assert authorize("server", sub=foreign_actor)[1]["decision"] == "deny"
                assert authorize("server", exp=int(time.time()) - 1)[0] == 401
                assert authorize("server", iss="unknown")[0] == 401
                store(home, 9, permissions, usable=False)
                assert all(authorize(name)[1]["decision"] == "deny" for name in permissions)
                store(home, 10, permissions, target_groups=["readers"])
                # A route admitted for self lookup has no authority over other members.
                entry = {"organizationId": home, "action": use, "resource": route(home),
                         "groupIds": ["readers", "other", "administrators"]}
                admission.write_text(json.dumps([entry]))
                assert group_access()[0] == 403
                admission.write_text(json.dumps([{**entry, "settingsDiagnosis": True}]))
                status, result = group_access(["readers", "other"])
                assert status == 200 and result["policyRevision"] == 11 and result["decision"] == "allow", (status, result)
                assert set(result) == {"decision", "policyRevision", "validUntil"}
                for member in (target, foreign_actor, str(uuid4())):
                    status, result = group_access(["administrators"], member=member)
                    assert status == 200 and result["decision"] == "deny"
                    assert set(result) == {"decision", "policyRevision", "validUntil"}
                assert group_access(member=foreign_actor)[1]["decision"] == "deny"
                assert group_access(["readers", "unapproved"])[0] == 403
                # A check may not combine grants from different admission entries.
                admission.write_text(json.dumps([{**entry, "groupIds": [name], "settingsDiagnosis": True}
                                                 for name in ("readers", "other")]))
                assert group_access(["readers", "other"])[0] == 403
                admission.write_text(json.dumps([{**entry, "settingsDiagnosis": True}]))
                for groups in ([], ["readers", "readers"], [""], ["x" * 129], [str(i) for i in range(33)]):
                    assert group_access(groups)[0] == 400
                for extra in ({"actorId": actor}, {"permission": "server"}, {"organizationId": away}, {"memberId": None}):
                    assert group_access(extra=extra)[0] == 400
                for invalid in (dict(delegated_by="workspace-gateway"), dict(delegated_by=None),
                                dict(organization_id=away), dict(resource_id="other"), dict(device_protocol="caldav")):
                    assert group_access(**invalid)[0] == 403
                assert group_access(exp=int(time.time()) - 1)[0] == 401
                assert authorize("diagnose", extra={"groupIds": ["readers"]})[0] == 400
                print("PASS a diagnostic group grant uses only the target's current access and discloses no group IDs")

                store(home, 11, permissions, target_groups=[])
                assert group_access()[1]["decision"] == "deny"
                store(home, 12, permissions, target_groups=["readers"], target_route=False)
                assert group_access()[1]["decision"] == "deny"
                store(home, 13, ["server", "organization"], target_groups=["readers"])
                for ids in (["readers"], ["unapproved"]):
                    status, result = group_access(ids)
                    assert status == 200 and result["decision"] == "deny"
                store(home, 14, permissions, target_groups=["readers"], usable=False)
                assert group_access()[1]["decision"] == "deny"
                store(home, 15, permissions, target_groups=["readers"])
                assert group_access()[1]["decision"] == "allow"
                admission.write_text(json.dumps([entry]))
                assert group_access()[0] == 403
                admission.write_text("invalid")
                assert group_access()[0] == 503
                admission.write_text(json.dumps([{**entry, "settingsDiagnosis": True}]))
                print("PASS diagnosis rechecks permission, both route grants, membership and operator admission on each request")
                with psycopg.connect(urls["migration"]) as db:
                    db.execute("LOCK TABLE organization_policy IN ACCESS EXCLUSIVE MODE")
                    assert authorize("server")[0] == 503
                    assert group_access()[0] == 503
                assert authorize("server")[1]["decision"] == "allow"

                # Start with an exact pre-existing application administration grant.
                # The member has no platform action in their scopes or entitlements.
                bound = {"plugin": "org.example.notes",
                         "settings": {"routeId": "notes", "action": use},
                         "administration": {"routeId": "manage", "action": administer}}
                grants = [dict(actorId=actor, effect="allow", action=a, resource=r)
                          for a, r in ((use, route(home)), (administer, dict(route(home), id="manage")))]
                existing = {"organization": {"allow": [use, administer, permissions["organization"]]},
                            "members": {actor: {"scopes": {"allow": [use, administer]}}, target: {"scopes": {}}},
                            "groups": {}, "entitlements": grants}
                install(16, target=home, snapshot=existing)
                assert authorize("organization")[1]["decision"] == "deny"
                configured = dict(existing, organization_settings_grants=[bound])
                for bad in ([bound, bound], [dict(bound, administration=bound["settings"])],
                            [dict(bound, administration={"routeId": "manage", "action": "org.example.other.manage"})],
                            [dict(bound, administration={"routeId": "manage", "action": permissions["server"]})]):
                    install(17, target=home, snapshot=dict(existing, organization_settings_grants=bad), allowed=False)
                install(17, target=home, snapshot=configured)
                assert authorize("organization")[1]["decision"] == "allow"
                assert authorize("organization", delegated_by="workspace-gateway")[0] == 403
                assert authorize("organization", extra={"administration": bound["administration"]})[0] == 400
                for name in ("server", "diagnose"):
                    assert authorize(name)[1]["decision"] == "deny"
                refused = dict(actorId=actor, effect="deny", action=permissions["organization"],
                               resource=dict(organization, organizationId=home, id=home))
                for expected, rules in enumerate((grants[:1], grants[1:], [*grants, refused],
                                                  [*grants, dict(grants[1], effect="deny")]), 18):
                    install(expected, target=home, snapshot=dict(configured, entitlements=rules))
                    assert authorize("organization")[1]["decision"] == "deny"
                install(22, target=home, snapshot=configured)
                assert authorize("organization")[1]["decision"] == "allow"
                install(23, target=home, snapshot=existing)
                assert authorize("organization")[1]["decision"] == "deny"
                print("PASS a live operator binding preserves the exact application grant without server or diagnostic rights")
                subprocess.run([executable, "workload-key", "withdraw", "fixture", "caller", str(public)],
                               env=admin, check=True)
                assert authorize("server")[0] == 401
                assert group_access()[0] == 401
                print("PASS settings checks reject device, workload and mismatched proofs, revoked access and outages")
            finally:
                service.terminate()


if __name__ == "__main__":
    main()
