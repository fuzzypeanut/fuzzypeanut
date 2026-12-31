#!/usr/bin/env bash
# Every command that stops the applications stops the controllers first, so that none starts an application again behind
# it, and starts the controllers again before it needs them, also when a step fails. An update never runs the deployment
# controller of the old release beside the Registry of the new one. The installer's own functions, on Compose and on
# Kubernetes, against stand-ins for docker, docker compose, kubectl and helm, which record the order. Needs neither
# Docker nor a cluster.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

extract() { sed -n "/^$2() {/,/^}\$/p" "$1" | sed "/^$2() {.*}\$/q"; }
load() { # FILE FUNCTION...
    local file=$1 name
    shift
    for name in "$@"; do
        unset -f "$name"
        # shellcheck disable=SC1090
        source <(extract "tools/installer/$file" "$name")
        declare -F "$name" >/dev/null || { echo "FAIL $name was not found in $file" >&2; exit 1; }
    done
}
# The functions and commands of FILE that stop the applications.
callers() {
    awk '/^[a-z_]+\(\) \{/ { name = $1; sub(/\(\)/, "", name); if (/\}$/) name = ""; next }
        /^\}/ { name = "" }
        /^  [a-z][a-z |-]*\)/ { if (name == "") { command = $1; sub(/\)/, "", command) } }
        /^ *#/ { next }
        { code = $0; gsub(/[^a-z_]/, " ", code); count = split(code, word, " ")
          for (i = 1; i <= count; i++) if (word[i] ~ /^(stop_applications|quiesce|teardown)$/ && $0 !~ /echo|fail|say/)
              print (name != "" ? name : command) ":" word[i] }' "tools/installer/$1" | sort -u | paste -sd' '
}

# What update reads. shellcheck disable=SC2034
fp_source=release fp_target=compose auth_db=identity auth_services=(identity) apps=() approved_inputs=() project=fixture
# shellcheck disable=SC2034
namespace=fixture workloads=fixture-workloads owned=owned FP_INSTALLATION=fixture FP_SECRETS_DIR=$work/owner
# shellcheck disable=SC2034
home=$work/home state=$work/home/state FP_SUITE_TAG=1.0.0 certificate_days=35

step() { echo "$*" >>"$work/log"; }
say() { :; }
fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }
for name in refuse_unfinished_restore require_images import_images secure_packages index_fingerprint secure_sources \
    configure_source directory release_trust release_py administration_notice plan_access unpause_writers sync_secrets \
    installed_apps unapproved_notice operator; do eval "$name() { :; }"; done
architecture() { echo amd64; }
installer_revision() { echo 1.0.0; }
release_fetch() { mkdir -p "$1/verified-plan"; }
backup() { step backup; [[ -z "$no_backup" ]] || exit 1; mkdir -p "$1"; }
registry() { step "registry $1"; }
start_platform() { step 'start the platform'; }
reconcile_applications() { step 'reconcile the applications'; }
rollback_update() { step 'roll back'; }
platform_stop() { step 'stop the platform'; }
# finish itself is tested in missing-applications.sh.
finish() { step finish; if [[ -n "$missing" ]]; then return 75; fi; printf '%s%s\n' "$1" "$2"; }
# Whether they can be renewed (renewable), and the days that they are still valid (valid).
certificates() {
    if [[ "$1" == check ]]; then (($2 <= valid)); return; fi
    step 'renew the certificates'
    [[ -n "$renewable" ]] || return 1
    valid=90
}
docker() {
    case "$*" in
      'ps '*com.docker.compose.service=controller*) [[ -n "$down" ]] || echo controller ;;
      'ps '*com.docker.compose.service=activator*) [[ -n "$down" ]] || echo activator ;;
      'ps '*fuzzypeanut.io/execution*) echo contacts ;;
      stop*) step "docker $*" ;;
    esac
}
kubectl() { step "kubectl ${*:3:2}"; }
dc() {
    step "compose $*"
    [[ "$*" != stop || -z "$stuck" ]]
}
ns() {
    case "$1" in
      scale) step "scale $2 $3" ;;
      wait) return 1 ;;  # Kubernetes answers so when the time is over, and also when there is no Pod.
      get)
        if [[ "$2" == deployments* ]]; then [[ -n "$down" ]] || echo deployment.apps/controller; return; fi
        [[ "$pods" != unknown ]] || return 1; [[ -z "$pods" ]] || echo "$pods" ;;
    esac
}
helm() {
    case "$1" in
      status) [[ -z "$helm_error" ]] || { echo "Error: $helm_error" >&2; return 1; } ;;
      get) echo '{"installation": "fixture"}' ;;
    esac
}

