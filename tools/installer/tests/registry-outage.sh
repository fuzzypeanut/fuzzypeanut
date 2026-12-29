# shellcheck shell=bash disable=SC2154
# Shared by the disposable Compose and Helm qualification drivers. The caller supplies work, suite, FP_HOME, pass() and,
# on Compose, service_container() and python_image.
# The controller removes a workload that a silent Registry does not confirm (fail closed). The outage is made during
# a pass over Contacts; health must then name it, and a rerun of the unfinished install must start it again. The
# controller would do so by itself, so its repairs are held until the end, where it has to.
hold_controller() {
    [[ -z "${held:-}" ]] || exec {held}>&-
    rm -f "$work/held" # the answer to an earlier hold
    if [[ ${FP_TARGET:-compose} == helm ]]; then
        exec {held}> >(kubectl -n fuzzypeanut-system exec -i deploy/controller -- \
            /usr/local/bin/fp-deployment-controller hold-repairs >"$work/held")
    else
        exec {held}> >(docker exec -i "$(service_container controller)" \
            /usr/local/bin/fp-deployment-controller hold-repairs >"$work/held")
    fi
    for _ in $(seq 1 100); do [[ ! -s "$work/held" ]] || return 0; sleep 0.2; done
    echo 'The controller did not grant the hold' >&2
    exit 1
}
# The workload of an active application is gone, and no command is given.
self_repair() {
    local host=$1
    if [[ ${FP_TARGET:-compose} == helm ]]; then kubectl -n fp-workloads delete deployment "$host" --wait=true >/dev/null
    else docker rm -f "$host" >/dev/null; fi
    for _ in $(seq 1 90); do
        if bash "$suite" health >"$work/outage" 2>&1; then
            pass 'the controller itself starts an active application whose workload is gone'
            return
        fi
        sleep 2
    done
    cat "$work/outage" >&2
    exit 1
}
registry_outage() {
    local request fence host principal registry status=0
    { read -r fence; read -r host; read -r request; read -r principal; } <"$FP_HOME/state/workload-contacts"
    hold_controller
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
        # The controller waits 3 seconds for Docker's answer. On a busy host the removal it ordered ends later.
        for _ in $(seq 1 60); do docker inspect "$host" >/dev/null 2>&1 || break; sleep 1; done
        ! docker inspect "$host" >/dev/null 2>&1 || { echo 'Contacts still has a container' >&2; exit 1; }
    fi
    [[ $status != 0 ]] && grep -q HANDOFF_UNAVAILABLE "$work/outage" || { cat "$work/outage" >&2; exit 1; }
    if bash "$suite" health >"$work/outage" 2>&1; then cat "$work/outage" >&2; exit 1; fi
    grep -q 'Installed but not running: contacts\. To start them: ' "$work/outage" || { cat "$work/outage" >&2; exit 1; }
    pass 'after a Registry outage health fails and names the application that is not running'
    rm "$FP_HOME/state/directory"
    bash "$suite" install >"$work/outage" 2>&1 || { cat "$work/outage" >&2; exit 1; }
    grep -q 'Starting again: contacts' "$work/outage" || { cat "$work/outage" >&2; exit 1; }
    bash "$suite" health
    pass 'install starts the missing application again before it reports success'
    if [[ ${FP_TARGET:-compose} == helm ]]; then
        exec {held}>&-
        self_repair "$host"
        return
    fi
    hold_controller # install replaced the controller
    # Earlier controllers left a bundle without the database URL. A start must repair it and keep the other settings.
    # Contacts refuses settings that it does not know, so the test adds none.
    docker stop "$host" >/dev/null
    local before after edit='import json, os, sys
os.chdir("/bundle")
settings = json.load(open("application.json"))
assert settings.pop("databaseUrl").startswith("postgresql://")
assert set(settings) == {"authorizationOrigin", "workloadIdentity"}, sorted(settings)
print(json.dumps(settings, sort_keys=True))
if sys.argv[1] == "break":
    with open(".fixture", "w") as file: json.dump(settings, file)
    os.chmod(".fixture", 0o440)
    os.replace(".fixture", "application.json")'
    local bundle=(docker run --rm --network none --user 999:999 -v "$FP_HOME/runtime/workload-credentials/$principal:/bundle"
        "$python_image" python -I -c "$edit")
    before=$("${bundle[@]}" break)
    docker exec "$(service_container controller)" /usr/local/bin/fp-deployment-controller reconcile-connected \
        compose household "$request" "$fence" >"$work/outage" 2>&1 || { cat "$work/outage" >&2; exit 1; }
    after=$("${bundle[@]}" check)
    [[ "$after" == "$before" ]] || { echo "Another setting changed: $before, now $after" >&2; exit 1; }
    bash "$suite" health
    pass 'an installed application whose settings lack the database URL gets it back and starts'
    # A busy engine can finish creating a container after the controller stopped waiting and cleaned up. Such a container
    # lacks its networks. One pass must replace it.
    local owner image
    owner=$(docker inspect "$host" --format '{{index .Config.Labels "fuzzypeanut.io/execution"}}')
    image=$(docker inspect "$host" --format '{{.Image}}')
    docker rm -f "$host" >/dev/null
    docker create --name "$host" --label "fuzzypeanut.io/execution=$owner" --network none "$image" >/dev/null
    docker exec "$(service_container controller)" /usr/local/bin/fp-deployment-controller reconcile-connected \
        compose household "$request" "$fence" >"$work/outage" 2>&1 || { cat "$work/outage" >&2; exit 1; }
    bash "$suite" health
    pass 'an application whose container was created but never started is replaced and starts'
    exec {held}>&-
    self_repair "$host"
}
