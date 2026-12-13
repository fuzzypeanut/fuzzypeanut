"""Prepare private owner-dev Mail inputs without reading mail contents. Synthetic test mail only.

Runs as root in a disposable container with the installation secrets at /owner.
  database                          Mail database role passwords and the migration URL
  policy ACTOR                      grant ACTOR the Mail route in owner-mail; admit mail-review groups
  workload PRINCIPAL HOST CANDIDATE IMAGE
                                    exact-fence workload credentials, readiness trust and Gateway route
  inputs SCOPE UID                  Mail's credential key (kept if present) and test-service destinations
  approvals NETWORK                 controller approval of Mail's secret and egress profile for owner-mail
  mailtest UID                      TLS key store and generated passwords for the disposable test service
"""
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys

root = Path("/owner")
operator = root / "operator"
organization = "owner-mail"
plugin = "org.fuzzypeanut.mail"
action = plugin + ".mailbox"
route = dict(organizationId=organization, owner=plugin, type="platform.route", id="mailbox", capabilityVersion="1.0.0")
mailtest = root / "mailtest"
os.umask(0o077)


def secure(path, value, mode=0o640, owner=-1):
    data = value if isinstance(value, bytes) else (value if isinstance(value, str) else json.dumps(value)).encode()
    path.write_bytes(data)
    os.chown(path, owner, 999)
    path.chmod(mode)


def openssl(*args):
    return subprocess.run(["openssl", *map(str, args)], cwd=root, check=True, capture_output=True).stdout


def certificate(name, host, directory):
    ext = root / "ca" / f"{name}.ext"
    ext.write_text(f"subjectAltName=DNS:{host}\nextendedKeyUsage=serverAuth\nbasicConstraints=critical,CA:FALSE\n")
    openssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-subj", f"/CN={host[:60]}",
            "-keyout", directory / "tls.key", "-out", root / "ca" / f"{name}.csr")
    openssl("x509", "-req", "-in", root / "ca" / f"{name}.csr", "-CA", "ca/cert.crt", "-CAkey", "ca/private.key",
            "-CAcreateserial", "-days", "90", "-extfile", ext, "-out", directory / "tls.crt")


command, *args = sys.argv[1:]
if command == "database":
    for role in ("migration", "runtime"):
        path = operator / f"mail-{role}-password"
        if not path.exists():
            secure(path, secrets.token_urlsafe(32))
    password = (operator / "mail-migration-password").read_text()
    secure(operator / "mail-url", f"postgresql://fp_mail_migration:{password}@postgres/fp_mail?sslrootcert=/bootstrap/ca.crt")
elif command == "policy":
    (actor,) = args
    ceiling_path = root / "authorization" / "ceiling.json"
    ceiling = json.loads(ceiling_path.read_text())
    if action not in ceiling["allow"]:
        ceiling["allow"].append(action)
        secure(ceiling_path, ceiling)
    admission_path = root / "authorization" / "group-admission.json"
    admission = json.loads(admission_path.read_text())
    if not any(entry["organizationId"] == organization for entry in admission):
        admission.append(dict(organizationId=organization, action=action, resource=route, groupIds=["mail-review"]))
        secure(admission_path, admission)
    secure(operator / "mail-policy.json", dict(organization={"allow": [action]}, groups={},
        members={actor: {"scopes": {"allow": [action]}}}, entitlements=[dict(actorId=actor, action=action, effect="allow", resource=route)]))
