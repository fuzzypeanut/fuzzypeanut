#!/usr/bin/env bash
# PRD 0066 S-9. Audit accepts a principal only when its trust lists it and its database admitted the key.
# Runs the real owner-dev.sh and generators on disposable secrets; a stub records what would reach Compose.
set -euo pipefail
cd "$(dirname "$0")/../../.."
root=$(mktemp -d)
python=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
# The generators run as root, and a directory that they made can only be emptied by root.
cleanup() {
    docker run --rm --network none -v "$root:/work" --entrypoint sh "$python" -c 'rm -rf /work/owner/*'
    rm -rf -- "$root"
}
trap cleanup EXIT
mkdir "$root/bin" "$root/tree"
cp components/identity/Dockerfile "$root/tree/Dockerfile"
export FP_OWNER_DEV_SECRETS_DIR="$root/owner" FP_TEST_CALLS="$root/calls" FP_TEST_TREE="$root/tree"
FP_TEST_DOCKER=$(command -v docker)
FP_TEST_PIN=$(jq -er '.components[] | select(.image == "fp-auth") | .commit' compat/suite.json)
export FP_TEST_DOCKER FP_TEST_PIN
cat >"$root/bin/docker" <<'STUB'
#!/usr/bin/env bash
# Only the isolated generators run. Nothing here may reach a real owner-dev project.
case "$*" in
    "run --rm --network none "*) exec "$FP_TEST_DOCKER" "$@" ;;
    compose*"audit workload-key admit "*) printf '%s\n' "${@: -2:1}" >>"$FP_TEST_CALLS" ;;
    compose*" create-user "*) echo 8f9e3c0c-8a29-4d39-9a8e-111111111111 ;;
    "network inspect "*) exit 1 ;;
    "image inspect "* | "buildx version" | build\ * | compose\ * | "run --rm --network fuzzypeanut-owner-dev_postgres "*) ;;
    *) echo "Unexpected docker call: $*" >&2; exit 97 ;;
esac
STUB
cat >"$root/bin/git" <<'STUB'
#!/usr/bin/env bash
case "$*" in
    *rev-parse*) printf '%s\n' "$FP_TEST_PIN" ;;
    *archive*) tar -c -C "$FP_TEST_TREE" . ;;
esac
STUB
chmod +x "$root/bin/docker" "$root/bin/git"
owner_dev() {
    : >"$FP_TEST_CALLS"
    PATH="$root/bin:$PATH" bash components/deploy/owner-dev.sh "$1" >"$root/output" 2>&1 ||
        { cat "$root/output" >&2; echo "owner-dev.sh $1 failed" >&2; exit 1; }
}
controller=separate
if grep -qE '^ +FP_WORKLOAD_CA_KEY_FILE:' components/deploy/owner-dev.compose.yaml; then controller=enrolls; fi
# Only root or the service group can read the generated files.
inputs() {
    docker run --rm -i --network none -v "$FP_OWNER_DEV_SECRETS_DIR:/owner" "$python" python -B - "$1" "$controller" <<'INPUTS'
import json
from pathlib import Path
import sys

trust, app = (Path("/owner", name) for name in ("audit/trust.json", "app/gateway.json"))
entries, gateway = json.loads(trust.read_text()), json.loads(app.read_text())
if sys.argv[1] == "previous":
    # Before Settings access: no Audit peer, trust entry or admission for the app Gateway.
    del gateway["audit"], entries["owner-app"]
    app.write_text(json.dumps(gateway))
    trust.write_text(json.dumps(entries))
    Path("/owner/audit-settings-history").unlink(missing_ok=True)
else:
    assert gateway["audit"]["key"] == gateway["sessionKey"]
    assert entries["owner-app"]["scopes"] == ["audit:own-diagnoses"]
    # The controller uses its Audit key only to admit the writer keys of workloads it enrolls. It enrolls none without
    # the workload CA key, which owner-dev does not give it, so the key must then stay out of Audit's database.
    print(*sorted(set(entries) - (set() if sys.argv[2] == "enrolls" else {"owner-controller"})), sep="\n")
INPUTS
}
admitted() { sort -u "$FP_TEST_CALLS"; }

owner_dev bootstrap
inputs trusted >"$root/trusted"
diff "$root/trusted" <(admitted) || { echo 'FAIL bootstrap: trusted and admitted Audit principals differ' >&2; exit 1; }
echo 'PASS a new owner-dev installation admits exactly the Audit principals it uses'

for path in start update; do
    inputs previous
    owner_dev "$path"
    inputs trusted >"$root/trusted"
    diff <(grep -vx owner-admin "$root/trusted") <(admitted) ||
        { echo "FAIL $path: trusted and admitted Audit principals differ" >&2; exit 1; }
    # Audit refuses to admit a withdrawn key again, so a repeated attempt would block every later start.
    owner_dev "$path"
    if grep -qx owner-app "$FP_TEST_CALLS"; then echo "FAIL $path admits owner-app again" >&2; exit 1; fi
    echo "PASS an earlier owner-dev installation gains Settings access once through $path"
done
