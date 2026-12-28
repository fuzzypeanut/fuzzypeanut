"""PRD 0055: the operator inputs of Contacts' direct imports, as configure.py validates and delivers them. Runs as root
in a disposable container with an empty /owner and configure.py at /configure.py."""
import json
import os
from pathlib import Path
import subprocess

root, scope = Path("/owner"), "fp-application-fixture"
target = root / "application-inputs" / scope
profile = root / "controller" / "egress" / "contacts-migration.json"
SITE = dict(FP_ORGANIZATION="household", FP_APP_HOST="fp-app.localhost", FP_APP_PORT="8443")
REDIRECT = "https://fp-app.localhost:8443/apps/household/org.fuzzypeanut.contacts"
PROVIDERS = [{"origin": "https://" + host} for host in (
    "oauth2.googleapis.com", "people.googleapis.com", "login.microsoftonline.com", "graph.microsoft.com")]
SECRET = "fixture-client-secret"
subprocess.run(["openssl", "req", "-x509", "-newkey", "ed25519", "-nodes", "-subj", "/CN=fixture", "-keyout", "/tmp/key",
                "-out", "/tmp/ca"], check=True, capture_output=True)
CA = Path("/tmp/ca").read_text()


def configure(helm, *args, given=None, **site):
    return subprocess.run(["python", "-B", "/configure.py", *args], input=given, text=True, capture_output=True,
                          env={**os.environ, **SITE, **site, "FP_TARGET": "helm" if helm else "compose"})


def approve(given, helm=False, **site):
    return configure(helm, "contacts-migration", scope, "0", given=given if isinstance(given, str) else json.dumps(given), **site)


def delivered():
    return {path.name: path.read_bytes() for path in [*target.iterdir(), profile] if path.exists()}


for name in ("application-inputs", "controller/egress"):
    (root / name).mkdir(parents=True)
for helm in (False, True):
    assert configure(helm, "inputs", "contacts", scope, "0").returncode == 0
    names = {path.name for path in target.iterdir()}
    assert names == {"secret.contacts-migration-oauth"} | ({"egress.contacts-migration.json"} if helm else set()), names
    assert json.loads((target / "secret.contacts-migration-oauth").read_text()) == {}
    if not helm:
        # Contacts was never provisioned with the profile: refuse before anything is written.
        refused = approve({"destinations": []})
        assert refused.returncode and "no approved import inputs yet" in refused.stderr
        assert not (target / "egress.contacts-migration.json").exists()
assert json.loads((target / "egress.contacts-migration.json").read_text()) == {"destinations": []}
profile.write_text('{"destinations": []}')

dav = {"origin": "https://DAV.example.test:8443/", "carddav": True, "address": "192.168.1.20", "ca": CA}
full = {"destinations": [*PROVIDERS, dav, {"origin": "https://dav6.example.test", "carddav": True, "address": "::ffff:10.0.0.9"},
                         {"origin": "https://v6.example.test", "address": "fd12::1"}],
        "redirectUri": REDIRECT, "google": {"clientId": "g", "clientSecret": SECRET},
        "microsoft": {"clientId": "m", "clientSecret": SECRET, "tenant": "contoso.example"}}
for helm in (False, True):
    done = approve(full, helm)
    assert done.returncode == 0, done.stderr
    assert SECRET not in done.stdout + done.stderr
    assert json.loads(done.stdout) == [{"cidr": "192.168.1.20/32", "ports": [8443]}, {"cidr": "10.0.0.9/32", "ports": [443]},
                                       {"cidr": "fd12::1/128", "ports": [443]}]
document = json.loads((target / "egress.contacts-migration.json").read_text())
assert document["destinations"][4] == {**dav, "origin": "https://dav.example.test:8443"}
assert SECRET not in json.dumps(document) and json.loads(profile.read_text()) == document
assert json.loads((target / "secret.contacts-migration-oauth").read_text()) == {key: full[key] for key in ("redirectUri", "google", "microsoft")}
assert all(path.stat().st_mode & 0o777 == 0o440 for path in target.iterdir())
# A rerun of install, update or start keeps what the operator approved.
before = delivered()
assert configure(True, "inputs", "contacts", scope, "0").returncode == 0 and delivered() == before
print("PASS approved import sources and OAuth clients are delivered, apart from each other, and kept by a rerun")


