# shellcheck shell=bash disable=SC2154
# Shared by the disposable Compose and Helm qualification drivers. The caller supplies work, suite, FP_HOME, pass() and,
# on Compose, service_container().
# The controller removes a workload that a silent Registry does not confirm (fail closed). The outage is made during
# a pass over Contacts; health must then name it, and a rerun of the unfinished install must start it again.
registry_outage() {
    local request fence host registry status=0
    { read -r fence; read -r host; read -r request; } <"$FP_HOME/state/workload-contacts"
    if [[ ${FP_TARGET:-compose} == helm ]]; then
        kubectl -n fuzzypeanut-system scale deployment/registry --replicas=0 >/dev/null
        kubectl -n fuzzypeanut-system wait --for=delete pod -l app.kubernetes.io/name=registry --timeout=90s >/dev/null
        kubectl -n fuzzypeanut-system exec deploy/controller -- /usr/local/bin/fp-deployment-controller reconcile-connected \
            kubernetes household "$request" "$fence" >"$work/outage" 2>&1 || status=$?
        kubectl -n fuzzypeanut-system scale deployment/registry --replicas=1 >/dev/null
        kubectl -n fuzzypeanut-system rollout status deployment/registry --timeout=120s >/dev/null
        kubectl -n fp-workloads wait --for=delete "deployment/$host" --timeout=60s >/dev/null
    else
        registry=$(service_container registry)
        docker pause "$registry" >/dev/null
        docker exec "$(service_container controller)" /usr/local/bin/fp-deployment-controller reconcile-connected \
            compose household "$request" "$fence" >"$work/outage" 2>&1 || status=$?
        docker unpause "$registry" >/dev/null
        ! docker inspect "$host" >/dev/null 2>&1 || { echo 'Contacts still has a container' >&2; exit 1; }
    fi
    [[ $status != 0 ]] && grep -q HANDOFF_UNAVAILABLE "$work/outage" || { cat "$work/outage" >&2; exit 1; }
    if bash "$suite" health >"$work/outage" 2>&1; then cat "$work/outage" >&2; exit 1; fi
    grep -q 'Installed but not running: contacts\. To start them: ' "$work/outage" || { cat "$work/outage" >&2; exit 1; }
    pass 'after a Registry outage health fails and names the application that is not running'
    rm "$FP_HOME/state/directory"
    bash "$suite" install >"$work/outage" 2>&1 || { cat "$work/outage" >&2; exit 1; }
    grep -q 'Starting org.fuzzypeanut.contacts again' "$work/outage" || { cat "$work/outage" >&2; exit 1; }
    bash "$suite" health
    pass 'install starts the missing application again before it reports success'
}
