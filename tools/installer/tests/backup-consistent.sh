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
# A busy machine can take most of the usual minute. The tests of the limit set their own.
export FP_BACKUP_PAUSE_LIMIT=300
pass() { printf 'PASS %s\n' "$*"; }
broken() { printf 'FAIL %s\n' "$*" >&2; exit 1; }

cleanup() {
    local status=$?
    if [[ $status != 0 && $target == helm ]]; then
        { kubectl get pods -A -o wide; kubectl get events -A --sort-by=.lastTimestamp | tail -30; kubectl -n fuzzypeanut-system logs deployment/storage --tail 5; } >&2 || true
    fi
    if [[ $status != 0 && $target == compose ]]; then
        { docker logs --tail 5 "$project-storage"; docker logs --tail 15 "$project-postgres"; } >&2 || true
    fi
    if [[ $status != 0 && -f "$work/out" ]]; then { echo 'The last backup said:'; cat "$work/out"; } >&2; fi
    # After a failure a suspended backup would stay for ever.
    pkill -KILL -f -- "$work" || true
    docker rm -f -v "$project-k3s" "$project-postgres" "$project-storage" "$project-app" "$project-controller" "$project-foreign" "$project-migration" >/dev/null 2>&1 || true
    docker volume rm "${project}_storage-data" "${project}_secrets" "$project-from_storage-data" "$project-to_storage-data" >/dev/null 2>&1 || true
    docker network rm "${project}_postgres" >/dev/null 2>&1 || true
    docker run --rm --network none -v "$work:/work" --entrypoint sh "$postgres_image" -ec 'find /work -mindepth 1 -delete' || true
    rmdir "$work" || true
}
trap cleanup EXIT

# The two copies of the storage alone, on a real disk, whose inode numbers are used again soon. Meanwhile directories are
# made, deleted, renamed, and renamed away and back, and files are rewritten with the same size. Then nothing writes, as in
# the pause. Each restore must give back exactly what was there.
if grep -q '^copy_objects()' "$installer/suite.sh"; then
    copies() (
        project=$project-$1
        dc() { :; }
        fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }
        source <(sed -n '/^# The object store is copied twice/,/^# Removes the PostgreSQL and object-storage/p' "$installer/suite.sh")
        shift
        "$@"
    )
    same() {
        docker run --rm --network none -v "$project-from_storage-data:/from:ro" -v "$project-to_storage-data:/to:ro" --entrypoint diff \
            "$postgres_image" -r --no-dereference /from /to
    }
    cat >"$work/churn" <<'CHURN'
trap 'exit 0' TERM
for k in $(seq 1 60); do mkdir -p "/data/blobs/s$k"; echo "$k" >"/data/blobs/s$k/object"; done
mkdir "/data/an empty one" /data/-rf
echo odd >/data/blobs/$'a\nb\t\\ c\303\244'
echo dash >/data/-rf/--help
ln /data/blobs/s60/object /data/blobs/linked
ln -s /etc /data/outside
ln -s ../../etc/passwd /data/blobs/passwd
touch /data/ready
i=0
while true; do
    i=$((i + 1)) k=$((i % 50 + 1))
    mkdir "/data/blobs/c$i"; echo "$i" >"/data/blobs/c$i/object"
    [[ $i -le 15 ]] || rm -r "/data/blobs/d$((i - 15))"
    [[ $i -le 5 ]] || mv "/data/blobs/c$((i - 5))" "/data/blobs/d$((i - 5))"
    mv "/data/blobs/s$k" /data/blobs/away; mv /data/blobs/away "/data/blobs/s$k"
    printf '%06d\n' "$i" >/data/blobs/rewritten
