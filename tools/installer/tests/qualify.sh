#!/usr/bin/env bash
# Clean-host complete-suite qualification on a disposable machine (hosted CI runner).
# Installs from this checkout, killing the install during each major stage, enrolls the administrator in Chromium,
# opens all seven applications, qualifies a second member added in the Administrative Shell, then verifies
# idempotent rerun, stop/start, Docker daemon restart, backup, removal and restore with synthetic data only.
# Destroys the installation it creates; never run it against an installation you want to keep.
#
# FP_TEST_OFFLINE=1 ends with a second clean install while every container's traffic to public addresses is rejected
# (PRD 0031 acceptance 7); it needs passwordless sudo for iptables.
#
# Optional: FP_MEMORY_CGROUP names a cgroup v2 path under /sys/fs/cgroup that holds Docker and every container (the
# small-host workflow caps it); its peak memory and OOM kills are then recorded, and any OOM kill fails the run.
# FP_TEST_BROWSER_CGROUP_PARENT runs the browser, which stands in for the user's own device, outside that cgroup.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
export FP_HOME=${FP_HOME:?Set FP_HOME to a disposable directory}
evidence=${FP_EVIDENCE:-$FP_HOME-evidence}
browser_image=${FP_TEST_BROWSER_IMAGE:?Build components/shell/tests/Dockerfile and set FP_TEST_BROWSER_IMAGE}
suite=tools/installer/suite.sh
python_image=$(sed -n "s/^python_image=//p" "$suite")
mkdir -p "$evidence"
work=$(mktemp -d)
chmod 0755 "$work"
results="$evidence/qualification.txt"
pass() { printf 'PASS %s\n' "$*" | tee -a "$results"; }
measure() { printf 'MEASURE %s\n' "$*" | tee -a "$results"; }
# Containers that start after a command returns attach network interfaces, and the host-network browser aborts a load
# with ERR_NETWORK_CHANGED when that happens mid-navigation: wait, up to two minutes, until Docker has reported no
# network event for 10 seconds.
settle() {
    local deadline=$((SECONDS + 120))
    while (( SECONDS < deadline )); do
        [[ -z $(docker events --since 10s --until "$(date +%s)" --filter type=network --format '{{.Action}}') ]] && return
        sleep 2
    done
}
browser() {
    settle
    # Fixed host entries: *.localhost resolution through the runner's resolver is not reliable on every image.
    docker run --rm --network host --shm-size 512m --user "$(id -u):$(id -g)" -e HOME=/tmp \
        ${FP_TEST_BROWSER_CGROUP_PARENT:+--cgroup-parent "$FP_TEST_BROWSER_CGROUP_PARENT"} \
        --add-host fp-app.localhost:127.0.0.1 --add-host fp-admin.localhost:127.0.0.1 \
        -e FP_APP_ORIGIN=https://fp-app.localhost:8443 -e FP_ADMIN_ORIGIN=https://fp-admin.localhost:8444 \
        -e FP_ORGANIZATION=household -e FP_TEST_MAIL_PASSWORD -v "$work:/state" -v "$evidence:/evidence" \
        -v "$PWD/tools/installer/tests/suite-browser.mjs:/fixture-test/test.mjs:ro" --entrypoint node "$browser_image" \
        /fixture-test/test.mjs "$1" | tee -a "$results"
}
# The seven applications and the IN-8 Ledger plugin keep running workloads (owner decision 2026-12-12: installing
# Ledger, or approving anything else, leaves the earlier installations' intents executable).
workloads_running() {
    local running
    running=$(docker ps -q --filter label=fuzzypeanut.io/execution --filter status=running \
        --filter "network=${project}_connected" | wc -l)
    [[ "$running" == 8 ]] || { bash "$suite" status; echo "Expected 8 running workloads, found $running" >&2; exit 1; }
    pass "$1: all seven applications and the Ledger plugin are running"
}
memory() { free -m | awk '/^Mem:/ {print $3}'; }
cgroup=${FP_MEMORY_CGROUP:+/sys/fs/cgroup/$FP_MEMORY_CGROUP}
cgroup_memory() {
    [[ -n "$cgroup" ]] || return 0
    measure "$1: peak $(( $(cat "$cgroup/memory.peak") / 1048576 )) MiB, now $(( $(cat "$cgroup/memory.current") / 1048576 )) MiB of the $(( $(cat "$cgroup/memory.max") / 1048576 )) MiB cap; OOM kills: $(awk '$1 == "oom_kill" {print $2}' "$cgroup/memory.events")"
}

