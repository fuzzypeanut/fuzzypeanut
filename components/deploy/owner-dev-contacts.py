"""Prepare private owner-dev Contacts inputs without accessing contact contents."""
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys

root = Path("/owner")
operator = root / "operator"
action = "org.fuzzypeanut.contacts.personal"
organization = "owner-contacts"
os.umask(0o077)


def secure(path, value):
    path.write_text(value if isinstance(value, str) else json.dumps(value))
    os.chown(path, -1, 999)
    path.chmod(0o640)


def openssl(*args):
    return subprocess.run(["openssl", *map(str, args)], cwd=root, check=True, capture_output=True).stdout


if sys.argv[1] == "database":
    for role in ("migration", "runtime"):
        password_path = operator / f"contacts-{role}-password"
        if not password_path.exists():
            secure(password_path, secrets.token_urlsafe(32))
        if role == "migration":
            secure(operator / "contacts-url", f"postgresql://fp_contacts_migration:{password_path.read_text()}@postgres/fp_contacts?sslrootcert=/bootstrap/ca.crt")
elif sys.argv[1] == "policy":
    actor = sys.argv[2]
    ceiling_path = root / "authorization" / "ceiling.json"
    ceiling = json.loads(ceiling_path.read_text())
    if action not in ceiling["allow"]:
        ceiling["allow"].append(action)
        secure(ceiling_path, ceiling)
    resource = dict(organizationId=organization, owner="org.fuzzypeanut.contacts", type="platform.route",
                    id="personal", capabilityVersion="1.0.0")
    secure(operator / "contacts-policy.json", dict(
        organization={"allow":[action]}, members={actor:{"scopes":{"allow":[action]}}}, groups={},
        entitlements=[dict(actorId=actor, action=action, effect="allow", resource=resource)]))
else:
    principal, host, candidate, image = sys.argv[2:]
    location = root / "workload-credentials" / principal
    location.mkdir(exist_ok=True)
    os.chown(location, -1, 999)
    location.chmod(0o750)
    if not (location / "readiness.pk8").exists():
        csr = root / "ca" / "contacts-workload.csr"
        extensions = root / "ca" / "contacts-workload.ext"
        extensions.write_text(f"subjectAltName=DNS:{host}\nextendedKeyUsage=serverAuth\n")
        openssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-subj", f"/CN={host.split('.', 1)[0]}",
                "-keyout", location / "tls.key", "-out", csr)
        openssl("x509", "-req", "-in", csr, "-CA", "ca/cert.crt", "-CAkey", "ca/private.key",
                "-CAcreateserial", "-days", "90", "-extfile", extensions, "-out", location / "tls.crt")
        openssl("genpkey", "-algorithm", "ED25519", "-outform", "DER", "-out", location / "readiness.pk8")
    secure(location / "gateway-ca.crt", (root / "development-ca.crt").read_text())
    for filename in ("readiness.pk8", "tls.key", "tls.crt"):
        os.chown(location / filename, -1, 999)
        (location / filename).chmod(0o640)
    password = (operator / "contacts-runtime-password").read_text()
    secure(location / "application.json", dict(
        databaseUrl=f"postgresql://fp_contacts_runtime:{password}@postgres/fp_contacts",
        authorizationOrigin="https://authorization:8443", workloadIdentity=principal))
    public = openssl("pkey", "-inform", "DER", "-in", location / "readiness.pk8", "-pubout").decode()
    secure(operator / f"{principal}.pub", public)
    identity = root / "identity"
    secure(identity / f"{principal}.pub", public)
    trust_path = identity / "trust.json"
    trust = json.loads(trust_path.read_text())
    trust[principal] = {"public_key_file":f"/run/fp/{principal}.pub", "scopes":["identity:workload-readiness"]}
    secure(trust_path, trust)
    app = root / "app"
    config = json.loads((app / "gateway.json").read_text())
    config["workloads"][principal] = dict(origin=f"https://{host}:8080", caFile="/run/fp/ca.crt",
        clientIdentityFile="/run/fp/client.pem", candidate=candidate, image=image)
    secure(app / "gateway.json", config)