done
CHURN
    chmod 0755 "$work"
    chmod 0644 "$work/churn"
    docker run -d --name "$project-storage" --network none --memory 256m --cpus 1 -v "$project-from_storage-data:/data" \
        -v "$work/churn:/churn:ro" --entrypoint bash "$postgres_image" /churn >/dev/null
    for _ in $(seq 1 100); do ! docker exec "$project-storage" test -e /data/ready || break; sleep 0.2; done
    for round in $(seq 1 8); do
        mkdir "$work/copies"
        copies from copy_objects "$work/copies"
        docker pause "$project-storage" >/dev/null
        copies from copy_changes "$work/copies"
        if [[ $round == 1 ]]; then
            cp -r "$work/copies" "$work/lacking"
            { head -zn -1 "$work/copies/.now"; printf 'f 5 1 1 1 ./blobs/lost\0end\0'; } >"$work/lacking/.now"
            if copies from check_copies "$work/lacking" 2>"$work/out"; then broken 'a second copy that lacks a file was accepted'; fi
            grep -q '^5 ./blobs/lost' "$work/out" || broken 'the missing file is not named'
            # A list that lost its end on the way, exactly after an entry, or everything.
            for entries in -3 0; do
                head -zn "$entries" "$work/copies/.now" >"$work/lacking/.now"
                if copies from check_copies "$work/lacking" 2>"$work/out"; then broken 'a list that is not complete was accepted'; fi
                grep -q 'list of the object storage is not complete' "$work/out" || broken 'the reason is not given'
            done
            rm -rf "$work/lacking"
        fi
        copies from check_copies "$work/copies"
        copies from check_objects "$work/copies" || broken "round $round: a complete backup was refused"
        docker volume rm "$project-to_storage-data" >/dev/null 2>&1 || true
        copies to restore_objects "$work/copies"
        same || broken "round $round: the restored storage differs"
        docker unpause "$project-storage" >/dev/null
        [[ $round == 8 ]] || rm -rf "$work/copies"
    done
    # Each damage is refused while the old data is still there, and a missing file also by the restore itself.
    damaged() {
        if copies from check_objects "$work/copies" 2>"$work/out"; then broken "$1 was accepted"; fi
        grep -q "$2" "$work/out" || broken "$1: the reason is not given"
    }
    cp "$work/copies/storage-files.gz" "$work/list"
    printf 'f 3 ./blobs/lost\0' | gzip >>"$work/copies/storage-files.gz"
    damaged 'a backup that lacks a file' 'In neither archive'
    if copies to restore_objects "$work/copies" >"$work/out" 2>&1; then broken 'a restore that lacks a file was accepted'; fi
    grep -q 'not what the backup lists' "$work/out" || broken 'the reason is not given'
    { cat "$work/list"; printf 'd 0 ./blobs/../../tmp\0' | gzip; } >"$work/copies/storage-files.gz"
    damaged 'a list with a path that leaves the storage' 'Not a list'
    cp "$work/list" "$work/copies/storage-files.gz"
    head -c 2000 "$work/copies/storage.tar.gz" >"$work/short"
    mv "$work/short" "$work/copies/storage.tar.gz"
    damaged 'a damaged archive' 'unexpected end of file'
    pass 'the copies give back every file, whatever was deleted, renamed or rewritten meanwhile, and damage is noticed'

    # A backup of an earlier installer: tar's incremental archives and no list. Files were changed, added and deleted
    # between the two, but no directory, for which this form is not safe.
    docker stop "$project-storage" >/dev/null
    mkdir "$work/earlier"
    for archive in storage storage-changes; do
        [[ $archive == storage ]] || docker run --rm --network none -v "$project-from_storage-data:/data" --entrypoint bash "$postgres_image" \
            -euc 'rm /data/blobs/s1/object; echo later >/data/blobs/s2/later; echo changed >/data/blobs/s3/object'
        docker run --rm --network none -v "$project-from_storage-data:/data:ro" -v "$work/earlier:/snapshot" --entrypoint tar "$postgres_image" \
            czf - --listed-incremental=/snapshot/.objects --no-check-device -C /data . >"$work/earlier/$archive.tar.gz"
    done
    copies from check_objects "$work/earlier" || broken 'a backup of an earlier installer was refused'
    docker volume rm "$project-to_storage-data" >/dev/null
    copies to restore_objects "$work/earlier"
    same || broken 'the storage restored from an earlier backup differs'
    docker run --rm --network none -v "$work:/work" --entrypoint rm "$postgres_image" -rf /work/earlier
    pass 'a backup of an earlier installer is restored'
    docker rm -f "$project-storage" >/dev/null
    docker volume rm "$project-from_storage-data" "$project-to_storage-data" >/dev/null
    rm -rf "$work/copies" "$work/out" "$work/list" "$work/churn"
fi

mkdir -p "$home/state" "$home/runtime/packages" "$home/runtime/sources" "$home/backups" "$work/scripts"
touch "$home/settings" "$home/state/directory"
echo fixture >"$home/tag"
echo secret >"$home/runtime/key"
echo package >"$home/runtime/packages/0123"