peak=0
( while sleep 5; do memory; done ) >"$work/memory" &
sampler=$!
# Interruption recovery (PRD 0007 acceptance 3): SIGKILL the whole install process group while each major stage is
# observed in progress, then rerun. stage_started sees a stage begin and stage_finished sees it complete. The install
# is frozen with SIGSTOP before the kill, so "not finished" is checked at the instant of the kill. A killed run must
# exit from SIGKILL; the final rerun must finish the installation as if nothing happened. (The suite starts no
# RabbitMQ.)
project=${FP_PROJECT:-fuzzypeanut}
interrupted=$work/interrupted.out
interruptions=(postgres databases storage staging activation)
declare -A interruption=([postgres]='PostgreSQL start' [databases]='database provisioning and migration'
    [storage]='object storage and platform start' [staging]='publishing to the local source (Documents)'
    [activation]='installation from the local source (Spreadsheets)')
logged() { grep -qF "$1" "$interrupted"; }
service_container() {
    docker ps -q --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=$1" \
        --filter label=com.docker.compose.oneoff=False "${@:2}"
}
# PostgreSQL connections by role and database, and any backend the kernel or PostgreSQL ended, recorded before the
# database is deleted (memory evidence for the 4 GiB qualification).
postgres_evidence() {
    local container
    container=$(service_container postgres)
    [[ -n "$container" ]] || return 0
    measure "PostgreSQL connections $1: $(docker exec "$container" sh -c 'PGPASSWORD="$(cat /run/fp/admin-password)" \
        psql -U postgres -AtF= -c "SELECT usename, count(*) FROM pg_stat_activity WHERE backend_type='"'client backend'"' GROUP BY 1 ORDER BY 2 DESC"' \
        2>/dev/null | tr '\n' ' ')"
    docker logs "$container" 2>&1 | grep -A3 -E 'terminated by signal|out of memory' >>"$evidence/postgres-crashes.txt" || true
}
# A provisioning or migration container (anything on the database network but PostgreSQL itself) is running.
database_work() {
    local running postgres
    running=$(docker ps -q --filter "network=${project}_postgres")
    postgres=$(service_container postgres)
    [[ -n $running ]] && grep -qvxF "${postgres:-none}" <<<"$running"
}
stage_started() {
    case $1 in
      postgres) logged 'Starting PostgreSQL' && [[ -n $(service_container postgres -a) ]] ;;
      databases) logged 'Creating databases and running migrations' && database_work ;;
      storage) logged 'Starting the platform' && [[ -n $(service_container storage) ]] ;;
      staging) [[ -e $FP_HOME/state/published/contacts ]] && compgen -G "$FP_HOME/runtime/sources/.incoming-*" >/dev/null ;;
      activation) [[ -e $FP_HOME/state/request/spreadsheets ]] ;;
    esac
}
stage_finished() {
    case $1 in
      postgres) logged 'Creating databases and running migrations' ;;
      databases) [[ -e $FP_HOME/state/databases ]] ;;
      storage) logged 'Publishing the seven applications to the local source' ;;
      staging) [[ -e $FP_HOME/state/published/documents ]] ;;
      activation) [[ -e $FP_HOME/state/active/spreadsheets ]] ;;
    esac
}
interrupt_install() {
    local name=${interruption[$1]} pid status=0
    setsid bash "$suite" install >"$interrupted" 2>&1 &
    pid=$!
    until stage_started "$1"; do
        if ! kill -0 "$pid" 2>/dev/null; then
            cat "$interrupted"; echo "install exited before $name was seen in progress" >&2; exit 1
        fi
        if stage_finished "$1"; then
            kill -KILL -- "-$pid" 2>/dev/null || true
            cat "$interrupted"; echo "$name finished before it was seen in progress" >&2; exit 1
        fi
        sleep 0.2
    done
    [[ $(ps -o pgid= -p "$pid" | tr -d ' ') == "$pid" ]] || { echo 'install is not its own process group' >&2; exit 1; }
    kill -STOP -- "-$pid"
    if stage_finished "$1"; then
        kill -KILL -- "-$pid"
        cat "$interrupted"; echo "$name finished before the kill" >&2; exit 1
    fi
    kill -KILL -- "-$pid"
    wait "$pid" || status=$?
    if [[ $status != 137 ]]; then
        cat "$interrupted"; echo "the install exited with status $status, not from SIGKILL" >&2; exit 1
    fi
    ! stage_finished "$1" || { echo "$name finished after the kill" >&2; exit 1; }
    pass "install was killed by SIGKILL (status 137) during $name, before it finished"
}
started=$(date +%s)
for stage in "${interruptions[@]}"; do interrupt_install "$stage"; done
bash "$suite" install | tee "$work/install.out"
measure "install from a clean host, including ${#interruptions[@]} interrupted runs: $(( $(date +%s) - started )) s"
kill "$sampler"
peak=$(sort -n "$work/memory" | tail -1)
measure "peak used memory during install: ${peak:-unknown} MiB; idle after install: $(memory) MiB"
measure "Docker disk: $(docker system df --format '{{.Type}} {{.Size}}' | tr '\n' ';')"
cgroup_memory 'Docker and all containers during install'
grep -q 'installed with all seven applications' "$work/install.out"
pass "after ${#interruptions[@]} interruptions, install resumed and completed without manual steps and printed the enrollment invitation"
bash "$suite" health
bash "$suite" status | tee -a "$results"
[[ $(stat -c %a "$FP_HOME") == 700 ]]
exposed=$(sudo find "$FP_HOME" -perm /o=rwx -not -type l)
[[ -z "$exposed" ]] || { printf '%s\n' "$exposed"; exit 1; }
pass 'the installation directory is 0700 and nothing in it is accessible to other users'
bash tools/installer/tests/append-only.sh "$project" 7 | tee -a "$results"
bash tools/installer/tests/workload-ca-chain.sh "$FP_HOME/runtime" "$python_image" | tee -a "$results"
pass 'the installation CA admits one workload intermediate CA under OpenSSL strict path validation, and no second'
bash tools/installer/tests/input-key.sh "$FP_HOME/runtime" "$python_image" | tee -a "$results"

