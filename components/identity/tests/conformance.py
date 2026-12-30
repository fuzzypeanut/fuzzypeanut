"""Black-box identity conformance against HTTPS and a real TLS PostgreSQL database."""
from base64 import urlsafe_b64decode, urlsafe_b64encode
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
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
import given_up
import psycopg

BASE = "https://localhost:8443"
SESSIONS = "/internal/v1/identity/sessions"


def encode(value):
    return urlsafe_b64encode(value).rstrip(b"=")


def database(role, fixture, service="identity"):
    password = Path("/fixture", fixture).read_text().strip()
    return f"postgresql://fp_{service}_{role}:{password}@postgres/fp_{service}?sslmode=verify-full&sslrootcert=/fixture/ca.crt"


def main():
    executable = "/app/fp-identity"
    migration = database("migration", "first-migration")
    runtime = database("runtime", "first-runtime")
    tls = ssl.create_default_context(cafile="/fixture/ca.crt")
    suffix = uuid4().hex
    local, federation = "local-" + suffix, "oidc-" + suffix
    upstream = "https://fixture.example/" + suffix
    native_issuer = "urn:fp:fixture:" + suffix
    with tempfile.TemporaryDirectory() as work, ExitStack() as stack:
        folder = Path(work)
        dbfile, runtimefile, trustfile = (folder / name for name in ("migration", "runtime", "trust"))
        dbfile.write_text(migration)
        runtimefile.write_text(runtime)
        readiness_workload = "fp.workload." + sha256(suffix.encode()).hexdigest()
        signers = {name: Ed25519PrivateKey.generate()
                   for name in ("native", "oidc", "edge", "server-admin", "org-admin", "untrusted", readiness_workload, "fp.authorization")}
        trust = {}
        signers["admin-edge"] = Ed25519PrivateKey.generate()
        for name, scopes in {
            "admin-edge": ["identity:delegate"],
            "native": ["identity:establish"],
            "oidc": ["identity:establish", "identity:issue-device"],
            "edge": ["identity:inspect", "identity:revoke", "identity:delegate", "identity:device-access", "identity:appearance",
                     "identity:delegate-on-behalf"],
            "server-admin": ["identity:administer-server-provider-policy"],
            "org-admin": ["identity:administer-provider-policy"],
            readiness_workload: ["identity:workload-readiness"],
            "fp.authorization": ["identity:project-sharing-account-names"],
        }.items():
            key = folder / f"{name}.pem"
            key.write_bytes(signers[name].public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
            trust[name] = {"public_key_file": str(key), "scopes": scopes}
        trustfile.write_text(json.dumps(trust))
        delegation = Ed25519PrivateKey.generate()
        keyfile = folder / "delegate.pem"
        keyfile.write_bytes(delegation.private_bytes(Encoding.PEM, PrivateFormat.PKCS8, NoEncryption()))
        admin_env = dict(os.environ, FP_DATABASE_URL_FILE=str(dbfile))
        env = dict(os.environ, FP_DATABASE_URL_FILE=str(runtimefile), FP_WORKLOAD_TRUST_FILE=str(trustfile),
                   FP_DELEGATION_ISSUER="identity-delegate", FP_DELEGATION_KEY_FILE=str(keyfile))
        previous = Path("/app/fp-identity-base")
        upgraded_actor = None
        original = {"appearance":"dark", "density":"compact", "font":"serif", "selected":"ocean", "custom":None}
        if previous.exists():
            subprocess.run([previous, "migrate"], env=admin_env, check=True)
            upgraded_actor = subprocess.run([previous,"operator","fixture-operator","create-user","Fixture User"],
                env=admin_env, check=True, capture_output=True, text=True).stdout.strip()
            with psycopg.connect(migration) as db:
                assert db.execute("SELECT max(version),to_regclass('member_appearance') FROM _sqlx_migrations "
                                  "WHERE success").fetchone() == (24,None)
                db.execute("INSERT INTO account_appearance(account,revision,preferences) VALUES(%s,7,%s::jsonb)",
                           (upgraded_actor,json.dumps(original)))
        for _ in range(2):
            subprocess.run([executable, "migrate"], env=admin_env, check=True)

        def key_operation(action, issuer, file, *, success=True):
            result = subprocess.run([executable, "workload-key", action, "fixture", issuer, str(file)],
                                    env=admin_env, capture_output=True)
            assert (result.returncode == 0) == success, result.stderr

        for issuer, entry in trust.items():
            key_operation("admit", issuer, entry["public_key_file"])

        def operator(*args, environment=admin_env):
            return subprocess.run([executable, "operator", "fixture-operator", *args],
                                  env=environment, check=True, capture_output=True, text=True).stdout.strip()

        actor = upgraded_actor or operator("create-user", "Fixture User")
        for provider, issuer, workload in ((local, native_issuer, "native"), (federation, upstream, "oidc")):
            operator("add-provider", provider, issuer, workload)
            operator("link", provider, "verified-subject", actor)
            operator("enable-provider", provider)

        def assertion(workload, token_scope, *, signer=None, kid=None, **overrides):
            now = int(time.time())
            fields = {"iss":workload, "aud":"fp.identity", "scope":token_scope, "sub":"verified-subject",
                      "iat":now, "nbf":now, "exp":now+30, "jti":str(uuid4()), **overrides}
            header = {"alg":"EdDSA","typ":"JWT"}
            if kid is not None:
                header["kid"] = kid
            data = encode(json.dumps(header).encode()) + b"." + encode(json.dumps(fields).encode())
            return (data + b"." + encode(signers[signer or workload].sign(data))).decode()

        def request(path, proof=None, body=None, base=BASE, method=None, headers=None):
            headers = {**(headers or {}), **({"Authorization": f"Bearer {proof}"} if proof else {})}
            data = None
            if body is not None:
                headers["Content-Type"] = "application/json"
                data = json.dumps(body).encode()
            method = method or ("POST" if path.startswith("/internal/") or body is not None else "GET")
            req = Request(base + path, data=data, headers=headers, method=method)
            try:
                with urlopen(req, context=tls, timeout=5) as response:
                    return response.status, response.headers, json.load(response) if response.status != 204 else None
            except HTTPError as response:
                return response.status, response.headers, json.load(response)

        def issue(**overrides):
            return assertion("native", "identity:establish", **{
                "provider_id":local, "upstream_issuer":native_issuer, **overrides,
            })

        def lookup(handle):
            return request(SESSIONS+"/lookup", assertion("edge", "identity:inspect"), {"handle":handle})

        authz = "/app/fp-authorization"
        authz_origin = "https://localhost:8445"
        permission = "contacts.read"
        server_action = "platform.settings.server.manage"
        route_action = "org.example.notes.use"
        permissions = [permission, server_action, route_action]
        delegation_pub = folder / "delegate.pub"
        delegation_pub.write_bytes(delegation.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
        policy_trust = folder / "policy-trust.json"
        policy_trust.write_text(json.dumps({"identity-delegate": {
            "public_key_file": str(delegation_pub), "scopes": ["authorization:check"]}}))
        ceiling = folder / "ceiling.json"
        ceiling.write_text(json.dumps({"allow": permissions}))
        authz_dbfile, authz_runtimefile = folder / "policy-migration", folder / "policy-runtime"
        authz_dbfile.write_text(database("migration", "first-migration", "authorization"))
        authz_runtimefile.write_text(database("runtime", "first-runtime", "authorization"))
        authz_admin = dict(os.environ, FP_DATABASE_URL_FILE=str(authz_dbfile))
        subprocess.run([authz, "migrate"], env=authz_admin, check=True)
        subprocess.run([authz, "workload-key", "admit", "fixture", "identity-delegate", str(delegation_pub)],
                       env=authz_admin, check=True)
        authorization_start = time.monotonic()
        authorization = stack.enter_context(subprocess.Popen([authz], env=dict(os.environ,
            FP_DATABASE_URL_FILE=str(authz_runtimefile), FP_WORKLOAD_TRUST_FILE=str(policy_trust),
            FP_SETTINGS_ADMIN_ORGANIZATION="org-"+suffix, FP_DELEGATION_ISSUER="identity-delegate",
            FP_SETTINGS_GATEWAY_ISSUER="admin-edge",
            FP_INSTALLATION_CEILING_FILE=str(ceiling), FP_AUTHORIZATION_LISTEN="127.0.0.1:8445")))
        stack.callback(authorization.terminate)
        for _ in range(80):
            assert authorization.poll() is None
            try:
                if request("/health/ready", base=authz_origin)[0] == 200:
                    break
            except URLError:
                time.sleep(.05)
        else:
            raise AssertionError("authorization readiness timeout")
        print(f"MEASURE authorization startup to TLS readiness {(time.monotonic()-authorization_start)*1000:.1f}ms")

        identity_start = time.monotonic()
        with subprocess.Popen([executable], env=env) as process:
            try:
                for _ in range(80):
                    assert process.poll() is None
                    try:
                        if request("/health/ready")[0] == 200:
                            break
                    except URLError:
                        time.sleep(.05)
                else:
                    raise AssertionError("readiness timeout")
                print(f"MEASURE identity startup to TLS readiness {(time.monotonic()-identity_start)*1000:.1f}ms")
                given_up.check(8443, "/fixture/ca.crt", migration, "canonical_user")
                endpoint = "/internal/v1/identity/workloads/readiness-proof"
                challenge = str(uuid4())
                body = {"workload":readiness_workload, "challenge":challenge}

                def workload_assertion(**overrides):
                    return assertion(readiness_workload, "identity:workload-readiness", **{
                        "sub":readiness_workload, "jti":challenge, "exp":int(time.time())+5, **overrides,
                    })

                assert request(endpoint, assertion("edge", "identity:inspect"), body)[0] == 401
                assert request(endpoint, workload_assertion(jti=str(uuid4())), body)[0] == 401
                assert request(endpoint, workload_assertion(sub="unbound"), body)[0] == 401
                assert request(endpoint, workload_assertion(exp=int(time.time())+15), body)[0] == 401
                assert request(endpoint, workload_assertion(signer="untrusted"), body)[0] == 401
                assert request(endpoint, workload_assertion(), {**body, "workload":"fp.workload."+"a"*64})[0] == 401
                proof = workload_assertion()
                with ThreadPoolExecutor(max_workers=2) as pool:
                    checks = list(pool.map(lambda _: request(endpoint, proof, body), range(2)))
                assert sorted(check[0] for check in checks) == [200, 409], checks
                accepted = next(check[2] for check in checks if check[0] == 200)
                assert accepted["workload"] == readiness_workload and accepted["challenge"] == challenge
                challenge = str(uuid4())
                body["challenge"] = challenge
                proof = workload_assertion()
                key_operation("withdraw", readiness_workload, trust[readiness_workload]["public_key_file"])
                assert request(endpoint, proof, body)[0] == 401
                print("PASS workload readiness proof bound identity and challenge, rejected replay and honored key withdrawal")
                for proof in (None, issue(aud="other"), issue(exp=1), issue(signer="untrusted"),
                              issue(scope="identity:inspect"), issue(scope="identity:establish identity:revoke")):
                    assert request(SESSIONS, proof)[0] == 401
                denied = issue(sub="unmapped", email="fixture@example.invalid")
                assert request(SESSIONS, denied)[0] == 403
                assert request(SESSIONS, denied)[0] == 409
                assert request(SESSIONS, issue(provider_id=federation, upstream_issuer=upstream))[0] == 403
                proof = issue()
                with ThreadPoolExecutor(max_workers=4) as pool:
                    results = list(pool.map(lambda _: request(SESSIONS, proof), range(4)))
                assert sorted(result[0] for result in results) == [201, 409, 409, 409], results
                native = next(result for result in results if result[0] == 201)
                external = request(SESSIONS, assertion("oidc", "identity:establish", provider_id=federation,
                                                       upstream_issuer=upstream))
                for status, headers, session in (native, external):
                    assert status == 201 and headers["Cache-Control"] == "no-store"
                    assert session["actorId"] == actor and lookup(session["handle"])[2]["actorId"] == actor

                # The server can narrow sign-in without activating providers or overwriting
                # organization selections. Exercise ordinary sessions and every DAV protocol.
                authority, tenant = "authority-"+suffix, "tenant-"+suffix
                admin_handle, secondary = native[2]["handle"], external[2]["handle"]

                def policy(level="server", change=None, organization=authority, handle=admin_handle,
                           signing_level=None, alter=False):
                    body = {"handle":handle,"organizationId":organization,"change":change}
                    digest = encode(sha256(json.dumps(body).encode()).digest()).decode()
                    if alter:
                        body["organizationId"] = tenant
                    scope = ("identity:administer-server-provider-policy" if (signing_level or level)=="server"
                             else "identity:administer-provider-policy")
                    signer = "server-admin" if scope=="identity:administer-server-provider-policy" else "org-admin"
                    proof = assertion(signer,scope,sub=signer,account_command_digest=digest,exp=int(time.time())+5)
                    status, _, result = request("/internal/v1/identity/"+level+"-authentication", proof, body)
                    return status,result

                def edit(revision, *providers):
                    return {"requestId":str(uuid4()),"allowedProviders":list(providers),
                            "restricted":bool(providers),"revision":revision}

                def available():
                    result = request("/internal/v1/identity/providers/enabled",assertion("edge","identity:inspect"))
                    assert result[0] == 200
                    return set(result[2]["providers"])

                def issue_device(protocol):
                    body = {"handle":secondary,"protocol":protocol,"organization":tenant,
                            "name":"Policy test","books":["personal"]}
                    digest = encode(sha256(json.dumps(body).encode()).digest()).decode()
                    proof = assertion("oidc","identity:issue-device",provider_id=federation,upstream_issuer=upstream,
                                      account_command_digest=digest)
                    status, _, value = request("/internal/v1/identity/devices/issue",proof,body)
                    assert status==201
                    return {"protocol":protocol,**value}

                def access(device,**headers):
                    return request("/internal/v1/identity/devices/access",
                                   assertion("edge","identity:device-access"),device,headers=headers)[0]

                assert policy()[0]==403
                operator("admit-account-administrator",actor)
                assert policy(signing_level="organization")[0]==401
                assert policy("organization",signing_level="server")[0]==401
                assert policy(alter=True)[0]==401
                status, initial = policy()
                assert status==200 and initial["revision"]==0 and not initial["restricted"]
                assert available()=={local,federation}
                assert policy(change=edit(0,federation))[0]==409
                assert policy(change=edit(0,local,"not-enabled"))[0]==409
                assert policy(change=edit(0,local,local))[0]==400
                # A change that strands a restricted organization must never be confirmed.
                operator("restrict-organization",tenant)
                operator("approve-provider",tenant,federation)
                command = edit(0,local)
                assert policy(change=command)==(409,{"code":"SIGN_IN_LOCKOUT"})
                operator("approve-provider",tenant,local)
                devices = [issue_device(name) for name in ("carddav","caldav","webdav")]
                assert all(access(device)==200 for device in devices)
                # A recheck of an open transfer is no new use, however often it repeats; its refusal is recorded.
                def events(device):
                    with psycopg.connect(migration) as db:
                        return [row[0] for row in db.execute("SELECT action FROM device_credential_event "
                            "WHERE credential=%s ORDER BY id",(device["id"],))]
                route = {"owner":"fp.files","action":"fp.files.read","id":"dav"}
                opened = dict(devices[2],route=route)
                assert access(opened)==200 and events(devices[2])==["issue","use"], events(devices[2])
                rechecked = dict(opened,recheck=True)
                assert [access(rechecked) for _ in range(3)]==[200]*3
                assert events(devices[2])==["issue","use"], events(devices[2])
                assert access(dict(devices[2],recheck=True))==400
                # The header that announces one is for nothing else.
                again = {"x-fp-recheck":"1"}
                assert access(rechecked,**again)==200 and events(devices[2])==["issue","use"], events(devices[2])
                assert (access(opened,**again),access(devices[2],**again))==(400,400)
                # Policy or the route ended a transfer of another device, whose credential is still valid.
                ended = dict(devices[1],route=route,refused=True)
                assert access(ended)==400 and events(devices[1])==["issue"], events(devices[1])
                status, _, answer = request("/internal/v1/identity/devices/access",
                    assertion("edge","identity:device-access"),dict(ended,recheck=True))
                assert (status,answer)==(200,{"organization":tenant}), (status,answer)
                assert events(devices[1])==["issue","refuse"], events(devices[1])
                status, warning = policy(change=command)
                assert status==409 and warning["code"]=="LIMIT_CONFIRMATION_REQUIRED"
                assert warning["organizations"]==[tenant] and set(warning)=={"code","organizations","confirmation"}
                assert policy()[1]["revision"]==0 and available()=={local,federation}
                accepted = dict(command,confirmation=warning["confirmation"])
                assert policy(change=dict(accepted,requestId=str(uuid4())))[0]==409
                # Even a restored organization list invalidates the prior confirmation.
                operator("disallow-provider",tenant,federation)
                operator("approve-provider",tenant,federation)
                status, updated = policy(change=accepted)
                assert status==409 and updated["confirmation"]!=accepted["confirmation"]
                accepted["confirmation"] = updated["confirmation"]
                start = time.monotonic()
                with ThreadPoolExecutor(max_workers=2) as workers:
                    results = list(workers.map(lambda _:policy(change=accepted),range(2)))
                assert results==[(200,{"revision":1})]*2, results
                assert available()=={local} and lookup(secondary)[0]==401 and lookup(admin_handle)[0]==200
                assert all(access(device)==401 for device in devices)
                assert time.monotonic()-start < 5
                assert access(rechecked)==401 and events(devices[2])==["issue","use","refuse"], events(devices[2])
                assert access(dict(rechecked,password=encode(bytes(32)).decode()))==401
                assert events(devices[2])==["issue","use","refuse"], "a wrong password is not the credential's event"
                blocked_proof = assertion("oidc","identity:establish",provider_id=federation,upstream_issuer=upstream)
                assert request(SESSIONS,blocked_proof)[0]==403 and request(SESSIONS,blocked_proof)[0]==409
                assert policy(handle=secondary)[0]==403
                assert policy(change=command)[0]==409
                assert policy(change=edit(0))[0]==409
                status, inherited = policy("organization",organization=tenant)
                assert status==200 and inherited["serverRestricted"] and inherited["restricted"]
                assert {p["id"] for p in inherited["providers"] if p["allowed"]}=={local,federation}
                assert {p["id"] for p in inherited["providers"] if p["serverAllowed"]}=={local}
                assert tenant not in json.dumps(policy("organization")[1])
                status, outside = policy("organization",edit(0,local,federation))
                assert status==409 and outside["code"]=="LIMIT_CONFLICT", outside
                assert policy("organization",edit(0,local))==(200,{"revision":1})
                assert policy("organization",edit(1))==(200,{"revision":2})
                assert lookup(secondary)[0]==401
                operator("withdraw-account-administrator",actor)
                assert policy(change=accepted)[0]==403
                operator("admit-account-administrator",actor)
                assert policy(change=edit(1))==(200,{"revision":2})
                assert available()=={local,federation} and lookup(secondary)[0]==200
                assert all(access(device)==200 for device in devices)
                restored = policy("organization",organization=tenant)[1]
                assert inherited["revision"]==restored["revision"] and not restored["serverRestricted"]
                assert all(p["allowed"] and p["serverAllowed"] for p in restored["providers"])
                with psycopg.connect(migration) as db:
                    changes = db.execute("SELECT actor,request_revision,result_revision FROM identity_operator_journal "
                                         "WHERE action='update-server-auth-policy' ORDER BY result_revision").fetchall()
                    assert changes==[(actor,0,1),(actor,1,2)]
                operator("withdraw-account-administrator",actor)
                print("PASS server sign-in restriction, protected scope, lockout guard, fresh confirmation, replay,"
                      " session enforcement, three DAV protocols, preserved organization choices and restoration")
                org = "org-"+suffix
                operator("restrict-organization", org)
                operator("approve-provider", org, local)

                def preferences(tenant, change=None, key=None, *, allow=True, handle=native[2]["handle"],
                                signed=None, server=BASE):
                    command = {"handle":handle,"change":change}
                    if tenant is not None:
                        command["member"] = {"organization":tenant,"requestId":key,"allowOverrides":allow}
                    digest = urlsafe_b64encode(sha256(json.dumps(command).encode()).digest()).decode().rstrip("=")
                    proof = assertion("edge","identity:appearance",account_command_digest=signed or digest)
                    status, _, payload = request("/internal/v1/identity/appearance", proof, command, base=server)
                    return status, payload

                other = "other-" + suffix
                inherited = original if upgraded_actor else None
                initial = {"revision":0,"preferences":inherited}
                assert preferences(org) == (200,initial)
                assert preferences(other) == (200,initial)
                assert preferences(None) == (200,{"revision":7 if upgraded_actor else 0,"preferences":inherited})
                assert preferences("", signed="unbound")[0] == 401
                assert preferences("")[0] == 400
                assert preferences(org, handle=external[2]["handle"])[0] == 401
                assert preferences(org, signed="unbound")[0] == 401
                nav = {"collapsed":True,"expanded":["org.fuzzypeanut.files"]}
                personal = dict(original,appearance="light",font="sans",navigation=nav)
                change = {"revision":0,"preferences":personal}
                key = str(uuid4())
                assert preferences(org, change)[0] == 400
                assert preferences(org, change, key, allow=False)[0] == 403
                for bad in (None, dict(nav,extra=True), dict(nav,expanded=["a","a"]),
                            dict(nav,expanded=["not an identifier"]),dict(nav,expanded=list(map(str,range(101))))):
                    assert preferences(org,dict(change,preferences=dict(personal,navigation=bad)),key)[0] == 400
                with ThreadPoolExecutor(max_workers=3) as pool:
                    writes = list(pool.map(lambda _: preferences(org,change,key), range(3)))
                saved = {"revision":1,"preferences":personal}
                assert writes == [(200,saved)]*3, writes
                assert preferences(org) == (200,saved)
                assert preferences(other) == (200,initial)
                assert preferences(org,change,str(uuid4()))[0] == 409
                assert preferences(org,dict(change,preferences=original),key)[0] == 409
                assert preferences(other,change,key) == (200,saved)
                density = dict(personal,density="comfortable")
                assert preferences(org,{"revision":1,"preferences":density},str(uuid4()),allow=False) == (
                    200,{"revision":2,"preferences":density})
                assert preferences(org,change,key,allow=False) == (200,saved)
                assert preferences(org) == (200,{"revision":2,"preferences":density})
                assert preferences(other) == (200,saved)
                old = {"revision":7 if upgraded_actor else 0,"preferences":dict(original,appearance="system")}
                assert preferences(None,old)[0] == 200
                assert preferences("third-"+suffix) == (200,initial)
                with psycopg.connect(migration) as db:
                    assert db.execute("SELECT count(*) FROM member_appearance_receipt WHERE account=%s",(actor,)).fetchone() == (3,)
                print("PASS personal preferences bind account, organization, sign-in policy, lock, revision and request ID")
                if upgraded_actor:
                    print("PASS populated 0024 upgrade preserves original preferences without inheriting later account writes")

                def mint(handle, proof=None, **fields):
                    return request("/internal/v1/identity/delegations",
                        proof or assertion("edge","identity:delegate"),
                        {"handle":handle,"organizationId":org,"action":"contacts.read",
                         "resourceOwner":"fp.contacts","resourceType":"contacts.entry",
                         "resourceId":"object-id","capabilityVersion":"1.0.0", **fields})

                binding = urlsafe_b64encode(sha256(b'{"appearance":null}').digest()).decode().rstrip("=")
                settings = dict(action=server_action, resourceOwner="fp.authorization",
                                resourceType="platform.organization", resourceId=org, commandDigest=binding)
                assert mint(external[2]["handle"], **settings)[0] == 401
                for invalid in (dict(action="contacts.read"), dict(resourceOwner="fp.contacts"),
                                dict(resourceType="contacts.entry"), dict(resourceId="another"),
                                dict(capabilityVersion="2.0.0"), dict(commandDigest="!"*43),
                                dict(commandDigest=binding[:-1])):
                    assert mint(native[2]["handle"], **(settings | invalid))[0] == 400
                signed = mint(native[2]["handle"], **settings)
                assert signed[0] == 200, signed
                jwt = signed[2]["proof"].split(".")
                delegation.public_key().verify(urlsafe_b64decode(jwt[2]+"=="), ".".join(jwt[:2]).encode())
                assert json.loads(urlsafe_b64decode(jwt[1]+"=="))["command_digest"] == binding

                assert mint(external[2]["handle"])[0] == 401
                assert mint(native[2]["handle"], issue())[0] == 401
                result = mint(native[2]["handle"])
                assert result[0] == 200, result
                jwt = result[2]["proof"].split(".")
                delegation.public_key().verify(urlsafe_b64decode(jwt[2]+"=="), ".".join(jwt[:2]).encode())
                grant = json.loads(urlsafe_b64decode(jwt[1]+"=="))
                assert grant["sub"] == actor and grant["aud"] == "fp.authorization"
                assert grant["organization_id"] == org and grant["resource_id"] == "object-id"
                assert grant["delegated_by"] == "edge" and 1 <= grant["exp"]-grant["iat"] <= 4
                assert grant["session_ref"] is None, "only for an application's route"
                assert mint(native[2]["handle"], **(settings | dict(action="platform.connections.manage")))[0] == 200

                # A member's delegation for one application, turned into one for another (PRD 0100)
                def claims_of(proof):
                    return json.loads(urlsafe_b64decode(proof.split(".")[1]+"=="))
                mail = dict(action="org.example.mail.use", resourceOwner="org.example.mail", resourceType="platform.route",
                            resourceId="api")
                desk = dict(action="org.example.desk.use", resourceOwner="org.example.desk", resourceId="api",
                            capabilityVersion="1.0.0")
                def on_behalf(given, workload="edge", scope="identity:delegate-on-behalf", signed_body=None, **fields):
                    body = {"delegation":given, **desk, **fields}
                    digest = urlsafe_b64encode(sha256(json.dumps(signed_body or body).encode()).digest()).decode().rstrip("=")
                    return request("/internal/v1/identity/delegations/on-behalf",
                                   assertion(workload, scope, account_command_digest=digest), body)
                fresh = request(SESSIONS, issue())
                assert fresh[0] in (200, 201), fresh
                first = mint(fresh[2]["handle"], **mail)[2]["proof"]
                again = mint(fresh[2]["handle"], **mail)[2]["proof"]
                reference = claims_of(first)["session_ref"]
                assert reference == claims_of(again)["session_ref"] and reference not in fresh[2]["handle"]
                assert reference != claims_of(mint(native[2]["handle"], **mail)[2]["proof"])["session_ref"]
                assert lookup(reference)[0] in (400, 401), "the reference is no credential"
                single = mint(fresh[2]["handle"], **mail, onBehalf=False)[2]["proof"]
                assert claims_of(single)["session_ref"] is None
                refused = on_behalf(single)
                assert (refused[0], refused[2]["code"]) == (403, "DELEGATION_REFUSED"), refused
                chain, owners = first, ["org.example.mail", "org.example.desk", "org.example.crm", "org.example.last"]
                for depth in (1, 2, 3):
                    status, _, answer = on_behalf(chain, resourceOwner=owners[depth], action=owners[depth]+".use")
                    assert status == 200, answer
                    derived = claims_of(answer["proof"])
                    assert (derived["sub"], derived["organization_id"], derived["resource_owner"], derived["resource_type"]) == (
                        actor, org, owners[depth], "platform.route"), derived
                    assert (derived["on_behalf_of"], derived["service_depth"], derived["session_ref"]) == (
                        owners[depth-1], depth, reference), derived
                    assert derived["exp"] - derived["iat"] <= 4 and derived["delegated_by"] == "edge"
                    assert (answer["actorId"], answer["onBehalfOf"], answer["depth"]) == (actor, owners[depth-1], depth), answer
                    chain = answer["proof"]
                last = on_behalf(chain)
                assert (last[0], last[2]["code"]) == (403, "LOOP_LIMIT"), last
                first = mint(fresh[2]["handle"], **mail)[2]["proof"]
                for refused in (mint(native[2]["handle"], **settings)[2]["proof"], mint(native[2]["handle"])[2]["proof"],
                                first[:-4]+"AAAA", "nonsense", assertion("edge", "authorization:check", aud="fp.authorization"),
                                mint(fresh[2]["handle"], **(mail | dict(action="platform.audit.read")))[2]["proof"],
                                mint(fresh[2]["handle"], **(mail | dict(resourceOwner="fp.audit")))[2]["proof"]):
                    status, _, answer = on_behalf(refused)
                    assert (status, answer["code"]) == (403, "DELEGATION_REFUSED"), (refused[:30], answer)
                for changed in (dict(service_depth=0), dict(iss="another"), dict(device_protocol="caldav"), dict(membership={"eligible":True}),
                                dict(command_digest="x"), dict(session_ref=str(uuid4())), dict(sub=str(uuid4())),
                                dict(exp=claims_of(first)["iat"]), dict(exp=claims_of(first)["iat"]+60)):
                    fields = {**claims_of(first), **changed}
                    data = encode(json.dumps({"alg":"EdDSA","typ":"JWT"}).encode())+b"."+encode(json.dumps(fields).encode())
                    status, _, answer = on_behalf((data+b"."+encode(delegation.sign(data))).decode())
                    assert status == (200 if "service_depth" in changed else 403), (changed, status, answer)
                for invalid in (dict(resourceOwner="fp.authorization"), dict(resourceOwner="platform.x"), dict(resourceOwner="plain"),
                                dict(action="platform.audit.read"), dict(resourceType="platform.organization"),
                                dict(organizationId="other")):
                    assert on_behalf(first, **invalid)[0] == 400, invalid
                assert on_behalf(first, resourceOwner="org.example.mail")[0] == 403, "another application's route only"
                assert on_behalf(first, scope="identity:delegate")[0] == 401
                assert on_behalf(first, workload="admin-edge")[0] == 401
                assert on_behalf(first, signed_body={"other":1})[0] == 401
                revoked = request(SESSIONS+"/revoke", assertion("edge","identity:revoke"), {"handle":fresh[2]["handle"]})
                assert revoked[0] in (200, 204), revoked
                assert on_behalf(first)[0] == 403
                print("PASS a delegation on behalf of a member keeps member, organization and session, counts its depth, and ends with the session")

                # A session read can be queued while another request revokes it.
                # Time spent waiting for PostgreSQL must consume the proof budget. Begin late in a second, so that the lock
                # is short, and end it with a rollback, which does not wait for the disk: Identity gives up after 1.5 s.
                time.sleep((.8 - time.time()) % 1)
                with ThreadPoolExecutor(max_workers=1) as pool, psycopg.connect(migration) as lock:
                    lock.execute("LOCK TABLE platform_session IN ACCESS EXCLUSIVE MODE")
                    pending = pool.submit(mint, native[2]["handle"])
                    deadline = time.monotonic() + 1
                    while not lock.execute("SELECT EXISTS (SELECT 1 FROM pg_locks WHERE "
                                           "relation='platform_session'::regclass AND NOT granted)").fetchone()[0]:
                        assert time.monotonic() < deadline, "session lookup did not reach the lock"
                        time.sleep(.01)
                    blocked = int(time.time())
                    # Cross one whole-second JWT tick before allowing the query to return.
                    time.sleep(max(0, blocked + 1.01 - time.time()))
                    lock.rollback()
                    delayed = pending.result()
                    assert delayed[0] == 200, delayed[0]
                    claims = json.loads(urlsafe_b64decode(delayed[2]["proof"].split(".")[1]+"=="))
                    assert claims["iat"] <= blocked < int(time.time())
                    assert claims["iat"] < claims["exp"] <= blocked + 4
                print("PASS the delegation lifetime includes time waiting for the session lookup")
                resource = {"organizationId": org, "owner": "fp.contacts", "type": "contacts.entry",
                            "id": "object-id", "capabilityVersion": "1.0.0"}
                route = {"organizationId": org, "owner": "org.example.notes", "type": "platform.route",
                         "id": "notes", "capabilityVersion": "1.0.0"}
                policy_file = folder / "policy.json"
                policy_file.write_text(json.dumps({
                    "organization": {"allow": permissions},
                    "members": {actor: {"scopes": {"allow": permissions}}},
                    "groups": {},
                    "entitlements": [
                        {"actorId": actor, "action": permission, "resource": resource, "effect": "allow"},
                        {"actorId": actor, "action": route_action, "resource": route, "effect": "allow"},
                        {"actorId": actor, "action": server_action, "effect": "allow",
                         "resource": {"organizationId": org, "owner": "fp.authorization",
                                      "type": "platform.organization", "id": org, "capabilityVersion": "1.0.0"}},
                    ],
                }))
                subprocess.run([authz, "install-policy", "fixture-operator", org, "0", str(policy_file)],
                               env=authz_admin, check=True)

                def server_request(command=None, signed_body=None):
                    fields = {k: v for k, v in settings.items() if k != "commandDigest"}
                    if signed_body is not None:
                        digest = sha256(json.dumps(signed_body).encode()).digest()
                        fields["commandDigest"] = urlsafe_b64encode(digest).decode().rstrip("=")
                    token = mint(native[2]["handle"], **fields)[2]["proof"]
                    return request("/internal/v1/authorization/server-appearance", token, command,
                                   base=authz_origin, method="GET" if command is None else "PUT")

                current = server_request()
                assert current[0] == 200, current
                revision = current[2]["revision"]
                clear = {"requestId": str(uuid4()), "revision": revision, "appearance": None}
                assert server_request(clear)[0] == 403
                assert server_request(dict(clear, requestId=str(uuid4())), clear)[0] == 403
                saved = server_request(clear, clear)
                assert saved[0] == 200 and saved[2] == {"revision": revision+1, "appearance": None}, saved
                assert server_request(clear, clear)[2] == saved[2]
                assert server_request()[2] == saved[2]
                print("PASS Identity delegation binds server settings to the exact Authorization command")

                def route_proof(gateway="admin-edge"):
                    return mint(native[2]["handle"], assertion(gateway, "identity:delegate"),
                                action=route_action, resourceOwner=route["owner"],
                                resourceType=route["type"], resourceId=route["id"])[2]["proof"]

                def settings_check(token, permission="server"):
                    return request("/api/v1/authorization/settings/check", token,
                                   {"check": {"organizationId": org, "action": route_action, "resource": route},
                                    "permission": permission}, base=authz_origin)

                # Same authenticated account, application route, and organization.
                # Only the issuer signed into the delegation differs.
                assert settings_check(route_proof("edge"))[0] == 403
                interactive = route_proof()
                assert settings_check(interactive)[2]["decision"] == "allow"
                print("PASS Identity binds the administration Gateway to the application settings check")
                assert settings_check(interactive, "organization")[2]["decision"] == "deny"
                assert settings_check(mint(native[2]["handle"])[2]["proof"])[0] == 403
                print("PASS Identity session route checks one settings permission without granting another")

                def check(proof, resource=resource):
                    return request("/api/v1/authorization/check", proof,
                                   {"organizationId": org, "action": permission, "resource": resource},
                                   base=authz_origin)

                proof = mint(native[2]["handle"])[2]["proof"]
                check_result = check(proof)
                assert check_result[0] == 200 and check_result[2]["decision"] == "allow"
                assert check(proof, {**resource, "id": "unapproved"})[0] == 403
                assert check(assertion("edge", "identity:delegate"))[0] == 401
                with psycopg.connect(database("migration", "first-migration", "authorization")) as lock:
                    lock.execute("LOCK TABLE organization_policy IN ACCESS EXCLUSIVE MODE")
                    degraded_start = time.monotonic()
                    with ThreadPoolExecutor(max_workers=8) as pool:
                        failures = list(pool.map(lambda _: check(proof)[0], range(8)))
                    elapsed = time.monotonic()-degraded_start
                    assert failures == [503]*8, failures
                    assert elapsed < 5
                    print(f"PASS eight requests failed closed under policy DB lock in {elapsed:.3f}s")
                proof = mint(native[2]["handle"])[2]["proof"]
                assert check(proof)[2]["decision"] == "allow"
                policy = json.loads(policy_file.read_text())
                policy["entitlements"][0]["effect"] = "deny"
                policy["entitlements"][1]["effect"] = "deny"
                interactive = route_proof()
                policy_file.write_text(json.dumps(policy))
                policy_start = time.monotonic()
                subprocess.run([authz, "install-policy", "fixture-operator", org, "1", str(policy_file)],
                               env=authz_admin, check=True)
                denied = check(proof)
                assert denied[0] == 200 and denied[2]["decision"] == "deny", denied
                assert settings_check(interactive)[2]["decision"] == "deny"
                print("PASS the same Identity delegation loses settings access on route revocation")
                assert time.monotonic() - policy_start < 5
                print(f"PASS previously issued proof denied by committed resource grant revocation in "
                      f"{time.monotonic()-policy_start:.3f}s from policy operation start")
                policy["entitlements"][0]["effect"] = "allow"
                policy["entitlements"][1]["effect"] = "allow"
                policy_file.write_text(json.dumps(policy))
                subprocess.run([authz, "install-policy", "fixture-operator", org, "2", str(policy_file)],
                               env=authz_admin, check=True)
                proof = mint(native[2]["handle"])[2]["proof"]
                assert check(proof)[2]["decision"] == "allow"
                revocation_start = time.monotonic()
                revoke_result = request(SESSIONS+"/revoke", assertion("edge", "identity:revoke"),
                                        {"handle": native[2]["handle"]})
                committed = time.monotonic()
                assert revoke_result[0] == 204
                assert lookup(native[2]["handle"])[0] == 401
                assert mint(native[2]["handle"])[0] == 401
                while check(proof)[0] == 200:
                    assert time.monotonic() - revocation_start < 5
                    time.sleep(.02)
                assert check(proof)[0] == 401
                assert time.monotonic() - revocation_start < 5
                print(f"PASS identity proof accepted only for bound resource; revoked session denied; "
                      f"outstanding proof rejected {time.monotonic() - committed:.3f}s after acknowledgement "
                      f"and {time.monotonic() - revocation_start:.3f}s after revocation request began")

                active = request(SESSIONS, issue())[2]["handle"]
                assert mint(active)[0] == 200
                operator("disallow-provider", org, local)
                assert mint(active)[0] == 401
                operator("approve-provider", org, federation)
                assert mint(external[2]["handle"])[0] == 200
                handle = native[2]["handle"]
                assert request(SESSIONS+"/lookup", issue(), {"handle":handle})[0] == 401
                assert request(SESSIONS+"/revoke", assertion("edge", "identity:revoke"), {"handle":handle})[0] == 204
                assert lookup(handle)[0] == 401
                malformed = lookup("private-fixture-value")
                assert malformed[0] == 400 and "private-fixture-value" not in json.dumps(malformed[2])
                handle = request(SESSIONS, issue())[2]["handle"]
                operator("disable-provider", local)
                assert lookup(handle)[0] == 401 and request(SESSIONS, issue())[0] == 403
                operator("enable-provider", local)
                assert lookup(handle)[0] == 401 and request(SESSIONS, issue())[0] == 201
                local_session = request(SESSIONS, issue())[2]["handle"]
                conflict = subprocess.run([executable, "operator", "fixture-operator", "migrate-binding",
                    federation, "verified-subject", local, "verified-subject", actor],
                    env=admin_env, capture_output=True)
                assert conflict.returncode != 0
                assert lookup(external[2]["handle"])[0] == 200
                operator("migrate-binding", federation, "verified-subject", local, "replacement-subject", actor)
                assert lookup(external[2]["handle"])[0] == 401
                assert lookup(local_session)[0] == 200
                assert request(SESSIONS, assertion("oidc", "identity:establish", provider_id=federation,
                               upstream_issuer=upstream))[0] == 403
                recovered = request(SESSIONS, issue(sub="replacement-subject"))
                assert recovered[0] == 201 and recovered[2]["actorId"] == actor
                suspended_handle = recovered[2]["handle"]
                operator("approve-provider", org, local)
                assert mint(suspended_handle)[0] == 200

                def projection(**extra):
                    body = {"accountIds": [actor], **extra}
                    now = int(time.time())
                    proof = assertion("fp.authorization", "identity:project-sharing-account-names", sub="fp.authorization", iat=now, nbf=now, exp=now+5,
                                      account_command_digest=encode(sha256(json.dumps(body).encode()).digest()).decode())
                    status, _, reply = request("/internal/v1/identity/sharing/account-names", proof, body)
                    assert status == 200, reply
                    return [account.get("disabledCount") for account in reply["accounts"]]

                assert projection() == [None] and projection(disabledCount=True) == [0]
                operator("disable-user", actor)
                assert projection(disabledCount=True) == []
                assert lookup(suspended_handle)[0] == 401
                assert mint(suspended_handle)[0] == 401
                assert request(SESSIONS, issue(sub="replacement-subject"))[0] == 403
                unbound = operator("create-user", "Unbound Fixture User")
                operator("disable-user", unbound)
                no_recovery = subprocess.run([executable, "operator", "fixture-operator",
                    "enable-user", unbound], env=admin_env, capture_output=True)
                assert no_recovery.returncode != 0
                operator("enable-user", actor)
                assert projection(disabledCount=True) == [1]
                print("PASS an account that was disabled and enabled is told apart from one that never was")
                assert lookup(suspended_handle)[0] == 401
                assert mint(suspended_handle)[0] == 401
                recovered = request(SESSIONS, issue(sub="replacement-subject"))
                assert recovered[0] == 201 and recovered[2]["actorId"] == actor
                with psycopg.connect(migration) as db:
                    transitions = db.execute("SELECT action,actor,user_id::text FROM identity_operator_journal "
                        "WHERE user_id=%s AND action IN ('disable-user','enable-user') ORDER BY created_at",
                        (actor,)).fetchall()
                assert transitions == [("disable-user", "fixture-operator", actor),
                                       ("enable-user", "fixture-operator", actor)]
                print("PASS canonical account suspension and restoration preserve identity and invalidate sessions")
                for name in ("old-key","new-key"):
                    signers[name] = Ed25519PrivateKey.generate()
                    (folder / name).write_bytes(signers[name].public_key().public_bytes(
                        Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
                def publish_trust(bundle):
                    staging = folder / "trust.next"
                    staging.write_text(bundle)
                    staging.replace(trustfile)
                trust["edge"]["keys"] = {name:str(folder / name) for name in ("old-key","new-key")}
                publish_trust(json.dumps(trust))
                key_operation("admit", "edge", folder/"old-key")
                key_operation("admit", "edge", folder/"new-key")
                body = {"handle":recovered[2]["handle"]}
                replica_origin = "https://localhost:8446"
                replica = stack.enter_context(subprocess.Popen([executable], env=dict(env,
                    FP_IDENTITY_LISTEN="127.0.0.1:8446")))
                stack.callback(replica.terminate)
                for _ in range(80):
                    assert replica.poll() is None
                    try:
                        if request("/health/ready", base=replica_origin)[0] == 200:
                            break
                    except URLError:
                        time.sleep(.05)
                else:
                    raise AssertionError("identity replica readiness timeout")
                old = assertion("edge","identity:inspect",signer="old-key",kid="old-key")
                new = assertion("edge","identity:inspect",signer="new-key",kid="new-key")
                assert request(SESSIONS+"/lookup",old,body)[0] == 200
                assert request(SESSIONS+"/lookup",new,body)[0] == 200
                assert request(SESSIONS+"/lookup",old,body,base=replica_origin)[0] == 200
                assert request(SESSIONS+"/lookup",new,body,base=replica_origin)[0] == 200
                started = time.monotonic()
                key_operation("withdraw", "edge", folder/"old-key")
                committed = time.monotonic()
                with ThreadPoolExecutor(max_workers=8) as pool:
                    assert list(pool.map(lambda i: request(SESSIONS+"/lookup", old if i % 2 == 0 else new,
                        body, base=BASE if i % 4 < 2 else replica_origin)[0], range(32))) == [401,200]*16
                completed = time.monotonic()
                elapsed = completed-started
                assert elapsed < 5
                publish_trust("{")
                for origin in (BASE, replica_origin):
                    assert request(SESSIONS+"/lookup",new,body,base=origin)[0] == 401
                publish_trust(json.dumps(trust))
                assert request(SESSIONS+"/lookup",new,body)[0] == 200
                key_operation("admit", "edge", folder/"old-key", success=False)
                assert request(SESSIONS+"/lookup",old,body,base=replica_origin)[0] == 401
                with psycopg.connect(migration) as lock:
                    lock.execute("LOCK TABLE workload_key_state IN ACCESS EXCLUSIVE MODE")
                    unavailable_start = time.monotonic()
                    with ThreadPoolExecutor(max_workers=8) as pool:
                        errors = list(pool.map(lambda i: request(SESSIONS+"/lookup", new, body,
                            base=BASE if i % 2 else replica_origin)[0], range(8)))
                    assert errors == [503]*8, errors
                    assert time.monotonic() - unavailable_start < 5
                    print(f"PASS both replicas fail closed on unavailable trust in {time.monotonic()-unavailable_start:.3f}s")
                refreshed = assertion("edge","identity:inspect",signer="new-key",kid="new-key")
                assert request(SESSIONS+"/lookup",refreshed,body,base=replica_origin)[0] == 200
                assert request(SESSIONS+"/lookup",old,body,base=replica_origin)[0] == 401
                print(f"PASS named workload key overlap and authoritative withdrawal with stale bundle "
                      f"across two replicas under 32 requests in {elapsed:.3f}s from operator start "
                      f"and {completed-committed:.3f}s from commit acknowledgement")
                with psycopg.connect(migration) as db:
                    events = db.execute("SELECT action,actor,user_id,provider_id FROM identity_operator_journal "
                                        "WHERE user_id=%s OR provider_id IN (%s,%s)", (actor,local,federation)).fetchall()
                    assert len(events) >= 10 and "verified-subject" not in repr(events)
                with psycopg.connect(runtime, autocommit=True) as db:
                    for statement in ("UPDATE provider SET enabled=true", "TRUNCATE platform_session",
                                      "UPDATE platform_session SET expires_at=now()",
                                      "DELETE FROM consumed_proof", "SELECT * FROM identity_operator_journal",
                                      "UPDATE server_auth_policy SET providers='{}'", "SELECT challenge FROM server_auth_policy",
                                      "SELECT * FROM server_auth_receipt",
                                      "SELECT * FROM store_organization_auth_policy(NULL,NULL,NULL,NULL,NULL,NULL,NULL)"):
                        try:
                            db.execute(statement)
                        except psycopg.errors.InsufficientPrivilege:
                            continue
                        raise AssertionError(f"Unexpected DB permission on {statement}")
                print("PASS canonical actor mapping, atomic replay, provider and session revocation, scoped proof rejection, tenant provider restrictions, signed delegation, conflict-safe binding migration, and least privilege")
            finally:
                process.terminate()


if __name__ == "__main__":
    main()