elif command == "workload":
    principal, host, candidate, image = args
    bundle = root / "workload-credentials" / principal
    bundle.mkdir(exist_ok=True)
    os.chown(bundle, -1, 999)
    bundle.chmod(0o750)
    certificate("mail-workload", host, bundle)
    openssl("genpkey", "-algorithm", "ED25519", "-outform", "DER", "-out", bundle / "readiness.pk8")
    secure(bundle / "gateway-ca.crt", (root / "development-ca.crt").read_text())
    for name in ("tls.key", "tls.crt", "readiness.pk8"):
        os.chown(bundle / name, -1, 999)
        (bundle / name).chmod(0o640)
    password = (operator / "mail-runtime-password").read_text()
    secure(bundle / "application.json", dict(databaseUrl=f"postgresql://fp_mail_runtime:{password}@postgres/fp_mail",
        authorizationOrigin="https://authorization:8443", workloadIdentity=principal))
    public = openssl("pkey", "-inform", "DER", "-in", bundle / "readiness.pk8", "-pubout").decode()
    secure(operator / f"{principal}.pub", public)
    identity = root / "identity"
    secure(identity / f"{principal}.pub", public)
    trust = json.loads((identity / "trust.json").read_text())
    trust[principal] = {"public_key_file": f"/run/fp/{principal}.pub", "scopes": ["identity:workload-readiness"]}
    secure(identity / "trust.json", trust)
    app = root / "app"
    config = json.loads((app / "gateway.json").read_text())
    config["workloads"][principal] = dict(origin=f"https://{host}:8080", caFile="/run/fp/ca.crt",
        clientIdentityFile="/run/fp/client.pem", candidate=candidate, image=image)
    secure(app / "gateway.json", config)
elif command == "inputs":
    scope, uid = args
    inputs = root / "application-inputs"
    # The controller (group 999) inspects metadata only; the workload reads its own scope.
    os.chown(inputs, int(uid), 999)
    inputs.chmod(0o750)
    directory = inputs / scope
    directory.mkdir(exist_ok=True)
    os.chown(directory, int(uid), 999)
    directory.chmod(0o750)
    key = directory / "secret.mail-credential-key"
    # Stored mailbox passwords are encrypted with this key; keep it across replacements.
    if not key.exists():
        secure(key, secrets.token_bytes(32), 0o440, int(uid))
    endpoint = lambda port: dict(host="mail", port=port, security="tls")
    destinations = dict(allowPublicHosts=False, providers=[dict(id="household", name="Owner-dev test mail",
        imap=endpoint(3993), smtp=endpoint(3465), ca=(root / "development-ca.crt").read_text(), allowPrivate=True,
        domains=["example.test"])])
    secure(directory / "egress.mail-destinations.json", json.dumps(destinations), 0o440, int(uid))
elif command == "approvals":
    (network,) = args
    path = root / "controller" / "application-inputs.json"
    default = {"egressProfiles": {}, "approvals": []}
    config = json.loads(path.read_text()) if path.exists() else default
    config["egressProfiles"]["mail-destinations"] = {"composeNetwork": network}
    if not any(entry["organization"] == organization and entry["plugin"] == plugin for entry in config["approvals"]):
        config["approvals"].append(dict(organization=organization, plugin=plugin,
            secretRefs=["mail-credential-key"], egressProfiles=["mail-destinations"]))
    secure(path, config)
elif command == "mailtest":
    (uid,) = args
    mailtest.mkdir(exist_ok=True)
    os.chown(mailtest, int(uid), 999)
    mailtest.chmod(0o755)
    accounts = mailtest / "accounts.json"
    if not accounts.exists():
        secure(accounts, {name: secrets.token_urlsafe(12) for name in ("owner", "alice", "bob")}, 0o600, int(uid))
    if not (mailtest / "mail.p12").exists():
        certificate("mailtest", "mail", mailtest)
        openssl("pkcs12", "-export", "-in", mailtest / "tls.crt", "-inkey", mailtest / "tls.key", "-name", "greenmail",
                "-passout", "pass:owner-dev-test", "-out", mailtest / "mail.p12")
        (mailtest / "tls.key").unlink()
        # GreenMail runs as its image user; the key store holds only the synthetic test certificate.
        secure(mailtest / "mail.p12", (mailtest / "mail.p12").read_bytes(), 0o644, int(uid))
else:
    raise SystemExit(__doc__)