install -m 0600 "$FP_HOME/runtime/credentials/enrollment-invitation" "$work/enrollment-invitation"
browser enroll
browser apps
# PRD 0031 acceptance 1 (IN-8): a second local source offers a plugin that needs a database and an administrator
# secret; the administrator adds and installs it in the Shells only.
bash tools/installer/tests/fixture-source.sh "$FP_HOME" "$work" >/dev/null
browser plugin
# Mail shares a connected mailbox, so the member qualification needs a mail server: a disposable GreenMail on
# Mail's internal egress network with a certificate authority made for this run, approved with mail-servers.
mail_server=fp-qual-mailserver
mkdir -m 0755 "$work/mailserver"
docker run --rm --network none --user "$(id -u):$(id -g)" -v "$work/mailserver:/out" -w /out "$python_image" sh -ec '
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 2 -subj /CN=qualification-mail-ca \
        -keyout ca.key -out ca.crt 2>/dev/null
    openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj /CN=mail -keyout tls.key -out tls.csr 2>/dev/null
    printf "subjectAltName=DNS:mail\nextendedKeyUsage=serverAuth\nbasicConstraints=critical,CA:FALSE\n" >tls.ext
    openssl x509 -req -in tls.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 2 -extfile tls.ext -out tls.crt 2>/dev/null
    openssl pkcs12 -export -in tls.crt -inkey tls.key -name greenmail -passout pass:qualification -out mail.p12
    chmod 0644 mail.p12'