cat >"$work/scripts/storage" <<'SCRIPT'
sql() { psql -X -q -At -v ON_ERROR_STOP=1 -h postgres -U postgres -d "$1" -c "$2"; }
until sql files 'SELECT 1 FROM blob LIMIT 1' >/dev/null 2>&1 || [ -e /data/stop ]; do sleep 0.2; done
# A connection that was being opened when a long pause began is refused after it.
keep() { until sql files "$1"; do sleep 0.2; done; }
i=0
while [ ! -e /data/stop ]; do
    i=$((i + 1))
    mkdir -p "/data/blobs/$i"
    echo "$i" >"/data/blobs/$i/chunk"
    keep "INSERT INTO blob VALUES ($i, 'chunk') ON CONFLICT DO NOTHING"
    cp "/data/blobs/$i/chunk" "/data/blobs/$i/object"
    keep "UPDATE blob SET layout='object' WHERE id=$i"
    rm "/data/blobs/$i/chunk"
    mv "/data/blobs/$i" /data/away
    mv /data/away "/data/blobs/$i"
    if [ $i -gt 15 ]; then
        keep "DELETE FROM blob WHERE id=$((i - 15))"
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
CREATE TABLE held (id int);
CREATE TABLE link (id int); INSERT INTO link VALUES (0);
CREATE TABLE blob (id int PRIMARY KEY, layout text); INSERT INTO blob VALUES (0, 'chunk'), (-1, 'chunk');
\\c a_grants
INSERT INTO granted VALUES (0);"

# The installer's steps with stand-ins for what they reach in a complete installation. HOOK runs while the services
# should be paused, LATER when they run again and before the databases are written.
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
if declare -F start_dump >/dev/null; then
    eval "installer_$(declare -f start_dump)"
    start_dump() {
        installer_start_dump "$@" || return
        touch "$work/copying"
        eval "$HOOK"
    }
    eval "installer_$(declare -f finish_dump)"
    finish_dump() {
        touch "$work/writing"
        eval "${LATER:-:}"
        installer_finish_dump
    }
else
    eval "installer_$(declare -f dump_database)"
    dump_database() {
        installer_dump_database "$@"
        eval "$HOOK"
    }
fi
if [[ -n "${SLOW_PAUSE:-}" ]]; then
    eval "installer_$(declare -f pause_writers)"
    pause_writers() { installer_pause_writers; sleep "$SLOW_PAUSE"; }
fi
if [[ -n "${SLOW_READ:-}" ]]; then
    eval "installer_$(declare -f read_objects)"
    read_objects() { touch "$work/stopped"; sleep "$SLOW_READ"; installer_read_objects; }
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
    # The migration of an application, as the controller runs it.
    migration() {
        if [[ $1 == start ]]; then container migration --label fuzzypeanut.io/migration=fixture --network "${project}_postgres" --entrypoint sleep "$postgres_image" 86400
        else docker rm -f "$project-migration" >/dev/null; fi
    }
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
    migration() {
        if [[ $1 == start ]]; then
            kubectl -n fp-workloads run migration --image "docker.io/library/$postgres_image" --restart Never \
                --labels fuzzypeanut.io/migration=fixture,fuzzypeanut.io/installation=fixture --command -- sleep 86400 >/dev/null
            kubectl -n fp-workloads wait --for=condition=Ready pod/migration --timeout=120s >/dev/null
        else kubectl -n fp-workloads delete pod migration --now >/dev/null; fi
    }
    starts() {
        { kubectl -n fuzzypeanut-system get pods -l app.kubernetes.io/name=storage -o json; kubectl -n fp-workloads get pods -o json; } |
            jq -r '.items[] | .metadata.name + (.status.containerStatuses[] | " \(.containerID) \(.restartCount)")'
    }
    stop_app() { kubectl -n fp-workloads delete deployment app --wait=true >/dev/null; }
fi
for _ in $(seq 1 90); do sql -c 'SELECT 1' >/dev/null 2>&1 && break; sleep 1; done
sql <<<"$schema"

written() { sql -d files -c 'SELECT (SELECT max(id) FROM blob) + (SELECT max(id) FROM link)'; }
sessions() { sql -c "SELECT count(*) FROM pg_stat_activity WHERE query LIKE '%pg_export_snapshot%' AND pid <> pg_backend_pid()"; }
# reached MARKER PID CASE waits until the backup PID makes the file MARKER. One that ends before did not get that far.
reached() {
    for _ in $(seq 1 600); do
        [[ ! -e "$work/$1" ]] || return 0
        kill -0 "$2" 2>/dev/null || broken "$3: the backup ended before the test could interrupt it"
        sleep 0.2
    done
    broken "$3: the backup did not get as far as '$1'"
}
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
# The services write on for some seconds before the databases are written, and nothing may empty or alter a table.
export -f sql written
later='before=$(written); sleep 6; (($(written) > before + 4)) || fail "the services do not write while the databases are copied"
    ! sql -d a_grants -c "SET lock_timeout = 1000; TRUNCATE granted" 2>"$work/truncate" || fail "a table was emptied before it was written"
    grep -q "lock timeout" "$work/truncate"'
