#!/usr/bin/env bash
# The installer's own check for installed applications that do not run, against stand-ins for the Registry, the
# controller and the workloads: install starts a missing one again or fails with its name, and one that was disabled,
# uninstalled or has no service is not missing.
set -euo pipefail
cd "$(dirname "$0")/../../.."
for name in workload_host missing_applications application_names ensure_applications reconcile_connected; do
    source <(sed -n "/^$name() {/,/^}$/p" tools/installer/suite.sh | sed "/^$name() {.*}$/q")
    declare -F "$name" >/dev/null
done
export fp_target=compose FP_ORGANIZATION=fixture
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
say() { :; }
sleep() { :; }
platform_logs() { :; }
observe_running() { :; }
fail() { printf '%s\n' "$*" >&2; exit 1; }
registry() {
    [[ ! -e "$work/no-registry" ]] || return 1
    jq -n '{installations: [["1", "org.fuzzypeanut.contacts"], ["2", "org.fuzzypeanut.mail"], ["3", "net.example.ledger"]]
        | map({requestId: .[0], fence: "f", pluginId: .[1]})}'
}
workload_host() { printf '%s' "$2"; }
workload_ready() { [[ ! -e "$work/missing-$1" ]]; }
# Like docker compose exec, it reads all of standard input.
controller() {
    cat >/dev/null
    case $1 in
      inspect-handoff)
        case $(cat "$work/handoff" 2>/dev/null) in
          denied) echo HANDOFF_DENIED >&2; return 1 ;;
          unavailable) echo HANDOFF_UNAVAILABLE >&2; return 1 ;;
          frontend) echo '{"workloads":{}}' ;;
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
    ( ensure_applications ) 2>"$work/err" </dev/null || status=$?
    [[ $status == "$expected" && "$(paste -sd' ' "$work/reconciled")" == "$reconciled" ]] ||
        { echo "$name: status $status, reconciled: $(paste -sd' ' "$work/reconciled")" >&2; cat "$work/err" >&2; exit 1; }
}
check 'all run' 0 ''
touch "$work/missing-1" "$work/missing-3"
[[ "$(missing_applications | application_names)" == 'contacts, net.example.ledger' ]]
check 'two are missing' 0 '1 3'
touch "$work/missing-2" "$work/broken"
check 'one stays missing' 1 '2 2 2'
grep -q '^Installed but not running: mail\.' "$work/err"
for handoff in denied frontend; do
    echo "$handoff" >"$work/handoff"
    check "$handoff" 0 ''
done
echo unavailable >"$work/handoff"
check 'the Registry cannot confirm it' 1 '2 2 2'
touch "$work/no-registry"
check 'the list is unavailable' 1 ''
grep -q 'could not be listed' "$work/err"
echo 'PASS install starts a missing application again or names it, and a disabled one is not missing'