mail_password="mail-$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')"
docker run -d --name "$mail_server" --network "${FP_PROJECT:-fuzzypeanut}_mail" --network-alias mail \
    --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges --memory 512m \
    -v "$work/mailserver/mail.p12:/certs/mail.p12:ro" -e JAVA_OPTS=-Xmx256m \
    -e GREENMAIL_OPTS="-Dgreenmail.setup.test.all -Dgreenmail.hostname=0.0.0.0 -Dgreenmail.users.login=email -Dgreenmail.users=alice:$mail_password@example.test -Dgreenmail.tls.keystore.file=/certs/mail.p12 -Dgreenmail.tls.keystore.password=qualification" \
    greenmail/standalone@sha256:d556b8c7df01ba04a0e0f67dacab2c5f75a61207a51774e0654c179b83a671e1 >/dev/null
jq -n --rawfile ca "$work/mailserver/ca.crt" '{servers: [{id: "household", name: "Household mail", ca: $ca,
    imap: {host: "mail", port: 3993, security: "tls"}, smtp: {host: "mail", port: 3465, security: "tls"},
    domains: ["example.test"]}]}' >"$work/mail-servers.json"
bash "$suite" mail-servers "$work/mail-servers.json"
pass 'mail-servers approved a private mail server for Mail and restarted it'
workloads_running 'after the Ledger install and mail-servers'
FP_TEST_MAIL_PASSWORD=$mail_password browser members
# PRD 0042: contextual actions, with the administrator's mailbox still connected for Compose email.
browser actions
docker rm -f "$mail_server" >/dev/null
browser carddav
browser webdav
bash tools/installer/tests/webdav-sync.sh "$work" | tee -a "$results"
browser webdav_revoke
# PRD 0048 E-16: TEST FIXTURE ONLY, a disposable S3-compatible server (versitygw) on Files' external storage network,
# with a certificate authority made for this run, approved with files-external-storage. Real providers are an owner
# check (docs/owner-checklist.md).
external_server=fp-qual-external-storage
mkdir -m 0755 "$work/external" "$work/external-data" "$work/external-data/fuzzypeanut-external"
docker run --rm --network none --user "$(id -u):$(id -g)" -v "$work/external:/out" -w /out "$python_image" sh -ec '
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 2 -subj /CN=qualification-storage-ca \
        -keyout ca.key -out ca.crt 2>/dev/null
    openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj /CN=household-s3 -keyout tls.key -out tls.csr 2>/dev/null
    printf "subjectAltName=DNS:household-s3\nextendedKeyUsage=serverAuth\nbasicConstraints=critical,CA:FALSE\n" >tls.ext
    openssl x509 -req -in tls.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 2 -extfile tls.ext -out tls.crt 2>/dev/null
    openssl rand -hex 20 >access; openssl rand -hex 32 >secret'
docker run -d --name "$external_server" --network "${FP_PROJECT:-fuzzypeanut}_files-external" --network-alias household-s3 \
    --user "$(id -u):$(id -g)" --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges --memory 256m \
    -v "$work/external:/tls:ro" -v "$work/external-data:/data" --entrypoint sh \
    versity/versitygw@sha256:8319a530d08d537426e2f855bae5280709795dc73a3f0c347973ef915d6343c5 -ec \
    'export ROOT_ACCESS_KEY="$(cat /tls/access)" ROOT_SECRET_KEY="$(cat /tls/secret)"
     exec versitygw --port :7070 --cert /tls/tls.crt --key /tls/tls.key --quiet posix /data' >/dev/null
