"""PRD 0102: the installer carries access over when a release replaces a permission. The operator command against PostgreSQL,
and what the members can do then over private HTTPS, starting from the policy that the installer writes."""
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
from uuid import UUID, uuid4

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
import psycopg

ORG, PLUGIN = f"home-{uuid4()}", "org.example.mail"
USE, READ, SEND = (f"{PLUGIN}.{name}" for name in ("use", "read", "send"))
INSTALL, MANAGE = "platform.plugins.install", "platform.application-access.manage"
BASE = "https://localhost:8443"
RELEASE = "sha256:" + "a" * 64
# The routes of the earlier release are mailbox and lists. The new one opens four.
REPLACED = [{"from": USE, "fromRouteId": old, "action": action, "routeId": new} for old, action, new in (
    ("mailbox", READ, "reading"), ("lists", READ, "reading-lists"), ("mailbox", SEND, "sending"), ("lists", SEND, "sending-lists"))]
OLD, NEW = [(USE, "mailbox"), (USE, "lists")], [(item["action"], item["routeId"]) for item in REPLACED]


def encode(value):
    return urlsafe_b64encode(value).rstrip(b"=")


def route(identifier):
    return {"organizationId": ORG, "owner": PLUGIN, "type": "platform.route", "id": identifier, "capabilityVersion": "1.0.0"}


