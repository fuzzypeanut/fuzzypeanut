"""Prepare private owner-dev Files inputs and exact-fence workload credentials. Synthetic data only.

Runs as root in a disposable container with the installation secrets at /owner.
  storage UID                       TLS certificate and root credentials for the private VersityGW provider (kept if present)
  database                          Files database role passwords and the migration URL
  policy SNAPSHOT_FILE              add the Files route for the owner-contacts owner(s) to the exported policy and
                                    admit the files-review group; writes operator/files-policy.json
  workload PRINCIPAL HOST CANDIDATE IMAGE
                                    Files exact-fence workload credentials, readiness trust and Gateway route
  reissue OLD NEW HOST CANDIDATE IMAGE
                                    reissue another application's credentials for a new fence, keeping its
                                    application configuration (database, audit and draft keys) unchanged
  inputs SCOPE UID                  Files' storage credential and the private provider destination; no external storage
  approvals NETWORK EXTERNAL_NETWORK
                                    controller approval of Files' secrets and egress profiles for owner-contacts
"""
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys

root = Path("/owner")
operator = root / "operator"
organization = "owner-contacts"
plugin = "org.fuzzypeanut.files"
action = plugin + ".workspace"
route = dict(organizationId=organization, owner=plugin, type="platform.route", id="workspace", capabilityVersion="1.0.0")
storage = root / "storage"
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


def credentials(principal, host, candidate, image, application):
    """Exact-fence bundle: TLS for the workload host, a readiness key, identity trust and the Gateway route."""
    bundle = root / "workload-credentials" / principal
    bundle.mkdir(exist_ok=True)
    os.chown(bundle, -1, 999)
    bundle.chmod(0o750)
    certificate("files-workload", host, bundle)
    openssl("genpkey", "-algorithm", "ED25519", "-outform", "DER", "-out", bundle / "readiness.pk8")
    secure(bundle / "gateway-ca.crt", (root / "development-ca.crt").read_text())
    for name in ("tls.key", "tls.crt", "readiness.pk8"):
        os.chown(bundle / name, -1, 999)
        (bundle / name).chmod(0o640)
    application["workloadIdentity"] = principal
    secure(bundle / "application.json", application)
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


command, *args = sys.argv[1:]
if command == "storage":
    (uid,) = args
    storage.mkdir(exist_ok=True)
    if not (storage / "tls.crt").exists():
        certificate("files-storage", "storage", storage)
    for name in ("access", "secret"):
        if not (storage / name).exists():
            (storage / name).write_text(secrets.token_hex(20 if name == "access" else 32))
    # The provider runs as 999:999 and reads its certificate, key and root credentials; nothing else does.
    for path in storage.iterdir():
        if path.is_file():
            os.chown(path, 999, 999)
            path.chmod(0o400)
    os.chown(storage, 999, 999)
    storage.chmod(0o500)
elif command == "database":
    for role in ("migration", "runtime"):
        path = operator / f"files-{role}-password"
        if not path.exists():
            secure(path, secrets.token_urlsafe(32))
    password = (operator / "files-migration-password").read_text()
    secure(operator / "files-url", f"postgresql://fp_files_migration:{password}@postgres/fp_files?sslrootcert=/bootstrap/ca.crt")
elif command == "policy":
    (snapshot,) = args
    policy = json.loads(Path(snapshot).read_text())
    ceiling_path = root / "authorization" / "ceiling.json"
    ceiling = json.loads(ceiling_path.read_text())
    if action not in ceiling["allow"]:
        ceiling["allow"].append(action)
        secure(ceiling_path, ceiling)
    admission_path = root / "authorization" / "group-admission.json"
    admission = json.loads(admission_path.read_text())
    if not any(entry["organizationId"] == organization and entry["action"] == action for entry in admission):
        admission.append(dict(organizationId=organization, action=action, resource=route, groupIds=["files-review"]))
        secure(admission_path, admission)
    # The organization allows Files; every member who can use the existing workspace applications gets the route.
    if action not in policy["organization"]["allow"]:
        policy["organization"]["allow"].append(action)
    policy.setdefault("groups", {}).setdefault("files-review", {})
    owners = sorted({e["actorId"] for e in policy.get("entitlements", []) if e["action"].endswith(".personal") or e["action"].endswith(".mailbox")})
    for actor in owners:
        scopes = policy["members"].setdefault(actor, {}).setdefault("scopes", {}).setdefault("allow", [])
        if action not in scopes:
            scopes.append(action)
        if not any(e["actorId"] == actor and e["action"] == action for e in policy["entitlements"]):
            policy["entitlements"].append(dict(actorId=actor, action=action, effect="allow", resource=route))
    secure(operator / "files-policy.json", policy)
    print(json.dumps({"members": len(owners)}))
elif command == "workload":
    principal, host, candidate, image = args
    password = (operator / "files-runtime-password").read_text()
    credentials(principal, host, candidate, image, dict(databaseUrl=f"postgresql://fp_files_runtime:{password}@postgres/fp_files",
        authorizationOrigin="https://authorization:8443", workloadIdentity=principal))
elif command == "reissue":
    old, principal, host, candidate, image = args
    application = json.loads((root / "workload-credentials" / old / "application.json").read_text())
    credentials(principal, host, candidate, image, application)
elif command == "inputs":
    scope, uid = args
    inputs = root / "application-inputs"
    os.chown(inputs, int(uid), 999)
    inputs.chmod(0o750)
    directory = inputs / scope
    directory.mkdir(exist_ok=True)
    os.chown(directory, int(uid), 999)
    directory.chmod(0o750)
    credential = dict(accessKeyId=(storage / "access").read_text().strip(), secretAccessKey=(storage / "secret").read_text().strip())
    destination = dict(endpoint=dict(host="storage", port=7070), ca=(root / "development-ca.crt").read_text(),
                       bucket="fuzzypeanut-files", prefix="files", memberQuotaBytes=10 * 1024 ** 3)
    secure(directory / "secret.files-storage-credential", json.dumps(credential), 0o440, int(uid))
    secure(directory / "egress.files-object-storage.json", json.dumps(destination), 0o440, int(uid))
    secure(directory / "secret.files-external-storage-credential", "{}", 0o440, int(uid))
    secure(directory / "egress.files-external-storage.json", json.dumps({"destinations": []}), 0o440, int(uid))
elif command == "approvals":
    network, external = args
    path = root / "controller" / "application-inputs.json"
    config = json.loads(path.read_text()) if path.exists() else {"egressProfiles": {}, "approvals": []}
    config["egressProfiles"]["files-object-storage"] = {"composeNetwork": network}
    config["egressProfiles"]["files-external-storage"] = {"composeNetwork": external}
    # Replaces an approval written before Files declared external storage.
    config["approvals"] = [entry for entry in config["approvals"] if not (entry["organization"] == organization and entry["plugin"] == plugin)]
    config["approvals"].append(dict(organization=organization, plugin=plugin,
        secretRefs=["files-storage-credential", "files-external-storage-credential"],
        egressProfiles=["files-object-storage", "files-external-storage"]))
    secure(path, config)
else:
    raise SystemExit(__doc__)