jq -n --rawfile ca "$work/external/ca.crt" --rawfile access "$work/external/access" --rawfile secret "$work/external/secret" \
    '{destinations: [{id: "household", name: "Household bucket (test)", endpoint: {host: "household-s3", port: 7070},
      bucket: "fuzzypeanut-external", prefix: "suite", ca: $ca, accessKeyId: ($access | rtrimstr("\n")),
      secretAccessKey: ($secret | rtrimstr("\n"))}]}' >"$work/external-storage.json"
bash "$suite" files-external-storage "$work/external-storage.json" 2>&1 | tee "$work/external-storage.out"
grep -q 'Files restarted with the approved external storage.' "$work/external-storage.out"
pass 'files-external-storage approved an S3-compatible destination for Files and restarted it'
browser external
[[ -n "$(find "$work/external-data/fuzzypeanut-external/suite" -type f 2>/dev/null)" ]] ||
    { echo 'Nothing reached the external bucket.' >&2; exit 1; }
pass 'the external folder content is in the approved bucket under its prefix'
docker rm -f "$external_server" >/dev/null
browser seed
browser verify

bash "$suite" install | tee "$work/rerun.out"
grep -q 'already installed' "$work/rerun.out"
pass 'rerunning install on a finished installation changed nothing'

bash "$suite" stop
bash "$suite" start
workloads_running 'after stop and start'
browser verify
pass 'stop and start preserved the account, session and data'

sudo systemctl restart docker
bash "$suite" start
bash "$suite" health
browser verify
pass 'after a Docker daemon restart, start recovered every application with its data'

