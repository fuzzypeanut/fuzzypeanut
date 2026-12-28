#!/usr/bin/env bash
# The installer's own reconcile_connected against a stand-in controller: a brief Registry outage and an engine
# that answers late are retried, an outage that lasts is reported, and any other refusal is not tried again.
set -euo pipefail
cd "$(dirname "$0")/../../.."
source <(sed -n '/^reconcile_connected() {$/,/^}$/p' tools/installer/suite.sh)
declare -F reconcile_connected >/dev/null
fp_target=compose FP_ORGANIZATION=fixture
calls=$(mktemp)
trap 'rm -f "$calls"' EXIT
sleep() { :; }
controller() {
    echo call >>"$calls"
    (( $(wc -l <"$calls") > failures )) || { echo "$code" >&2; return 1; }
}
check() {
    local failures=$1 code=$2 expected=$3 attempts=$4 status=0
    : >"$calls"
    reconcile_connected request fence 2>"$calls.err" || status=$?
    [[ $status == "$expected" && $(wc -l <"$calls") == "$attempts" ]] ||
        { echo "$code after $failures failures: status $status, $(wc -l <"$calls") attempts" >&2; exit 1; }
    [[ $status == 0 ]] || grep -qx "$code" "$calls.err"
    rm -f "$calls.err"
}
check 0 none 0 1
check 2 HANDOFF_UNAVAILABLE 0 3
check 9 HANDOFF_UNAVAILABLE 1 5
check 2 ADAPTER_UNAVAILABLE 0 3
check 1 ADAPTER_CREATE_FAILED 0 2
check 1 ADAPTER_START_FAILED 0 2
check 9 ADAPTER_UNAVAILABLE 1 5
check 9 ADAPTER_WORKLOAD_DELETING 0 10
check 20 ADAPTER_WORKLOAD_DELETING 1 15
check 9 HANDOFF_DENIED 1 1
check 9 ADAPTER_WORKLOAD_MISMATCH 1 1
echo 'PASS a brief Registry outage and a late engine are retried during start, and a refusal is not'
