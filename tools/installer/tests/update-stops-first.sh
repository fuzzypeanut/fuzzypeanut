#!/usr/bin/env bash
# An update never runs the deployment controller of the old release beside the Registry of the new one: the installer's
# own update and its own way to stop an installation, on Compose and on Kubernetes, against stand-ins for docker compose,
# kubectl and helm, which record the order. The same for every command that stops the applications: the controllers stop
# first, so that none starts an application again behind it. Needs neither Docker nor a cluster.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

extract() { sed -n "/^$2() {/,/^}\$/p" "$1"; }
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

# What update reads. shellcheck disable=SC2034
fp_source=release fp_target=compose auth_db=identity auth_services=(identity) apps=() approved_inputs=() project=fixture
# shellcheck disable=SC2034
namespace=fixture workloads=fixture-workloads owned=owned FP_INSTALLATION=fixture FP_SECRETS_DIR=$work/owner home=$work/home state=$work/home/state

step() { echo "$*" >>"$work/log"; }
say() { :; }
fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }
for name in refuse_unfinished_restore require_images import_images secure_packages index_fingerprint secure_sources \
    configure_source directory release_trust release_py administration_notice reconcile_applications installed_apps \
    operator; do eval "$name() { :; }"; done
architecture() { echo amd64; }
installer_revision() { echo 1.0.0; }
release_fetch() { mkdir -p "$1/verified-plan"; }
backup() { mkdir -p "$1"; step backup; }
registry() { step "registry $1"; }
start_platform() { step 'start the new release'; }
rollback_update() { step 'roll back'; }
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
      scale) step "scale ${*:2}" ;;
      wait) return 1 ;;  # Kubernetes answers so when the time is over, and also when there is no Pod.
      get)
        if [[ "$2" == deployments ]]; then [[ -n "$down" ]] || echo deployment.apps/controller; return; fi
        [[ "$pods" != unknown ]] || return 1; [[ -z "$pods" ]] || echo "$pods" ;;
    esac
}
helm() {
    case "$1" in
      status) [[ -z "$helm_error" ]] || { echo "Error: $helm_error" >&2; return 1; } ;;
      get) echo '{"installation": "fixture"}' ;;
    esac
}

run() {
    rm -rf "$home"
    mkdir -p "$state" "$home/installers/0.9.0"
    touch "$state/directory" "$state/source" "$home/installers/0.9.0/fuzzypeanut-installer.tar.gz"
    echo 0.9.0 >"$home/tag"
    : >"$work/log"
    # Not as a condition, which would switch off errexit inside update.
    set +e; (set -e; update) >"$work/out" 2>&1; status=$?; set -e
}
expect() { # DESCRIPTION STATUS LOG
    [[ $status == "$2" && "$(paste -sd';' "$work/log")" == "$3" ]] ||
        { printf 'FAIL %s\nstatus %s, steps: %s\nexpected %s: %s\n' "$1" "$status" "$(paste -sd';' "$work/log")" "$2" "$3" >&2; cat "$work/out" >&2; exit 1; }
    printf 'PASS %s\n' "$1"
}
# Stopped before it changed anything; the record makes the next update, or rollback, start the old release again.
refused() { # DESCRIPTION LOG TEXT
    expect "$1" 1 "$2"
    grep -qF "$3" "$work/out" || { echo "FAIL the message lacks: $3" >&2; cat "$work/out" >&2; exit 1; }
    [[ -f "$home/update-in-progress" && "$(cat "$home/tag")" == 0.9.0 ]] || { echo 'FAIL the unfinished update is not recorded' >&2; exit 1; }
}

stuck='' down='' pods='' helm_error=''
load suite.sh update quiesce running_controllers stop_applications
stopped='compose stop controller activator;docker stop contacts;compose stop'
run
expect 'Compose: everything of the old release has stopped before the Registry is migrated and the new release starts' \
    0 "$stopped;backup;registry migrate;start the new release"
stuck=1
run
expect 'Compose: a service that does not stop ends the update' 1 "$stopped"

stops() { : >"$work/log"; set +e; (set -e; stop_applications) >"$work/out" 2>&1; status=$?; set -e; }
stops
expect 'Compose: stop, remove, restore and rollback stop the controllers before the applications' \
    0 'docker stop controller activator;docker stop contacts'
down=1
stops
expect 'Compose: they also work when no controller runs' 0 'docker stop contacts'
down=''

load kubernetes.sh quiesce platform_stop release_owned stop_applications
controllers='scale deployment -l app.kubernetes.io/name in (controller,activator) --replicas=0'
part=app.kubernetes.io/part-of=fuzzypeanut
run
expect 'Kubernetes: everything of the old release has stopped before the Registry is migrated and the new release starts' \
    0 "$controllers;kubectl delete deployment;scale deployment -l $part --replicas=0;scale statefulset -l $part --replicas=0;backup;registry migrate;start the new release"
pods=pod/controller-old
run
refused 'Kubernetes: a controller that does not stop ends the update' "$controllers" 'have not stopped: pod/controller-old'
pods=unknown
run
refused 'Kubernetes: without an answer about the controllers the update ends' "$controllers" 'cannot say whether the controllers have stopped'
pods='' helm_error='Kubernetes cluster unreachable'
run
refused 'Kubernetes: without an answer of Helm the update ends instead of leaving the old release running' '' 'cluster unreachable'
grep -qF 'Then run the same command again.' "$work/out"

helm_error=''
stops
expect 'Kubernetes: stop, remove, restore and rollback stop the controllers before the applications' \
    0 "$controllers;kubectl delete deployment"
down=1
stops
expect 'Kubernetes: they also work when no controller is installed' 0 'kubectl delete deployment'
