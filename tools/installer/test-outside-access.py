"""suite.sh outside-access: the approvals of Mail's public hosts, Calendar's servers and the AI plugin's, as configure.py validates and
delivers them. Runs as root in a disposable container with an empty /owner and configure.py at /configure.py."""
import hashlib
import json
import os
from pathlib import Path
import subprocess

root, scope = Path("/owner"), "fp-application-fixture"
target, profiles = root / "application-inputs" / scope, root / "controller" / "egress"
delivered = target / "egress.calendar-subscriptions.json"
NONE = {"destinations": []}
subprocess.run(["openssl", "req", "-x509", "-newkey", "ed25519", "-nodes", "-subj", "/CN=fixture", "-keyout", "/tmp/key",
                "-out", "/tmp/ca"], check=True, capture_output=True)
CA = Path("/tmp/ca").read_text()


def configure(*args, given=None, helm=True, **settings):
    return subprocess.run(["python", "-B", "/configure.py", *args], input=given, text=True, capture_output=True,
                          env={**os.environ, "FP_TARGET": "helm" if helm else "compose", **settings})


def calendar(given, **settings):
    return configure("calendar-subscriptions", scope, "0", given=given if isinstance(given, str) else json.dumps(given), **settings)


def read(path):
    return json.loads(path.read_text())


for name in ("application-inputs", "controller"):
    (root / name).mkdir(parents=True)
(root / "development-ca.crt").write_text(CA)
refused = calendar(NONE)
assert refused.returncode and "no approved inputs yet" in refused.stderr
for app in ("mail", "calendar"):
    assert configure("inputs", app, scope, "0").returncode == 0
assert configure("approvals", "household", *"abcdef", helm=False).returncode == 0
assert read(delivered) == read(profiles / "calendar-subscriptions.json") == NONE
assert read(profiles / "mail-destinations.json")["allowPublicHosts"] is False

server = {"origin": "https://Calendar.example.test:8443/", "address": "192.88.99.10", "ca": CA}
second = {"origin": "https://six.example.test", "address": "2606:4700::1111"}
done = calendar({"destinations": [server, second]})
assert done.returncode == 0, done.stderr
assert json.loads(done.stdout) == [{"origin": "https://calendar.example.test:8443", "cidr": "192.88.99.10/32", "ports": [8443]},
                                   {"origin": "https://six.example.test", "cidr": "2606:4700::1111/128", "ports": [443]}]
approved = {"destinations": [{**server, "origin": "https://calendar.example.test:8443"}, second]}
assert read(delivered) == read(profiles / "calendar-subscriptions.json") == approved
assert delivered.stat().st_mode & 0o777 == 0o440
# A rerun of install, update or start keeps them.
for helm in (False, True):
    assert configure("inputs", "calendar", scope, "0", helm=helm).returncode == 0
    assert configure("approvals", "household", *"abcdef", helm=helm).returncode == 0
assert read(delivered) == read(profiles / "calendar-subscriptions.json") == approved
print("PASS approved calendar servers are delivered and kept by a rerun")

base = {"origin": "https://calendar.example.test", "address": "192.88.99.10"}
internal = ["127.0.0.1", "10.0.0.5", "172.17.0.1", "192.168.1.20", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1",
            "255.255.255.255", "::1", "::", "fd12::1", "fe80::1", "fe80::1%eth0", "ff02::1", "::ffff:10.0.0.9", "64:ff9b::a00:5",
            "2002:a00:5::1", "calendar.example.test", "192.88.99.0/24", "", None, 5]
for address in internal:
    answer = calendar({"destinations": [{**base, "address": address}]})
    assert answer.returncode and "must be one public" in answer.stderr, (address, answer)