def one(**entry):
    return {"destinations": [{"origin": "https://dav.example.test", **entry}]}


def client(name, **changes):
    value = {**full[name], **changes}
    return {**full, name: {key: item for key, item in value.items() if item is not None}}


origins = ["http://a.test", "https://a.test/dav", "https://a.test?x", "https://a.test#x", "https://u:p@a.test", "https://u@a.test",
           "https://127.0.0.1", "https://[::1]", "https://127.1", "https://2130706433", "https://0x7f.1", "https://a.0x7f",
           "https://a.127", "https://a.test:0", "https://a.test:65536", "https://a_b.test", "https://a..test", "https://a.test.",
           "https://-a.test", "https://xn--\u00e9.test", "https://xn--a.test", "https://", "a.test", "", None, 1, "https://" + "a." * 130 + "test",
           "https://a.test\n", " https://a.test"]
refused = ["", "[]", "{}", "null", '{"destinations": {}}', {"destinations": [], "other": 1}, {"destinations": [1]},
           {"destinations": [{"origin": f"https://a{i}.test"} for i in range(33)]},
           {"destinations": [{"origin": "https://a.test"}, {"origin": "https://A.test:443/"}]},
           *(one(origin=value) for value in origins), one(extra=1), one(carddav="yes"), one(carddav=1), one(carddav=None),
           *(one(address=value) for value in ("0.0.0.0", "127.0.0.1", "127.9.9.9", "169.254.169.254", "224.0.0.1", "255.255.255.255",
             "::", "::1", "fe80::1", "fe80::1%eth0", "ff02::1", "::ffff:127.0.0.1", "10.0.0.0/8", "010.0.0.1", "10.1", "a.test", 1, None, "")),
           one(ca="x"), one(ca="-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----"), one(ca=None),
           *({"destinations": [{**entry, "carddav": True}]} for entry in PROVIDERS),
           *({**full, "destinations": [entry for entry in full["destinations"] if entry != missing]} for missing in PROVIDERS),
           client("google", clientSecret=""), client("google", clientId=" "), client("google", clientSecret=None),
           client("google", tenant="x"), client("google", clientId=7), client("microsoft", tenant=None),
           client("microsoft", tenant=".x"), client("microsoft", tenant="a/b"), client("microsoft", clientSecret=SECRET + "\n"),
           {**full, "google": SECRET}, {**full, "google": None},
           {**full, "redirectUri": REDIRECT + "/"}, {**full, "redirectUri": "http" + REDIRECT[5:]},
           {key: value for key, value in full.items() if key != "redirectUri"}, {"destinations": [], "redirectUri": "https://a.test"},
           {"destinations": [{"origin": f"https://a{i}.test", "ca": CA + "x" * 20_000} for i in range(20)]}]
for helm in (False, True):
    for given in refused:
        result = approve(given, helm)
        assert result.returncode == 1 and result.stderr.strip() and "Traceback" not in result.stderr, (given, result.stderr)
        assert SECRET not in result.stdout + result.stderr and not result.stdout, given
        assert delivered() == before, given
port = {"destinations": [{"origin": "https://a.test:8443"}]}
assert "needs address" in approve(port, helm=True).stderr and delivered() == before
assert approve(port).returncode == 0
default = {**full, "redirectUri": REDIRECT.replace(":8443", "")}
assert approve(default).returncode == 1 and approve(default, FP_APP_PORT="443").returncode == 0
assert "fuzzypeanut" not in approve({"destinations": []}).stdout
assert json.loads(profile.read_text()) == {"destinations": []}
assert json.loads((target / "secret.contacts-migration-oauth").read_text()) == {}
print(f"PASS {len(refused)} invalid import source files were refused on Compose and Helm without a change or a secret in the message")
