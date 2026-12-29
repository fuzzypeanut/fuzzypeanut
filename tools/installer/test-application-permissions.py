"""Who may open which application route, as configure.py reads it from the signed packages (PRD 0102, before 1.0.0). Runs as
root in a disposable container with an empty /owner and configure.py at /configure.py."""
import copy
from hashlib import sha256
import json
from pathlib import Path
import subprocess

owner = Path("/owner")
ORG = "household"
ADMIN, MEMBER = "8f9e3c0c-8a29-4d39-9a8e-111111111111", "8f9e3c0c-8a29-4d39-9a8e-222222222222"
INSTALL, NEW = "platform.plugins.install", "org.fuzzypeanut.notes.administer"


def run(*args, given=None, refused=None, lines=False):
    done = subprocess.run(["python", "-B", "/configure.py", *args], input=given and json.dumps(given), text=True, capture_output=True)
    assert (done.returncode == 0) == (refused is None), done.stderr
    assert refused is None or refused in done.stderr, done.stderr
    assert refused is None or "Traceback" not in done.stderr, done.stderr
    return done.stdout.splitlines() if lines else done.stdout.split()


def package(name, *routes):
    plugin = f"org.fuzzypeanut.{name}"
    return dict(id=plugin, permissions=dict(requests=[dict(id=f"{plugin}.{p}", optional=o) for _, _, p, o in routes]),
                registrations=dict(routes=[dict(id=i, prefix=f"/api/v1/plugins/{plugin}{path}", permission=f"{plugin}.{p}")
                                           for i, path, p, _ in routes]))


def publish(*manifests):
    store = owner / "sources" / "local" / "blobs" / "sha256"
    store.mkdir(parents=True, exist_ok=True)
    plugins = []
    for manifest in manifests:
        data = json.dumps(manifest).encode()
        (store / sha256(data).hexdigest()).write_bytes(data)
        revoked = dict(revoked=True, manifest=dict(digest="sha256:" + "0" * 64))
        plugins.append(dict(id=manifest["id"], versions=[revoked, dict(
            revoked=False, manifest=dict(digest="sha256:" + sha256(data).hexdigest()))]))
    (owner / "sources" / "local" / "index.json").write_text(json.dumps(dict(plugins=plugins)))


def rule(who, app, name, route):
    return dict(who, action=f"org.fuzzypeanut.{app}.{name}", effect="allow", resource=dict(
        organizationId=ORG, owner=f"org.fuzzypeanut.{app}", type="platform.route", id=route, capabilityVersion="1.0.0"))


for name in ("operator", "authorization"):
    (owner / name).mkdir()
(owner / "operator" / "actions.json").write_text(json.dumps([INSTALL, "platform.audit.read", "org.fuzzypeanut.calendar.read"]))
(owner / "authorization" / "ceiling.json").write_text(json.dumps(dict(allow=[INSTALL])))
for name in ("sharing-admission.json", "group-admission.json"):
    (owner / "authorization" / name).write_text("[]")
# The administrative route comes first, as nothing in a manifest forbids. An unknown application needs no installer change.
calendar = package("calendar", ("administration", "/admin", "administer", True), ("personal", "", "personal", False))
notes = package("notes", ("pages", "", "use", False), ("control", "/control", "administer", True))
publish(calendar, notes, package("contacts", ("personal", "", "personal", False)))

run("policy", ORG, ADMIN, "members", "local")
policy = json.loads((owner / "operator" / "policy.json").read_text())
everyone, administrator = dict(groupId="members"), dict(actorId=ADMIN)
rules = [r for r in policy["entitlements"] if not r["action"].startswith("platform.")]
expected = [rule(everyone, "calendar", "personal", "personal"), rule(everyone, "notes", "use", "pages"),
            rule(everyone, "contacts", "personal", "personal"), rule(administrator, "calendar", "administer", "administration"),
            rule(administrator, "notes", "administer", "control")]
key = lambda value: json.dumps(value, sort_keys=True)
assert sorted(rules, key=key) == sorted(expected, key=key), rules
actions = {r["action"] for r in expected}
ceiling = json.loads((owner / "authorization" / "ceiling.json").read_text())
for allow in (policy["organization"]["allow"], policy["members"][ADMIN]["scopes"]["allow"], ceiling["allow"]):
    assert {a for a in allow if not a.startswith("platform.")} == actions, allow
assert policy["groups"] == {"members": {}} and list(policy["members"]) == [ADMIN]
print("PASS a new organization: members get the required permissions, only the administrator the optional ones")

run("directory", ORG, "members", "local", "calendar", "contacts")
for name in ("sharing-admission.json", "group-admission.json"):
    entries = json.loads((owner / "authorization" / name).read_text())
    assert [e["action"] for e in entries] == ["org.fuzzypeanut.calendar.personal", "org.fuzzypeanut.contacts.personal"], entries
print("PASS the sharing directory admits the members' route, never the administrative one")

# An organization from before the installer knew the permission of Notes, with a second member and a second administrator.
old = copy.deepcopy(policy)
for allow in (old["organization"]["allow"], old["members"][ADMIN]["scopes"]["allow"]):
    allow.remove(NEW)
