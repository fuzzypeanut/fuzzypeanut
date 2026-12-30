#!/usr/bin/env bash
# PRD 0061 application gates on one disposable installation of this checkout, on Compose or, with FP_TARGET=helm, on
# a Restricted K3s node: shared-calendar CalDAV writes through the Gateway with connected-device passwords, and
# sustained collaboration in Documents, Spreadsheets and Presentations with six members at once, a disconnection of
# every editor and a restart of the three workloads under load, and presenter and audience windows through reloads,
# a service restart and the end of the session (foundation-applications.mjs). AMD64 only.
# Destroys the installation (and node) it creates; never run it against an installation you want to keep.
#
#   FP_HOME                disposable installation directory (required)
#   FP_TEST_BROWSER_IMAGE  image built from components/shell/tests/Dockerfile (required)
#   FP_PROJECT, FP_APP_PORT, FP_ADMIN_PORT, FP_COMPOSE_OVERRIDE  as suite.sh reads them, to run beside other suites
#   FP_TEST_K3S_NODE, FP_TEST_K3S_PORT  the node's container name and API port   default fp-ci-k3s, 6443
#   FP_SUSTAIN_SECONDS     length of the sustained edit                         default 300
#   FP_SUSTAIN_EDITORS     fewer editors in each application, 2 to 5: a reduced load for a host that cannot carry the servers
#                          and 18 browsers. It is named in the output and does not pass gate G-5
#   FP_TEST_PHASES         phases to run                                        default "caldav office presenter"
#   FP_PRESENTER_CASES     cases of the presenter phase, such as "P6 P7"         default all
#   FP_TEST_SUITE          suite.sh of a finished installation of a published release (candidate.sh); default this checkout's
#   FP_TEST_KUBECONFIG     its cluster on Helm                                  default FP_HOME-kubeconfig
#   FP_TEST_KEEP=1         keep the installation, so another run can reuse it
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
export FP_HOME=${FP_HOME:?Set FP_HOME to a disposable directory} FP_TARGET=${FP_TARGET:-compose}
export FP_PROJECT=${FP_PROJECT:-fuzzypeanut} FP_APP_PORT=${FP_APP_PORT:-8443} FP_ADMIN_PORT=${FP_ADMIN_PORT:-8444}
evidence=${FP_EVIDENCE:-$FP_HOME-evidence}
browser_image=${FP_TEST_BROWSER_IMAGE:?Build components/shell/tests/Dockerfile and set FP_TEST_BROWSER_IMAGE}
suite=${FP_TEST_SUITE:-tools/installer/suite.sh}
node=${FP_TEST_K3S_NODE:-fp-ci-k3s}
# The browser's synthetic credentials and sessions stay with the installation.
work=$FP_HOME-state
mkdir -p "$evidence" "$work"
chmod 0700 "$work"
results=$evidence/qualification.txt
measure() { printf 'MEASURE %s\n' "$*" | tee -a "$results"; }
# shellcheck disable=SC2034 # read by browser.sh
browser_app_port=$FP_APP_PORT browser_admin_port=$FP_ADMIN_PORT
# shellcheck source=tools/installer/tests/browser.sh
source tools/installer/tests/browser.sh
# shellcheck source=tools/installer/tests/withhold.sh
source tools/installer/tests/withhold.sh
browser() {
    local script=$1
    shift
    browser_run --shm-size 2g --label "fp.test=$work" -e "FP_APP_ORIGIN=https://fp-app.localhost:$FP_APP_PORT" \
        -e "FP_ADMIN_ORIGIN=https://fp-admin.localhost:$FP_ADMIN_PORT" -e FP_ORGANIZATION=household \
        -e FP_SUSTAIN_SECONDS -e FP_SUSTAIN_APPS -e FP_SUSTAIN_EDITORS -e FP_PRESENTER_CASES -v "$work:/state" -v "$evidence:/evidence" \
        -v "$PWD/tools/installer/tests/$script:/fixture-test/test.mjs:ro" -- /fixture-test/test.mjs "$@" | tee -a "$results"
}
editors=(documents spreadsheets presentations)
load='full load'
[[ -z "${FP_SUSTAIN_EDITORS:-}" && -z "${FP_SUSTAIN_APPS:-}" && -z "${FP_PRESENTER_CASES:-}" && "${FP_SUSTAIN_SECONDS:-300}" == 300 ]] || load="REDUCED LOAD, not gate G-5"
[[ " ${FP_TEST_PHASES:-office} " == *' office '* ]] || load='no Office load'
processors=$(nproc)
# Nanoseconds of processor time that the containers of these ids have used, together.
used() {
    local id total=0 usec
    for id in "$@"; do
        usec=$(awk '$1 == "usage_usec" {print $2}' "/sys/fs/cgroup/system.slice/docker-$id.scope/cpu.stat" 2>/dev/null) || continue
        total=$(( total + ${usec:-0} * 1000 ))
    done
    printf '%s' "$total"
}
# One line for each side of the test: the servers, the browsers, and the whole host with everything else that runs on it.
sides() {
    local servers browsers
    mapfile -t servers < <(server_containers)
    mapfile -t browsers < <(docker ps -q --no-trunc --filter "label=fp.test=$work")
    printf 'side servers\t%s\nside browsers\t%s\n' "$(used "${servers[@]}")" "$(used "${browsers[@]}")"
    awk -v tick="$(getconf CLK_TCK)" '$1 == "cpu" {printf "side host\t%.0f\n", ($2 + $3 + $4 + $7 + $8) * 1e9 / tick}' /proc/stat
}
forwarder='' sampler=''
stop_forward() { [[ -z "$forwarder" ]] || { kill "$forwarder" 2>/dev/null || true; wait "$forwarder" 2>/dev/null || true; }; forwarder=; }
cleanup() {
    [[ -z "$sampler" ]] || kill "$sampler" 2>/dev/null || true
    stop_forward
    [[ "${FP_TEST_KEEP:-0}" == 1 ]] && return
    if [[ "$FP_TARGET" == helm ]]; then docker rm -fv "$node" >/dev/null 2>&1 || true
    else bash "$suite" remove --delete-data >/dev/null 2>&1 || true; fi
    rm -rf "$work"
}
trap cleanup EXIT

