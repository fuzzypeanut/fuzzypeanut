"""PRD 0102: permissions of a plugin through uninstall, reinstall, purge, upgrade, split and rollback, and access given to
and withdrawn from groups and members, over private HTTPS with the service's own executable."""
from base64 import urlsafe_b64encode
from concurrent.futures import ThreadPoolExecutor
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

ORG, OTHER_ORG = f"home-{uuid4()}", f"away-{uuid4()}"
# The neighbour's ID continues the plugin's, so its permission also lies below the plugin's namespace.
PLUGIN, NEIGHBOUR = "org.example.notes", "org.example.notes.extra"
USE, SHARE, READ, WRITE = (f"{PLUGIN}.{name}" for name in ("use", "share", "read", "write"))
FOREIGN = f"{NEIGHBOUR}.use"
# As the installer writes it: the ceiling names the permission, and the policy admits none of the plugin.
LISTED = "org.example.listed"
INSTALL, MANAGE, REVIEW = ("platform.plugins.install", "platform.application-access.manage",
                           "platform.groups.permissions.read")
BASE = "https://localhost:8443"
EVENTS = "/internal/v1/authorization/permission-events"
ACTIONS = "/internal/v1/authorization/application-actions"
ACCESS = "/internal/v1/authorization/application-access"
RULES = "/internal/v1/authorization/group-permissions"


def encode(value):
    return urlsafe_b64encode(value).rstrip(b"=")


def route(plugin, identifier, organization=ORG):
    return {"organizationId": organization, "owner": plugin, "type": "platform.route", "id": identifier,
            "capabilityVersion": "1.0.0"}


def organization_resource(organization):
    return {"organizationId": organization, "owner": "fp.authorization", "type": "platform.organization",
            "id": organization, "capabilityVersion": "1.0.0"}


