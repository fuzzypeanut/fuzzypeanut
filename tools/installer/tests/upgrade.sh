#!/usr/bin/env bash
# Upgrade qualification on a disposable machine (hosted CI runner): install the suite from an earlier revision,
# enroll and seed synthetic data with that revision's own browser test, update to this checkout, verify the data and
# every application, then roll back and verify the earlier revision with its data again.
#
#   FP_HOME=... FP_TEST_BROWSER_IMAGE=... upgrade.sh BASE_REVISION
#
# Destroys the installation it creates; never run it against an installation you want to keep.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
base=${1:?Usage: upgrade.sh BASE_REVISION}
export FP_HOME=${FP_HOME:?Set FP_HOME to a disposable directory}
evidence=${FP_EVIDENCE:-$FP_HOME-evidence}
browser_image=${FP_TEST_BROWSER_IMAGE:?Build components/shell/tests/Dockerfile and set FP_TEST_BROWSER_IMAGE}
mkdir -p "$evidence"
results="$evidence/upgrade.txt"
work=$(mktemp -d)
chmod 0755 "$work"
pass() { printf 'PASS %s\n' "$*" | tee -a "$results"; }
measure() { printf 'MEASURE %s\n' "$*" | tee -a "$results"; }
browser() {
    local checkout=$1
    shift
    docker run --rm --network host --shm-size 512m --user "$(id -u):$(id -g)" -e HOME=/tmp \
        --add-host fp-app.localhost:127.0.0.1 --add-host fp-admin.localhost:127.0.0.1 \
        -e FP_APP_ORIGIN=https://fp-app.localhost:8443 -e FP_ADMIN_ORIGIN=https://fp-admin.localhost:8444 \
        -e FP_ORGANIZATION=household -v "$work:/state" -v "$evidence:/evidence" \
        -v "$checkout/tools/installer/tests/suite-browser.mjs:/fixture-test/test.mjs:ro" --entrypoint node "$browser_image" \
        /fixture-test/test.mjs "$@" | tee -a "$results"
}

old=$(git rev-parse --short=12 "$base")
new=$(git rev-parse --short=12 HEAD)
[[ "$old" != "$new" ]] || { echo 'The base revision is this checkout; there is nothing to upgrade.' >&2; exit 2; }
earlier="$work/earlier"
git worktree add --detach "$earlier" "$base" >/dev/null
trap 'git worktree remove --force "$earlier" >/dev/null 2>&1 || true' EXIT

started=$(date +%s)
bash "$earlier/tools/installer/suite.sh" install >"$work/install.out"
measure "install of $old: $(( $(date +%s) - started )) s"
install -m 0600 "$FP_HOME/runtime/credentials/enrollment-invitation" "$work/enrollment-invitation"
browser "$earlier" enroll
browser "$earlier" seed
pass "installed $old, enrolled the administrator and seeded synthetic data with that revision's browser test"
# A disposable runner holds two complete builds only if the first build's cache is reclaimed (never on a real host).
if [[ ${FP_CI_RECLAIM_BUILD_CACHE:-} == 1 ]]; then docker builder prune -af >/dev/null; df -h "$FP_HOME" | tail -1; fi

started=$(date +%s)
bash tools/installer/suite.sh update | tee "$work/update.out"
measure "update $old -> $new: $(( $(date +%s) - started )) s"
[[ $(cat "$FP_HOME/tag") == "$new" ]]
grep -q "Updated to $new" "$work/update.out"
bash tools/installer/suite.sh health
browser "$PWD" signin
browser "$PWD" apps
browser "$PWD" verify
pass "update to $new kept the account and the seeded data, and every application opens"
bash tools/installer/suite.sh update | grep -q 'Already up to date'
pass 'rerunning update on an updated installation changed nothing'

bash tools/installer/suite.sh rollback | tee "$work/rollback.out"
[[ $(cat "$FP_HOME/tag") == "$old" ]]
bash "$earlier/tools/installer/suite.sh" health
browser "$earlier" signin
browser "$earlier" verify
pass "rollback returned the installation to $old with the account and data from before the update"
echo 'PASS complete-suite upgrade and rollback qualification' | tee -a "$results"
