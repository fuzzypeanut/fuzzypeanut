"""Create private, one-time inputs for the persistent localhost development installation."""
import base64
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys

root = Path(os.environ.get("FP_BOOTSTRAP_SECRET_ROOT", "/owner"))
os.umask(0o077)
# Browser-facing names and loopback ports. The defaults are the development workspace's.
hosts={"app":os.environ.get("FP_APP_HOST","fp-app.localhost"),"admin":os.environ.get("FP_ADMIN_HOST","fp-admin.localhost")}
ports={"app":int(os.environ.get("FP_APP_PORT","18443")),"admin":int(os.environ.get("FP_ADMIN_PORT","18444"))}
device_scopes = {
    "owner-app": ["identity:manage-devices", "identity:device-access"],
    "fp.local.provider": ["identity:issue-device"],
}
# The native provider signs out its own sessions and, when an authenticator is replaced, the account's other sessions.
# It also carries out an account administrator's authenticator reset of another account (PRD 0008).
provider_scopes = {"fp.local.provider": ["identity:revoke", "identity:reset-account-authenticator"]}
# The deployment controller's X25519 input key (PRD 0031): the administrative Gateway seals administrator-entered plugin
# secrets to its public key, and only the controller holds the private key. The Gateway takes the raw public key.
SPKI_X25519 = bytes.fromhex("302a300506032b656e032100")
def input_key_public(directory):
    der = subprocess.run(["openssl", "pkey", "-inform", "DER", "-in", str(directory / "controller/input-key.der"),
                          "-pubout", "-outform", "DER"], check=True, capture_output=True).stdout
    if len(der) != 44 or not der.startswith(SPKI_X25519):
        raise SystemExit("controller/input-key.der is not an X25519 key")
    return base64.urlsafe_b64encode(der[12:]).rstrip(b"=").decode()

def generate_input_key(directory):
    subprocess.run(["openssl", "genpkey", "-algorithm", "X25519", "-outform", "DER", "-out",
                    str(directory / "controller/input-key.der")], check=True, stdout=subprocess.DEVNULL,
                   stderr=subprocess.DEVNULL)

# On Kubernetes the controller cannot read Secrets back, so it derives each plugin's database runtime password from
# this key (HKDF-SHA256) instead of storing it (PRD 0031 IN-7).
def generate_database_key(directory):
    (directory / "controller/database-key").write_bytes(secrets.token_bytes(32))

if sys.argv[1:] == ["upgrade-trust"]:
    # An installation created before the input key existed receives one, with the ownership and mode of the
    # controller's signing key, and its administrative Gateway the public half. Idempotent.
    signing = root / "controller/controller.key"
    for key, generate in ((root / "controller/input-key.der", generate_input_key),
                          (root / "controller/database-key", generate_database_key)):
        if not key.exists():
            generate(root)
            metadata = signing.stat()
            os.chown(key, metadata.st_uid, metadata.st_gid)
            os.chmod(key, metadata.st_mode & 0o777)
    path = root / "admin/gateway.json"
    config = json.loads(path.read_text())
    public = input_key_public(root)
    if config.get("controllerInputKey") != public:
        config["controllerInputKey"] = public
        metadata = path.stat()
        temporary = path.with_name("gateway.input-key.tmp")
        with temporary.open("x") as output:
            json.dump(config, output)
        os.chown(temporary, metadata.st_uid, metadata.st_gid)
        os.chmod(temporary, metadata.st_mode & 0o777)
        temporary.replace(path)
if sys.argv[1:] in (["enable-carddav"], ["upgrade-trust"]):
    # Adds the Identity scopes this release grants to an installation created by an earlier one; idempotent.
    path = root / "identity/trust.json"
    config = json.loads(path.read_text())
    for principal, scopes in (*device_scopes.items(), *provider_scopes.items()):
        config[principal]["scopes"] = list(dict.fromkeys(config[principal]["scopes"] + scopes))
    metadata = path.stat()
    temporary = path.with_name("trust.carddav.tmp")
    with temporary.open("x") as output:
        json.dump(config, output)
    os.chown(temporary, metadata.st_uid, metadata.st_gid)
    os.chmod(temporary, metadata.st_mode & 0o777)
    temporary.replace(path)
    sys.exit()