workload() { sed -n 2p "$FP_HOME/state/workload-$1"; }
if [[ "$FP_TARGET" == helm ]]; then
    export KUBECONFIG=${FP_TEST_KUBECONFIG:-$FP_HOME-kubeconfig} FP_CTR="docker exec -i $node ctr"
    docker inspect "$node" >/dev/null 2>&1 || bash tools/installer/tests/k3s-node.sh "$node" "$KUBECONFIG"
    # suite.sh forward follows the Services' Pods from when it starts. The Shells are not restarted here.
    forward() {
        bash "$suite" forward >"$work/forward.log" 2>&1 &
        forwarder=$!
        for _ in $(seq 1 30); do
            curl -sk --max-time 2 -o /dev/null "https://127.0.0.1:$FP_APP_PORT/" && return
            sleep 1
        done
        cat "$work/forward.log" >&2
        return 1
    }
    restart_editors() {
        local deployments=() app
        for app in "${editors[@]}"; do deployments+=("deployment/$(workload "$app")"); done
        kubectl -n fp-workloads rollout restart "${deployments[@]}" >/dev/null
        for app in "${deployments[@]}"; do kubectl -n fp-workloads rollout status "$app" --timeout=120s >/dev/null; done
    }
    database() {
        # shellcheck disable=SC2016 # expands in the container
        kubectl -n fuzzypeanut-system exec statefulset/postgres -- sh -c 'PGPASSWORD="$(cat /run/fp/admin-password)" psql -U postgres -At -d "$1" -c "$0"' "$1" "${2:-postgres}"
    }
    server_containers() { docker inspect --format '{{.Id}}' "$node"; }
    workload_usage() { docker exec "$node" crictl stats -o json | jq -r '.stats[] | [.attributes.labels["io.kubernetes.pod.name"], .cpu.usageCoreNanoSeconds.value, .memory.workingSetBytes.value] | @tsv'; }
