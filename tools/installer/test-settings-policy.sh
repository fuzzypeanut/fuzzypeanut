#!/usr/bin/env bash
# PRD 0066 S-5 and PRD 0054. Exercise the real first-install generators with disposable secrets.
set -euo pipefail
cd "$(dirname "$0")/../.."
python=python@sha256:8ecf205d1da0963036b80808e1d91b2a92c6eb305ecf9e663b5b4934e33d0f1f
for target in compose helm; do
    docker run --rm -i --network none --tmpfs /owner -e FP_TARGET="$target" -e FP_BOOTSTRAP_GATEWAY_CLIENT=1 \
        -v "$PWD/components/deploy/owner-dev-secrets.py:/generate.py:ro" \
        -v "$PWD/tools/installer/certificates.py:/certificates.py:ro" \
        -v "$PWD/tools/installer/configure.py:/configure.py:ro" "$python" python - <<'CHECK'
import json
import os
from pathlib import Path
import subprocess

actor = "8f9e3c0c-8a29-4d39-9a8e-111111111111"
subprocess.run(["python", "/generate.py", "1000", "1000"], check=True)
# The applications' own permissions are tests/application-permissions.sh's subject.
source = Path("/owner/sources/local")
source.mkdir(parents=True)
(source / "index.json").write_text('{"plugins": []}')
subprocess.run(["python", "/configure.py", "policy", "home", actor, "members", "local"], check=True)
policy = json.loads(Path("/owner/operator/policy.json").read_text())
ceiling = json.loads(Path("/owner/authorization/ceiling.json").read_text())
actions = {"platform.settings.server.manage", "platform.settings.organization.manage", "platform.settings.diagnose",
           "platform.providers.manage", "platform.connections.manage"}
for scope in (ceiling, policy["organization"], policy["members"][actor]["scopes"]):
    assert actions <= set(scope["allow"])
rules = [rule for rule in policy["entitlements"] if rule["action"].startswith(("platform.settings.", "platform.providers.", "platform.connections."))]
assert len(rules) == len(actions) and {rule["action"] for rule in rules} == actions
for rule in rules:
    assert rule["actorId"] == actor and "groupId" not in rule and rule["effect"] == "allow"
    assert rule["resource"] == dict(organizationId="home", owner="fp.authorization",
                                    type="platform.organization", id="home", capabilityVersion="1.0.0")
print("PASS", os.environ["FP_TARGET"], "initial settings and provider grants")

# Restore the previous shape and verify both upgrade paths without a live credential.
files = [Path("/owner",role,"gateway.json") for role in ("app","admin")]
audit = Path("/owner/audit/trust.json")
current = json.loads(audit.read_text())
assert current["owner-app"]["scopes"] == ["audit:own-diagnoses"]
assert set(current["owner-admin"]["scopes"]) == {"audit:read","audit:diagnosis","audit:own-diagnoses"}
prior = json.loads(files[0].read_text())
expected = prior.pop("audit")
assert expected["key"] == prior["sessionKey"]
files[0].write_text(json.dumps(prior))
del current["owner-app"]
current["owner-admin"]["scopes"] = ["audit:read"]
audit.write_text(json.dumps(current))
subprocess.run(["python","/configure.py","audit-writers"],check=True)
assert json.loads(files[0].read_text())["audit"] == expected
current = json.loads(audit.read_text())
assert current["owner-app"]["scopes"] == ["audit:own-diagnoses"]
assert set(current["owner-admin"]["scopes"]) == {"audit:read","audit:diagnosis","audit:own-diagnoses"}
current["owner-admin"]["scopes"].remove("audit:diagnosis")
audit.write_text(json.dumps(current))
subprocess.run(["python","/configure.py","audit-writers"],check=True)
assert "audit:diagnosis" not in json.loads(audit.read_text())["owner-admin"]["scopes"]
print("PASS",os.environ["FP_TARGET"],"diagnosis trust upgrade preserves scoped and withdrawn authority")
# Authorization has a writer key of its own, also in an installation from before PRD 0100, and a second run keeps it.
writer, name = Path("/owner/authorization/audit.key"), "owner-authorization-audit"
first = writer.read_bytes()
writer.unlink()
for file in (Path("/owner/operator",name+".pem"), Path("/owner/operator",name+".pub"), Path("/owner/audit",name+".pub")): file.unlink(missing_ok=True)
older = json.loads(audit.read_text())
del older[name]
audit.write_text(json.dumps(older))
subprocess.run(["python","/configure.py","audit-writers"],check=True)
created = writer.read_bytes()
assert created != first and json.loads(audit.read_text())[name] == {"keys":{"default":f"/run/fp/{name}.pub"},"scopes":["audit:write"]}
subprocess.run(["python","/configure.py","audit-writers"],check=True)
assert writer.read_bytes() == created and writer.stat().st_gid == 999 and writer.stat().st_mode & 0o007 == 0
assert subprocess.check_output(["openssl","pkey","-in",writer,"-pubout"]) == Path("/owner/audit",name+".pub").read_bytes()
print("PASS",os.environ["FP_TARGET"],"Authorization gains its Audit writer key once")
# Each fp_auth has the public key of its own Gateway, also in an installation from before this file.
keys = {"fp-auth":"owner-app","admin-auth":"owner-admin"}
for upgraded in (False,True):
    if upgraded:
        for service in keys: Path("/owner",service,"gateway.pub").unlink()
        subprocess.run(["python","/configure.py","audit-writers"],check=True)
    for service, gateway in keys.items():
        installed = Path("/owner",service,"gateway.pub")
        assert installed.read_bytes() == Path("/owner/operator",f"{gateway}.pub").read_bytes()
        config = json.loads(Path("/owner",gateway.removeprefix("owner-"),"gateway.json").read_text())
        private = Path("/owner",gateway.removeprefix("owner-"),Path(config["sessionKey"]["privateKeyFile"]).name)
        signing = subprocess.check_output(["openssl","pkey","-inform","DER","-in",private,"-pubout"])
        assert signing == installed.read_bytes(), "the Gateway signs with another key"
        assert installed.stat().st_gid == 999 and installed.stat().st_mode & 0o040, "fp_auth cannot read the key"