uid, gid = map(int, sys.argv[1:])
directories = ("postgres", "identity", "fp-auth", "admin-auth", "authorization", "audit",
               "registry", "app", "admin", "controller", "activator", "packages", "workload-credentials")
for name in (*directories, "operator", "credentials", "ca"):
    (root / name).mkdir()
def put(path, value):
    (root / path).write_text(value if isinstance(value, str) else json.dumps(value))

def openssl(*args):
    subprocess.run(["openssl", *map(str,args)], cwd=root, check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

# pathlen:1 admits exactly one intermediate: the workload CA the deployment controller issues workload certificates
# from (PRD 0031), itself pathlen:0. Leaf certificates below are signed directly.
openssl("req", "-x509", "-newkey", "rsa:3072", "-nodes", "-days", 365, "-subj",
        "/CN=FuzzyPeanut Owner Development CA", "-addext", "basicConstraints=critical,CA:TRUE,pathlen:1",
        "-addext", "keyUsage=critical,keyCertSign,cRLSign", "-keyout", "ca/private.key", "-out", "ca/cert.crt")
ca = (root/"ca/cert.crt").read_text()
put("development-ca.crt",ca)

# FP_TARGET=helm: connected workloads reach these platform services by their cluster names.
kubernetes = os.environ.get("FP_TARGET") == "helm"
cluster_names = ("postgres", "authorization", "audit")
def tls(directory, hostname, purpose="serverAuth"):
    openssl("req","-new","-newkey","rsa:2048","-nodes","-subj",f"/CN={hostname}",
            "-keyout",f"{directory}/tls.key","-out","ca/request")
    names = f"DNS:{hostname}"
    if kubernetes and directory in cluster_names:
        names += f",DNS:{hostname}.fuzzypeanut-system.svc.cluster.local"
    put("ca/extensions",f"subjectAltName={names}\nbasicConstraints=critical,CA:FALSE\nextendedKeyUsage={purpose}\n")
    openssl("x509","-req","-in","ca/request","-CA","ca/cert.crt","-CAkey","ca/private.key",
            "-CAcreateserial","-days",90,"-extfile","ca/extensions","-out",f"{directory}/tls.crt")

for directory in (*directories[:10], "activator"):
    if directory not in ("controller", "activator"):
        tls(directory, hosts.get(directory,directory))
    put(f"{directory}/ca.crt",ca)
tls("activator","owner-activator","clientAuth")
# The workload intermediate CA (pathlen:0) the deployment controller issues workload TLS certificates from when it
# enrolls an application workload (PRD 0031 increment 3, owner decision Q1). Only the controller holds its key.
openssl("genpkey","-algorithm","EC","-pkeyopt","ec_paramgen_curve:P-256","-out","controller/workload-ca.key")
openssl("req","-new","-key","controller/workload-ca.key","-subj","/CN=FuzzyPeanut Workload CA","-out","ca/request")
put("ca/extensions","basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\n"
    "extendedKeyUsage=serverAuth\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid\n")
openssl("x509","-req","-in","ca/request","-CA","ca/cert.crt","-CAkey","ca/private.key","-CAcreateserial","-days",365,
        "-extfile","ca/extensions","-out","controller/workload-ca.crt")
if os.environ.get("FP_BOOTSTRAP_GATEWAY_CLIENT") == "1":
    # The Gateway needs a client certificate for signed native workloads before any app starts.
    (root/"ca/app-client").mkdir()
    tls("ca/app-client", "owner-app-probe", "clientAuth")
    put("app/client.pem", (root/"ca/app-client/tls.crt").read_text()+(root/"ca/app-client/tls.key").read_text())
put("activator/client.pem",(root/"activator/tls.crt").read_text()+(root/"activator/tls.key").read_text())
put("operator/ca.crt",ca)
admin_password=secrets.token_hex(32)
put("postgres/admin-password",admin_password)
put("operator/admin-password",admin_password)
for service, runtime in (("identity","identity"),("fp_auth","fp-auth"),("authorization","authorization"),
                         ("audit","audit"),("registry","registry")):
    for role in ("migration","runtime"):
        password=secrets.token_hex(32)
        destination="operator" if role=="migration" else runtime
        mount="/bootstrap" if role=="migration" else "/run/fp"
        put(f"{destination}/{service}-{role}-password",password)
        name=f"fp_{service}"
        filename=f"{service}-url" if role=="migration" else "database-url"
        url=f"postgresql://{name}_{role}:{password}@postgres/{name}?sslrootcert={mount}/ca.crt"
        put(f"{destination}/{filename}",url)
        if service=="fp_auth" and role=="runtime":
            put("admin-auth/database-url",url)
            (root/f"{destination}/{service}-{role}-password").unlink()
        elif role=="runtime":
            (root/f"{destination}/{service}-{role}-password").unlink()
            put(f"operator/{service}-runtime-password",password)
        if role=="runtime" and service=="fp_auth":
            put(f"operator/{service}-runtime-password",password)

for name in ("owner-app","owner-admin","owner-accounts","owner-registry","owner-controller",
             "owner-activator","owner-delegate","owner-identity","owner-auth","owner-registry-audit","fp.local.provider"):
    openssl("genpkey","-algorithm","ED25519","-out",f"operator/{name}.pem")
    openssl("pkey","-in",f"operator/{name}.pem","-pubout","-out",f"operator/{name}.pub")
    if name in ("owner-app","owner-admin","owner-accounts","owner-registry"):
        dest = "app" if name=="owner-app" else "admin"
        openssl("pkey","-in",f"operator/{name}.pem","-outform","DER","-out",f"{dest}/{name}.key")

def copy(src,dst):
    (root/dst).write_bytes((root/src).read_bytes())
for directory, key in (("controller","controller"),("activator","controller"),("activator","activator")):
    openssl("pkey","-in",f"operator/owner-{key}.pem","-outform","DER","-out",f"{directory}/{key}.key")
copy("operator/owner-delegate.pem","identity/delegate.key")
# Identity signs its account security events for Audit with its own writer key.
copy("operator/owner-identity.pem","identity/audit.key")
for service in ("fp-auth","admin-auth"):
    copy("operator/owner-auth.pem",f"{service}/audit.key")
# The Registry signs source and publisher-trust administration events with its own writer key (PRD 0031).
copy("operator/owner-registry-audit.pem","registry/audit.key")
totp_key=secrets.token_urlsafe(32)
for service in ("fp-auth","admin-auth"):
    copy("operator/fp.local.provider.pem",f"{service}/proof.key")
    put(f"{service}/totp-key",totp_key)
put("operator/totp-key",totp_key)
(root/"controller/docker.sock").touch()
generate_input_key(root)
generate_database_key(root)
put("credentials/enrollment-invitation",secrets.token_urlsafe(32))

def trust(service, entries):
    rules = {}
    for principal, scopes in entries.items():
        public=f"/run/fp/{principal}.pub"
        copy(f"operator/{principal}.pub",f"{service}/{principal}.pub")
        rules[principal]={"keys":{"default":public},"scopes":scopes}
        if principal=="fp.local.provider":
            rules[principal]["public_key_file"]=public
    put(f"{service}/trust.json",rules)

session_scopes=["identity:inspect","identity:appearance","identity:revoke","identity:delegate"]
trust("identity",{"owner-app":session_scopes+device_scopes["owner-app"],"owner-admin":session_scopes,
    "owner-accounts":["identity:administer-accounts","identity:administer-provider-policy"],
    "fp.local.provider":["identity:establish","identity:enroll-local","identity:manage-account-administrators"]+device_scopes["fp.local.provider"]+provider_scopes["fp.local.provider"],
    # The controller admits the readiness key of each workload it enrolls, and nothing else (PRD 0031 Q1).
    "owner-controller":["identity:workload-admission"]})
trust("authorization",{"owner-app":["authorization:list-organizations"],"owner-admin":["authorization:list-organizations"],
    "owner-delegate":["authorization:check"]})
trust("audit",{"owner-admin":["audit:read"],"owner-identity":["audit:write"],"owner-auth":["audit:write"],
               "owner-registry-audit":["audit:write"],"owner-controller":["audit:workload-admission"]})
actions=["platform.groups.create","platform.groups.remove","platform.groups.members.manage",
         "platform.groups.permissions.read","platform.audit.read","platform.organizations.profile.manage",
         "platform.organizations.members.add","platform.organizations.members.remove","platform.application-access.manage",
         "platform.organizations.authentication.manage",*["platform.plugins."+action for action in
         ("admit","install","upgrade","rollback","enable","disable","uninstall","purge")],
         # Installation-wide sources and publisher trust (PRD 0031 D-2): the first administrator holds it (Q9);
         # every other administrator needs an explicit grant, since no other action implies it.
         "platform.sources.manage","org.fuzzypeanut.calendar.read"]
# Plugin installers may admit installed plugins' own plugin.* actions (PRD 0031 increment 6).
put("authorization/ceiling.json",{"allow":actions,"applicationActions":"administrator-approved"})
put("operator/actions.json",actions)
for role, port in ports.items():
    def peer(name):
        return {"origin":f"https://{name}:8443","caFile":"/run/fp/ca.crt"}
    def signer(name):
        return {"issuer":name,"keyId":"default","privateKeyFile":f"/run/fp/{name}.key"}
    key=signer(f"owner-{role}")
    config={"publicOrigin":f"https://{hosts[role]}:{port}","identity":peer("identity"),
            "registry":peer("registry"),"authorization":peer("authorization"),
            "localAuth":peer("admin-auth" if role=="admin" else "fp-auth"),
            "registryKey":key,"identityKey":key,"sessionKey":key,"membershipKey":key,
            "sessionRevocationKey":key,"workloads":{}}
    if role=="admin":
        config.update(administrationOnly=True, applicationOrigin=f"https://{hosts['app']}:{ports['app']}",
            audit={**peer("audit"),"key":key}, accountAdministrationKey=signer("owner-accounts"),
            localEnrollment=True, accountRoleAdministration=True, authenticationPolicyAdministration=True,
            registryCatalogKey=signer("owner-registry"), registryPackageAdmission=True, registryUninstallTarget="kubernetes" if kubernetes else "compose",
            controllerInputKey=input_key_public(root))
    if role=="app" and os.environ.get("FP_BOOTSTRAP_GATEWAY_CLIENT") == "1":
        # Workloads the controller enrolled are reached through the Registry's route resolution, with no entry here
        # and no restart (PRD 0031 increment 3): their certificates chain to the installation CA.
        config.update(workloadCaFile="/run/fp/ca.crt", workloadClientIdentityFile="/run/fp/client.pem")
        if kubernetes:
            # The Gateway runs in fuzzypeanut-system and reaches each workload Service by its cluster name.
            config.update(workloadDomain="fp-workloads.svc.cluster.local")
    put(f"{role}/gateway.json",config)

for owner_dir in (*directories,"operator","credentials","ca"):
    for path in [root/owner_dir,*(root/owner_dir).rglob("*")]:
        group=999 if owner_dir in (*directories,"operator","credentials") else gid
        os.chown(path,uid,group)
        path.chmod((0o750 if group==999 else 0o700) if path.is_dir() else (0o640 if group==999 else 0o600))
# PostgreSQL accepts a key owned by its runtime UID with mode 0600.
os.chown(root/"postgres/tls.key",999,999)
(root/"postgres/tls.key").chmod(0o600)
os.chown(root/"development-ca.crt",uid,gid)