assert calendar({"destinations": [{**base, "address": "192.88.99.10"}]}, FP_POD_CIDR="192.88.99.0/24").returncode
for given in ("", "[]", "{}", "null", {"destinations": {}}, {**NONE, "other": 1}, {"destinations": [1]}, {"destinations": [{"origin": base["origin"]}]},
              {"destinations": [{**base, "name": "x"}]}, {"destinations": [base, {**base, "origin": "https://CALENDAR.example.test:443/"}]},
              {"destinations": [{**base, "origin": f"https://a{i}.test"} for i in range(33)]}, {"destinations": [{**base, "ca": "x"}]},
              *({"destinations": [{**base, "origin": origin}]} for origin in (
                  "http://calendar.example.test", "https://10.0.0.5", "https://calendar.example.test/path", "https://u:p@calendar.example.test",
                  "https://calendar.example.test?q", "https://[::1]", "https://calendar.example.test:0", 5))):
    answer = calendar(given)
    assert answer.returncode and not answer.stdout and "Traceback" not in answer.stderr, (given, answer)
assert read(delivered) == read(profiles / "calendar-subscriptions.json") == approved
print("PASS internal addresses and malformed lists are refused and change nothing")


def change(*args, **settings):
    return configure("calendar-subscriptions", scope, "0", *args, given="", **settings)


moved = change("add", "https://calendar.example.test:8443", "192.88.99.11")
assert moved.returncode == 0 and "192.88.99.11/32" in moved.stdout, moved
assert read(delivered) == {"destinations": [second, {**approved["destinations"][0], "address": "192.88.99.11"}]}
before = read(delivered)
for args in (("add", "https://home.example.test", "192.168.1.20"), ("remove", "https://other.example.test"), ("remove", "https://calendar.example.test")):
    answer = change(*args)
    assert answer.returncode and not answer.stdout and "Traceback" not in answer.stderr and read(delivered) == before, (args, answer)
assert change("remove", "https://Calendar.example.test:8443").returncode == 0
assert change("add", "https://plain.example.test", "192.88.99.12").returncode == 0
assert read(delivered) == read(profiles / "calendar-subscriptions.json") == \
    {"destinations": [second, {"origin": "https://plain.example.test", "address": "192.88.99.12"}]}
print("PASS one server is added, renewed with its certificate authority and removed; a private address changes nothing")
assert calendar(NONE).stdout == "[]\n" and read(delivered) == read(profiles / "calendar-subscriptions.json") == NONE
print("PASS off leaves Calendar no server")

mail = target / "egress.mail-destinations.json"
household = {"id": "household"}
for path in (mail, profiles / "mail-destinations.json"):
    path.write_text(json.dumps({"allowPublicHosts": False, "providers": [household]}))
for value in ("1", "0"):
    assert configure("mail-public-hosts", scope, "0", FP_MAIL_PUBLIC_HOSTS=value).returncode == 0
    assert read(mail) == read(profiles / "mail-destinations.json") == {"allowPublicHosts": value == "1", "providers": [household]}
print("PASS Mail's public hosts are switched, and its private servers stay")

assert configure("approvals", "household", helm=True).returncode == 0
ai = root / "application-inputs" / \
    ("fp-application-" + hashlib.sha256(b"fp.application.v1\0household\0org.fuzzypeanut.ai").hexdigest()[:48])
copy, profile = ai / "egress.model-servers.json", profiles / "model-servers.json"
other = root / "application-inputs" / "fp-application-other" / "egress.model-servers.json"
assert read(copy) == read(profile) == {} and copy.stat().st_mode & 0o777 == 0o440
print("PASS the AI plugin finds a list without a server before the operator writes one")


def models(given, **settings):
    return configure("model-servers", ai.name, "0", given=given if isinstance(given, str) else json.dumps(given), **settings)


inside = {"name": "Our model", "host": "ollama", "port": 11434, "addresses": ["10.1.2.3"], "inside": True, "tls": False}
outside = {"name": "Proxy", "host": "Proxy.example.test", "port": 443, "addresses": ["10.1.3.0/24", "fd12::5"], "inside": False, "ca": CA}
own = {"hosts": ["office.example.test"], "addresses": ["203.0.113.7"]}
other.parent.mkdir()
other.write_text("{}")
done = models({"allowPublicHosts": True, "installation": own, "servers": [inside, outside]})
assert done.returncode == 0, done.stderr
assert json.loads(done.stdout) == {"public": True, "servers": [
    {"host": "ollama", "port": 11434, "cidrs": ["10.1.2.3/32"]},
    {"host": "proxy.example.test", "port": 443, "cidrs": ["10.1.3.0/24", "fd12::5/128"]}]}
