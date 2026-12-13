"""Prepare the existing signed synthetic calendar and its scoped development workload."""
from hashlib import sha256
import base64
import json
import os
from pathlib import Path
import subprocess
import sys

root = Path("/owner")
os.umask(0o077)
def openssl(*args):
    return subprocess.run(["openssl", *map(str,args)], cwd=root, check=True, capture_output=True).stdout

def store(name, value):
    path = root/name
    path.write_text(json.dumps(value))
    path.chmod(0o640)
    os.chown(path, -1, 999)

def stage(content):
    digest = sha256(content).hexdigest()
    path = root/"packages"/digest
    path.write_bytes(content)
    path.chmod(0o444)
    return "sha256:"+digest

if sys.argv[1] == "package":
    image = sys.argv[2]
    repo, digest = image.split("@")
    manifest = json.loads(Path("/source/contracts/fixtures/connector.json").read_text())
    manifest["name"] = "Calendar conformance"
    manifest["services"] = manifest["services"][:1]
    service = manifest["services"][0]
    service["image"] = {"repository":repo,"digest":digest}
    service.pop("migration",None)
    service["storage"] = {"database":False}
    manifest["capabilities"]["consumed"] = []
    manifest["registrations"]["contributions"] = []
    contract = stage(b'{"fixture":"synthetic runtime contract test data"}')
    def bind(value):
        if isinstance(value,dict):
            if "path" in value and "digest" in value:
                value["digest"] = contract
            for nested in value.values():
                bind(nested)
        elif isinstance(value,list):
            for nested in value:
                bind(nested)
    bind(manifest)
    asset = stage(Path("/source/components/deployment-controller/tests/browser-module.mjs").read_bytes())
    manifest["category"] = "application"
    manifest["sdks"]["typescript"] = ">=0.1.0 <0.2.0"
    manifest["frontend"] = {"entrypoint":"/main.js","mountApi":">=1.0.0 <2.0.0",
                            "assets":[{"path":"/main.js","digest":asset}]}
    del manifest["integrity"]["signature"]
    openssl("genpkey","-algorithm","ED25519","-out","ca/calendar-publisher.key")
    (root/"ca/calendar-manifest").write_bytes(json.dumps(manifest,sort_keys=True,separators=(",",":")).encode())
    def b64(data):
        return base64.urlsafe_b64encode(data).decode().rstrip("=")
    manifest["integrity"]["signature"] = b64(openssl("pkeyutl","-sign","-rawin","-inkey",
                                                      "ca/calendar-publisher.key","-in","ca/calendar-manifest"))
    public = openssl("pkey","-in","ca/calendar-publisher.key","-pubout","-outform","DER")[-32:]
    store("operator/calendar-trust.json",{manifest["integrity"]["keyId"]:{
        "publisher":manifest["publisher"],"namespace":manifest["publisher"],"status":"active","public_key":b64(public)}})
    store("operator/calendar-approval.json",{"grants":[p["id"] for p in manifest["permissions"]["requests"]],
                                            "frontend":True})
    store("operator/calendar-manifest.json",manifest)
else:
    principal, host, candidate, image = sys.argv[2:]
    bundle = root/"workload-credentials"/principal
    bundle.mkdir(exist_ok=True)
    relative = bundle.relative_to(root)
    openssl("req","-new","-newkey","rsa:2048","-nodes","-subj",f"/CN={principal.removeprefix('fp.workload.')}",
        "-keyout",relative/"tls.key","-out","ca/workload.csr")
    (root/"ca/workload-ext").write_text(f"subjectAltName=DNS:{host}\nextendedKeyUsage=serverAuth\n")
    openssl("x509","-req","-in","ca/workload.csr","-CA","ca/cert.crt","-CAkey","ca/private.key",
        "-CAcreateserial","-days",90,"-extfile","ca/workload-ext","-out",relative/"tls.crt")
    openssl("genpkey","-algorithm","ED25519","-outform","DER","-out",relative/"readiness.pk8")
    openssl("pkey","-inform","DER","-in",relative/"readiness.pk8","-pubout","-out",f"operator/{principal}.pub")
    (bundle/"gateway-ca.crt").write_bytes((root/"development-ca.crt").read_bytes())
    identity = root/"identity"
    (identity/f"{principal}.pub").write_bytes((root/f"operator/{principal}.pub").read_bytes())
    trust = json.loads((identity/"trust.json").read_text())
    trust[principal] = {"public_key_file":f"/run/fp/{principal}.pub","scopes":["identity:workload-readiness"]}
    store("identity/trust.json",trust)
    app = root/"app"
    openssl("req","-new","-newkey","rsa:2048","-nodes","-subj","/CN=owner-app-probe",
        "-keyout","ca/app-client.key","-out","ca/app-client.csr")
    (root/"ca/client-ext").write_text("extendedKeyUsage=clientAuth\n")
    openssl("x509","-req","-in","ca/app-client.csr","-CA","ca/cert.crt","-CAkey","ca/private.key",
        "-CAcreateserial","-days",90,"-extfile","ca/client-ext","-out","ca/app-client.crt")
    (app/"client.pem").write_bytes((root/"ca/app-client.crt").read_bytes()+(root/"ca/app-client.key").read_bytes())
    for file in [bundle,*bundle.iterdir(),identity/f"{principal}.pub",root/f"operator/{principal}.pub",app/"client.pem"]:
        os.chown(file,-1,999)
        file.chmod(0o750 if file.is_dir() else 0o640)
    config = json.loads((app/"gateway.json").read_text())
    config["workloads"][principal] = {"origin":f"https://{host}:8080","caFile":"/run/fp/ca.crt",
        "clientIdentityFile":"/run/fp/client.pem","candidate":candidate,"image":image}
    store("app/gateway.json",config)
    policy = json.loads((root/"operator/policy.json").read_text())
    actor = next(iter(policy["members"]))
    permission = "org.fuzzypeanut.calendar.read"
    policy["entitlements"].append({"actorId":actor,"effect":"allow","action":permission,
        "resource":{"organizationId":"owner-development","owner":"org.fuzzypeanut.calendar","type":"platform.route",
                    "id":"calendar","capabilityVersion":"1.0.0"}})
    store("operator/calendar-policy.json",policy)