old["entitlements"] = [r for r in old["entitlements"] if r["action"] != NEW]
old["members"][MEMBER] = {"scopes": {"allow": [], "deny": []}, "groupIds": ["members"]}
saved = (owner / "operator" / "policy.json").read_bytes()
assert run("administration", ORG, ADMIN, "local", given=dict(revision=7, policy=old)) == ["optional", "notes"]
assert run("administration", ORG, ADMIN, "local", given=dict(revision=7, policy=policy)) == []
# The update also brought Notes a route with a new permission that every member needs.
publish(calendar, package("notes", ("pages", "", "use", False), ("control", "/control", "administer", True),
                          ("tags", "/tags", "tag", False)), package("contacts", ("personal", "", "personal", False)))
assert run("administration", ORG, ADMIN, "local", given=dict(revision=7, policy=old), lines=True) == [
    "optional notes", "required notes org.fuzzypeanut.notes.tag tags"]
publish(calendar, notes, package("contacts", ("personal", "", "personal", False)))
assert (owner / "operator" / "policy.json").read_bytes() == saved
print("PASS an update only names what nobody was given: administrative permissions and new ones that members need")

# As Authorization stores the first policy: sets in any order, with the defaults written out.
stored = copy.deepcopy(policy)
stored["organization"] = dict(allow=stored["organization"]["allow"][::-1], deny=[])
stored["groups"]["members"] = dict(allow=[], deny=[])
stored["sharing_directory"].update(showEmail=False, visibleAccounts=[])
run("installed", given=dict(revision=1, policy=stored))
run("installed", given=dict(revision=2, policy=stored), refused="")
run("installed", given=dict(revision=1, policy=old), refused="")
run("installed", refused="")
print("PASS an interrupted installation recognizes the policy that it already saved, and no other")

assert run("administration", ORG, ADMIN, "local", "notes", given=dict(revision=7, policy=old)) == ["7"]
new = json.loads((owner / "operator" / "policy.json").read_text())
wanted = copy.deepcopy(old)
wanted["organization"]["allow"].append(NEW)
wanted["members"][ADMIN]["scopes"]["allow"].append(NEW)
wanted["entitlements"].append(rule(administrator, "notes", "administer", "control"))
wanted["application_actions"] = {"org.fuzzypeanut.notes": [NEW]}
assert new == wanted
run("administration", ORG, ADMIN, "local", "notes", given=dict(revision=8, policy=new))
assert json.loads((owner / "operator" / "policy.json").read_text()) == new
print("PASS grant-administration adds one permission for one account, once")

saved = (owner / "operator" / "policy.json").read_bytes()


def refuse(change, reason, app="notes"):
    changed = copy.deepcopy(old)
    change(changed)
    run("administration", ORG, ADMIN, "local", app, given=dict(revision=7, policy=changed), refused=reason)
    assert (owner / "operator" / "policy.json").read_bytes() == saved


refuse(lambda p: p["organization"].update(deny=[NEW]), "denies " + NEW)
refuse(lambda p: p["members"][ADMIN]["scopes"].update(deny=[NEW]), "denies " + NEW)
refuse(lambda p: p["groups"]["members"].update(deny=[NEW]), "denies " + NEW)
refuse(lambda p: p["entitlements"].append(dict(rule(administrator, "notes", "administer", "control"), effect="deny")), "denies " + NEW)
refuse(lambda p: p["members"].pop(ADMIN), "may no longer install")
refuse(lambda p: p["members"][ADMIN]["scopes"]["allow"].remove(INSTALL), "may no longer install")
refuse(lambda p: None, "no separate administrative permission", "contacts")
run("administration", ORG, ADMIN, "local", "notes", refused="no policy that could be read")
print("PASS grant-administration refuses a denied permission and an account that no longer administers")

# Authorization accepts what the ceiling lists, or anything admitted if the ceiling says so. Old installations have neither.
ceiling_file = owner / "authorization" / "ceiling.json"
ceiling = json.loads(ceiling_file.read_text())
listed = {name: value for name, value in ceiling.items() if name != "applicationActions"}
unlisted = dict(listed, allow=[action for action in ceiling["allow"] if action != NEW])
for scope in (unlisted, dict(ceiling, deny=[NEW])):
    ceiling_file.write_text(json.dumps(scope))
    refuse(lambda p: None, "does not allow " + NEW)
for scope in (listed, dict(unlisted, applicationActions="administrator-approved")):
    ceiling_file.write_text(json.dumps(scope))
    run("administration", ORG, ADMIN, "local", "notes", given=dict(revision=7, policy=old))
    (owner / "operator" / "policy.json").write_bytes(saved)
ceiling_file.write_text(json.dumps(ceiling))
print("PASS grant-administration refuses what the installation's ceiling does not cover")

foreign = copy.deepcopy(notes)
foreign["permissions"]["requests"][0]["id"] = foreign["registrations"]["routes"][0]["permission"] = INSTALL
publish(foreign)
run("policy", ORG, ADMIN, "members", "local", refused="outside its own namespace")
misspelled = copy.deepcopy(notes)
misspelled["registrations"]["routes"][1]["permission"] += "s"
publish(misspelled)
run("policy", ORG, ADMIN, "members", "local", refused=f"the permission {NEW}s, which it does not request")
publish(notes)
blob = owner / "sources" / "local" / "blobs" / "sha256" / sha256(json.dumps(notes).encode()).hexdigest()
blob.write_bytes(blob.read_bytes() + b" ")
run("policy", ORG, ADMIN, "members", "local", refused="does not match")
assert (owner / "operator" / "policy.json").read_bytes() == saved
print("PASS a permission of another namespace, one that is not requested and a changed package are refused")