def main():
    executable = "/app/fp-authorization"
    tls = ssl.create_default_context(cafile="/fixture/ca.crt")
    people = {name: str(uuid4()) for name in ("admin", "anna", "ben", "clara", "dora")}
    platform = [INSTALL, MANAGE]
    organization = {"organizationId": ORG, "owner": "fp.authorization", "type": "platform.organization", "id": ORG,
                    "capabilityVersion": "1.0.0"}
    rule = lambda holder, name, identifier, effect="allow": {
        holder: name, "action": USE, "effect": effect, "resource": route(identifier)}
    # As configure.py writes it: the ceiling lists the application's permissions, and no plugin is admitted by itself.
    initial = {
        "organization": {"allow": [*platform, USE], "deny": []},
        "groups": {"members": {}, "blocked": {"deny": [USE]}},
        "members": {people["admin"]: {"groupIds": ["members"], "scopes": {"allow": [*platform, USE]}},
                    people["anna"]: {"groupIds": ["members"], "scopes": {}},
                    people["ben"]: {"groupIds": ["members", "blocked"], "scopes": {}},
                    people["clara"]: {"groupIds": ["members"], "scopes": {}},
                    people["dora"]: {"groupIds": [], "scopes": {"allow": [USE]}}},
        "entitlements": [
            *({"actorId": people["admin"], "action": action, "effect": "allow", "resource": organization} for action in platform),
            rule("groupId", "members", "mailbox"), rule("groupId", "members", "lists"),
            rule("actorId", people["clara"], "lists", "deny"), rule("actorId", people["dora"], "lists")]}
    ceiling = {"allow": [*platform, USE], "applicationActions": "administrator-approved"}
    everything = {(name, *item) for name in ("admin", "anna") for item in NEW}
    # Dora had one route and Clara was refused one. Only what that route served follows.
    expected = everything | {("dora", READ, "reading-lists"), ("dora", SEND, "sending-lists"),
                             ("clara", READ, "reading"), ("clara", SEND, "sending")}

    with tempfile.TemporaryDirectory() as work:
        folder, urls, keys = Path(work), {}, {}
        for role in ("migration", "runtime"):
            password = Path(f"/fixture/first-{role}").read_text().strip()
            urls[role] = (f"postgresql://fp_authorization_{role}:{password}@postgres/fp_authorization"
                          "?sslmode=verify-full&sslrootcert=/fixture/ca.crt")
            (folder / role).write_text(urls[role])
        (folder / "ceiling.json").write_text(json.dumps(ceiling))
        operator = dict(os.environ, FP_DATABASE_URL_FILE=str(folder / "migration"),
                        FP_INSTALLATION_CEILING_FILE=str(folder / "ceiling.json"))
        subprocess.run([executable, "migrate"], env=operator, check=True)
        scopes = {f"delegate-{uuid4()}": "authorization:check", f"registry-{uuid4()}": "authorization:permission-lifecycle"}
        delegate, registry = scopes
        for name in scopes:
            keys[name] = Ed25519PrivateKey.generate()
            (folder / f"{name}.pem").write_bytes(keys[name].public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
            subprocess.run([executable, "workload-key", "admit", "fixture", name, str(folder / f"{name}.pem")], env=operator, check=True)
        (folder / "trust.json").write_text(json.dumps(
            {name: {"keys": {"default": str(folder / f"{name}.pem")}, "scopes": [scope]} for name, scope in scopes.items()}))

        def call(path, issuer, payload, *, method="POST", **claims):
            now, data = int(time.time()), json.dumps(payload).encode() if payload is not None else None
            body = {"iss": issuer, "aud": "fp.authorization", "sub": issuer, "iat": now, "nbf": now, "exp": now + 5,
                    "jti": str(uuid4()), "scope": scopes[issuer], "organization_id": ORG, **claims}
            if issuer == registry:
                body["command_digest"] = encode(sha256(data).digest()).decode()
            token = encode(json.dumps({"alg": "EdDSA", "typ": "JWT", "kid": "default"}).encode()) + b"." + encode(json.dumps(body).encode())
            token += b"." + encode(keys[issuer].sign(token))
            request = Request(BASE + path, data=data, method=method, headers={
                "Content-Type": "application/json", "Authorization": "Bearer " + token.decode()})
            try:
                with urlopen(request, context=tls, timeout=5) as response:
                    return response.status, json.load(response)
            except HTTPError as response:
                return response.status, json.load(response)

        def about(resource, action, member):
            return {"sub": member, "action": action, "resource_owner": resource["owner"], "resource_type": resource["type"],
                    "resource_id": resource["id"], "capability_version": "1.0.0"}

        def held():
            """What each member can do now, as name, permission and route."""
            found = set()
            for name, member in people.items():
                for action, identifier in OLD + NEW:
                    resource = route(identifier)
                    status, answer = call("/api/v1/authorization/check", delegate, {"organizationId": ORG, "action": action,
                                          "resource": resource}, **about(resource, action, member))
                    assert status == 200, answer
                    if answer["decision"] == "allow":
                        found.add((name, action, identifier))
            return found

        def report(kind, withdrawn, defined):
            status, answer = call("/internal/v1/authorization/permission-events", registry, {"eventId": str(uuid4()),
                "organizationId": ORG, "pluginId": PLUGIN, "kind": kind, "installation": 1, "withdrawn": withdrawn, "defined": defined})
            assert status == 200, answer

        def administer(path, action, command):
            status, answer = call(path, delegate, {"organizationId": ORG, "requestId": str(uuid4()), "revision": revision(),
                                  "change": command}, method="PUT", **about(organization, action, people["admin"]))
            assert status == 200, answer

        def stored(statement, *values, role="migration"):
            with psycopg.connect(urls[role], autocommit=True) as db:
                return db.execute(statement, values).fetchall()

        def revision():
            return stored("SELECT coalesce(max(revision),0) FROM organization_policy WHERE organization_id=%s", ORG)[0][0]

        def reset(policy=initial, limits=ceiling):
            (folder / "policy.json").write_text(json.dumps(policy))
            subprocess.run([executable, "install-policy", "fixture", ORG, str(revision()), str(folder / "policy.json")],
                           env=operator, check=True, capture_output=True)
            (folder / "ceiling.json").write_text(json.dumps(limits))
            for table in ("permission_set_aside", "permission_replacement"):
                stored(f"DELETE FROM {table} WHERE organization_id=%s RETURNING 1", ORG)

        def carry(replacements=REPLACED):
            done = subprocess.run([executable, "carry-permissions", "fp.installer", ORG, PLUGIN, RELEASE, json.dumps(replacements)],
                                  env=operator, check=True, capture_output=True, text=True)
            return json.loads(done.stdout)["carried"]

        pairs = lambda: stored("SELECT from_action,to_action FROM permission_replacement WHERE organization_id=%s", ORG)
        entries = lambda: stored("SELECT actor,event_id,detail,revision FROM policy_operator_journal "
                                 "WHERE organization_id=%s AND event_id IS NOT NULL ORDER BY revision", ORG)
        reset()
        service = dict(os.environ, FP_DATABASE_URL_FILE=str(folder / "runtime"), FP_WORKLOAD_TRUST_FILE=str(folder / "trust.json"),
                       FP_INSTALLATION_CEILING_FILE=str(folder / "ceiling.json"))
        with subprocess.Popen([executable], env=service) as process:
            try:
                for _ in range(100):
                    assert process.poll() is None
                    try:
                        urlopen(BASE + "/health/ready", context=tls, timeout=2).close()
                        break
                    except (URLError, ConnectionError):
                        time.sleep(.05)
                else:
                    raise AssertionError("readiness timeout")
                before = {(name, *item) for name in ("admin", "anna") for item in OLD} | {("clara", USE, "mailbox"), ("dora", USE, "lists")}
                assert held() == before, held()

                # What an administrator confirms in the Shell, on the policy of the installer.
                administer("/internal/v1/authorization/application-actions", INSTALL, {"kind": "replaceActions", "plugin": PLUGIN,
                           "replacements": [{name: item[name] for name in ("from", "action", "routeId")} for item in REPLACED]})
                assert everything <= held(), held()
                print("PASS a replacement that an administrator confirms works on the policy that the installer writes")

                reset()
                assert carry() and held() == before | expected, held() ^ (before | expected)
                [(actor, event, detail, first)] = entries()
                assert actor == "fp.installer" and isinstance(event, UUID) and first == revision()
                assert detail == {"action": "fp.permissions.replace", "target": PLUGIN, "release": RELEASE, "replacements": REPLACED}
                # The other tests use this database too, and a batch has at most 16 records.
                stored("UPDATE service_event SET delivered_at=clock_timestamp() WHERE delivered_at IS NULL RETURNING 1")
                [(*record, happened, consumer, provider, code)] = stored(
                    "SELECT * FROM service_events_waiting() WHERE organization=%s", ORG, role="runtime")
                assert record == [str(event), ORG, "fp.installer", "fp.permissions.replace", "success", PLUGIN], record
                assert happened.endswith("Z") and (consumer, provider, code) == (None, None, None)
                assert carry() and len(entries()) == 1 and revision() == first
                report("released", [USE], [READ, SEND])
                assert held() == expected, held() ^ expected
                print("PASS the same people have the new permissions, each only for the routes they had; one record, also after a repetition")
                report("rolledBack", [READ, SEND], [USE])
                # A rollback makes the refusal of one route one of every route, as after an administrator's answer.
                assert held() == before - {("clara", USE, "mailbox")} and pairs() == [], (held() ^ before, pairs())
                print("PASS a rollback returns the earlier permission and takes the new ones")

                reset()
                assert carry()
                administer("/internal/v1/authorization/application-access", MANAGE,
                           {"kind": "access", "owner": PLUGIN, "groupId": "members", "action": USE, "assigned": False})
                left = {item for item in expected if item[0] == "dora"}
                assert held() == left | {("dora", USE, "lists")}, held()
                report("released", [USE], [READ, SEND])
                assert held() == left
                records = len(entries())
                assert not carry() and held() == left and len(entries()) == records
                print("PASS a withdrawal before the activation stays, and nothing is carried over after it")

                # Somebody whose access an earlier release withdrew, and an uninstallation that waits for an answer.
                reset()
                for reason, name in (("release", "ben"), ("uninstalled", "clara")):
                    for item in ({"kind": "member", "id": people[name]}, {"kind": "entitlement", "rule": rule("actorId", people[name], "mailbox")}):
                        stored("INSERT INTO permission_set_aside(organization_id,plugin_id,action,item,reason) VALUES (%s,%s,%s,%s::jsonb,%s) "
                               "RETURNING 1", ORG, PLUGIN, USE, json.dumps(item), reason)
                assert carry() and held() == before | expected
                assert not any(item.get("actorId") in (people["ben"], people["clara"]) and item["effect"] == "allow"
                               for item in stored("SELECT snapshot FROM organization_policy WHERE organization_id=%s", ORG)[0][0]["entitlements"])
                assert len(stored("SELECT 1 FROM permission_set_aside WHERE organization_id=%s", ORG)) == 4
                print("PASS what was set aside gives nothing and stays")

                closed = lambda scope: {**initial, "organization": {**initial["organization"], **scope}}
                full = {**initial, "application_actions": {PLUGIN: [f"{PLUGIN}.n{number}" for number in range(63)]}}
                for reason, policy, limits in (
                        ("the ceiling refuses a new one", initial, {**ceiling, "deny": [SEND]}),
                        ("the ceiling does not have the earlier one", initial, {**ceiling, "allow": platform}),
                        ("only the operator widens the ceiling", initial, {"allow": ceiling["allow"]}),
                        ("the organization refuses a new one", closed({"deny": [SEND]}), ceiling),
                        ("the organization refuses the earlier one", closed({"deny": [USE]}), ceiling),
                        ("the organization does not allow the earlier one", closed({"allow": platform}), ceiling),
                        ("no room", full, ceiling)):
                    reset(policy, limits)
                    kept = revision()
                    assert not carry(), reason
                    assert (revision(), pairs()) == (kept, []) and len(entries()) == records + 1, reason
                print("PASS where the operator or the organization closed one, and without room, nothing is carried over")

                reset()
                for command in (["fp.installer", ORG, PLUGIN, RELEASE, "[]"], ["fp.installer", "elsewhere", PLUGIN, RELEASE, json.dumps(REPLACED)],
                                ["fp.installer", ORG, PLUGIN, RELEASE, json.dumps([{"from": USE, "action": READ, "routeId": "reading"}])]):
                    assert subprocess.run([executable, "carry-permissions", *command], env=operator, capture_output=True).returncode != 0, command
                assert not carry([{**REPLACED[0], "action": "org.example.other.read"}]) and pairs() == []
                for statement in ("SELECT carry_permissions('o','a','p','[]','r')", "SELECT policy_replace_permissions('o','p','{}','[]',true)"):
                    try:
                        stored(statement, role="runtime")
                        raise AssertionError(statement)
                    except psycopg.errors.InsufficientPrivilege:
                        pass
                print("PASS a malformed command changes nothing, and the running service cannot carry anything over")
            finally:
                process.terminate()
                process.wait(10)


if __name__ == "__main__":
    main()
