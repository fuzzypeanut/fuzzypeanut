#!/usr/bin/env bash
# Multi-replica recovery and revocation measurements (PRD 0061; PRD 0006 AR-4) on a disposable Restricted K3s node in
# Docker. Installs the suite with FP_TARGET=helm, runs FP_TEST_REPLICAS (default 3) replicas of every platform service
# that serves requests, and asks each replica directly, so one slow replica cannot hide behind the Service:
#   1. policy withdraws one permission of a member (Contacts, Calendar, Files): every replica denies the member's next
#      request, and ends the open downloads and uploads that needed it;
#   2. an administrator disables a plugin: every Gateway replica stops serving it;
#   3. an operator recovers the administrator's account: every replica refuses the old sessions, device credential,
#      delegated proofs, and open downloads and uploads;
#   4. one replica of each service, then the only Pod of each application, of the object storage and of PostgreSQL, is
#      lost while clients write to all seven applications: they keep or regain service, no failure is reported as a
#      denial, and every acknowledged write exists exactly once;
#   5. the node is killed and started again under load: everything returns without an operator, all seven applications
#      run, and every write exists exactly once, also one that was in flight and is repeated with the same key.
# Times are from the authority's own journal, whose clock the node, PostgreSQL and the observer share. The limit is
# five seconds (PRD 0002). Destroys the node and installation it creates.
#
#   FP_HOME=... FP_TEST_BROWSER_IMAGE=... FP_TEST_WHEELS=... replicas.sh
# FP_TEST_WHEELS holds the wheels of components/identity/tests/requirements.lock.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
export FP_HOME=${FP_HOME:?Set FP_HOME to a disposable directory}
wheels=${FP_TEST_WHEELS:?Set FP_TEST_WHEELS to the wheels of components/identity/tests/requirements.lock}
browser_image=${FP_TEST_BROWSER_IMAGE:?Build components/shell/tests/Dockerfile and set FP_TEST_BROWSER_IMAGE}
replicas=${FP_TEST_REPLICAS:-3}
evidence=${FP_EVIDENCE:-$FP_HOME-evidence}
node=${FP_TEST_NODE:-fp-ci-k3s}
app_port=${FP_APP_PORT:-8443}
admin_port=${FP_ADMIN_PORT:-8444}
browser_app_port=$app_port
browser_admin_port=$admin_port
suite=tools/installer/suite.sh
services=(identity authorization audit registry fp-auth admin-auth app admin)
mkdir -p "$evidence"
work=$(mktemp -d)
chmod 0755 "$work"
results="$evidence/replicas.txt"
pass() { printf 'PASS %s\n' "$*" | tee -a "$results"; }
measure() { printf 'MEASURE %s\n' "$*" | tee -a "$results"; }
fail() { printf 'FAIL %s\n' "$*" | tee -a "$results" >&2; exit 1; }
# shellcheck source=tools/installer/tests/browser.sh
source tools/installer/tests/browser.sh
# shellcheck source=tools/installer/tests/withhold.sh
source tools/installer/tests/withhold.sh
browser() {
    browser_run -e FP_APP_ORIGIN="https://fp-app.localhost:$app_port" -e FP_ADMIN_ORIGIN="https://fp-admin.localhost:$admin_port" \
        -e FP_ORGANIZATION=household -v "$work:/state" -v "$evidence:/evidence" \
        -v "$PWD/tools/installer/tests/suite-browser.mjs:/fixture-test/test.mjs:ro" -- \
        /fixture-test/test.mjs "$@" | tee -a "$results"
}
forwarder=
forward() {
    [[ -z "$forwarder" ]] || { kill "$forwarder" 2>/dev/null || true; wait "$forwarder" 2>/dev/null || true; }
    bash "$suite" forward >"$work/forward.log" 2>&1 &
    forwarder=$!
    for _ in $(seq 1 30); do
        curl -sk --max-time 2 -o /dev/null "https://127.0.0.1:$app_port/" &&
            curl -sk --max-time 2 -o /dev/null "https://127.0.0.1:$admin_port/" && return
        sleep 1
    done
    cat "$work/forward.log" >&2
    return 1
}
cleanup() {
    local status=$?
    if [[ $status != 0 ]]; then
        # The node is removed below, so keep what explains the failure. The logs hold no credentials by design.
        { docker exec "$node" kubectl get pods -A -o wide
          # Why PostgreSQL's container ended before, such as OOMKilled, and its last lines.
          docker exec "$node" kubectl -n fuzzypeanut-system get pod postgres-0 -o jsonpath='{.status.containerStatuses[0].lastState}{"\n"}'
          docker exec "$node" kubectl -n fuzzypeanut-system logs postgres-0 --previous --tail 30
          docker exec "$node" sh -c 'for pod in $(kubectl -n fuzzypeanut-system get pods -o name); do
              echo "== $pod"; kubectl -n fuzzypeanut-system logs "$pod" --tail 60 --all-containers; done
              for pod in $(kubectl -n fp-workloads get pods -o name); do
              echo "== $pod"; kubectl -n fp-workloads logs "$pod" --tail 60 --all-containers; done'
        } >"$evidence/diagnostics.txt" 2>&1 || true
    fi
    [[ -z "$forwarder" ]] || kill "$forwarder" 2>/dev/null || true
    [[ -z "${observer:-}" ]] || docker rm -f "$observer" >/dev/null 2>&1 || true
    docker rm -f "$node" >/dev/null 2>&1 || true
}
trap cleanup EXIT
bash tools/installer/tests/k3s-node.sh "$node" "$work/kubeconfig"
export KUBECONFIG=$work/kubeconfig FP_TARGET=helm FP_CTR="docker exec -i $node ctr"
platform() { kubectl -n fuzzypeanut-system "$@"; }
sql() {
    platform exec statefulset/postgres -- sh -c \
        'PGPASSWORD="$(cat /run/fp/admin-password)" psql -U postgres -d "$0" -v ON_ERROR_STOP=1 -Atc "$1"' "$1" "$2"
}
now() { date +%s.%N; }