else
    forward() { :; }
    server_containers() {
        local app
        {
            docker ps -q --no-trunc --filter "label=com.docker.compose.project=$FP_PROJECT"
            for app in "$FP_HOME"/state/workload-*; do docker inspect --format '{{.Id}}' "$(sed -n 2p "$app")" 2>/dev/null; done
        } | sort -u
    }
    restart_editors() {
        local app
        # Together, so that all three are away at once; each waits for its own stop.
        for app in "${editors[@]}"; do workload "$app"; done | xargs -P 3 -n 1 docker restart >/dev/null
        for app in "${editors[@]}"; do
            for _ in $(seq 1 60); do
                [[ "$(docker inspect "$(workload "$app")" --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}')" =~ ^(healthy|running)$ ]] && break
                sleep 1
            done
        done
    }
    postgres() { docker ps -q --no-trunc --filter "label=com.docker.compose.project=$FP_PROJECT" --filter label=com.docker.compose.service=postgres; }
    database() {
        docker exec "$(postgres)" \
            sh -c 'PGPASSWORD="$(cat /run/fp/admin-password)" psql -U postgres -At -d "$1" -c "$0"' "$1" "${2:-postgres}"
    }
    workload_usage() {
        local app id
        for app in "${editors[@]}" postgres; do
            if [[ "$app" == postgres ]]; then id=$(postgres)
            else id=$(docker inspect --format '{{.Id}}' "$(workload "$app")" 2>/dev/null) || continue; fi
            printf '%s\t%s\t%s\n' "$app" "$(awk '$1 == "usage_usec" {print $2 * 1000}' "/sys/fs/cgroup/system.slice/docker-$id.scope/cpu.stat" 2>/dev/null)" \
                "$(cat "/sys/fs/cgroup/system.slice/docker-$id.scope/memory.current" 2>/dev/null)"
        done
    }
fi
# A crash, such as an out-of-memory kill, replaces every server process.
server_since() { database "SELECT backend_start FROM pg_stat_activity WHERE backend_type='checkpointer'"; }
# Database names are derived from installations; each application is recognized by its own table.
sizes() {
    local name table kind
    for kind in document:documents deck:presentations workbook:spreadsheets; do
        table=${kind%:*}
        while read -r name; do
            [[ "$(database "SELECT to_regclass('public.$table') IS NOT NULL" "$name")" != t ]] ||
                printf '%s=%s ' "${kind#*:}" "$(database "SELECT pg_database_size('$name')")"
        done < <(database "SELECT datname FROM pg_database WHERE datname LIKE 'fp\_a%' AND datname !~ '^fp_(audit|authorization)$'")
    done
}

run_withheld "$work/install.out" bash "$suite" install >"$evidence/install.log" 2>&1 || { tail -40 "$evidence/install.log" >&2; exit 1; }
forward
if [[ ! -s "$work/members.json" ]]; then
    if [[ ! -s "$work/account.json" ]]; then
        install -m 0600 "$FP_HOME/runtime/credentials/enrollment-invitation" "$work/enrollment-invitation"
        browser suite-browser.mjs enroll
    fi
    browser foundation-applications.mjs accounts
