#!/usr/bin/env bash
# Seven-application replacement parity (PRD 0061; PRD 0020) on a disposable Restricted K3s node in Docker. Installs the
# suite of this checkout with FP_TARGET=helm, seeds records in all seven applications, and updates to the checkout
# FP_TEST_TARGET, whose compat/suite.json must give every application another version. Every application must then run
# another signed release in another Pod with its records intact, open in the Shell, follow the server appearance, and
# survive disablement and re-enablement; rollback must return the earlier releases with the same records.
# Destroys the node and installation it creates.
#
#   FP_HOME=... FP_TEST_BROWSER_IMAGE=... FP_TEST_TARGET=CHECKOUT replacement.sh
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
export FP_HOME=${FP_HOME:?Set FP_HOME to a disposable directory}
target=${FP_TEST_TARGET:?Set FP_TEST_TARGET to a committed checkout that changes all seven application versions}
browser_image=${FP_TEST_BROWSER_IMAGE:?Build components/shell/tests/Dockerfile and set FP_TEST_BROWSER_IMAGE}
evidence=${FP_EVIDENCE:-$FP_HOME-evidence}
node=${FP_TEST_NODE:-fp-ci-k3s}
app_port=${FP_APP_PORT:-8443}
admin_port=${FP_ADMIN_PORT:-8444}
browser_app_port=$app_port
browser_admin_port=$admin_port
suite=tools/installer/suite.sh
applications=(contacts calendar mail documents spreadsheets presentations files)
mkdir -p "$evidence"
work=$(mktemp -d)
chmod 0755 "$work"
results="$evidence/replacement.txt"
pass() { printf 'PASS %s\n' "$*" | tee -a "$results"; }
measure() { printf 'MEASURE %s\n' "$*" | tee -a "$results"; }
fail() { printf 'FAIL %s\n' "$*" | tee -a "$results" >&2; exit 1; }
# shellcheck source=tools/installer/tests/browser.sh
source tools/installer/tests/browser.sh
# shellcheck source=tools/installer/tests/withhold.sh
source tools/installer/tests/withhold.sh
browser() {
    browser_run -e FP_APP_ORIGIN="https://fp-app.localhost:$app_port" -e FP_ADMIN_ORIGIN="https://fp-admin.localhost:$admin_port" \
        -e FP_ORGANIZATION=household -v "$work:/state" -v "$evidence:/evidence" \
        -v "$PWD/tools/installer/tests/suite-browser.mjs:/fixture-test/test.mjs:ro" -- \
        /fixture-test/test.mjs "$@" | tee -a "$results"
}
forwarder=
forward() {
    [[ -z "$forwarder" ]] || { kill "$forwarder" 2>/dev/null || true; wait "$forwarder" 2>/dev/null || true; }
    bash "$suite" forward >"$work/forward.log" 2>&1 &
    forwarder=$!
    for _ in $(seq 1 30); do
        curl -sk --max-time 2 -o /dev/null "https://127.0.0.1:$app_port/" &&
            curl -sk --max-time 2 -o /dev/null "https://127.0.0.1:$admin_port/" && return
        sleep 1
    done
    cat "$work/forward.log" >&2
    return 1
}
cleanup() {
    local status=$?
    if [[ $status != 0 ]]; then
        # The node is removed below, so keep what explains the failure. The logs hold no credentials by design.
        { docker exec "$node" kubectl get pods -A -o wide
          docker exec "$node" sh -c 'for pod in $(kubectl -n fuzzypeanut-system get pods -o name); do
              echo "== $pod"; kubectl -n fuzzypeanut-system logs "$pod" --tail 60 --all-containers; done'
        } >"$evidence/diagnostics.txt" 2>&1 || true
    fi
    [[ -z "$forwarder" ]] || kill "$forwarder" 2>/dev/null || true
    docker rm -f "$node" >/dev/null 2>&1 || true
}
trap cleanup EXIT
bash tools/installer/tests/k3s-node.sh "$node" "$work/kubeconfig"
export KUBECONFIG=$work/kubeconfig FP_TARGET=helm FP_CTR="docker exec -i $node ctr"
# One line for each application: its signed version, package digest and image, and the Pods that run in fp-workloads.
releases() {
    local app
    for app in "${applications[@]}"; do
        printf '%s %s %s\n' "$app" \
            "$(jq -er '"\(.version.version) \(.version.manifest.digest)"' "$FP_HOME/runtime/operator/source-entries/$app.json")" \
            "$(sed -n 5p "$FP_HOME/state/workload-$app")"
    done
}
pods() {
    kubectl -n fp-workloads get pods --field-selector=status.phase=Running -o json |
        jq -r '.items[] | select(.metadata.deletionTimestamp == null) | .metadata.uid' | sort
}
ready() {
    local count=0
    for _ in $(seq 1 90); do
        count=$(kubectl -n fp-workloads get deployments -l fuzzypeanut.io/installation -o json |
            jq '[.items[] | select((.status.readyReplicas // 0) >= 1)] | length')
        [[ "$count" == 7 ]] && return
        sleep 2
    done
    fail "$count of seven applications are ready"
}