def main():
    executable = "/app/fp-authorization"
    tls = ssl.create_default_context(cafile="/fixture/ca.crt")
    admin, anna, ben, clara = (str(uuid4()) for _ in range(4))
    keys = {name: Ed25519PrivateKey.generate() for name in ("delegate", "registry")}
    platform = [INSTALL, MANAGE, REVIEW]

    def policy(organization):
        return {
            "organization": {"allow": [*platform, USE, SHARE, FOREIGN], "deny": []},
            "groups": {"members": {}, "editors": {"allow": [SHARE]}, "ops": {"allow": ["platform.audit.read"]}},
            "members": {
                admin: {"groupIds": ["members"], "scopes": {"allow": platform}},
                anna: {"groupIds": ["members", "editors"], "scopes": {}},
                ben: {"groupIds": ["members"], "scopes": {"allow": [SHARE], "deny": []}},
                clara: {"groupIds": ["members"], "scopes": {"deny": [USE]}}},
            "application_actions": {PLUGIN: [USE, SHARE], NEIGHBOUR: [FOREIGN]},
            "entitlements": [
                *({"actorId": admin, "action": action, "effect": "allow", "resource": organization_resource(organization)}
                  for action in platform),
                {"groupId": "members", "action": USE, "effect": "allow", "resource": route(PLUGIN, "workspace", organization)},
                {"groupId": "members", "action": FOREIGN, "effect": "allow", "resource": route(NEIGHBOUR, "workspace", organization)},
                {"actorId": anna, "action": SHARE, "effect": "allow", "resource": route(PLUGIN, "share", organization)},
                {"actorId": ben, "action": SHARE, "effect": "allow", "resource": route(PLUGIN, "share", organization)}]}

    with tempfile.TemporaryDirectory() as work:
        folder = Path(work)
        urls = {}
        for role in ("migration", "runtime"):
            password = Path(f"/fixture/first-{role}").read_text().strip()
            urls[role] = (f"postgresql://fp_authorization_{role}:{password}@postgres/fp_authorization"
                          "?sslmode=verify-full&sslrootcert=/fixture/ca.crt")
            (folder / role).write_text(urls[role])
        for name, key in keys.items():
            (folder / f"{name}.pem").write_bytes(key.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo))
        issuers = {"delegate": f"delegate-{uuid4()}", "registry": f"registry-{uuid4()}"}
        scopes = {"delegate": ["authorization:check"], "registry": ["authorization:permission-lifecycle"]}

        def trust(entries):
            path = folder / f"trust-{uuid4()}.json"
            path.write_text(json.dumps({issuer: {"keys": {"default": str(folder / f"{key}.pem")}, "scopes": granted}
                                        for issuer, key, granted in entries}))
            return str(path)

        (folder / "ceiling.json").write_text(json.dumps(
            {"allow": [*platform, "platform.audit.read", f"{LISTED}.use"], "applicationActions": "administrator-approved"}))
        operator = dict(os.environ, FP_DATABASE_URL_FILE=str(folder / "migration"))
        subprocess.run([executable, "migrate"], env=operator, check=True)
        for name in keys:
            subprocess.run([executable, "workload-key", "admit", "fixture", issuers[name], str(folder / f"{name}.pem")],
                           env=operator, check=True)
        for organization in (ORG, OTHER_ORG):
            (folder / "policy.json").write_text(json.dumps(policy(organization)))
            subprocess.run([executable, "install-policy", "fixture", organization, "0", str(folder / "policy.json")],
                           env=operator, check=True, capture_output=True)
        environment = dict(os.environ, FP_DATABASE_URL_FILE=str(folder / "runtime"),
                           FP_INSTALLATION_CEILING_FILE=str(folder / "ceiling.json"))
        for refused in ((issuers["registry"], "registry", ["authorization:permission-lifecycle", "authorization:check"]),
                        ("fp.workload." + "a" * 64, "registry", ["authorization:permission-lifecycle"])):
            result = subprocess.run([executable], env=dict(environment, FP_WORKLOAD_TRUST_FILE=trust([refused])),
                                    capture_output=True, timeout=10)
            assert result.returncode != 0, refused
        print("PASS the lifecycle scope is refused beside another scope and for a workload")

        def call(path, issuer, payload=None, *, method="POST", key=None, raw=None, **claims):
            now = int(time.time())
            data = raw if raw is not None else None if payload is None else json.dumps(payload).encode()
            body = {"iss": issuers[issuer], "aud": "fp.authorization", "sub": issuers[issuer], "iat": now, "nbf": now,
                    "exp": now + 5, "jti": str(uuid4()), "scope": scopes[issuer][0], **claims}
            token = encode(json.dumps({"alg": "EdDSA", "typ": "JWT", "kid": "default"}).encode()) + b"." + encode(json.dumps(body).encode())
            token += b"." + encode(keys[key or issuer].sign(token))
            request = Request(BASE + path, data=data, method=method, headers={
                "Content-Type": "application/json", "Authorization": "Bearer " + token.decode()})
            try:
                with urlopen(request, context=tls, timeout=5) as response:
                    return response.status, json.load(response)
            except HTTPError as response:
                return response.status, json.load(response)

        def report(kind, withdrawn, defined=(), *, event=None, organization=ORG, plugin=PLUGIN, **claims):
            raw = json.dumps({"eventId": event or str(uuid4()), "organizationId": organization, "pluginId": plugin,
                              "kind": kind, "installation": 1, "withdrawn": list(withdrawn), "defined": list(defined)}).encode()
            return call(EVENTS, "registry", raw=raw, **{"organization_id": organization,
                        "command_digest": encode(sha256(raw).digest()).decode(), **claims})

        def allowed(member, action, identifier, *, plugin=PLUGIN, organization=ORG):
            status, answer = call("/api/v1/authorization/check", "delegate", {"organizationId": organization,
                                  "action": action, "resource": route(plugin, identifier, organization)}, sub=member,
                                  organization_id=organization, action=action, resource_owner=plugin,
                                  resource_type="platform.route", resource_id=identifier, capability_version="1.0.0")
            assert status == 200, answer
            return answer["decision"] == "allow"

        def administer(path, action, payload=None, *, method="GET", actor=admin, organization=ORG):
            return call(path, "delegate", payload, method=method, sub=actor, organization_id=organization,
                        action=action, resource_owner="fp.authorization", resource_type="platform.organization",
                        resource_id=organization, capability_version="1.0.0")

        def review(organization=ORG):
            status, answer = administer(ACTIONS, INSTALL, organization=organization)
            assert status == 200, answer
            return answer

        def rules(group):
            status, answer = administer(f"{RULES}?groupId={group}", REVIEW)
            assert status == 200, answer
            return answer

        def change(command, *, path=ACTIONS, action=INSTALL, actor=admin, revision=None, request=None):
            return administer(path, action, {"organizationId": ORG, "requestId": request or str(uuid4()),
                              "revision": revision or review()["revision"], "change": command}, method="PUT", actor=actor)

        def access(command, **options):
            return change({"kind": "access", "owner": PLUGIN, **command}, path=ACCESS, action=MANAGE, **options)

        def decide(actions, restore, **options):
            return change({"kind": "decideSetAside", "plugin": PLUGIN, "actions": actions, "restore": restore}, **options)

        def stored(statement, *values):
            with psycopg.connect(urls["migration"], autocommit=True) as db:
                return db.execute(statement, values).fetchall()

        def snapshot():
            return stored("SELECT snapshot FROM organization_policy WHERE organization_id=%s", ORG)[0][0]

        def held():
            """What each member can do now."""
            return {(name, action) for name, member in (("admin", admin), ("anna", anna), ("ben", ben), ("clara", clara))
                    for action, identifier in ((USE, "workspace"), (SHARE, "share"), (READ, "read"), (WRITE, "write"))
                    if allowed(member, action, identifier)}

        def others_unchanged():
            assert allowed(anna, FOREIGN, "workspace", plugin=NEIGHBOUR), "another plugin's permission"
            assert allowed(anna, USE, "workspace", organization=OTHER_ORG), "another organization"

        before = {("admin", USE), ("anna", USE), ("ben", USE), ("anna", SHARE), ("ben", SHARE)}

        def reset():
            current = stored("SELECT revision FROM organization_policy WHERE organization_id=%s", ORG)[0][0]
            (folder / "policy.json").write_text(json.dumps(policy(ORG)))
            subprocess.run([executable, "install-policy", "fixture", ORG, str(current), str(folder / "policy.json")],
                           env=operator, check=True)
            for table in ("permission_set_aside", "permission_replacement"):
                stored(f"DELETE FROM {table} WHERE organization_id=%s RETURNING 1", ORG)
            assert held() == before

        configuration = dict(environment, FP_WORKLOAD_TRUST_FILE=trust(
            [(issuers[name], name, scopes[name]) for name in keys]))
        with subprocess.Popen([executable], env=configuration) as process:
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
                assert held() == before

                for claims in ({"command_digest": encode(sha256(b"other").digest()).decode()}, {"command_digest": None},
                               {"scope": "authorization:check"}, {"sub": admin}, {"key": "delegate"}):
                    assert report("uninstalled", [USE, SHARE], **claims)[0] == 401, claims
                assert report("uninstalled", [USE], organization_id=OTHER_ORG)[0] == 403
                for kind, withdrawn, defined, plugin in (("uninstalled", ["org.example.other.use"], (), PLUGIN),
                        ("uninstalled", [USE], (USE,), PLUGIN), ("removed", [USE], (), PLUGIN),
                        ("purged", ["platform.audit.read"], (), "platform.audit"),
                        ("uninstalled", [f"{PLUGIN}.n{number}" for number in range(1025)], (), PLUGIN)):
                    assert report(kind, withdrawn, defined, plugin=plugin)[0] == 400, (kind, plugin)
                assert held() == before
                print("PASS a report needs the Registry's own proof of the exact body and names only the plugin's permissions")

                event = str(uuid4())
                with ThreadPoolExecutor(4) as pool:
                    answers = list(pool.map(lambda _: report("uninstalled", [USE, SHARE, FOREIGN], event=event), range(4)))
                assert all(status == 200 for status, _ in answers), answers
                assert held() == set()
                others_unchanged()
                assert report("purged", [USE, SHARE], event=event)[0] == 409
                assert len(stored("SELECT 1 FROM permission_event WHERE event_id=%s", event)) == 1
                assert len(stored("SELECT 1 FROM policy_operator_journal WHERE organization_id=%s AND actor=%s",
                                  ORG, issuers["registry"])) == 1
                assert review()["setAside"] == [
                    {"pluginId": PLUGIN, "action": SHARE, "groupCount": 1, "groups": ["editors"], "memberCount": 2},
                    {"pluginId": PLUGIN, "action": USE, "groupCount": 1, "groups": ["members"], "memberCount": 0}]
                assert review(OTHER_ORG)["setAside"] == []
                assert rules("editors")["allow"] == [] and rules("editors")["access"] == []
                for command in ({"groupId": "members", "action": USE, "routeIds": ["workspace"], "assigned": True},
                                {"memberId": ben, "action": SHARE, "routeIds": ["share"], "assigned": True}):
                    assert access(command)[0] == 403, command
                print("PASS uninstalling sets access aside once, also with repeated reports; no list shows it and nobody can be given it")

                assert decide([USE, SHARE], True, actor=anna)[0] == 403
                assert decide(["org.example.other.use"], True)[0] == 403
                request, revision = str(uuid4()), review()["revision"]
                assert decide([USE, SHARE], False, request=request, revision=revision)[0] == 200
                assert decide([USE, SHARE], False, request=request, revision=revision)[0] == 200
                assert decide([USE, SHARE], True)[0] == 409, "already answered"
                assert held() == set() and review()["setAside"] == []
                others_unchanged()
                print("PASS without a yes nobody has access, and the question is asked once")

                reset()
                assert report("uninstalled", [USE, SHARE])[0] == 200
                assert decide([USE], True)[0] == 200
                # The new release defines `use` only. `share` waits for a rollback.
                assert held() == {("admin", USE), ("anna", USE), ("ben", USE)}
                assert review()["setAside"] == []
                assert report("rolledBack", [], [USE, SHARE])[0] == 200
                assert held() == before
                print("PASS one yes returns exactly the earlier access, and a refusal stays; what the release lacks returns with a rollback")

                # What a release left behind is part of the question after a later uninstallation.
                reset()
                assert report("released", [SHARE])[0] == 200
                assert held() == before - {("anna", SHARE), ("ben", SHARE)}
                assert review()["setAside"] == [], "an upgrade asks nothing about a removed permission"
                assert report("uninstalled", [USE, SHARE])[0] == 200
                assert [item["action"] for item in review()["setAside"]] == [SHARE, USE]
                assert report("rolledBack", [], [USE, SHARE])[0] == 200
                assert held() == set(), "a rollback answers no question"

                reset()
                assert report("released", [SHARE])[0] == 200
                # Leaving and returning under the same ID brings nothing back.
                current = snapshot()
                left = current["members"].pop(ben)
                for members in (current["members"], {**current["members"], ben: {**left, "scopes": {}}}):
                    stored("UPDATE organization_policy SET snapshot=%s::jsonb,revision=revision+1 WHERE organization_id=%s "
                           "RETURNING 1", json.dumps({**current, "members": members}), ORG)
                assert report("rolledBack", [], [USE, SHARE])[0] == 200
                assert held() == before - {("ben", SHARE)}
                others_unchanged()
                print("PASS an upgrade that drops a permission sets it aside, a rollback returns it, but not to a member who had left")

                reset()
                assert report("uninstalled", [USE, SHARE])[0] == 200
                assert report("purged", [USE, SHARE])[0] == 200
                assert held() == set() and review()["setAside"] == []
                assert decide([USE, SHARE], True)[0] == 409
                assert report("rolledBack", [], [USE, SHARE])[0] == 200 and held() == set()
                assert USE not in json.dumps(snapshot())
                assert len(stored("SELECT 1 FROM permission_event WHERE organization_id=%s AND kind='purged'", ORG)) == 1
                others_unchanged()
                print("PASS a purge deletes the access, the refusals and what was set aside; the records stay")

                split = {"kind": "replaceActions", "plugin": PLUGIN, "replacements": [
                    {"from": USE, "action": READ, "routeId": "read"}, {"from": USE, "action": WRITE, "routeId": "write"}]}
                people = {(name, action) for name in ("admin", "anna", "ben") for action in (READ, WRITE)}
                for order in ("before", "after"):
                    reset()
                    if order == "after":
                        assert report("released", [USE])[0] == 200
                    present = held()
                    neighbour = {**split, "replacements": [{"from": FOREIGN, "action": READ, "routeId": "read"}]}
                    assert change(neighbour)[0] == 200 and held() == present, "a neighbour's permission gives nothing"
                    assert change(split, actor=anna)[0] == 403
                    assert change(split)[0] == 200, order
                    if order == "before":
                        assert report("released", [USE])[0] == 200
                    assert held() == people | {("anna", SHARE), ("ben", SHARE)}, (order, held())
                    assert report("rolledBack", [READ, WRITE], [USE, SHARE])[0] == 200
                    assert held() == before, order
                print("PASS a split gives the new permissions to the same people, not to the refused one, and a rollback returns the old one")

                # A split in the release that is installed again gives nothing before the question is answered.
                for answer in (None, True, False):
                    reset()
                    assert report("uninstalled", [USE, SHARE])[0] == 200
                    assert change(split)[0] == 200 and held() == set(), "without a yes nobody has access"
                    if answer is not None:
                        assert decide([READ, WRITE], answer)[0] == 200 and held() == set()
                        assert change(split)[0] == 200
                    assert held() == (people if answer else set()), (answer, held())
                print("PASS after an uninstallation a split gives access only once the administrator said yes")

                # After the last answer (no) nobody has the old permission. Its refusal still becomes one of the new ones.
                assert {READ, WRITE} <= set(snapshot()["members"][clara]["scopes"]["deny"]), snapshot()["members"][clara]
                replaced = "SELECT 1 FROM permission_replacement WHERE organization_id=%s AND from_action=%s"
                assert stored(replaced, ORG, USE)
                assert report("released", [], [READ, WRITE, USE])[0] == 200
                assert not stored(replaced, ORG, USE)
                print("PASS a split copies a refusal although nobody has access, and ends when a release defines the old permission again")

                # A rollback returns only what the upgrade that it undoes set aside.
                shares = {("anna", SHARE), ("ben", SHARE)}
                for withdrawn in (True, False):
                    reset()
                    assert change(split)[0] == 200
                    assert report("released", [USE], [READ, WRITE, SHARE])[0] == 200
                    assert held() == people | shares
                    assert report("rolledBack", [READ, WRITE], [USE, SHARE])[0] == 200 and held() == before
                    if withdrawn:
                        assert access({"groupId": "members", "action": USE, "assigned": False})[0] == 200
                    # Again to the second release, now without giving the new permissions, to a third and back.
                    assert report("released", [USE], [READ, WRITE, SHARE])[0] == 200 and held() == shares
                    assert report("released", [USE, READ, WRITE], [SHARE])[0] == 200
                    assert report("rolledBack", [], [READ, WRITE, SHARE])[0] == 200
                    assert held() == shares, (withdrawn, held())
                reset()
                assert report("released", [SHARE], [USE])[0] == 200
                assert report("released", [], [USE, SHARE])[0] == 200
                assert report("rolledBack", [], [USE, SHARE])[0] == 200
                assert held() == before - shares, "the third release defined it again, and nobody gave it"
                print("PASS a rollback returns nothing from before an earlier rollback or an earlier upgrade")

                # The rules of a role and exact grants know what is set aside and what was replaced, too.
                renamed = {"kind": "replaceActions", "plugin": PLUGIN, "replacements": [
                    {"from": SHARE, "action": READ, "routeId": "read"}]}
                def manage(command):
                    return change(command, path=ACCESS, action=MANAGE)
                for command, lost in (
                        ({"kind": "rule", "groupId": "editors", "action": READ, "effect": "allow", "assigned": False}, "anna"),
                        ({"kind": "grant", "memberId": ben, "action": READ, "resource": route(PLUGIN, "read"), "assigned": False}, "ben"),
                        ({"kind": "rule", "groupId": "editors", "action": READ, "effect": "deny", "assigned": True}, "anna")):
                    for order in ("before", "after"):
                        reset()
                        assert change(renamed)[0] == 200
                        if order == "after":
                            assert report("released", [SHARE], [USE, READ])[0] == 200
                        assert manage(command)[0] == 200, (command, order)
                        if order == "before":
                            assert report("released", [SHARE], [USE, READ])[0] == 200
                        assert report("rolledBack", [READ], [USE, SHARE])[0] == 200
                        assert held() == before - {(lost, SHARE)}, (command, order, held())
                # An administrator takes the earlier permission away while the release that replaces it is not active yet.
                for command, lost in (
                        ({"kind": "rule", "groupId": "editors", "action": SHARE, "effect": "allow", "assigned": False}, "anna"),
                        ({"kind": "grant", "memberId": ben, "action": SHARE, "resource": route(PLUGIN, "share"), "assigned": False}, "ben"),
                        ({"kind": "access", "owner": PLUGIN, "memberId": ben, "action": SHARE, "assigned": False}, "ben"),
                        ({"kind": "access", "owner": PLUGIN, "groupId": "editors", "action": SHARE, "assigned": False}, "anna"),
                        ({"kind": "rule", "groupId": "editors", "action": SHARE, "effect": "deny", "assigned": True}, "anna")):
                    reset()
                    assert change(renamed)[0] == 200 and {("anna", READ), ("ben", READ)} <= held()
                    assert manage(command)[0] == 200, command
                    rest = {("anna", SHARE), ("ben", SHARE)} - {(lost, SHARE)}
                    assert held() == before - shares | rest | {(name, READ) for name, _ in rest}, (command, held())
                    assert report("released", [SHARE], [USE, READ])[0] == 200
                    assert held() == before - shares | {(name, READ) for name, _ in rest}, (command, held())
                    assert report("rolledBack", [READ], [USE, SHARE])[0] == 200
                    assert held() == before - shares | rest, (command, held())
                # Of a split, only what replaces the withdrawn permission goes, and a sibling stays.
                reset()
                assert change(split)[0] == 200
                assert access({"groupId": "members", "action": WRITE, "assigned": False})[0] == 200
                assert {("anna", READ), ("ben", READ)} <= held() and not any(action == WRITE for _, action in held())
                print("PASS what an administrator takes away before a release is active does not come back as its replacement")

                # Whoever lost a permission without getting its replacement is offered it until it is confirmed.
                reset()
                assert review()["replaceable"] == []
                assert report("uninstalled", [USE, SHARE])[0] == 200 and review()["replaceable"] == []
                assert decide([USE, READ], True)[0] == 200 and held() == before - shares
                assert review()["replaceable"] == [{"pluginId": PLUGIN, "action": SHARE, "declined": False}]
                assert review(OTHER_ORG)["replaceable"] == []
                present, policy_ = held(), snapshot()
                assert change({**renamed, "decline": True}, actor=anna)[0] == 403
                assert change({**renamed, "decline": True})[0] == 200
                assert change({**renamed, "decline": True})[0] == 409, "already declined"
                assert held() == present and snapshot() == policy_, "declining changes no access"
                assert review()["replaceable"] == [{"pluginId": PLUGIN, "action": SHARE, "declined": True}]
                assert change(renamed)[0] == 200 and review()["replaceable"] == []
                assert held() == before - shares | {("anna", READ), ("ben", READ)}
                print("PASS a replacement that was not given after a yes is offered again until it is given, and can be declined and still given later")

                def store(policy_):
                    stored("UPDATE organization_policy SET snapshot=%s::jsonb,revision=revision+1 WHERE organization_id=%s RETURNING 1",
                           json.dumps(policy_), ORG)
                # A permission that was admitted, but that nobody had, was taken from nobody.
                reset()
                assert manage({"kind": "rule", "groupId": "editors", "action": SHARE, "effect": "allow", "assigned": False})[0] == 200
                assert access({"memberId": ben, "action": SHARE, "assigned": False})[0] == 200
                current = snapshot()
                current["entitlements"] = [rule for rule in current["entitlements"] if rule["action"] != SHARE]
                for holder in current["members"].values():
                    if SHARE in holder["scopes"].get("allow", []):
                        holder["scopes"]["allow"].remove(SHARE)
                store(current)
                assert SHARE in current["organization"]["allow"]
                assert report("released", [SHARE], [USE, READ])[0] == 200 and review()["replaceable"] == []
                # The ceiling names the earlier permission only, as after an installation by the installer.
                reset()
                old, new = f"{LISTED}.use", f"{LISTED}.read"
                current = snapshot()
                current["organization"]["allow"].append(old)
                current["entitlements"].append({"groupId": "members", "action": old, "effect": "allow",
                                                "resource": route(LISTED, "workspace")})
                store(current)
                def listed_access():
                    return [allowed(anna, old, "workspace", plugin=LISTED), allowed(anna, new, "read", plugin=LISTED)]
                assert LISTED not in current["application_actions"] and listed_access() == [True, False]
                assert change({"kind": "replaceActions", "plugin": LISTED, "replacements": [
                    {"from": old, "action": new, "routeId": "read"}]})[0] == 200
                assert listed_access() == [True, True]
                assert report("released", [old], [new], plugin=LISTED)[0] == 200 and listed_access() == [False, True]
                assert report("rolledBack", [new], [old], plugin=LISTED)[0] == 200 and listed_access() == [True, False]
                assert LISTED not in snapshot()["application_actions"] and held() == before
                print("PASS a replacement works for a permission that only the ceiling names, as the installer writes it")
                # The operator refuses one member the new route.
                reset()
                assert change(renamed)[0] == 200 and report("released", [SHARE], [USE, READ])[0] == 200
                current = snapshot()
                current["entitlements"].append({"actorId": ben, "action": READ, "effect": "deny", "resource": route(PLUGIN, "read")})
                store(current)
                assert report("rolledBack", [READ], [USE, SHARE])[0] == 200
                assert held() == before - {("ben", SHARE)}, held()
                print("PASS an allow rule or grant that was removed, and a refusal that was added, also hold after a rollback")

                # Without room for one more refusal nothing changes, and the service still accepts the policy.
                reset()
                current = snapshot()
                current["organization"]["deny"] = [SHARE, *(f"{PLUGIN}.n{number}" for number in range(1023))]
                store(current)
                present = held()
                assert present == before - shares
                assert change(renamed)[0] == 409 and snapshot() == current and held() == present
                current["organization"]["deny"][0] = READ
                store(current)
                stored("INSERT INTO permission_replacement VALUES(%s,%s,%s,%s) RETURNING 1", ORG, PLUGIN, SHARE, READ)
                assert report("rolledBack", [READ], [USE, SHARE])[0] == 200
                assert snapshot()["organization"]["deny"] == current["organization"]["deny"] and held() == before
                print("PASS a refusal beyond the limit of the organization never makes its policy invalid")

                # A withdrawal holds against a rollback, also one of a permission that replaced another.
                reset()
                assert report("released", [SHARE])[0] == 200
                assert access({"memberId": ben, "action": SHARE, "assigned": False})[0] == 200
                assert access({"memberId": ben, "action": SHARE, "assigned": False})[0] == 409, "nothing left to withdraw"
                assert report("rolledBack", [], [USE, SHARE])[0] == 200
                assert held() == before - {("ben", SHARE)}
                for order in ("before", "after"):
                    reset()
                    if order == "after":
                        assert report("released", [USE])[0] == 200
                    assert change(split)[0] == 200
                    assert access({"groupId": "members", "action": WRITE, "assigned": False})[0] == 200
                    if order == "before":
                        assert report("released", [USE])[0] == 200
                    assert held() == {(name, READ) for name in ("admin", "anna", "ben")} | {("anna", SHARE), ("ben", SHARE)}, order
                    assert report("rolledBack", [READ, WRITE], [USE, SHARE])[0] == 200
                    assert held() == {("anna", SHARE), ("ben", SHARE)}, order
                print("PASS a withdrawal also holds after a rollback, and one of a new permission covers the one that it replaced")

                # Access to one record does not become access to a route.
                reset()
                book = {**route(PLUGIN, "7"), "type": f"{PLUGIN}.book"}
                current = snapshot()
                current["entitlements"] = [rule for rule in current["entitlements"] if rule.get("actorId") != ben]
                current["entitlements"] += [{"actorId": ben, "action": SHARE, "effect": effect, "resource": {**book, "id": number}}
                                            for effect, number in (("allow", "7"), ("deny", "8"))]
                stored("UPDATE organization_policy SET snapshot=%s::jsonb,revision=revision+1 WHERE organization_id=%s RETURNING 1",
                       json.dumps(current), ORG)
                assert change({"kind": "replaceActions", "plugin": PLUGIN, "replacements": [
                    {"from": SHARE, "action": READ, "routeId": "read"}]})[0] == 200
                assert not allowed(ben, READ, "read") and allowed(anna, READ, "read")
                assert sorted((rule["effect"], rule["resource"]["type"], rule["resource"]["id"]) for rule in snapshot()["entitlements"]
                              if rule.get("actorId") == ben and rule["action"] == READ) == [
                    ("allow", f"{PLUGIN}.book", "7"), ("deny", f"{PLUGIN}.book", "8")]
                print("PASS a replaced permission for one record stays limited to that record")

                # PP-02, while a member works.
                reset()
                status, listed = administer(ACCESS, MANAGE)
                assert status == 200 and listed["memberCount"] == 4, listed
                assert {item["memberId"]: item["access"] for item in listed["members"]}[ben] == [
                    {"action": SHARE, "owner": PLUGIN, "resourceId": "share"}], listed["members"]
                assert next(item for item in listed["groups"] if item["groupId"] == "members") == {
                    "groupId": "members", "own": True, "access": rules("members")["access"]}, listed["groups"]
                assert not next(item for item in listed["groups"] if item["groupId"] == "editors")["own"]
                assert administer(ACCESS, MANAGE, actor=anna)[0] == 403
                assert rules("members")["access"] == [
                    {"action": FOREIGN, "owner": NEIGHBOUR, "resourceId": "workspace"},
                    {"action": USE, "owner": PLUGIN, "resourceId": "workspace"}]
                withdraw = {"groupId": "members", "action": USE, "assigned": False}
                assert access(withdraw, actor=anna)[0] == 403
                assert allowed(anna, USE, "workspace")
                started = time.monotonic()
                assert access(withdraw)[0] == 200
                while allowed(anna, USE, "workspace"):
                    assert time.monotonic() - started < 5
                elapsed = time.monotonic() - started
                assert held() == {("anna", SHARE), ("ben", SHARE)}
                assert access(withdraw)[0] == 409, "nothing left to withdraw"
                others_unchanged()
                print(f"PASS a group lost its access to one permission {elapsed:.2f} s after the request, and nothing else")
                assert access({**withdraw, "routeIds": ["workspace"], "assigned": True})[0] == 200 and held() == before
                assert access({"groupId": "editors", "action": SHARE, "assigned": False})[0] == 200
                assert held() == before - {("anna", SHARE)}, ("the group's allow rule", held() ^ before, rules("editors"))
                assert access({"memberId": ben, "action": SHARE, "assigned": False})[0] == 200
                assert held() == before - {("anna", SHARE), ("ben", SHARE)}
                given = {"action": SHARE, "routeIds": ["share"], "assigned": True}
                assert access({"memberId": ben, **given})[0] == 403, "the administrator does not hold it"
                assert access({"groupId": "members", **given})[0] == 200
                assert held() == before | {("admin", SHARE), ("clara", SHARE)}
                assert access({"memberId": anna, **given})[0] == 200
                assert access({"memberId": anna, **given})[0] == 409, "nothing left to give"
                assert access({"memberId": admin, **given})[0] == 403, "the own access"
                assert access({"groupId": "members", "action": SHARE, "assigned": False})[0] == 200
                assert held() == before - {("ben", SHARE)}, "anna keeps the own access"
                print("PASS access is given to and taken from a group and a member; nobody gives a member what they lack")
            finally:
                process.terminate()
                process.wait(10)


if __name__ == "__main__":
    main()
