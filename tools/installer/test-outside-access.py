"""suite.sh outside-access: the approvals of Mail's public hosts and Calendar's servers, as configure.py validates and
delivers them. Runs as root in a disposable container with an empty /owner and configure.py at /configure.py."""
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
assert configure("approvals", "household", *"abcde", helm=False).returncode == 0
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
    assert configure("approvals", "household", *"abcde", helm=helm).returncode == 0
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