run_withheld "$work/install.out" bash "$suite" install
forward
install -m 0600 "$FP_HOME/runtime/credentials/enrollment-invitation" "$work/enrollment-invitation"
browser enroll
browser apps
browser seed
browser verify
ready
old=$(cat "$FP_HOME/tag")
releases | tee "$evidence/releases-before.txt"
pods >"$work/pods-before"

started=$(date +%s)
bash "$target/$suite" update | tee "$evidence/update.out"
measure "update $old -> $(cat "$FP_HOME/tag") with seven replacements: $(( $(date +%s) - started )) s"
ready
releases | tee "$evidence/releases-after.txt"
pods >"$work/pods-after"
rebuilt=()
for app in "${applications[@]}"; do
    grep -q "^    $app -> " "$evidence/update.out" || fail "$app was not replaced"
    read -r _ version digest image < <(grep "^$app " "$evidence/releases-before.txt")
    read -r _ new_version new_digest new_image < <(grep "^$app " "$evidence/releases-after.txt")
    [[ "$version" != "$new_version" && "$digest" != "$new_digest" ]] || fail "$app still runs its earlier release"
    # A release that only bumps its version keeps its image; say which ones also changed their server code.
    [[ "$image" == "$new_image" ]] || rebuilt+=("$app")
done
[[ -z "$(comm -12 "$work/pods-before" "$work/pods-after")" ]] || fail 'an application Pod survived its replacement'
[[ "$(kubectl get namespace fp-workloads -o jsonpath='{.metadata.labels.pod-security\.kubernetes\.io/enforce}')" == restricted ]]
pass 'all seven applications run another signed version and package in new Pods under Restricted Pod Security'
measure "${#rebuilt[@]} of the seven also run another server image: ${rebuilt[*]}"
forward
browser signin
browser verify
browser apps
browser settings
pass 'after the replacement every record is intact, every application opens and the server appearance still governs the Shells'
for app in "${applications[@]}"; do browser replaced "$app"; done
browser verify
pass 'every replacement was disabled and re-enabled by the administrator with its records intact'

started=$(date +%s)
bash "$target/$suite" rollback
measure "rollback to $old: $(( $(date +%s) - started )) s"
[[ "$(cat "$FP_HOME/tag")" == "$old" ]]
ready
releases >"$evidence/releases-rollback.txt"
cmp "$evidence/releases-before.txt" "$evidence/releases-rollback.txt" || fail 'rollback did not restore the earlier releases'
forward
browser signin
browser verify
browser apps
pass 'rollback restored the seven earlier releases with their records'
echo 'PASS seven-application replacement parity on Restricted K3s' | tee -a "$results"
