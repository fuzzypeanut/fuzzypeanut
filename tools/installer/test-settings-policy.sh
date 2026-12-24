#!/usr/bin/env bash
# PRD 0066 S-5. Exercise the real first-install generators with disposable secrets.
set -euo pipefail
cd "$(dirname "$0")/../.."
python=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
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
subprocess.run(["python", "/configure.py", "policy", "home", actor, "members"], check=True)
policy = json.loads(Path("/owner/operator/policy.json").read_text())
ceiling = json.loads(Path("/owner/authorization/ceiling.json").read_text())
actions = {"platform.settings.server.manage", "platform.settings.organization.manage", "platform.settings.diagnose"}
for scope in (ceiling, policy["organization"], policy["members"][actor]["scopes"]):
    assert actions <= set(scope["allow"])
rules = [rule for rule in policy["entitlements"] if rule["action"].startswith("platform.settings.")]
assert len(rules) == len(actions) and {rule["action"] for rule in rules} == actions
for rule in rules:
    assert rule["actorId"] == actor and "groupId" not in rule and rule["effect"] == "allow"
    assert rule["resource"] == dict(organizationId="home", owner="fp.authorization",
                                    type="platform.organization", id="home", capabilityVersion="1.0.0")
print("PASS", os.environ["FP_TARGET"], "initial settings grants")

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
CHECK
done