print("PASS",os.environ["FP_TARGET"],"each credential provider knows the key of its Gateway, also after an update")
trust = Path("/owner/identity/trust.json")
server = "identity:administer-server-provider-policy"
save = {f:json.loads(f.read_text()) for f in [*files,trust]}
def upgrade():
    subprocess.run(["python","/generate.py","upgrade-sign-in-policy"],check=True)
for path in files:
    prior = json.loads(path.read_text())
    assert prior.pop("localProviderId") == "fp_auth"
    path.write_text(json.dumps(prior))
prior = json.loads(trust.read_text())
assert [who for who,entry in prior.items() if server in entry["scopes"]] == ["owner-accounts"]
prior["owner-accounts"]["scopes"].remove(server)
trust.write_text(json.dumps(prior))
attrs = {f:(f.stat().st_uid,f.stat().st_gid,f.stat().st_mode) for f in save}
upgrade()
upgrade()
for f,expected in save.items():
    assert json.loads(f.read_text())==expected
    assert (f.stat().st_uid,f.stat().st_gid,f.stat().st_mode)==attrs[f]
prior["owner-accounts"]["scopes"].remove("identity:administer-provider-policy")
trust.write_text(json.dumps(prior))
upgrade()
assert json.loads(trust.read_text())==prior
print("PASS",os.environ["FP_TARGET"],"sign-in upgrade preserves the provider configuration, file permissions and withdrawn authority")
trust.write_text(json.dumps(save[trust]))

# The same step provisions new installations and those whose administrative
# Gateway previously had no workload client. It grants no user permissions.
admin = Path("/owner/admin")
app = Path("/owner/app")
original = json.loads((admin / "gateway.json").read_text())
client = admin / "settings-client.pem"
workspace = (app / "client.pem").read_bytes()
def configure():
    subprocess.run(["python","/configure.py","settings-gateway"],check=True)
configure()
transport = {"workloadCaFile":"/run/fp/ca.crt","workloadClientIdentityFile":"/run/fp/settings-client.pem"}
if os.environ["FP_TARGET"] == "helm":
    transport["workloadDomain"] = "fp-workloads.svc.cluster.local"
assert json.loads((admin / "gateway.json").read_text()) == original | transport
assert (client.stat().st_uid,client.stat().st_gid,client.stat().st_mode & 0o777) == (1000,999,0o640)
def public(path):
    return subprocess.check_output(["openssl","pkey","-in",path,"-pubout"],stderr=subprocess.DEVNULL)
assert public(client) != public(app / "client.pem")
verify = ["openssl","verify","-CAfile",str(admin/"ca.crt"),"-purpose"]
subprocess.run([*verify,"sslclient",client],capture_output=True,check=True)
assert subprocess.run([*verify,"sslserver",client],capture_output=True).returncode != 0
installed = client.read_bytes()
configure()
assert client.read_bytes() == installed and (app / "client.pem").read_bytes() == workspace
assert json.loads(Path("/owner/operator/policy.json").read_text()) == policy
print("PASS", os.environ["FP_TARGET"], "independent administrative client, client-only certificate and repeat startup")

# PRD 0102: one key of its own for the Registry's permission reports, kept on a repeated start.
def permission_events():
    subprocess.run(["python","/configure.py","permission-events"],check=True)
    return (Path("/owner/registry/authorization.key").read_bytes(),
            json.loads(Path("/owner/authorization/trust.json").read_text()))