written = read(copy)
assert written == read(profile) == read(other)
assert written["installation"] == {"hosts": own["hosts"], "addresses": ["203.0.113.7/32"]} and written["allowPublicHosts"] is True
assert written["servers"][1] == {**outside, "host": "proxy.example.test", "addresses": ["10.1.3.0/24", "fd12::5/128"], "tls": True}
for networks, offered in (("abcde", False), ("abcdef", True)):
    assert configure("approvals", "household", *networks, helm=False).returncode == 0
    assert ("model-servers" in read(root / "controller" / "application-inputs.json")["egressProfiles"]) is offered
assert configure("approvals", "household", helm=True).returncode == 0
assert read(copy) == read(profile) == written
print("PASS the list reaches every plugin that has the profile, and a rerun keeps it; without its network the profile is missing")
KEY = Path("/tmp/key").read_text()
both = models({"servers": [{**outside, "ca": "A comment\n" + CA.replace("\n", "\r\n") + CA}]})
assert both.returncode == 0 and read(copy)["servers"][0]["ca"] == CA + CA, both
broken = CA.replace("MII", "MIJ", 1)
for ca in (CA + broken, broken, CA + CA[:200], CA + "-----BEGIN CERTIFICATE-----\n", CA + KEY, KEY + CA, KEY, "", None, [CA],
           CA.replace("-----END CERTIFICATE-----", "")):
    answer = models({"servers": [{**outside, "ca": ca}]})
    assert answer.returncode and not answer.stdout and "Traceback" not in answer.stderr and "PRIVATE" not in answer.stderr, (ca, answer)
assert read(copy)["servers"][0]["ca"] == CA + CA
print("PASS each certificate is read, and a damaged one or a private key is refused")
wide = models({"servers": [{**inside, "addresses": ["10.0.0.0/8"]}]})
assert wide.returncode == 0 and "own Pods" in wide.stderr and "own Pods" not in models({"servers": [inside]}).stderr
assert models({"allowPublicHosts": True, "installation": own, "servers": [inside, outside]}).returncode == 0
for given in ("", "[]", "null", {"other": 1}, {"allowPublicHosts": True}, {"allowPublicHosts": 1}, {"servers": {}}, {"servers": [1]},
              {"allowPublicHosts": True, "installation": {"hosts": [], "addresses": ["203.0.113.7"]}}, {"installation": {"hosts": []}},
              {"servers": [inside, inside]}, {"servers": [{**inside, "port": n} for n in range(1, 34)]},
              *({"servers": [{**inside, **change}]} for change in (
                  {"inside": False}, {"inside": "yes"}, {"ca": CA}, {"tls": True, "ca": "x"}, {"port": 0}, {"port": "1"}, {"port": True}, {"name": ""},
                  {"name": "a\nb"}, {"key": "x"}, {"host": "10.1.2.3"}, {"host": "https://ollama"}, {"host": "a..b"}, {"host": "ollama\n"}, {"host": 5},
                  {"addresses": []}, {"addresses": "10.1.2.3"}, {"addresses": ["ollama"]}, {"addresses": [5]}, {"addresses": ["10.1.2.3/24"]},
                  {"addresses": ["10.1.2.0/255.255.255.0"]}, {"addresses": ["127.0.0.1"]}, {"addresses": ["0.0.0.0/0"]}, {"addresses": ["169.254.169.254"]},
                  {"addresses": ["::1"]}, {"addresses": ["::/0"]}, {"addresses": ["::ffff:10.1.2.3"]}, {"addresses": ["fe80::1%eth0"]}))):
    answer = models(given)
    assert answer.returncode and not answer.stdout and "Traceback" not in answer.stderr, (given, answer)
assert read(copy) == read(profile) == read(other) == written
print("PASS a list that the plugin could not read is refused and changes nothing")
assert json.loads(models({}).stdout) == {"public": False, "servers": []} and read(copy)["servers"] == read(profile)["servers"] == []
print("PASS off leaves the AI plugin no server")
