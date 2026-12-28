#!/usr/bin/env bash
# The installer's own backup and restore steps against a small stand-in installation whose services never stop writing:
#   backup-consistent.sh [compose|helm]
# "storage" does what Files does: it stores a chunk and records it, copies it to its complete object, records that and
# deletes the chunk, and deletes older content for good. "app" records in one database what it wrote to another before.
# Every copy is held open for some seconds, so a backup that lets them write is inconsistent each time. Then backups are
# made to fail, are signalled, killed and run out of disk space: no service may stay paused. FP_TEST_INSTALLER names
# another tools/installer directory to test. Helm runs on a disposable K3s node in Docker.
set -euo pipefail
cd "$(dirname "$0")/../../.."
target=${1:-compose}
installer=$(cd "${FP_TEST_INSTALLER:-tools/installer}" && pwd)
postgres_image=$(sed -n 's/^postgres_image=//p' tools/installer/suite.sh)
project=fp-backup-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')
work=$(mktemp -d)
home=$work/home
export target installer postgres_image project work home
pass() { printf 'PASS %s\n' "$*"; }
broken() { printf 'FAIL %s\n' "$*" >&2; exit 1; }

cleanup() {
    local status=$?
    if [[ $status != 0 && $target == helm ]]; then
        { kubectl get pods -A -o wide; kubectl get events -A --sort-by=.lastTimestamp | tail -30; kubectl -n fuzzypeanut-system logs deployment/storage --tail 5; } >&2 || true
    fi
    docker rm -f -v "$project-k3s" "$project-postgres" "$project-storage" "$project-app" "$project-controller" "$project-foreign" >/dev/null 2>&1 || true
    docker volume rm "${project}_storage-data" "${project}_secrets" >/dev/null 2>&1 || true
    docker network rm "${project}_postgres" >/dev/null 2>&1 || true
    docker run --rm --network none -v "$work:/work" --entrypoint sh "$postgres_image" -ec 'find /work -mindepth 1 -delete' || true
    rmdir "$work" || true
}
trap cleanup EXIT

mkdir -p "$home/state" "$home/runtime/packages" "$home/runtime/sources" "$home/backups" "$work/scripts"
touch "$home/settings" "$home/state/directory"
echo fixture >"$home/tag"
echo secret >"$home/runtime/key"
echo package >"$home/runtime/packages/0123"

cat >"$work/scripts/storage" <<'SCRIPT'
sql() { psql -X -q -At -v ON_ERROR_STOP=1 -h postgres -U postgres -d "$1" -c "$2"; }
until sql files 'SELECT 1 FROM blob LIMIT 1' >/dev/null 2>&1 || [ -e /data/stop ]; do sleep 0.2; done
i=0
while [ ! -e /data/stop ]; do
    i=$((i + 1))
    mkdir -p "/data/blobs/$i"
    echo "$i" >"/data/blobs/$i/chunk"
    sql files "INSERT INTO blob VALUES ($i, 'chunk')" || exit 1
    cp "/data/blobs/$i/chunk" "/data/blobs/$i/object"
    sql files "UPDATE blob SET layout='object' WHERE id=$i" || exit 1
    rm "/data/blobs/$i/chunk"
    if [ $i -gt 15 ]; then
        sql files "DELETE FROM blob WHERE id=$((i - 15))" || exit 1
        rm -r "/data/blobs/$((i - 15))"
    fi
done
exec sleep 86400
SCRIPT
cat >"$work/scripts/app" <<'SCRIPT'
sql() { psql -X -q -At -v ON_ERROR_STOP=1 -h postgres -U postgres -d "$1" -c "$2"; }
until sql files 'SELECT 1 FROM link LIMIT 1' >/dev/null 2>&1; do sleep 0.2; done
i=0
while true; do
    i=$((i + 1))
    sql a_grants "INSERT INTO granted VALUES ($i)" && sql files "INSERT INTO link VALUES ($i)" || sleep 1
done
SCRIPT
# Every record must have its content, and every link the grant that was written before it.
cat >"$work/scripts/check" <<'SCRIPT'
sql() { psql -X -q -At -v ON_ERROR_STOP=1 -h postgres -U postgres -d "$1" -c "$2"; }
sql files "SELECT id || ' ' || layout FROM blob WHERE id > 0" >/tmp/records
sql files 'SELECT id FROM link ORDER BY id::text COLLATE "C"' >/tmp/links
sql a_grants 'SELECT id FROM granted ORDER BY id::text COLLATE "C"' >/tmp/grants
[ -s /tmp/records ] && [ -s /tmp/links ]
missing=0
while read -r id layout; do
    [ "$(cat "/data/blobs/$id/$layout" 2>/dev/null)" = "$id" ] || missing=$((missing + 1))