run() { # COMMAND...
    rm -rf "$home"
    mkdir -p "$state" "$home/installers/0.9.0"
    touch "$state/directory" "$state/source" "$home/installers/0.9.0/fuzzypeanut-installer.tar.gz"
    echo 0.9.0 >"$home/tag"
    : >"$work/log"
    # Not as a condition, which would switch off errexit inside the command.
    set +e; (set -e; "$@") >"$work/out" 2>&1; status=$?; set -e
}
command_of() { # COMMAND: the command's own lines in suite.sh
    local body
    body=$(sed -n "/^  $1)\$/,/^    ;;\$/p" tools/installer/suite.sh)
    [[ -n "$body" ]] || { echo "FAIL $1 was not found in suite.sh" >&2; exit 1; }
    eval "run_$1() { case $1 in $body esac; }"
}
expect() { # DESCRIPTION STATUS LOG [TEXT]
    [[ $status == "$2" && "$(paste -sd';' "$work/log")" == "$3" ]] && grep -qF -- "${4:-}" <(echo; cat "$work/out") ||
        { printf 'FAIL %s\nstatus %s, steps: %s\nexpected %s: %s\n' "$1" "$status" "$(paste -sd';' "$work/log")" "$2" "$3" >&2; cat "$work/out" >&2; exit 1; }
    printf 'PASS %s\n' "$1"
}
normal() { stuck='' down='' pods='' helm_error='' no_backup='' missing='' renewable=1 valid=90 markable=1; }
data_mark() { cat "$home/data-mark" 2>/dev/null || true; }
new_data_mark() {
    step 'a new mark'
    [[ -n "$markable" ]] || fail 'The mark of the data could not be made.'
    echo new >"$home/data-mark"
}

# A new caller belongs into the cases below.
[[ "$(callers suite.sh)" == 'reissue-certificates:quiesce remove_installation:stop_applications renew-data-mark:quiesce renew_due_certificates:quiesce restore:teardown rollback_update:teardown stop:stop_applications teardown:stop_applications update:quiesce' ]] ||
    { echo "FAIL other commands of suite.sh stop the applications: $(callers suite.sh)" >&2; exit 1; }
[[ "$(callers kubernetes.sh)" == 'quiesce:stop_applications remove_installation:teardown teardown:stop_applications' ]] ||
    { echo "FAIL other functions of kubernetes.sh stop the applications: $(callers kubernetes.sh)" >&2; exit 1; }
echo 'PASS every command that stops the applications is known to this test'
# Restore and rollback need the backup's data, so only their order is read here. After the teardown a restore starts the
# platform before it reconciles; a rollback ends in restore, in start_platform or in the earlier installer.
[[ "$(extract tools/installer/suite.sh restore | grep -oE '^    (teardown|start_platform|reconcile_applications)$' | paste -sd' ')" == \
    '    teardown     start_platform     reconcile_applications' ]] || { echo 'FAIL the order of restore' >&2; exit 1; }
echo 'PASS restore starts the platform after its teardown and before it reconciles the applications'

