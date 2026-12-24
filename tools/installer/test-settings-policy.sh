#!/usr/bin/env bash
# PRD 0066 S-5. Exercise the real first-install generators with disposable secrets.
set -euo pipefail
cd "$(dirname "$0")/../.."
python=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
for target in compose helm; do
    docker run --rm -i --network none --tmpfs /owner -e FP_TARGET="$target" -e FP_BOOTSTRAP_GATEWAY_CLIENT=1 \
        -v "$PWD/components/deploy/owner-dev-secrets.py:/generate.py:ro" \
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

# Restore the previous shape and verify both upgrade paths without a live credential.
files = [Path("/owner",role,"gateway.json") for role in ("app","admin")]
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
CHECK
done
