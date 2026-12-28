#!/usr/bin/env bash
# The installer's own check for installed applications that do not run, against stand-ins for the Registry, the
# controller and the workloads: install starts a missing one again or fails with its name, and one that was disabled,
# uninstalled or has no service is not missing. Also that start reaches every further plugin.
set -euo pipefail
cd "$(dirname "$0")/../../.."
for name in installed_workloads missing_applications application_names ensure_applications sort_missing finish reconcile_connected reconcile_applications; do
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
    [[ ! -e "$work/no-registry" ]] || { cat "$work/no-registry" >&2; return 1; }
    echo listed >>"$work/listed"
    jq -n --argjson without "$([[ -e "$work/disabled" && $(wc -l <"$work/listed") -gt 1 ]] && echo '"2"' || echo null)" '
        {installations: [["1", "org.fuzzypeanut.contacts"], ["2", "org.fuzzypeanut.mail"], ["3", "net.example.ledger"]]
        | map({requestId: .[0], fence: "f", pluginId: .[1]} | select(.requestId != $without))}'
}
query_registry() { cat "$work/codes" 2>/dev/null; }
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
ends() { # DESCRIPTION STATUS, with the expected output on standard input
    local status=0
    finish 'Rolled back to 1.0.0' . 'bash /earlier/suite.sh start' >"$work/out" 2>&1 </dev/null || status=$?
    [[ $status == "$2" ]] && diff <(cat) "$work/out" >&2 || { echo "$1: status $status" >&2; exit 1; }
}
ends 'the command of the earlier installer' 75 <<'OUT'
Error: Rolled back to 1.0.0, but these applications are not running: mail. To start them: bash /earlier/suite.sh start
OUT
# start does not help these, and one that waits for input is no failure.
echo '2 INPUT_REQUIRED' >"$work/codes"
ends 'an application that waits for input' 0 <<'OUT'
Waiting for input, so not running: mail (INPUT_REQUIRED). start does not change that; see INSTALL.md, Troubleshooting.
Rolled back to 1.0.0.
OUT
echo '2 RUNNING' >"$work/codes"
ends 'an application that is still being set up' 0 <<'OUT'
Still being set up, so not running yet: mail.
Rolled back to 1.0.0.
OUT
touch "$work/missing-1" "$work/missing-3"
printf '2 EGRESS_BINDING_REQUIRED\n3 DATABASE_PROVISIONING_FAILED/INPUT_REQUIRED\n' >"$work/codes"
ends 'one of each' 75 <<'OUT'
Waiting for input, so not running: mail (EGRESS_BINDING_REQUIRED). start does not change that; see INSTALL.md, Troubleshooting.
Error: Rolled back to 1.0.0, but these applications are not running: contacts. To start them: bash /earlier/suite.sh start. Also, these applications could not be set up: net.example.ledger (DATABASE_PROVISIONING_FAILED/INPUT_REQUIRED). start does not change that; see INSTALL.md, Troubleshooting
OUT
rm "$work"/missing-* "$work/codes"
touch "$work/no-registry"
ends 'a Registry that does not answer' 75 <<'OUT'
Error: Rolled back to 1.0.0, but the installed applications could not be listed. To check them: bash tools/installer/suite.sh health
OUT
echo 'USAGE: fp-registry catalog migrate|trust' >"$work/no-registry"
ends 'an earlier revision without the list' 0 <<'OUT'
Rolled back to 1.0.0.
This revision cannot list its applications, so it is unknown whether all of them run. suite.sh status shows them.
OUT
rm "$work/no-registry"
echo 'PASS start and restore end with an error that names an application that does not run'
echo 'PASS install starts a missing application again or names it, a disabled one is not missing, and start reaches every plugin'