LATER=$later drive backup "$work/backup"
running 'after the backup'
[[ "$(sessions)" == 0 ]] || broken 'a session of the backup is left'
pass 'a backup completes, and every service continues before the databases are written'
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
    # Whether what it deletes makes the second copy fail depends on the moment, so here the copy always fails.
    hook="$wake; in_objects() { return 1; }" refused 'a service that wakes and makes the second copy fail'
    grep -q 'started or continued during the pause' "$work/out" || broken 'the reason is not given'
    hook='in_objects() { return 1; }' refused 'a second copy that fails alone'
    grep -q 'last changes in the object storage could not be copied' "$work/out" || broken 'the reason is not given'
    interrupted() {
        rm -f "$work/copying"
        hook='sleep 6' drive backup "$work/refused" >"$work/out" 2>&1 &
        local job=$! status=0
        reached copying "$job" "$1"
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
    export LATER='sql -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query LIKE \$\$%pg_export_snapshot%\$\$ AND pid <> pg_backend_pid()" >/dev/null'
    hook=: refused 'a session that breaks off'
    grep -q 'The databases could not be copied' "$work/out" || broken 'the reason is not given'
    unset LATER
    sql -d files -c 'BEGIN; LOCK TABLE held IN ACCESS EXCLUSIVE MODE; SELECT pg_sleep(600)' >/dev/null 2>&1 &
    holder=$!
    hook=: refused 'a long transaction that locks a table'
    grep -q 'a long transaction locks a table' "$work/out" || broken 'the reason is not given'
    sql -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query LIKE '%pg_sleep(600)%' AND pid <> pg_backend_pid()" >/dev/null
    wait "$holder" || true
    migration start
    all_running_before=$all_running
    if [[ $target == helm ]]; then all_running+=' running'; fi
    hook=: refused 'a migration that runs'
    all_running=$all_running_before
    grep -q 'is being installed or updated' "$work/out" || broken 'the reason is not given'
    migration stop
    rm -f "$work/writing"
    hook=: LATER='sleep 15' drive backup "$work/refused" >"$work/out" 2>&1 &
    writing=$!
    reached writing "$writing" 'KILL while the databases are written'
    [[ "$(sessions)" -gt 0 ]] || broken 'no session keeps the databases'
    kill -KILL "$(pgrep -P "$writing" -f "$work/suite.sh" || echo "$writing")"
    wait "$writing" || true
    for _ in $(seq 1 60); do [[ "$(states)" != "$all_running" || "$(sessions)" != 0 ]] || break; sleep 1; done
    running 'KILL while the databases are written'
    [[ "$(sessions)" == 0 ]] || broken 'KILL: a session of the backup is left'
    rm -rf "$work/refused.partial"
    pass 'SIGKILL while the databases are written: the controllers run again and no session is left'
    interrupted KILL
    for _ in $(seq 1 60); do [[ "$(states)" != "$all_running" ]] || break; sleep 1; done
    running KILL
    rm -rf "$work/refused.partial"
    pass 'SIGKILL: the guard lets every service continue'
    rm -f "$work/stopped"
    hook=: SLOW_READ=20 drive backup "$work/refused" >"$work/out" 2>&1 &
    stopping=$!
    reached stopped "$stopping" 'KILL before the pause'
    kill -KILL "$(pgrep -P "$stopping" -f "$work/suite.sh" || echo "$stopping")"
    wait "$stopping" || true
    for _ in $(seq 1 60); do [[ "$(states)" != "$all_running" ]] || break; sleep 1; done
    # Also after a stop that was still under way would have ended.
    sleep 15
    running 'KILL before the pause'
    rm -rf "$work/refused.partial"
    pass 'SIGKILL after the controllers were stopped and before the pause: they run again'
    # The next command finds them running, and what it stops then stays stopped.
    rm -f "$work/stopped"
    hook=: SLOW_READ=20 drive backup "$work/refused" >"$work/out" 2>&1 &
    stopping=$!
    reached stopped "$stopping" 'KILL and the next command at once'
    kill -KILL "$(pgrep -P "$stopping" -f "$work/suite.sh" || echo "$stopping")"
    drive eval 'stopped_controllers=$(running_controllers)
        [[ -n "$stopped_controllers" ]] || fail "the controllers do not run yet"
        stop_controllers; sleep 20
        [[ -z "$(running_controllers)" ]] || fail "the controllers were started again"
        start_controllers' || broken 'KILL and the next command at once'
    wait "$stopping" || true
    rm -rf "$work/refused.partial"
    running 'KILL and the next command at once'
    pass 'SIGKILL: the next command waits until the controllers run, and nothing starts them behind it'

    # Ctrl-C and, while the backup is being ended, Ctrl-Z.
    interrupted_twice() {
        local job driver status=0
        rm -f "$work/copying"
        hook='sleep 6' drive backup "$work/refused" >"$work/out" 2>&1 &
        job=$!
        reached copying "$job" 'TERM, then TSTP'
        driver=$(pgrep -P "$job" -f "$work/suite.sh" || echo "$job")
        kill -TERM "$driver"
        # The services continue in the first step of ending it.
        for _ in $(seq 1 150); do [[ "$(states)" == *paused* ]] || break; sleep 0.1; done
        for _ in $(seq 1 50); do kill -TSTP "$driver" 2>/dev/null || break; sleep 0.2; done
        ! grep -q '^State:.*stopped' "/proc/$driver/status" 2>/dev/null || broken 'a backup that is being ended was suspended'
        wait "$job" || status=$?
        [[ $status != 0 && ! -e "$work/refused.partial" ]] || broken "TERM, then TSTP: status $status"
    }
    interrupted_twice
    running 'TERM, then TSTP'
    pass 'Ctrl-Z while an interrupted backup is being ended does not suspend it'

    # Ctrl-Z in a terminal suspends the command, its copies and everything else in its process group.
    rm -f "$work/copying"
    HOOK='sleep 5' FP_BACKUP_PAUSE_LIMIT=8 python3 -I - "$work" 3>"$work/suspended" <<'TERMINAL' &
import os, pty, sys, threading, time
work = sys.argv[1]
script = '''set -m
bash "$1/suite.sh" backup "$1/refused"
echo "suspended $?" >&3
until [[ -e "$1/resume" ]]; do sleep 0.2; done
fg
echo "ended $?" >&3'''
os.set_inheritable(3, True)
child, terminal = pty.fork()
if child == 0:
    os.execvp("bash", ["bash", "-c", script, "bash", work])
def show():
    with open(work + "/out", "wb") as out:
        try:
            while data := os.read(terminal, 4096):
                out.write(data)
                out.flush()
        except OSError:
            pass
reader = threading.Thread(target=show)
reader.start()
deadline = time.time() + 120
while not os.path.exists(work + "/copying") and time.time() < deadline:
    time.sleep(0.1)
os.write(terminal, b"\x1a")
os.waitpid(child, 0)
reader.join()
TERMINAL
    terminal=$!
    for _ in $(seq 1 600); do [[ -s "$work/suspended" ]] && break; sleep 0.2; done
    [[ "$(cat "$work/suspended")" == 'suspended 148' ]] || { cat "$work/out" >&2; broken "Ctrl-Z did not suspend the backup: $(cat "$work/suspended")"; }
    for _ in $(seq 1 40); do [[ "$(states)" == *paused* ]] || break; sleep 1; done
    [[ "$(states)" != *paused* ]] || broken 'services stay paused while the backup is suspended'
    progress 'Ctrl-Z'
    touch "$work/resume"
    wait "$terminal" || true
    grep -qx 'ended 1' "$work/suspended" || { cat "$work/out" >&2; broken 'a backup that was suspended was accepted'; }
    [[ ! -e "$work/refused" && ! -e "$work/refused.partial" ]] || broken 'Ctrl-Z left a partial backup'
    running 'Ctrl-Z'
    pass 'Ctrl-Z: the services continue at the limit, and the backup is refused when it is resumed'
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
    export FP_BACKUP_PAUSE_LIMIT=300
    # The guard ends the pause itself while the copy still hangs.
    rm -f "$work/copying"
    hook='sleep 25' FP_BACKUP_PAUSE_LIMIT=5 drive backup "$work/refused" >"$work/out" 2>&1 &
    hanging=$!
    reached copying "$hanging" 'a copy that hangs'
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
tar tzf "$work/backup/installation.tar.gz" | sort | tr '\n' ' ' | grep 'runtime/key runtime/packages/ runtime/packages/0123' >/dev/null ||
    broken 'the installation archive is not complete'
if [[ $target == compose ]]; then docker logs "$project-postgres" >"$work/postgres" 2>&1
else kubectl -n fuzzypeanut-system logs postgres-0 >"$work/postgres"; fi
if grep 'terminating any other active server processes' "$work/postgres"; then broken 'PostgreSQL restarted because of the backup'; fi
pass 'PostgreSQL never restarted'
(cd "$work/backup" && sha256sum --quiet -c SHA256SUMS)
pass 'the backup holds the settings, keys and packages, with checksums'
