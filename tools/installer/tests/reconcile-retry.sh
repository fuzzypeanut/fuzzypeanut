#!/usr/bin/env bash
# The installer's own reconcile_connected against a stand-in controller: a brief Registry outage and an engine
# that answers late are retried, an outage that lasts is reported, and any other refusal is not tried again. Also that
# Kubernetes' observe_running brings back the workload that the controller removed when the Registry did not answer.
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
check 1 'ADAPTER_CLEANUP_FAILED during cleanup after ADAPTER_WORKLOAD_MISMATCH' 0 2
check 9 HANDOFF_DENIED 1 1
check 9 ADAPTER_WORKLOAD_MISMATCH 1 1
source <(sed -n '/^observe_running() {$/,/^}$/p' tools/installer/kubernetes.sh)
workloads=fp-workloads gone=
workload_ready() {
    echo ready >>"$calls"
    [[ "$1" == host && "${*:2}" == 'mail digest tag' && $(grep -c ready "$calls") != "$gone" && $gone != stuck ]]
}
kubectl() { [[ "$*" == '-n fp-workloads get deployment/host' && $gone == stuck ]]; }
observe() { # FAILURES CODE STATUS CALLS
    local failures=$1 code=$2 status=0 # the wait counts as a line too
    : >"$calls"
    observe_running host request fence mail digest tag 2>/dev/null || status=$?
    [[ $status == "$3" && $(paste -sd' ' "$calls") == "$4" ]] ||
        { echo "observation, $code after $failures: status $status, $(paste -sd' ' "$calls")" >&2; exit 1; }
}
observe 0 none 0 'ready call'
observe 2 HANDOFF_UNAVAILABLE 0 'ready call call ready call'
observe 9 HANDOFF_DENIED 1 'ready call call'
gone=2
observe 2 HANDOFF_UNAVAILABLE 0 'ready call call ready call ready call'
gone=stuck
observe 0 none 1 ready
echo 'PASS a brief Registry outage and a late engine are retried during start, and a refusal is not'

# The hold on the controller's repairs is granted before the command goes on, and ends with the command, however it ends.
source <(sed -n '/^repair_hold=$/,/^}$/p' tools/installer/suite.sh)
unset -f sleep
work=$(mktemp -d)
trap 'rm -rf -- "$calls" "$work"' EXIT
state=$work
controller_hold() { sleep 1; echo granted >>"$work/holds"; echo held; cat >/dev/null; echo ended >>"$work/holds"; }
holds() { paste -sd' ' "$work/holds"; }
( hold_repairs; [[ "$(holds)" == granted ]] || echo early >>"$work/holds"; hold_repairs; kill -KILL "$BASHPID" ) || true
for _ in $(seq 1 50); do [[ "$(grep -c ended "$work/holds")" != 2 ]] || break; sleep 0.1; done
[[ "$(sort "$work/holds" | paste -sd' ')" == 'ended ended granted granted' ]] || { echo "holds: $(holds)" >&2; exit 1; }
# An earlier controller does not know the command.
controller_hold() { echo INVALID_COMMAND >&2; return 1; }
began=$SECONDS
hold_repairs 2>"$work/refused"
[[ ! -s "$work/refused" ]] && ((SECONDS - began < 5))
echo 'PASS a command holds the repairs until it ends, and goes on without a controller that knows them'

# A controller that does not answer in time is named; the command goes on.
controller_hold() { cat >/dev/null; }
sleep() { command sleep 0.005; }
( hold_repairs; echo went on ) >"$work/late" 2>&1
[[ "$(cat "$work/late")" == 'Warning: the deployment controller did not answer within a minute.'*'went on' ]]
unset -f sleep
echo 'PASS a controller that does not answer in time is named'
