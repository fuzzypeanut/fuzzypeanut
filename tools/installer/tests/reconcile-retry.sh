#!/usr/bin/env bash
# The installer's own reconcile_connected against a stand-in controller: a brief Registry outage and an engine
# that answers late are retried, an outage that lasts is reported, and any other refusal is not tried again. The same
# for source_install, which submits an application to the Registry.
set -euo pipefail
cd "$(dirname "$0")/../../.."
source <(sed -n '/^reconcile_connected() {$/,/^}$/p' tools/installer/suite.sh)
declare -F reconcile_connected >/dev/null
fp_target=compose FP_ORGANIZATION=fixture
calls=$(mktemp)
trap 'rm -f "$calls"' EXIT
pause=0
sleep() { SECONDS=$((SECONDS + pause)); }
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
# An engine that takes long each time does not hold the other applications for five attempts.
pause=70
check 9 ADAPTER_UNAVAILABLE 1 3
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

# An installation that the Registry cannot take for a moment is submitted again, under the same request.
source <(sed -n '/^source_install() {$/,/^}$/p' tools/installer/suite.sh)
declare -F source_install >/dev/null
source_name=local state=$work/install
mkdir -p "$state"
echo administrator >"$state/administrator"
sleep() { echo "$1" >>"$work/pauses"; }
say() { printf '==> %s\n' "$*"; }
fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }
done_stage() { [[ -f "$state/$1" ]]; }
mark() { mkdir -p "$(dirname "$state/$1")"; printf '%s\n' "${2:-done}" >"$state/$1"; }
operator_inputs() { :; }
prepare_image() { :; }
source_version() { echo 1.0.0; }
architecture() { echo amd64; }
record_workload() { :; }
registry() {
    [[ $1 == source-install ]] || { echo '{"state":"active","fence":"fence"}'; return; }
    echo "$*" >>"$calls"
    echo 'level=warning msg="a warning of Compose"' >&2
    (( $(wc -l <"$calls") > failures )) || { echo "$code" >&2; return 1; }
    echo '{"state":"queued"}'
}
check() {
    local failures=$1 code=$2 expected=$3 attempts=$4 status=0
    rm -rf "$state/request" "$state/active"
    : >"$calls"
    : >"$work/pauses"
    ( set -e; source_install files --replacement staged approved ) >"$work/out" 2>&1 || status=$?
    [[ $status == "$expected" && $(wc -l <"$calls") == "$attempts" && $(wc -l <"$work/pauses") == "$((attempts - 1))" &&
        $(sort -u "$calls" | wc -l) == 1 && $(grep -c 'Trying again in 5 seconds' "$work/out") == "$((attempts - 1))" ]] ||
        { echo "$code after $failures failures: status $status, $(wc -l <"$calls") attempts" >&2; cat "$work/out" >&2; exit 1; }
    grep -q -- "$(cat "$state/request/files") local org.fuzzypeanut.files 1.0.0 amd64 --replacement staged approved" "$calls"
    if [[ $status == 0 ]]; then done_stage active/files; else
        ! done_stage active/files
        grep -qx "$code" "$work/out"
        grep -qx 'Error: The Registry refused to install files.' "$work/out"
    fi
}
check 0 none 0 1
check 2 CATALOG_UNAVAILABLE 0 3
check 9 CATALOG_UNAVAILABLE 1 3
check 1 ARTIFACT_MISMATCH 1 1
check 1 'SOURCE_CATALOG_UNAVAILABLE' 1 1
echo 'PASS an installation is submitted again while the Registry is not available, and a refusal is not'
