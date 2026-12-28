#!/usr/bin/env bash
# The installer's own check for installed applications that do not run, against stand-ins for the Registry, the
# controller and the workloads: install starts a missing one again or fails with its name, and one that was disabled,
# uninstalled or has no service is not missing. Also that start reaches every further plugin.
set -euo pipefail
cd "$(dirname "$0")/../../.."
for name in installed_workloads missing_applications application_names ensure_applications finish reconcile_connected reconcile_applications; do
    source <(sed -n "/^$name() {/,/^}$/p" tools/installer/suite.sh | sed "/^$name() {.*}$/q")
    declare -F "$name" >/dev/null
done
export fp_target=compose FP_ORGANIZATION=fixture FP_SUITE_TAG=fixture
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
state=$work/state
mkdir "$state"
apps=(contacts)
printf 'f\nhost\n1\nidentity\nimage\n' >"$state/workload-contacts"
# Each attempt to start something takes 250 seconds.
say() { SECONDS=$((SECONDS + 250)); }
sleep() { :; }
platform_logs() { :; }
observe_running() { :; }
follow_workloads() { :; }
prepare_image() { :; }
fail() { printf '%s\n' "$*" >&2; exit 1; }
registry() {
    [[ ! -e "$work/no-registry" ]] || return 1
    echo listed >>"$work/listed"
    jq -n --argjson without "$([[ -e "$work/disabled" && $(wc -l <"$work/listed") -gt 1 ]] && echo '"2"' || echo null)" '
        {installations: [["1", "org.fuzzypeanut.contacts"], ["2", "org.fuzzypeanut.mail"], ["3", "net.example.ledger"]]
        | map({requestId: .[0], fence: "f", pluginId: .[1]} | select(.requestId != $without))}'
}
workload_host() { printf '%s' "$2"; }
workload_ready() { [[ ! -e "$work/missing-$1" ]]; }
# Like docker compose exec, it reads all of standard input and can warn on every call.
controller() {
    cat >/dev/null
    echo 'level=warning msg="the attribute `version` is obsolete"' >&2
    case $1 in
      inspect-handoff)
        case $(cat "$work/handoff" 2>/dev/null) in
          denied) echo HANDOFF_DENIED >&2; return 1 ;;
          unavailable) echo HANDOFF_UNAVAILABLE >&2; return 1 ;;
          frontend) echo '{"workloads":{}}' ;;
          garbled) echo 'warning {"workloads":{}}' ;;
          *) echo '{"workloads":{"api":"image"}}' ;;
        esac ;;
      reconcile-connected)
        echo "$4" >>"$work/reconciled"
        [[ -e "$work/broken" ]] || rm -f "$work/missing-$4" ;;
    esac
}
check() {
    local name=$1 expected=$2 reconciled=$3 status=0
    : >"$work/reconciled"
    : >"$work/listed"
    ( ensure_applications ) 2>"$work/err" </dev/null || status=$?
    [[ $status == "$expected" && "$(paste -sd' ' "$work/reconciled")" == "$reconciled" ]] ||
        { echo "$name: status $status, reconciled: $(paste -sd' ' "$work/reconciled")" >&2; cat "$work/err" >&2; exit 1; }
}
check 'all run' 0 ''
touch "$work/missing-1" "$work/missing-3"
[[ "$(missing_applications | application_names)" == 'contacts, net.example.ledger' ]]
# Each is started, and confirmed once it runs.
check 'two are missing' 0 '1 3 1 3'
touch "$work/missing-2" "$work/broken"
# Ten minutes allow three attempts.
check 'one stays missing' 1 '2 2 2'
grep -q '^Installed but not running: mail\.' "$work/err"
for handoff in unavailable garbled denied; do
    echo "$handoff" >"$work/handoff"
    check "still listed, $handoff" 1 '2 2 2'
done
echo frontend >"$work/handoff"
check 'a plugin without a service' 0 ''
echo denied >"$work/handoff"
touch "$work/disabled"
check 'disabled meanwhile' 0 ''
rm "$work/disabled"
touch "$work/no-registry"
check 'the list is unavailable' 1 ''
grep -q 'could not be listed' "$work/err"
rm "$work/no-registry" "$work/broken" "$work/missing-2"
: >"$work/reconciled"
reconcile_applications 2>/dev/null </dev/null
[[ "$(paste -sd' ' "$work/reconciled")" == '1 2 3' ]] ||
    { echo "start reconciled only: $(paste -sd' ' "$work/reconciled")" >&2; exit 1; }
# start, restore and rollback end with this line.
[[ "$(finish 'Restore complete' . </dev/null)" == 'Restore complete.' ]]
touch "$work/missing-2"
status=0
finish 'Restore complete' . >"$work/out" 2>&1 </dev/null || status=$?
[[ $status == 75 && "$(cat "$work/out")" == 'Error: Restore complete, but these applications are not running: mail. To start them: bash tools/installer/suite.sh start' ]] ||
    { echo "restore with a stopped application: status $status" >&2; cat "$work/out" >&2; exit 1; }
rm "$work/missing-2"
touch "$work/no-registry"
if finish 'Restore complete' . >"$work/out" 2>&1 </dev/null; then echo 'restore succeeded without a list' >&2; exit 1; fi
grep -q 'could not be listed' "$work/out"
rm "$work/no-registry"
echo 'PASS start and restore end with an error that names an application that does not run'
echo 'PASS install starts a missing application again or names it, a disabled one is not missing, and start reaches every plugin'