before = json.loads(Path("/owner/authorization/trust.json").read_text())
first = permission_events()
reporter = first[1]["owner-registry-authorization"]
assert reporter["scopes"] == ["authorization:permission-lifecycle"], reporter
assert {name:entry for name,entry in first[1].items() if name != "owner-registry-authorization"} == \
    {name:entry for name,entry in before.items() if name != "owner-registry-authorization"}
assert permission_events() == first
print("PASS", os.environ["FP_TARGET"], "the Registry's key for permission reports has one scope and stays on a repeated start")

# A long-lived installation must be able to renew this client along with the other leaves.
key = public(client)
check = subprocess.check_output(["python", "/certificates.py", "check", "1"], text=True)
assert "ca/admin-client/tls.crt" in check
subprocess.run(["python", "/certificates.py", "reissue", "91"], check=True)
renewed = client.read_bytes()
assert installed != renewed and public(client) == key
assert (client.stat().st_uid,client.stat().st_gid,client.stat().st_mode & 0o777) == (1000,999,0o640)
subprocess.run([*verify,"sslclient",client],capture_output=True,check=True)
assert subprocess.run([*verify,"sslserver",client],capture_output=True).returncode != 0
configure()
assert client.read_bytes() == renewed
print("PASS", os.environ["FP_TARGET"], "renewed administrative certificate with existing private key and client-only usage")

# PRD 0100: the private listener for calls between applications, on initial install and when upgrading. Its key can ask
# Authorization about such calls and nothing else, and no other principal can.
gateway, bundle = app / "gateway.json", app / "services.pem"
authorization = Path("/owner/authorization/trust.json")
before = {path: json.loads(path.read_text()) for path in (gateway, authorization, trust)}
administrative = (admin / "gateway.json").read_text()
def services():
    subprocess.run(["python","/configure.py","services-gateway"],check=True)
services()
assert json.loads(gateway.read_text()) == before[gateway] | {
    "serviceKey": {"issuer":"owner-services","keyId":"default","privateKeyFile":"/run/fp/owner-services.key"},
    "servicesIdentityFile": "/run/fp/services.pem"}
assert (admin / "gateway.json").read_text() == administrative
assert json.loads(authorization.read_text()) == before[authorization] | {
    "owner-services": {"keys":{"default":"/run/fp/owner-services.pub"},"scopes":["authorization:service-gateway"]}}
expected = json.loads(json.dumps(before[trust]))
expected["owner-app"]["scopes"].append("identity:delegate-on-behalf")
assert json.loads(trust.read_text()) == expected
signing = subprocess.check_output(["openssl","pkey","-inform","DER","-in",app / "owner-services.key","-pubout"])
assert signing == Path("/owner/authorization/owner-services.pub").read_bytes() == Path("/owner/operator/owner-services.pub").read_bytes()
assert signing != Path("/owner/operator/owner-app.pub").read_bytes()
for path in (bundle, app / "owner-services.key", gateway):
    assert (path.stat().st_uid,path.stat().st_gid,path.stat().st_mode & 0o777) == (1000,999,0o640), path
subprocess.run([*verify,"sslserver",bundle],capture_output=True,check=True)
assert subprocess.run([*verify,"sslclient",bundle],capture_output=True).returncode != 0
names = subprocess.check_output(["openssl","x509","-in",bundle,"-noout","-ext","subjectAltName"],text=True).split("\n")[1].replace(" ","")
assert names == "DNS:gateway-services" + (",DNS:gateway-services.fuzzypeanut-system.svc.cluster.local" if os.environ["FP_TARGET"] == "helm" else "")
# An interrupted run is completed with the same key.
gateway.write_text(json.dumps(before[gateway]))
services()
assert json.loads(gateway.read_text())["serviceKey"]["issuer"] == "owner-services"
assert subprocess.check_output(["openssl","pkey","-inform","DER","-in",app / "owner-services.key","-pubout"]) == signing
# A permission that the operator withdrew stays withdrawn.
trust.write_text(json.dumps(before[trust]))
authorization.write_text(json.dumps(before[authorization]))
installed = bundle.read_bytes()
services()
assert json.loads(trust.read_text()) == before[trust] and json.loads(authorization.read_text()) == before[authorization]
assert bundle.read_bytes() == installed
subprocess.run(["python", "/certificates.py", "reissue", "91"], check=True)
assert bundle.read_bytes() != installed and public(bundle) == public("/owner/ca/gateway-services/tls.key")
subprocess.run([*verify,"sslserver",bundle],capture_output=True,check=True)
print("PASS", os.environ["FP_TARGET"], "private listener for calls: its own certificate and key, least trust, upgrade, interruption and renewal")
CHECK
done