done </tmp/records
ungranted=$(LC_ALL=C comm -23 /tmp/links /tmp/grants | wc -l)
echo "$(wc -l </tmp/records) records, $missing without content; $(wc -l </tmp/links) links, $ungranted without grant"
[ "$missing" = 0 ] && [ "$ungranted" = 0 ]
SCRIPT
schema="CREATE DATABASE a_grants; CREATE DATABASE files;
\\c a_grants
CREATE TABLE granted (id int);
\\c files
CREATE TABLE link (id int); INSERT INTO link VALUES (0);
CREATE TABLE blob (id int PRIMARY KEY, layout text); INSERT INTO blob VALUES (0, 'chunk'), (-1, 'chunk');
\\c a_grants
INSERT INTO granted VALUES (0);"

# The installer's steps with stand-ins for what they reach in a complete installation. HOOK runs while the services
# should be paused.
cat >"$work/suite.sh" <<'DRIVER'
set -euo pipefail
umask 077
state=$home/state checkout=$PWD FP_ORGANIZATION=fixture auth_services=()
say() { printf '==> %s\n' "$*"; }
fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }
check_shells() { :; }
database_up() { :; }
archive_cluster() { :; }
archive_packages() { :; }
dc() {
    case $1 in
        exec) shift 3; docker exec -i "$project-postgres" "$@" ;;
        create) ;;
        *) fail "unexpected: dc $*" ;;
    esac
}
source <(sed -n '/^# Data primitives of backup and restore/,/^# Stop and remove the running/p' "$installer/suite.sh")
if [[ $target == helm ]]; then
    home=$work/cluster source "$installer/kubernetes.sh"
    source "$work/cluster/cluster"
    database_up() { :; }
    ensure_cluster() { :; }
    release() { :; }
fi
eval "installer_$(declare -f dump_database)"
dump_database() {
    installer_dump_database "$@"
    touch "$work/copying"
    eval "$HOOK"
}
if [[ -n "${SLOW_PAUSE:-}" ]]; then
    eval "installer_$(declare -f pause_writers)"
    pause_writers() { installer_pause_writers; sleep "$SLOW_PAUSE"; }
fi
! declare -F claim_installation >/dev/null || claim_installation
"$@"
DRIVER
drive() { HOOK=${hook-sleep 4} bash "$work/suite.sh" "$@"; }