bash "$suite" backup "$work/backup"
[[ $(stat -c %a "$work/backup") == 700 ]]
for file in "$work"/backup/*; do [[ $(stat -c %a "$file") == 600 ]]; done
pass 'the backup directory is 0700 and every backup file is 0600'
postgres_evidence "before remove"
bash "$suite" remove --delete-data
[[ ! -e "$FP_HOME" ]]
[[ -z $(docker volume ls -q --filter label=com.docker.compose.project=fuzzypeanut) ]]
pass 'remove --delete-data deleted the installation and its volumes'
install -d -m 0700 "$FP_HOME"
bash "$suite" restore "$work/backup" --replace-data
bash "$suite" health
workloads_running 'after restore'
browser signin
browser apps
browser verify
pass 'restore from the backup recovered the account and data on an empty installation'

# Operator recovery of the first administrator after losing every browser-held factor (AR-3).
bash "$suite" recover-administrator | tee "$work/recover.out"
grep -q 'The first administrator is contained' "$work/recover.out"
install -m 0600 "$FP_HOME/runtime/credentials/enrollment-invitation" "$work/enrollment-invitation"
browser recover
browser apps
# PRD 0042 and issue #115: disabling Calendar and Mail withdraws their actions from an open Contacts tab, and
# re-enabling them in Manage plugins brings the actions back to it (CA-2) and the applications back with their data.
# It needs the re-enrolled administrator, so it runs before the recovery reruns (which contain the administrator
# again). Only the two providers' workloads may be replaced; the Shell container and the Contacts workload and
# activation must stay as they were.
registry_sql() {
    docker exec "$(service_container postgres)" sh -c \
        'PGPASSWORD="$(cat /run/fp/admin-password)" psql -U postgres -d fp_registry -Atc "$0"' "$1"
}
execution_containers() {
    docker ps -q --no-trunc --filter label=fuzzypeanut.io/execution --filter status=running |
        xargs -r docker inspect --format '{{.Id}} {{.State.StartedAt}}' | sort
}
contacts_activation="SELECT request_id, activated_at FROM registry_runtime_activation WHERE organization='household' AND plugin='org.fuzzypeanut.contacts'"
# The Contacts workload container, named as suite.sh's workload_host names it from its current request and fence.
contacts_workload() {
    local request fence
    IFS='|' read -r request fence < <(registry_sql "SELECT f.request_id, f.nonce FROM registry_runtime_activation r
        JOIN registry_execution_fence f USING (organization, request_id)
        WHERE r.organization='household' AND r.plugin='org.fuzzypeanut.contacts'")
    docker inspect --format '{{.Id}} {{.State.StartedAt}}' \
        "fp-$(printf '%s' "$(printf '%s' "household/$request/$fence" | sha256sum | cut -c1-32)/api" | sha256sum | cut -c1-32)"
}
platform_state() {
    echo "$(docker inspect --format '{{.Id}} {{.State.StartedAt}}' "$(service_container app)")|$(registry_sql "$contacts_activation")|$(contacts_workload)"
}
# CA-2: each action reached the open tab within 5 s of its provider's activation, as the Registry recorded it.
reenable_timing() {
    local plugin label appeared activated
    for entry in 'org.fuzzypeanut.calendar Create meeting' 'org.fuzzypeanut.mail Compose email'; do
        read -r plugin label <<<"$entry"
        appeared=$(jq -r --arg plugin "$plugin" 'if has($plugin) then .[$plugin] else "missing" end' "$work/reenable.json")
        # The browser phase printed NOT MEASURED when a host network change made the Shell reload.
        [[ $appeared == null ]] && continue
        [[ $appeared =~ ^[0-9]+$ ]] || { echo "No appearance time for $plugin" >&2; exit 1; }
        activated=$(registry_sql "SELECT (extract(epoch FROM activated_at) * 1000)::bigint FROM registry_runtime_activation
            WHERE organization='household' AND plugin='$plugin'")
        measure "$label appeared in the open Contacts tab $((appeared - activated)) ms after the re-enabled $plugin was activated"
        (( appeared - activated <= 5000 )) || { echo "$label appeared $((appeared - activated)) ms after activation" >&2; exit 1; }
    done
}
workloads_before=$(execution_containers)
platform_before=$(platform_state)
[[ "$platform_before" != *'||'* && "$platform_before" != *'|' ]] || { echo "Incomplete platform state: $platform_before" >&2; exit 1; }
browser actions_withdraw || {
    registry_sql "SELECT plugin, request_id, activated_at FROM registry_runtime_activation WHERE organization='household' ORDER BY plugin" >&2
    registry_sql "SELECT recorded_at, operator, action, subject FROM registry_journal ORDER BY id DESC LIMIT 40" >&2
    exit 1
}
[[ "$(platform_state)" == "$platform_before" ]] || { echo 'The Shell, the Contacts workload or its activation changed' >&2; exit 1; }
reenable_timing
# The controller removes the disabled workloads and starts the re-enabled ones.
for _ in $(seq 1 120); do
    gone=$(comm -23 <(echo "$workloads_before") <(execution_containers))
    added=$(comm -13 <(echo "$workloads_before") <(execution_containers))
    [[ $(wc -l <<<"$gone") == 2 && $(wc -l <<<"$added") == 2 ]] && break
    sleep 1
done
[[ $(wc -l <<<"$gone") == 2 && $(wc -l <<<"$added") == 2 ]] ||
    { printf 'Workloads changed beyond Calendar and Mail: gone %s, added %s\n' "$gone" "$added" >&2; exit 1; }
pass 'disabling and re-enabling Calendar and Mail replaced exactly their two workloads; every other workload, the Shell container and the Contacts workload and activation were unchanged'
workloads_running 'after re-enabling Calendar and Mail'
# Issue #129: the installer follows Calendar and Mail to the workloads their re-enablement started. status reports
# them running, and start reconciles them with no warning about the fences recorded at install time.
bash "$suite" status | tee "$work/status-reenabled.out"
for app in calendar mail; do
    grep -Eq "^$app +running( |\$)" "$work/status-reenabled.out" ||
        { echo "suite.sh status does not report the re-enabled $app running" >&2; exit 1; }
done
bash "$suite" start 2>&1 | tee "$work/start-reenabled.out"
if grep -q Warning "$work/start-reenabled.out"; then echo 'start warned after the re-enablement' >&2; exit 1; fi
workloads_running 'after start following the re-enablement'
pass 'after re-enabling Calendar and Mail, suite.sh status reports both running and suite.sh start reconciles every application with no warning'
browser verify
# Issue #124: Ledger reinstalls from Available plugins after a retained uninstall and after a purge (reinstall.sh).
# The Registry's operator CLI runs as suite.sh's operator does, in the Registry's network namespace.
registry_catalog() {
    local registry input=()
    [[ "$1" != --input ]] || { input=(-v "$2:/input/file:ro"); shift 2; }
    registry=$(service_container registry)
    docker run --rm --network "container:$registry" --user 999:999 "${input[@]}" \
        -v "$FP_HOME/runtime/operator:/bootstrap:ro" -e FP_DATABASE_URL_FILE=/bootstrap/registry-url \
        "$(docker inspect --format '{{.Config.Image}}' "$registry")" catalog "$@"
}
postgres_sql() {
    docker exec "$(service_container postgres)" sh -c \
        'PGPASSWORD="$(cat /run/fp/admin-password)" psql -U postgres -d "$0" -v ON_ERROR_STOP=1 -Atc "$1"' "$1" "$2"
}
source tools/installer/tests/reinstall.sh
bash "$suite" recover-administrator >/dev/null
bash "$suite" recover-administrator >/dev/null
pass 'recover-administrator contained the administrator, re-enrollment restored the same account with its data, and reruns are safe'
if [[ "${FP_TEST_OFFLINE:-0}" == 1 ]]; then
    # PRD 0031 acceptance 7: with this host's images present, a clean install through the local directory source
    # needs no outbound network. DOCKER-USER sees every packet a container sends off its bridge; everything but
    # private addresses is rejected. The engine itself (image pulls) is the host's, so pulls are checked separately.
    bash "$suite" remove --delete-data >/dev/null
    offline_rules=('-d 10.0.0.0/8 -j ACCEPT' '-d 172.16.0.0/12 -j ACCEPT' '-d 192.168.0.0/16 -j ACCEPT'
        '-j REJECT --reject-with icmp-port-unreachable')
    online() { local rule; for rule in "${offline_rules[@]}"; do sudo iptables -D DOCKER-USER $rule 2>/dev/null || true; done; }
    trap online EXIT
    for (( index=${#offline_rules[@]} - 1; index >= 0; index-- )); do sudo iptables -I DOCKER-USER 1 ${offline_rules[$index]}; done
    probe='import socket; socket.create_connection(("1.1.1.1", 443), timeout=5)'
    ! docker run --rm "$python_image" python -c "$probe" 2>/dev/null || { echo 'a container reached the internet' >&2; exit 1; }
    since=$(date +%s)
    bash "$suite" install | tee "$work/offline.out"
    grep -q 'installed with all seven applications' "$work/offline.out"
    ! docker run --rm --network "${project}_sources" "$python_image" python -c "$probe" 2>/dev/null ||
        { echo 'the fetcher network reached the internet' >&2; exit 1; }
    pulls=$(docker events --since "$since" --until "$(date +%s)" --filter type=image --filter event=pull --format '{{.Actor.ID}}')
    [[ -z "$pulls" ]] || { printf 'pulled during the offline install: %s\n' "$pulls" >&2; exit 1; }
    bash "$suite" health
    bash "$suite" status | tee -a "$results"
    online
    trap - EXIT
    pass 'with outbound traffic rejected for every container and no image pulled, a clean install completed through the local directory source'
fi
if [[ -n "$cgroup" ]]; then
    cgroup_memory 'Docker and all containers over the whole qualification'
    [[ $(awk '$1 == "oom_kill" {print $2}' "$cgroup/memory.events") == 0 ]]
    pass 'no process was killed for lack of memory under the cap'
fi
echo 'PASS complete-suite installation qualification' | tee -a "$results"