load suite.sh update renew_due_certificates no_certificate_due
command_of stop
command_of reissue-certificates
command_of renew-data-mark
cases() { # TARGET STOPPED STOP
    local target=$1 stopped=$2 began='registry migrate;start the platform;reconcile the applications' reissued
    normal
    run update
    expect "$target: the old release has stopped before the Registry is migrated and the new release starts" \
        0 "$stopped;renew the certificates;backup;$began;finish" 'Updated to 1.0.0. The backup'
    missing=1
    run update
    expect "$target: an update after which an application does not run does not report success" \
        75 "$stopped;renew the certificates;backup;$began;finish"
    normal; renewable=''
    run update
    expect "$target: an update that cannot renew the certificates starts the old release again" \
        1 "$stopped;renew the certificates;roll back" 'did not begin'
    normal; no_backup=1
    run update
    expect "$target: an update without a backup starts the old release again" \
        1 "$stopped;renew the certificates;backup;roll back" 'did not begin'

    reissued="$stopped;renew the certificates;start the platform;reconcile the applications"
    normal
    run run_reissue-certificates
    expect "$target: reissue-certificates starts the controllers again before it reconciles the applications" 0 "$reissued;finish"
    missing=1
    run run_reissue-certificates
    expect "$target: and does not report success while an application does not run" 75 "$reissued;finish"
    normal; valid=20 renewable=''
    run run_reissue-certificates
    expect "$target: and starts everything again if the certificates cannot be renewed" 1 "$reissued" 'A certificate was not renewed'

    reissued="$stopped;a new mark;start the platform;reconcile the applications"
    normal
    run run_renew-data-mark
    expect "$target: renew-data-mark stops the applications before the new mark and starts them with it" 0 "$reissued;finish"
    missing=1
    run run_renew-data-mark
    expect "$target: and does not report success while an application does not run" 75 "$reissued;finish"
    normal; markable=''
    run run_renew-data-mark
    expect "$target: and starts everything again without a new mark, and says so" 1 "$reissued" 'The mark could not be renewed'

    normal; valid=20
    run renew_due_certificates stop
    expect "$target: a start stops what runs before it renews due certificates" 0 "$stopped;renew the certificates"
    renewable=''
    run renew_due_certificates stop
    expect "$target: a start goes on with certificates that are still valid" 0 "$stopped;renew the certificates" 'Warning: the certificates could not be renewed'
    valid=-1
    run renew_due_certificates stop
    expect "$target: a start with expired certificates that cannot be renewed fails" 1 "$stopped;renew the certificates" 'A certificate has expired'

    normal
    run run_stop
    expect "$target: stop, remove, restore and rollback stop the controllers before the applications" 0 "$3;stop the platform" 'All data is retained'
}

load suite.sh quiesce running_controllers stop_applications
FP_SUITE_TAG=1.0.0
cases Compose 'compose stop controller activator;docker stop contacts;compose stop' 'docker stop controller activator;docker stop contacts'
down=1
run run_stop
expect 'Compose: stop also works when no controller runs' 0 'docker stop contacts;stop the platform'
normal; stuck=1
run update
expect 'Compose: a service that does not stop ends the update, and the old release starts again' \
    1 'compose stop controller activator;docker stop contacts;compose stop;roll back' 'did not begin'

load kubernetes.sh quiesce release_owned stop_applications scale_down
controllers='scale deployment.apps/controller --replicas=0'
cases Kubernetes "$controllers;kubectl delete deployment;stop the platform" "$controllers;kubectl delete deployment"
down=1
run run_stop
expect 'Kubernetes: stop also works when no controller is installed' 0 'kubectl delete deployment;stop the platform'
normal; pods=pod/controller-old
run update
expect 'Kubernetes: a controller that does not stop ends the update' 1 "$controllers;roll back" 'have not stopped: pod/controller-old'
pods=unknown
run update
expect 'Kubernetes: without an answer about the controllers the update ends' 1 "$controllers;roll back" 'cannot say whether the controllers have stopped'
normal; helm_error='Kubernetes cluster unreachable'
run update
expect 'Kubernetes: without an answer of Helm the update ends instead of leaving the old release running' 1 'roll back' 'Then run the same command again.'
