#!/usr/bin/env bash
# Sourced by live_automatic_compose.sh with FP_TEST_LIVE_ENROLLMENT=1: an installation is never active without a workload
# for long. Disposable fixture only.
repair_sql() {
    compose exec -T postgres sh -ec 'export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)"
        psql --no-psqlrc -v ON_ERROR_STOP=1 -At -d fp_registry "$@"' psql "$@"
}
execution_state() {
    repair_sql -c "SELECT state FROM registry_execution_observation WHERE request_id='$operation' AND target='$native_target'"
}
activated_installs() { repair_sql -c "SELECT count(*) FROM registry_runtime_activation WHERE request_id='$operation'"; }

# Stops the activator in the middle of whatever it does.
activator_task() {
    local sandbox
    sandbox=$(docker exec "$node" crictl pods --name '^native-activator$' --namespace fuzzypeanut-system -q)
    docker exec "$node" crictl ps --pod "$sandbox" -q
}
activator() { # pause | resume
    if [[ "$native_target" == kubernetes ]]; then
        docker exec "$node" ctr -n k8s.io tasks "$1" "$(activator_task)"
    elif [[ "$1" == pause ]]; then docker pause "$project-native-activator" >/dev/null
    else docker unpause "$project-native-activator" >/dev/null; fi
}

# What identifies the workload that runs now, empty if none does.
workload_instance() {
    if [[ "$native_target" == kubernetes ]]; then
        kube -n fp-workloads get deployments -l "fuzzypeanut.io/execution=$owner" -o json |
            jq -r '.items[] | select(.metadata.deletionTimestamp == null and .status.readyReplicas == 1) | .metadata.uid'
    else
        docker ps -q --no-trunc --filter "label=fuzzypeanut.io/execution=$owner"
    fi
}
workload_there() { [[ -n "$(workload_instance)" ]]; }
workload_running() { workload_there && [[ "$(execution_state)" == running ]]; }
# On a busy machine a start can fail a few times, and the pauses between the attempts grow.
within() { # SECONDS CONDITION...
    local end=$((SECONDS + $1))
    shift
    until "$@"; do
        if ((SECONDS >= end)); then
            echo "FAIL not within the time: $*; state $(execution_state), activated $(activated_installs)" >&2
            if [[ "$native_target" == kubernetes ]]; then
                kube -n fp-control logs native-reconciler --tail 40 >&2 || true
                kube -n fp-workloads get deployments,pods,services >&2 || true
            else docker logs --tail 40 "$project-native-reconciler" >&2 || true; fi
            docker inspect --format 'Registry {{json .State}}' "$project-registry" >&2 || true
            docker logs --tail 20 "$project-registry" >&2 || true
            repair_sql -c "SELECT pid,state,wait_event_type,wait_event,clock_timestamp()-state_change,left(query,120)
                FROM pg_stat_activity WHERE datname='fp_registry'" >&2 || true
            return 1
        fi
        sleep 1
    done
}
# For SECONDS the Registry answers the controller's reports too late, as with a slow disk, and everything else in time.
late_reports() {
    repair_sql -c "BEGIN; LOCK TABLE registry_execution_observation IN EXCLUSIVE MODE; SELECT pg_sleep($1); COMMIT" >/dev/null
}
reconciler_log() {
    if [[ "$native_target" == kubernetes ]]; then kube -n fp-control logs native-reconciler
    else docker logs "$project-native-reconciler" 2>&1; fi
}

# The Registry's answers to the controller come late while the installation waits for its activation. The activator is
# paused meanwhile.
late_answers_before_activation() {
    local before
    within 120 workload_running
    before=$(workload_instance)
    late_reports 6
    sleep 5
    grep -q 'HANDOFF_UNAVAILABLE for native install' <<<"$(reconciler_log)"
    [[ "$(workload_instance)" == "$before" ]] || { echo 'FAIL a late answer cost the workload' >&2; return 1; }
    echo 'PASS the workload survived answers of the Registry that came late for six seconds'

    # For longer than the controller waits: it removes the workload. A Pod that is ending still proves its readiness.
    late_reports 25
    activator resume
    within 480 steadily_active
    [[ "$(workload_instance)" != "$before" ]] || { echo 'FAIL a silent Registry did not end the workload' >&2; return 1; }
    echo 'PASS after a removal without the Registry the installation became active and has its workload'
}
active_with_workload() { [[ "$(activated_installs)" == 1 ]] && workload_there; }
# For longer than a removed Pod takes to end.
steadily_active() {
    local instance
    active_with_workload || return 1
    instance=$(workload_instance)
    for _ in $(seq 1 40); do
        sleep 1
        active_with_workload && [[ "$(workload_instance)" == "$instance" ]] || return 1
    done
}

remove_workload() {
    if [[ "$native_target" == kubernetes ]]; then
        kube -n fp-workloads delete deployment "fp-$workload_hash" --wait=true >/dev/null
    else docker rm -f "fp-$workload_hash" >/dev/null; fi
}
another_workload() { active_with_workload && [[ "$(workload_instance)" != "$1" ]]; }
missing_workload_comes_back() {
    local before
    before=$(workload_instance)
    remove_workload
    within 480 another_workload "$before"
    grep -q 'its workload is missing' <<<"$(reconciler_log)"
    echo 'PASS the controller started the missing workload of an active installation again'

    # A hold, as the installer takes it, keeps it away; the end of the command ends the hold.
    local hold
    if [[ "$native_target" == kubernetes ]]; then
        exec {hold}> >(kube -n fp-control exec -i native-reconciler -- \
            /usr/local/bin/fp-deployment-controller hold-repairs >"$root/held")
    else
        exec {hold}> >(docker exec -i "$project-native-reconciler" \
            /usr/local/bin/fp-deployment-controller hold-repairs >"$root/held")
    fi
    within 30 grep -q held "$root/held"
    remove_workload
    sleep 45
    ! workload_there || { echo 'FAIL the hold did not keep the controller from starting the workload' >&2; return 1; }
    exec {hold}>&-
    within 480 active_with_workload
    echo 'PASS a hold keeps the controller from starting it, and ends with the command that took it'
}

# After the installation is disabled: the workload that was missing at that moment stays away.
no_workload_returns() {
    for _ in $(seq 1 30); do
        ! workload_there || { echo 'FAIL the workload of a disabled installation came back' >&2; return 1; }
        sleep 1
    done
    echo 'PASS nothing started the missing workload of a disabled installation'
}