run_withheld "$work/install.out" bash "$suite" install
forward
install -m 0600 "$FP_HOME/runtime/credentials/enrollment-invitation" "$work/enrollment-invitation"
browser enroll
browser webdav
browser seed

for service in "${services[@]}"; do platform scale deployment "$service" --replicas="$replicas" >/dev/null; done
settled() { for service in "${services[@]}"; do platform rollout status "deployment/$service" --timeout=300s >/dev/null; done; }
settled
forward
pass "$replicas replicas of ${services[*]} are ready under Restricted Pod Security"
actor=$(cat "$FP_HOME/state/administrator")
python_image=$(sed -n 's/^python_image=//p' "$suite")
mkdir -m 0755 "$work/observer" "$work/python"
docker run --rm --network none --user "$(id -u):$(id -g)" -v "$wheels:/wheels:ro" -v "$work/python:/python" \
    "$python_image" pip install -q --no-index --find-links /wheels --target /python cryptography
install -m 0600 "$FP_HOME/runtime/app/owner-app.key" "$work/gateway.key"

# Runs replicas.py in the node's network namespace, where each Pod answers at its own address.
observe() {
    docker run --rm --network "container:$node" --user "$(id -u):$(id -g)" -v "$work/observer:/state" \
        -v "$work/python:/python:ro" -e PYTHONPATH=/python -v "$work/gateway.key:/gateway.key:ro" \
        -v "$FP_HOME/runtime/operator/ca.crt:/ca.crt:ro" -v "$PWD/tools/installer/tests/replicas.py:/replicas.py:ro" \
        "$python_image" python /replicas.py "$@"
}
observer=
observe_start() {
    rm -f "$work/observer/stop" "$work/observer/watching"
    observer=$(docker run -d --network "container:$node" --user "$(id -u):$(id -g)" -v "$work/observer:/state" \
        -v "$work/python:/python:ro" -e PYTHONPATH=/python -v "$work/gateway.key:/gateway.key:ro" \
        -v "$FP_HOME/runtime/operator/ca.crt:/ca.crt:ro" -v "$PWD/tools/installer/tests/replicas.py:/replicas.py:ro" \
        "$python_image" python /replicas.py "$@")
    for _ in $(seq 1 120); do
        [[ -e "$work/observer/watching" ]] && return
        [[ "$(docker inspect -f '{{.State.Running}}' "$observer")" == true ]] || break
        sleep 0.5
    done
    docker logs "$observer" >&2
    fail "the observer ($1) did not start"
}
observe_stop() {
    touch "$work/observer/stop"
    [[ "$(docker wait "$observer")" == 0 ]] || { docker logs "$observer" >&2; fail 'the observer failed'; }
    docker rm "$observer" >/dev/null
    observer=
}
# The Pods, Services, sessions and Contacts route the observer uses.
configure_observer() {
    local pods='{}' addresses service
    for service in "${services[@]}"; do
        addresses=$(platform get pods -l "app.kubernetes.io/name=$service" --field-selector=status.phase=Running -o json |
            jq -c '[.items[] | select(.metadata.deletionTimestamp == null) | .status.podIP]')
        [[ "$(jq length <<<"$addresses")" == "$replicas" ]] || fail "$service does not run $replicas replicas: $addresses"
        pods=$(jq -c --arg service "$service" --argjson addresses "$addresses" '.[$service] = $addresses' <<<"$pods")
    done
    jq -n --argjson pods "$pods" --slurpfile session "$work/session.json" --slurpfile device "$work/webdav.json" \
        --arg address "$(platform get service app -o jsonpath='{.spec.clusterIP}')" \
        --argjson port "$(platform get service app -o jsonpath='{.spec.ports[0].port}')" \
        --arg app "fp-app.localhost:$app_port" --arg admin "fp-admin.localhost:$admin_port" '
        def cookie($host): $session[0].cookies[] | select(.name == "__Host-fp_session" and .domain == $host) | .value;
        {pods: $pods, services: {app: $address}, servicePort: $port, hosts: {app: $app, admin: $admin},
         sessions: {app: cookie("fp-app.localhost"), admin: cookie("fp-admin.localhost")},
         device: {username: $device[0].username, password: $device[0].password}, download: "/dav/webdav/replica-download.bin",
         route: {action: "org.fuzzypeanut.contacts.personal", resourceOwner: "org.fuzzypeanut.contacts", resourceType: "platform.route",
                 resourceId: "personal", capabilityVersion: "1.0.0"}}' >"$work/observer/replicas.json"
    chmod 0600 "$work/observer/replicas.json"
}
connections() {
    measure "PostgreSQL connections $1: $(sql postgres "SELECT count(*) || ' of ' || current_setting('max_connections') FROM pg_stat_activity WHERE backend_type='client backend'")"
}
# Installs POLICY as the organization's next policy with Authorization's own operator command, in a one-off Pod of its
# Deployment, as suite.sh does.
install_policy() {
    local policy=$1 revision phase pod
    revision=$(sql fp_authorization "SELECT revision FROM organization_policy WHERE organization_id='household'")
    pod="fp-test-policy-$revision"
    platform create secret generic "$pod" --from-file=policy.json="$policy" >/dev/null
    platform get deployment authorization -o json | jq -c --arg pod "$pod" --arg revision "$revision" '
        {apiVersion: "v1", kind: "Pod", metadata: {name: $pod, labels: {"app.kubernetes.io/name": "operator",
            "app.kubernetes.io/part-of": "fuzzypeanut"}}, spec: (.spec.template.spec
        | .containers[0] |= (del(.readinessProbe, .livenessProbe, .startupProbe, .ports)
            | .args = ["install-policy", "replica-test", "household", $revision, "/input/policy.json"]
            | .env = ([.env[]? | select(.name != "FP_DATABASE_URL_FILE")]
                + [{name: "FP_DATABASE_URL_FILE", value: "/bootstrap/authorization-url"}])
            | .volumeMounts += [{name: "bootstrap", mountPath: "/bootstrap", readOnly: true},
                {name: "input", mountPath: "/input", readOnly: true}])
        | .volumes += [{name: "bootstrap", secret: {secretName: "operator-runtime", defaultMode: 288}},
            {name: "input", secret: {secretName: $pod, defaultMode: 288}}]
        | del(.serviceAccountName) | .automountServiceAccountToken = false | .restartPolicy = "Never")}' |
        platform create -f - >/dev/null
    for _ in $(seq 1 60); do
        phase=$(platform get pod "$pod" -o jsonpath='{.status.phase}')
        [[ "$phase" == Succeeded || "$phase" == Failed ]] && break
        sleep 1
    done
    platform logs "$pod" >&2 || true
    platform delete pod "$pod" --wait=false >/dev/null
    platform delete secret "$pod" >/dev/null
    [[ "$phase" == Succeeded ]] || fail "the policy operator ended: $phase"
}
contacts='Contacts through the Gateway'
calendar='Calendar through the Gateway'
sessions=('browser session' "$contacts" "$calendar" 'WebDAV device credential' 'new delegation for the session' 'last delegated proof issued')
report() { observe report /state/samples.json "$@" | tee -a "$results"; }
files=('WebDAV device credential' 'open WebDAV download' 'open WebDAV upload')
# Identity records one refusal for each transfer a withdrawal ended: a download and an upload on each Gateway replica.
# Its times say when the Gateways stopped, whatever a client still had to read. Run this before `report`, which can fail.
refusals() {
    local times count last
    times=$(sql fp_identity "SELECT round(1000*(extract(epoch FROM occurred_at)-$1)) FROM device_credential_event
        WHERE action='refuse' AND occurred_at>=to_timestamp($1) ORDER BY occurred_at")
    count=$(grep -c . <<<"$times" || true)
    last=$(tail -n 1 <<<"$times")
    measure "refusals of open transfers recorded by Identity: $count, in ms after the withdrawal: $(paste -sd ' ' <<<"$times")"
    [[ "$count" == $((2 * replicas)) ]] || fail "Identity recorded $count refusals for $((2 * replicas)) ended transfers"
    ((last < 5000)) || fail "a Gateway ended a transfer only $last ms after the withdrawal"
}

browser signin
configure_observer
# PostgreSQL's memory: now, and its highest since the container started, which counts file cache.
database() {
    connections "$1"
    measure "PostgreSQL memory $1: $(platform exec statefulset/postgres -- sh -c '
        limit=$(cat /sys/fs/cgroup/memory.max); [ "$limit" = max ] || limit="$((limit / 1048576)) MiB"
        used=$(awk "\$1 == \"anon\" || \$1 == \"shmem\" { sum += \$2 } END { print int(sum / 1048576) }" /sys/fs/cgroup/memory.stat)
        echo "$used MiB in use, peak $(($(cat /sys/fs/cgroup/memory.peak) / 1048576)) MiB, limit $limit"')"
}
# Running out of memory would show only as an outage that the clients recover from.
unplanned_restarts() {
    local restarts
    restarts=$(platform get pod postgres-0 -o jsonpath='{.status.containerStatuses[0].restartCount}')
    [[ "$restarts" == 0 ]] || fail "PostgreSQL restarted $restarts times $1"
}
database "with $replicas replicas of each service, idle"

# 1. A member loses one permission by policy; the rest of the member's access must stay.
sql fp_authorization "SELECT snapshot FROM organization_policy WHERE organization_id='household'" >"$work/policy.json"
jq --arg actor "$actor" '.members[$actor].scopes.deny += ["org.fuzzypeanut.contacts.personal"]' "$work/policy.json" >"$work/withdrawn.json"
jq 'del(.download)' "$work/observer/replicas.json" >"$work/observer/next.json"
cp "$work/observer/replicas.json" "$work/with-download.json"
mv "$work/observer/next.json" "$work/observer/replicas.json"
observe_start watch /state/samples.json
install_policy "$work/withdrawn.json"
sleep 8
observe_stop
withdrawn=$(sql fp_authorization "SELECT extract(epoch FROM max(occurred_at)) FROM policy_operator_journal WHERE actor='replica-test'")
echo "MEASURE policy withdrawal of Contacts from one member" | tee -a "$results"
report "$withdrawn" 0 "$contacts" 'last delegated proof issued'
install_policy "$work/policy.json"
pass 'every replica denied the withdrawn permission within five seconds of its commit and kept serving everything else'

# The same for Calendar.
jq --arg actor "$actor" '.members[$actor].scopes.deny += ["org.fuzzypeanut.calendar.personal"]' "$work/policy.json" >"$work/withdrawn.json"
observe_start watch /state/samples.json
install_policy "$work/withdrawn.json"
sleep 8
observe_stop
withdrawn=$(sql fp_authorization "SELECT extract(epoch FROM max(occurred_at)) FROM policy_operator_journal WHERE actor='replica-test'")
echo "MEASURE policy withdrawal of Calendar from one member" | tee -a "$results"
report "$withdrawn" 0 "$calendar"
install_policy "$work/policy.json"
pass 'every Gateway replica denied Calendar within five seconds of the policy commit and kept serving everything else'

# The same for Files, with one open download and upload on each Gateway replica. The device credential stays valid.
cp "$work/with-download.json" "$work/observer/replicas.json"
head -c 201326592 /dev/zero >"$work/observer/download.bin"
device=$(jq -r '"\(.device.username):\(.device.password)"' "$work/observer/replicas.json")
uploaded=$(curl -sS -o "$work/upload-answer.txt" -w '%{http_code} after %{time_total} s and %{size_upload} bytes' \
    --cacert "$FP_HOME/runtime/operator/ca.crt" --resolve "fp-app.localhost:$app_port:127.0.0.1" -K - \
    -T "$work/observer/download.bin" "https://fp-app.localhost:$app_port/dav/webdav/replica-download.bin" <<<"user = \"$device\"") ||
    uploaded="no answer: $uploaded"
[[ "$uploaded" == 201* ]] || fail "the upload of the file for the open downloads: $uploaded: $(head -c 500 "$work/upload-answer.txt")"
rm "$work/observer/download.bin"
jq --arg actor "$actor" '.members[$actor].scopes.deny += ["org.fuzzypeanut.files.workspace"]' "$work/policy.json" >"$work/withdrawn.json"
observe_start watch /state/samples.json
install_policy "$work/withdrawn.json"
sleep 8
observe_stop
withdrawn=$(sql fp_authorization "SELECT extract(epoch FROM max(occurred_at)) FROM policy_operator_journal WHERE actor='replica-test'")
echo "MEASURE policy withdrawal of Files from one member" | tee -a "$results"
refusals "$withdrawn"
report "$withdrawn" 0 "${files[@]}"
install_policy "$work/policy.json"
jq 'del(.download)' "$work/with-download.json" >"$work/observer/replicas.json"
pass 'every replica ended the open downloads and uploads within five seconds of the policy commit, and Identity recorded each'

# 2. An administrator disables Contacts for the organization and enables it again. Calendar requires it and stops with it.
journal=$(sql fp_registry 'SELECT coalesce(max(id),0) FROM registry_journal')
observe_start watch /state/samples.json
browser replaced contacts
observe_stop
sql fp_registry "SELECT id, extract(epoch FROM recorded_at), action, subject FROM registry_journal WHERE id>$journal ORDER BY id" |
    tee "$evidence/registry-journal.txt"
disabled=$(sql fp_registry "SELECT extract(epoch FROM recorded_at) FROM registry_journal WHERE id>$journal ORDER BY id LIMIT 1")
enabled=$(sql fp_registry "SELECT extract(epoch FROM recorded_at) FROM registry_journal WHERE id>$journal ORDER BY id OFFSET 1 LIMIT 1")
echo 'MEASURE plugin disablement of Contacts' | tee -a "$results"
report "$disabled" "$enabled" "$contacts" "$calendar"
pass 'every Gateway replica stopped serving the disabled plugin and the one that requires it within five seconds of its commit and kept serving everything else'

# 3. Recovery of the administrator's account by the operator, with one open download and upload on each Gateway replica.
cp "$work/with-download.json" "$work/observer/replicas.json"
observe_start watch /state/samples.json
bash "$suite" recover-administrator >/dev/null
sleep 8
observe_stop
recovered=$(sql fp_identity "SELECT extract(epoch FROM max(created_at)) FROM identity_operator_journal WHERE action='issue-recovery-invitation'")
[[ -n "$recovered" ]] || fail 'Identity recorded no recovery'
echo 'MEASURE operator recovery of the administrator account' | tee -a "$results"
refusals "$recovered"
report "$recovered" 0 "${sessions[@]}" 'open WebDAV download' 'open WebDAV upload'
pass 'every replica refused the recovered account'"'"'s sessions, device credential, delegated proofs, open downloads and open uploads within five seconds of the commit, and none accepted them again'
install -m 0600 "$FP_HOME/runtime/credentials/enrollment-invitation" "$work/enrollment-invitation"
browser recover
browser verify
pass 'the owner re-enrolled through the replicated services with the account and data intact'

# 4. Loss of one replica of each service, then of the only Pod of each application, of the object storage and of
# PostgreSQL, under continuous reads and writes. Files is written over WebDAV, and the recovery ended the old device.
browser signin
browser webdav
configure_observer
observe absent
pass 'no part of an interrupted upload became a file'
observe_start load /state/load.json
sleep 5
events=()
for service in "${services[@]}"; do
    pod=$(platform get pods -l "app.kubernetes.io/name=$service" -o jsonpath='{.items[0].metadata.name}')
    events+=("loss of one $service replica=$(now)")
    platform delete pod "$pod" --grace-period=0 --force >/dev/null 2>&1
    platform rollout status "deployment/$service" --timeout=300s >/dev/null
    sleep 10
done
# Contacts has another workload since it was enabled again in phase 2, and status records it.
bash "$suite" status >/dev/null
for application in contacts files mail calendar documents spreadsheets presentations; do
    deployment=$(sed -n 2p "$FP_HOME/state/workload-$application") # as in registry-outage.sh
    pod=$(kubectl -n fp-workloads get pods -l "fuzzypeanut.io/workload=${deployment:?}" -o jsonpath='{.items[0].metadata.name}')
    events+=("loss of the $application Pod=$(now)")
    kubectl -n fp-workloads delete pod "${pod:?}" --grace-period=0 --force >/dev/null 2>&1
    sleep 2
    kubectl -n fp-workloads rollout status "deployment/$deployment" --timeout=300s >/dev/null
    sleep 10
done
events+=("loss of the object storage=$(now)")
platform delete pod "$(platform get pods -l app.kubernetes.io/name=storage -o jsonpath='{.items[0].metadata.name}')" --grace-period=0 --force >/dev/null 2>&1
sleep 2
platform wait --for=condition=Ready pod -l app.kubernetes.io/name=storage --timeout=300s >/dev/null
sleep 10
database "with $replicas replicas of each service, under load"
unplanned_restarts 'before its planned loss'
events+=("loss of PostgreSQL=$(now)")
platform delete pod postgres-0 --grace-period=0 --force >/dev/null 2>&1
platform rollout status statefulset/postgres --timeout=300s >/dev/null
settled
sleep 20
observe_stop
observe outages /state/load.json "${events[@]}" | tee -a "$results"
observe verify /state/load.json | tee -a "$results"
# kubectl port-forward stays with one Pod, which may have been the stopped one. forward waits until both Shells answer.
forward
browser verify
unplanned_restarts 'after its planned loss'
pass 'clients kept or regained service after the loss of one replica of each service, of each application, of the object storage and of PostgreSQL; writes went on in all seven applications, no failure was reported as a denial, and no acknowledged write was lost or repeated'

# 5. The node dies and comes back, as after a power cut, except that the host's file cache survives. Nobody runs suite.sh.
running() { # every Pod's containers are ready and started after $1, so a status from before the restart does not count
    kubectl get pods -A -o json 2>/dev/null | jq -e --arg since "$1" '[.items[] | select(.status.phase != "Succeeded")
        | all(.status.containerStatuses[]?; .ready and (.state.running.startedAt // "") >= $since) and (.status.containerStatuses | length) > 0]
        | length > 0 and all' >/dev/null
}
workloads() { kubectl -n fp-workloads get deployments -l fuzzypeanut.io/installation -o json | jq '[.items[] | select((.status.readyReplicas // 0) >= 1)] | length'; }
[[ "$(workloads)" == 7 ]] || fail 'the seven applications do not run before the node restart'
# Eight writers of Contacts without a pause, and one of each other application, so that the kill can meet a write
# anywhere, also between its commit and its answer. One write to Contacts certainly waits: the test holds the lock that
# Contacts takes for its idempotency key, until the kill.
contacts_database=
for database in $(sql postgres "SELECT datname FROM pg_database WHERE datname ~ '^fp_a[0-9a-f]{16}$'"); do
    [[ "$(sql "$database" "SELECT to_regclass('contact_mutation') IS NOT NULL")" == f ]] || contacts_database=$database
done
[[ -n "$contacts_database" ]] || fail 'no database of Contacts'
held=$(cat /proc/sys/kernel/random/uuid)
held_lock="hashtextextended('household/$actor/$held',0)"
held_locks() { # how many have the lock (t) or wait for it (f)
    sql "$contacts_database" "SELECT count(*) FROM pg_locks WHERE locktype='advisory' AND objsubid=1 AND granted='$1'
        AND ((classid::bigint << 32) | objid::bigint) = $held_lock"
}
held_until() {
    for _ in $(seq 1 50); do [[ "$(held_locks "$1")" == 0 ]] || return 0; sleep 0.1; done
    fail "$2"
}
observe_start load /state/before.json 8 0
sleep 10
sql "$contacts_database" "SELECT pg_advisory_lock($held_lock), pg_sleep(60)" >/dev/null 2>&1 & # ends with the node
holder=$!
held_until t 'the test did not get the lock of the write'
printf %s "$held" >"$work/observer/held.new"
mv "$work/observer/held.new" "$work/observer/held"
held_until f 'the write does not wait for the lock of its idempotency key'
killed=$(now) since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
docker kill "$node" >/dev/null
dead=$(now)
wait "$holder" || true
sleep 2
observe_stop
docker start "$node" >/dev/null
observe_start load /state/after.json 2 .2 /state/before.json
for _ in $(seq 1 300); do running "$since" && break; sleep 2; done
running "$since" || fail 'not every Pod runs ten minutes after the node restart'
settled
measure "every Pod runs again $(awk -v a="$killed" -v b="$(now)" 'BEGIN { printf "%d", b - a }') s after the node was killed"
sleep 20
observe_stop
observe denials /state/before.json
# Writes go on during the kill. Only one sent before it began was surely in flight: a later one may have met a dead node.
observe unanswered /state/before.json "$killed" | tee -a "$results"
jq -e --arg key "$held" --argjson killed "$killed" 'any(.unanswered[]; .[0] == $key and .[2] != null and .[2] < $killed)' \
    "$work/observer/before.json" >/dev/null || fail 'the write that waited at the kill was answered'
jq -n --argjson sent "$(awk -v a="$killed" -v b="$dead" 'BEGIN { printf "%.6f", (a + b) / 2 }')" \
    '{unanswered: {"sent during the kill": ["key", 1, $sent]}}' >"$work/observer/during.json"
if observe unanswered /state/during.json "$killed" >/dev/null 2>&1; then fail 'a write sent only during the kill counts as in flight before it'; fi
observe outages /state/after.json "restart of the node=$killed" | tee -a "$results"
jq -es '(.[0].unanswered | keys) - (.[1].writes | keys) == []' "$work/observer/before.json" "$work/observer/after.json" >/dev/null ||
    fail 'a write in flight at the kill was never answered on repetition'
observe verify /state/before.json /state/after.json | tee -a "$results"
[[ "$(workloads)" == 7 ]] || fail "$(workloads) of seven applications run after the node restart"
forward
bash "$suite" health | tee -a "$results"
browser verify
pass 'after the node was killed and started again, all services and seven applications returned without an operator, no failure was reported as a denial, no acknowledged write was lost or repeated, and writes in flight at the kill exist once after a retry'
echo "PASS multi-replica recovery and revocation on Restricted K3s, $replicas replicas" | tee -a "$results"