if [[ $target == compose ]]; then
    labels=(--label "com.docker.compose.project=$project")
    limits=(--memory 256m --cpus 1)
    docker network create --internal "${project}_postgres" >/dev/null
    docker volume create "${project}_storage-data" >/dev/null
    docker run --rm --network none -v "${project}_secrets:/run/fp" --entrypoint sh "$postgres_image" -ec 'echo fixture >/run/fp/admin-password'
    container() {
        local name=$1
        shift
        docker run -d --name "$project-$name" "${limits[@]}" -e PGPASSWORD=fixture -v "$work/scripts:/scripts:ro" "$@" >/dev/null
    }
    container postgres "${labels[@]}" --label com.docker.compose.service=postgres --network "${project}_postgres" --network-alias postgres \
        -e POSTGRES_PASSWORD=fixture -v "${project}_secrets:/run/fp:ro" "$postgres_image"
    chmod 0755 "$work" "$work/scripts"
    chmod 0644 "$work"/scripts/*
    container storage "${labels[@]}" --network "${project}_postgres" -v "${project}_storage-data:/data" --entrypoint bash "$postgres_image" /scripts/storage
    # An application runs outside the Compose project, on its networks.
    container app --network "${project}_postgres" --health-cmd true --health-interval 2s --health-timeout 1s --health-retries 2 --entrypoint bash "$postgres_image" /scripts/app
    container controller "${labels[@]}" --label com.docker.compose.service=controller --network none --entrypoint sleep "$postgres_image" 86400
    container foreign --network none --entrypoint sleep "$postgres_image" 86400
    sql() { docker exec -i -e PGPASSWORD=fixture "$project-postgres" psql -X -q -At -v ON_ERROR_STOP=1 -h 127.0.0.1 -U postgres "$@"; }
    in_storage() { docker exec -i "$project-storage" "$@"; }
    states() { docker inspect --format '{{.State.Status}}' "$project-storage" "$project-app" "$project-controller" "$project-foreign" | paste -sd' '; }
    all_running='running running running running'
    starts() { docker inspect --format '{{.Id}} {{.State.StartedAt}} {{.RestartCount}}' "$project-storage" "$project-app"; }
    stop_app() { docker rm -f "$project-app" >/dev/null; }
else
    bash tools/installer/tests/k3s-node.sh "$project-k3s" "$work/kubeconfig"
    docker update --memory 4g --memory-swap 4g "$project-k3s" >/dev/null
    export KUBECONFIG=$work/kubeconfig FP_CTR="docker exec -i $project-k3s ctr"
    mkdir "$work/cluster"
    printf '%s\n' FP_INSTALLATION=fixture "FP_KUBECONFIG=$work/kubeconfig" FP_KUBE_CONTEXT=default >"$work/cluster/cluster"
    for space in fuzzypeanut-system fp-workloads; do
        kubectl create namespace "$space" >/dev/null
        kubectl -n "$space" create configmap scripts --from-file="$work/scripts" >/dev/null
    done
    kubectl -n fuzzypeanut-system create secret generic postgres --from-literal=admin-password=fixture >/dev/null
    deployment_manifest() {
        # NAMESPACE NAME SCRIPT LABELS SELECTOR VOLUME
        jq -n --arg space "$1" --arg name "$2" --argjson command "$3" --argjson labels "$4" --argjson selector "$5" --argjson claim "$6" \
            --arg image "docker.io/library/$postgres_image" '{apiVersion: "apps/v1", kind: "Deployment",
            metadata: {name: $name, namespace: $space, labels: $labels}, spec: {replicas: 1, strategy: {type: "Recreate"},
            selector: {matchLabels: $selector}, template: {metadata: {labels: (if $space == "fp-workloads" then $selector else $labels end)},
            spec: {terminationGracePeriodSeconds: 1, securityContext: {runAsUser: 999, runAsGroup: 999, fsGroup: 999},
                containers: [{name: "service", image: $image, command: $command,
                env: [{name: "PGPASSWORD", value: "fixture"}],
                readinessProbe: {exec: {command: ["true"]}, periodSeconds: 2, timeoutSeconds: 1, failureThreshold: 2}, resources: {limits: {memory: "256Mi"}},
                volumeMounts: ([{name: "scripts", mountPath: "/scripts"}] + (if $claim then [{name: "data", mountPath: "/data"}] else [] end))}],
                volumes: ([{name: "scripts", configMap: {name: "scripts"}}] +
                    (if $claim then [{name: "data", persistentVolumeClaim: {claimName: "storage-data"}}] else [] end))}}}}'
    }
    system() { printf '{"app.kubernetes.io/part-of":"fuzzypeanut","app.kubernetes.io/name":"%s"}' "$1"; }
    {
        jq -n '("storage-data", "packages") as $name | {apiVersion: "v1", kind: "PersistentVolumeClaim", metadata: {name: $name, namespace: "fuzzypeanut-system"},
            spec: {accessModes: ["ReadWriteOnce"], resources: {requests: {storage: "1Gi"}}}}'
        jq -n '{apiVersion: "v1", kind: "Service", metadata: {name: "postgres", namespace: "fuzzypeanut-system"},
            spec: {selector: {"app.kubernetes.io/name": "postgres"}, ports: [{port: 5432}]}}'
        jq -n '{apiVersion: "v1", kind: "Service", metadata: {name: "postgres", namespace: "fp-workloads"},
            spec: {type: "ExternalName", externalName: "postgres.fuzzypeanut-system.svc.cluster.local"}}'
        jq -n --argjson labels "$(system postgres)" --arg image "docker.io/library/$postgres_image" '{apiVersion: "apps/v1", kind: "StatefulSet",
            metadata: {name: "postgres", namespace: "fuzzypeanut-system"}, spec: {serviceName: "postgres", selector: {matchLabels: $labels},
            template: {metadata: {labels: $labels}, spec: {containers: [{name: "postgres", image: $image,
                env: [{name: "POSTGRES_PASSWORD", value: "fixture"}], volumeMounts: [{name: "secret", mountPath: "/run/fp"}]}],
                volumes: [{name: "secret", secret: {secretName: "postgres"}}]}}}}'
        deployment_manifest fuzzypeanut-system storage '["bash","/scripts/storage"]' "$(system storage)" "$(system storage)" true
        deployment_manifest fuzzypeanut-system controller '["sleep","86400"]' "$(system controller)" "$(system controller)" false
        deployment_manifest fp-workloads app '["bash","/scripts/app"]' '{"fuzzypeanut.io/installation":"fixture"}' '{"fuzzypeanut.io/workload":"app"}' false
        deployment_manifest fp-workloads foreign '["sleep","86400"]' '{}' '{"app":"foreign"}' false
    } | kubectl apply -f - >/dev/null
    kubectl -n fuzzypeanut-system rollout status statefulset/postgres --timeout=300s >/dev/null
    for deployment in storage controller; do kubectl -n fuzzypeanut-system rollout status "deployment/$deployment" --timeout=300s >/dev/null; done
    for deployment in app foreign; do kubectl -n fp-workloads rollout status "deployment/$deployment" --timeout=300s >/dev/null; done
    sql() { kubectl -n fuzzypeanut-system exec -i postgres-0 -- env PGPASSWORD=fixture psql -X -q -At -v ON_ERROR_STOP=1 -h 127.0.0.1 -U postgres "$@"; }
    in_storage() { kubectl -n fuzzypeanut-system exec -i deployment/storage -- "$@"; }
    # The status of each container in the node, by Pod, and the controller's replicas.
    states() {
        local tasks
        kubectl -n fuzzypeanut-system wait --for=condition=Available deployment/controller --timeout=60s >/dev/null || true
        tasks=$(docker exec "$project-k3s" ctr -n k8s.io tasks ls)
        { kubectl -n fuzzypeanut-system get pods -l 'app.kubernetes.io/name in (storage)' -o json; kubectl -n fp-workloads get pods -o json
          kubectl -n fuzzypeanut-system get pods -l 'app.kubernetes.io/name in (controller)' -o json; } |
            jq -r '.items[].status.containerStatuses[]?.containerID // empty | sub("containerd://"; "")' |
            while read -r id; do awk -v id="$id" '$1 == id { print tolower($3) }' <<<"$tasks"; done | paste -sd' '
    }
    all_running='running running running running'
    starts() {
        { kubectl -n fuzzypeanut-system get pods -l app.kubernetes.io/name=storage -o json; kubectl -n fp-workloads get pods -o json; } |
            jq -r '.items[] | .metadata.name + (.status.containerStatuses[] | " \(.containerID) \(.restartCount)")'
    }
    stop_app() { kubectl -n fp-workloads delete deployment app --wait=true >/dev/null; }
fi
for _ in $(seq 1 90); do sql -c 'SELECT 1' >/dev/null 2>&1 && break; sleep 1; done
sql <<<"$schema"

written() { sql -d files -c 'SELECT (SELECT max(id) FROM blob) + (SELECT max(id) FROM link)'; }
progress() {
    local before now
    before=$(written)
    for _ in $(seq 1 60); do
        now=$(written)
        ((now > before + 4)) && return 0
        sleep 1
    done
    broken "$1: the services do not write"
}
running() {
    [[ "$(states)" == "$all_running" ]] || broken "$1: $(states)"
    progress "$1"
}
for _ in $(seq 1 120); do (($(written) > 60)) && break; sleep 1; done
running 'before the backup'

hook='sleep 4; { docker inspect --format "{{.State.Status}}" "$project-foreign" 2>/dev/null || true; } >"$work/foreign"'
drive backup "$work/backup"
running 'after the backup'
pass 'a backup completes and every service continues'
[[ $target == helm || "$(cat "$work/foreign")" == running ]] || broken 'a container of something else was paused'

# Not every failure below exists in an installer without the pause.
if grep -q '^unpause_writers' "$installer/suite.sh"; then
    refused() {
        local name=$1 status=0
        shift
        drive backup "$work/refused" >"$work/out" 2>&1 || status=$?
        [[ $status != 0 && ! -e "$work/refused" && ! -e "$work/refused.partial" ]] || { cat "$work/out" >&2; broken "$name: status $status"; }
        running "$name"
        pass "$name: every service continues and no partial backup is left"
    }
    hook='return 1' refused 'a failed copy'
    hook='head -c 100000 /dev/zero >/dev/full' refused 'a full disk'
    if [[ $target == compose ]]; then wake='docker restart -t 1 "$project-app" >/dev/null'
    else wake='node_ctr tasks resume "$(writers | awk "NR == 1 { print \$1 }")"'; fi
    hook=$wake refused 'a service that wakes during the pause'
    grep -q 'started or continued during the pause' "$work/out" || broken 'the reason is not given'
    interrupted() {
        rm -f "$work/copying"
        hook='sleep 6' drive backup "$work/refused" >"$work/out" 2>&1 &
        local job=$! status=0
        for _ in $(seq 1 300); do [[ -e "$work/copying" ]] && break; sleep 0.2; done
        [[ "$(states)" == *paused* ]] || broken "$1: nothing was paused"
        # The driver, not the function that runs it.
        kill "-$1" "$(pgrep -P "$job" -f "$work/suite.sh" || echo "$job")"
        wait "$job" || status=$?
        [[ $status != 0 ]] || broken "$1: the backup succeeded"
    }
    for signal in HUP INT TERM; do
        [[ $signal != INT ]] || continue # a background job ignores it; it shares TERM's path
        interrupted "$signal"
        [[ ! -e "$work/refused" && ! -e "$work/refused.partial" ]] || broken "$signal left a partial backup"
        running "$signal"
        pass "SIG$signal: every service continues and no partial backup is left"
    done
    interrupted KILL
    for _ in $(seq 1 60); do [[ "$(states)" != "$all_running" ]] || break; sleep 1; done
    running KILL
    rm -rf "$work/refused.partial"
    pass 'SIGKILL: the guard lets every service continue'
    # As after a power cut or when the guard is killed too: what start begins with. The pause is longer than the
    # default limit, with health and readiness checks that fail meanwhile.
    before=$(starts)
    drive eval 'pause_writers; trap - EXIT'
    [[ "$(states)" == *paused* ]] || broken 'nothing is paused'
    sleep 75
    [[ "$(starts)" == "$before" ]] || broken 'a container was restarted during a long pause'
    drive unpause_writers
    running 'start'
    sleep 5
    [[ "$(starts)" == "$before" ]] || broken 'a container was restarted after a long pause'
    pass 'failing health checks restart nothing during a pause of 75 s'
    pass 'start lets services continue that are found paused'

    export FP_BACKUP_PAUSE_LIMIT=5
    hook='sleep 12' refused 'a copy that takes longer than the limit'
    grep -q 'could not be copied within 5 seconds' "$work/out" || broken 'the limit is not named'
    SLOW_PAUSE=8 hook=: refused 'services that take longer than the limit to pause'
    grep -q 'could not be copied within 5 seconds' "$work/out" || broken 'the limit is not named for a slow pause'
    unset FP_BACKUP_PAUSE_LIMIT
    # The guard ends the pause itself while the copy still hangs.
    rm -f "$work/copying"
    hook='sleep 25' FP_BACKUP_PAUSE_LIMIT=5 drive backup "$work/refused" >"$work/out" 2>&1 &
    hanging=$!
    for _ in $(seq 1 300); do [[ -e "$work/copying" ]] && break; sleep 0.2; done
    if drive true >"$work/second" 2>&1; then broken 'a second command was accepted during a backup'; fi
    grep -q 'Another command is working on this installation' "$work/second" || broken 'the second command got no reason'
    pass 'a second command during a backup is refused'
    sleep 12
    [[ "$(states)" != *paused* ]] || broken 'services stay paused beyond the limit'
    kill -0 "$hanging" || broken 'the copy did not hang long enough to show the guard'
    if wait "$hanging"; then broken 'a backup beyond the limit was accepted'; fi
    running 'after the limit'
    pass 'the pause ends at its limit even while the copy hangs, and the backup is refused'
fi

# Restore over data that has changed since, with nothing writing.
stop_app
in_storage touch /data/stop
sleep 2
in_storage find /data -mindepth 1 ! -name stop -delete
if [[ -f "$work/backup/postgres.sql.gz" ]]; then gunzip -c "$work/backup/postgres.sql.gz" | drive load_database >"$work/load" 2>&1; fi
drive restore_objects "$work/backup" <"$work/backup/storage.tar.gz"
[[ $target != helm ]] || kubectl -n fuzzypeanut-system rollout status deployment/storage --timeout=120s >/dev/null
in_storage bash /scripts/check || broken 'the restored databases and storage do not belong together'
if grep -q '^unpause_writers' "$installer/suite.sh"; then
    left=$(in_storage sh -c 'ls /data/blobs | wc -l')
    recorded=$(sql -d files -c 'SELECT count(*) FROM blob WHERE id > 0')
    ((left <= recorded + 1)) || broken "$left contents were restored for $recorded records: deletions were not"
fi
pass 'the restored databases and storage belong together, although every service wrote all the time'
tar tzf "$work/backup/installation.tar.gz" | sort | tr '\n' ' ' | grep -q 'runtime/key runtime/packages/ runtime/packages/0123' ||
    broken 'the installation archive is not complete'
(cd "$work/backup" && sha256sum --quiet -c SHA256SUMS)
pass 'the backup holds the settings, keys and packages, with checksums'