fi
# Runs the presenter phase and does what only the host can: expire a member's sessions and restart the workload.
presenter() {
    local running request argument at
    rm -f "$work"/presenter-*
    browser foundation-applications.mjs presenter &
    running=$!
    while kill -0 "$running" 2>/dev/null; do
        if [[ -s "$work/presenter-request" ]]; then
            read -r request argument <"$work/presenter-request"
            rm -f "$work/presenter-request"
            at=$(date +%s%3N)
            if [[ "$request" == restart ]]; then (editors=(presentations); restart_editors)
            elif [[ "$request" == expire && "$argument" =~ ^[0-9a-f-]{36}$ ]]; then
                database "UPDATE platform_session SET expires_at=clock_timestamp() WHERE user_id='$argument' AND expires_at>clock_timestamp()" fp_identity >/dev/null
            else echo "Unknown request from the presenter phase: $request" >&2; kill "$running"; return 1; fi
            printf '%s\n' "$at" >"$work/presenter-answer"
        fi
        sleep 0.1
    done
    wait "$running"
}
for phase in ${FP_TEST_PHASES:-caldav office presenter}; do
    if [[ "$phase" == presenter ]]; then presenter; continue; fi
    if [[ "$phase" != office ]]; then browser foundation-applications.mjs "$phase"; continue; fi
    rm -f "$work"/office-*
    measure "database bytes before the sustained edit: $(sizes)"
    database_since=$(server_since)
    ( while sleep 5; do printf 'time\t%s\t%s\n' "$(date +%s)" "$(cut -d' ' -f1 /proc/loadavg)"; sides; workload_usage; done ) >"$evidence/usage.tsv" 2>/dev/null &
    sampler=$!
    browser foundation-applications.mjs office &
    running=$!
    while kill -0 "$running" 2>/dev/null && [[ ! -e "$work/office-restart" ]]; do sleep 1; done
    if [[ -e "$work/office-restart" ]]; then restart_editors; touch "$work/office-restarted"; fi
    status=0
    wait "$running" || status=$?
    kill "$sampler" 2>/dev/null || true
    sampler=
    measure "database bytes after the sustained edit: $(sizes)"
    if [[ "$(server_since)" != "$database_since" ]]; then
        echo "PostgreSQL recovered from a crash during the sustained edit" | tee -a "$results" >&2
        status=1
    fi
    # A container that restarted counts from zero again, so only growth counts.
    started=$(( $(cat "$work/office-started" 2>/dev/null || echo 0) / 1000 ))
    awk -F'\t' -v from="$started" -v to="$(( started + ${FP_SUSTAIN_SECONDS:-300} ))" -v processors="$processors" '
        $1 == "time" {at = $2; next}
        sub(/^side /, "", $1) && at >= from && at <= to {
            if (!($1 in begin)) begin[$1] = at
            else if ($2 > last[$1]) sum[$1] += $2 - last[$1]
            last[$1] = $2; end[$1] = at }
        END {printf "MEASURE processors while editing, of %d:", processors
             split("servers browsers host", name, " ")
             for (i = 1; i <= 3; i++) if (end[name[i]] > begin[name[i]]) printf " %s %.2f", name[i], sum[name[i]] / 1e9 / (end[name[i]] - begin[name[i]]); else printf " %s unknown", name[i]
             print ""}' "$evidence/usage.tsv" | tee -a "$results"
    awk -F'\t' '$1 ~ /^side / {next}
        $1 == "time" {if ($3 > load) load = $3; next}
        {name = $1; sub(/-[a-z0-9]+-[a-z0-9]+$/, "", name)
         if (($1 in last) && $2 >= last[$1]) cpu[name] += $2 - last[$1]; last[$1] = $2; if ($3 > peak[name]) peak[name] = $3}
        END {for (name in cpu) printf "MEASURE %s: %.1f CPU-seconds, peak memory %.1f MiB\n", name, cpu[name] / 1e9, peak[name] / 1048576
             printf "MEASURE highest host load average while editing: %s\n", load}' "$evidence/usage.tsv" | tee -a "$results"
    [[ "$status" == 0 ]] || exit "$status"
    restart_editors
    browser foundation-applications.mjs reopen
done
echo "PASS foundation application gates on $FP_TARGET, $load, ${FP_TEST_PHASES:-caldav office presenter}" | tee -a "$results"
