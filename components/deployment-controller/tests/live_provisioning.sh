#!/usr/bin/env bash
# PRD 0031 increment 4, Compose: controller provisioning (decision D-1) against the platform PostgreSQL
# configuration and a real Docker Engine. Checks acceptance 3 (database, roles, migration, and the runtime
# credential refused by every other database), the provisioner's limits, one runtime password per plugin shared by
# every organization that installs it, acceptance 4's provisioning half
# (interrupted after the roles, after the database and mid-migration, then retried), generated secrets, egress
# bindings, administrator-entered secrets opened with the controller's input key (PRD 0031 IN-4), the drop used by
# retained-data purge, the Registry's provisioning records and queue gating, and the drop of a shared database only
# after the last organization purged (IN-5). With FP_TEST_K3S=1 it then provisions on Restricted K3s without a Secret
# read (IN-7), and the native install watcher drops a purged plugin's database and its generated Secret there (I7-15).
#
# Disposable fixture only. Requires Docker's containerd image store, so that locally built fixture images carry
# repository digests as signed images do.
set -euo pipefail
: "${FP_TEST_CONTROLLER_IMAGE:?Set FP_TEST_CONTROLLER_IMAGE to the deployment controller image under test}"
: "${FP_TEST_REGISTRY_IMAGE:?Set FP_TEST_REGISTRY_IMAGE to the Registry image under test}"
root=$(mktemp -d /tmp/fp-provisioning.XXXXXXXX)
# Keep fixture credentials private on the host. The containers mount only
# the subdirectories and files they need, often under a different UID.
umask 022
project="fp-provisioning-$(basename "$root" | cut -d . -f 2 | tr '[:upper:]' '[:lower:]')"
export FP_SECRETS_DIR="$root"
postgres=postgres@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc
python=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
fixture_repository="registry.fixture.test/fp/$project"
network='' node=''
# A second test or a live deployment may be migrating on the same daemon.
# Filter by this fixture's private Docker network as well as the controller label.
migrations() {
    [[ -n "${network:-}" ]] || return 0
    docker ps --filter label=fuzzypeanut.io/migration --filter "network=$network" "$@"
}
compose() { docker compose -p "$project" -f components/deploy/compose.yaml -f components/deploy/tests/compose.test.yaml "$@"; }
cleanup() {
    status=$?
    if ((status)); then
        if [[ -n "${node:-}" ]]; then
            docker inspect --format 'K3s status={{.State.Status}} exit={{.State.ExitCode}} OOMKilled={{.State.OOMKilled}}' "$node" >&2 || true
        fi
        compose logs postgres 2>&1 | tail -n 40 || true
        migrations -a --format '{{.Names}} {{.Status}}' || true
    fi
    docker rm -fv "$project-controller" "$project-registry" "$project-k3s" >/dev/null 2>&1 || true
    docker network rm "$project-k3s" >/dev/null 2>&1 || true
    migrations -aq | xargs -r docker rm -f >/dev/null 2>&1 || true
    compose down --volumes >/dev/null 2>&1 || true
    for mode in fast slow fail; do docker image rm "$fixture_repository:$mode" >/dev/null 2>&1 || true; done
    docker run --rm --network none -v "$root:/fixture" --entrypoint sh "$postgres" -ec 'find /fixture -mindepth 1 -delete'
    rmdir "$root"
}
trap cleanup EXIT
pass() { printf 'PASS %s\n' "$*"; }
fail() { printf 'FAIL %s\n' "$*" >&2; exit 1; }

docker run --rm --network none -v "$root:/fixtures" -v "$PWD/components/deploy/tests:/tests:ro" \
    --entrypoint sh "$postgres" /tests/make-fixtures.sh
docker run --rm --network none -v "$root:/fixtures" --entrypoint sh "$postgres" -ec '
    openssl rand -hex 32 > /fixtures/client/provisioner-password
    mkdir -p /fixtures/config /fixtures/inputs /fixtures/credentials /fixtures/image /fixtures/work
    cp /fixtures/client/ca.crt /fixtures/config/ca.crt
    chmod 0644 /fixtures/config/ca.crt
    chown 999:999 /fixtures/client/provisioner-password /fixtures/inputs /fixtures/credentials
    chmod 0770 /fixtures/inputs /fixtures/credentials
    chown -R "$1" /fixtures/config /fixtures/image /fixtures/work' sh "$(id -u):$(id -g)"
compose up -d --wait postgres
network=$(docker network inspect "${project}_postgres" --format '{{.Id}}')
# Fixture client secrets are owned by the PostgreSQL user (999); read them as that user, not the runner.
fixture_secret() {
    docker run --rm --network none -v "$root/client:/client:ro" --user 999:999 --entrypoint cat "$postgres" "/client/$1"
}
admin() {
    local database=$1
    shift
    compose exec -T postgres sh -ec 'export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)"
        database=$1; shift; exec psql -X -At -v ON_ERROR_STOP=1 -d "$database" "$@"' sh "$database" "$@"
}
# Platform databases provisioned by the installer with the administrator credential, as today.
compose exec -T postgres sh -ec 'export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)"
    sh /etc/fp/provision-db.sh registry /fixture/first-migration /fixture/first-runtime >/dev/null
    sh /etc/fp/provision-db.sh identity /fixture/second-migration /fixture/second-runtime >/dev/null'
admin fp_identity -c "SET ROLE fp_identity_migration; CREATE TABLE secret_note (body text);
    INSERT INTO secret_note VALUES ('identity data'); GRANT SELECT ON secret_note TO fp_identity_runtime;" >/dev/null

# The installer's one-time bootstrap; a rerun converges.
bootstrap() {
    compose exec -T postgres sh -ec 'export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)"
        exec sh -s /fixture/provisioner-password' <components/deploy/helm/fuzzypeanut/provision-provisioner.sh >/dev/null
}
bootstrap
bootstrap
[[ "$(admin postgres -c "SELECT rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolreplication, rolinherit
    FROM pg_roles WHERE rolname = 'fp_provisioner'")" == "f|t|t|f|f|f" ]] || fail 'provisioner attributes'
pass 'fp_provisioner is not a superuser and holds only CREATEDB and CREATEROLE'
printf 'postgresql://fp_provisioner:%s@postgres/fp_provisioner?sslrootcert=/config/ca.crt' \
    "$(fixture_secret provisioner-password)" >"$root/config/provisioner-url"

# Every statement must fail when run as the provisioner (acceptance 3 and S-10).
client() {
    docker run --rm -i --network "${project}_postgres" -v "$root/client/ca.crt:/ca.crt:ro" --entrypoint psql "$postgres" \
        -X -At -v ON_ERROR_STOP=1 "$@"
}
provisioner_url="postgresql://fp_provisioner:$(fixture_secret provisioner-password)@postgres/fp_provisioner?sslrootcert=/ca.crt&sslmode=verify-full"
for statement in "ALTER ROLE fp_identity_runtime PASSWORD 'stolen-password-0123456789'" \
    "ALTER ROLE fp_identity_runtime CONNECTION LIMIT 1" "GRANT fp_identity_migration TO fp_provisioner" \
    "GRANT fp_registry_runtime TO fp_provisioner" "SET ROLE fp_identity_migration" "ALTER ROLE postgres NOLOGIN" \
    "DROP ROLE fp_registry_runtime" "DROP DATABASE fp_identity" "ALTER DATABASE fp_registry OWNER TO fp_provisioner" \
    "ALTER ROLE fp_provisioner SUPERUSER" "CREATE ROLE fp_escalate SUPERUSER" "ALTER ROLE fp_provisioner BYPASSRLS"; do
    if client "$provisioner_url" -c "$statement" >/dev/null 2>&1; then fail "provisioner ran: $statement"; fi
done
for database in fp_identity fp_registry postgres; do
    if client "postgresql://fp_provisioner:$(fixture_secret provisioner-password)@postgres/$database?sslrootcert=/ca.crt&sslmode=verify-full" \
        -c 'SELECT 1' >/dev/null 2>&1; then
        fail "provisioner connected to $database"
    fi
done
pass 'the provisioner cannot alter, grant, assume or drop platform roles or databases, or connect to them'

# Fixture migration images: the platform's migration invocation (argument migrate, FP_DATABASE_URL_FILE), from an
# image that declares no volumes, as the controller requires. psycopg comes from a hash-locked install.
docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$root/image:/image" \
    -v "$PWD/components/identity/tests/requirements.lock:/requirements.lock:ro" "$python" \
    python -m pip install --disable-pip-version-check --no-cache-dir --require-hashes -r /requirements.lock --target /image/deps >/dev/null
cat >"$root/image/migrate.py" <<'SCRIPT'
import os, sys
import psycopg
assert sys.argv[1:] == ["migrate"], sys.argv
mode = open("/fixture-mode").read()
if mode == "fail":
    sys.exit(3)
url = open(os.environ["FP_DATABASE_URL_FILE"]).read().strip()
with psycopg.connect(url + "&sslmode=verify-full") as db:
    db.execute("CREATE TABLE IF NOT EXISTS fixture_note (id serial PRIMARY KEY, body text NOT NULL)")
    db.execute("CREATE TABLE IF NOT EXISTS fixture_migration_run (run serial PRIMARY KEY)")
    db.execute("INSERT INTO fixture_migration_run DEFAULT VALUES")
    if mode == "slow":
        db.execute("SELECT pg_sleep(20)")
SCRIPT
image() {
    printf '%s' "$1" >"$root/image/fixture-mode"
    printf 'FROM %s\nENV PYTHONPATH=/deps PYTHONDONTWRITEBYTECODE=1\nCOPY deps /deps\nCOPY --chmod=0444 migrate.py fixture-mode /\nENTRYPOINT ["python","-B","/migrate.py"]\n' \
        "$python" >"$root/image/Dockerfile"
    docker build -q --provenance=false --sbom=false -t "$fixture_repository:$1" "$root/image" >/dev/null
    docker image inspect "$fixture_repository:$1" --format '{{range .RepoDigests}}{{println .}}{{end}}' |
        grep -m1 "^$fixture_repository@sha256:" || fail 'fixture image has no repository digest (enable the containerd image store)'
}
fast=$(image fast)
slow=$(image slow)
failing=$(image fail)

cat >"$root/config/destinations.json" <<'JSON'
{"destinations":[{"host":"mail.example.net","port":993}]}
JSON
printf '{"egressProfiles":{"fixture-out":{"description":"Fixture destinations","composeNetwork":"%s","destinationFile":"/config/destinations.json"}}}' \
    "$network" >"$root/config/application-inputs.json"

# PLUGIN REQUEST FENCE IMAGE [ORGANIZATION]: an adapter-scoped handoff snapshot for provision-snapshot.
snapshot() {
    local identity
    identity="fp.workload.$(printf '%s' "$1/$2/$project-$3" | sha256sum | cut -c1-64)"
    jq -n --arg plugin "$1" --arg request "$2" --arg fence "$project-$3" --arg image "$4" --arg identity "$identity" \
        --arg organization "${5:-org-live}" '{fence:$fence,snapshot:{
        organization:$organization,requestId:$request,plugin:$plugin,workloads:{api:$image},
        executionPlans:{api:{cpuMillis:250,memoryMiB:128}},workloadIdentities:{api:$identity},
        provisioning:{api:{database:true,migration:{targetRevision:"1",mode:"expand"},generatedSecrets:["sealing-key"]}},
        inputs:{egress:{destinations:"fixture-out"},secrets:{"sealing-key":"generated"}}}}'
}
controller() {
    docker run --rm -i --name "$project-controller" --network "${project}_postgres" --user 999:999 \
        --group-add "$(stat -c '%g' /var/run/docker.sock)" --read-only --cap-drop ALL --security-opt no-new-privileges \
        -v /var/run/docker.sock:/run/fp/docker.sock -v "$root/config:/config:ro" \
        -v "$root/inputs:$root/inputs" -v "$root/credentials:$root/credentials" \
        -e FP_PROVISIONER_URL_FILE=/config/provisioner-url -e FP_APPLICATION_INPUT_POLICY=/config/application-inputs.json \
        -e FP_APPLICATION_INPUT_ROOT="$root/inputs" -e FP_CONNECTED_CREDENTIAL_ROOT="$root/credentials" \
        -e FP_POSTGRES_DOCKER_NETWORK="$network" -e FP_CONTROLLER_INPUT_KEY_FILE="${input_key:-/config/input-key.der}" \
        "$FP_TEST_CONTROLLER_IMAGE" "$@"
}
provision() { snapshot "$@" | controller provision-snapshot compose; }
names() {
    local hash
    hash=$(printf '%s' "$1" | sha256sum | cut -c1-16)
    printf 'fp_a%s' "$hash"
}
runtime_url() {
    local identity
    identity="fp.workload.$(printf '%s' "$1/$2/$project-$3" | sha256sum | cut -c1-64)"
    docker run --rm --network none -v "$root/credentials:/credentials:ro" --user 999:999 --entrypoint sh "$postgres" \
        -c 'cat "/credentials/$1/application.json"' sh "$identity" | jq -er .databaseUrl
}
# Lists the input root as the controller's user, which owns it with mode 0770.
inputs() {
    docker run --rm --network none -v "$root/inputs:/inputs:ro" --user 999:999 --entrypoint ls "$postgres" -A /inputs
}
leftovers() {
    [[ -z "$(migrations -aq)" ]] || fail 'a migration container remains'
    if inputs | grep '^fp-migrate-' >/dev/null; then fail 'a migration credential directory remains'; fi
}
# FILE STEP STATE: the controller reported STEP in STATE. Its JSON objects have sorted keys; other lines are skipped.
reported() {
    jq -Rne --arg step "$2" --arg state "$3" '[inputs | fromjson? | select(.step == $step and .state == $state)] | length > 0' \
        <"$1" >/dev/null
}
objects() {
    admin postgres -c "SELECT (SELECT count(*) FROM pg_roles WHERE rolname LIKE '$1\\_%'),
        (SELECT count(*) FROM pg_database WHERE datname = '$1')"
}

# Acceptance 3: a provisioned database, its two roles and migrations; the runtime credential works only there.
plugin=org.example.fixture
db=$(names "$plugin")
output=$(provision "$plugin" req-1 fence-1 "$fast")
[[ "$(jq -sc 'map(select(.state=="done")|.step)' <<<"$output")" == \
    '["roles","database","grants","migration:api","generated-secrets","egress","runtime-credential","done"]' ]] ||
    fail "unexpected steps: $output"
[[ "$(objects "$db")" == "2|1" ]] || fail 'expected two roles and one database'
[[ "$(admin postgres -c "SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = '$db'")" == "${db}_m" ]] ||
    fail 'database owner'
[[ "$(admin postgres -c "SELECT rolname || ':' || (rolpassword IS NULL) FROM pg_authid WHERE rolname LIKE '${db}\\_%' ORDER BY 1")" == \
    "${db}_m:true"$'\n'"${db}_r:false" ]] || fail 'the migration login must be disabled and the runtime login set'
[[ "$(admin "$db" -c 'SELECT count(*) FROM fixture_migration_run')" == 1 ]] || fail 'migration did not run once'
leftovers
url=$(runtime_url "$plugin" req-1 fence-1)
[[ "$url" == "postgresql://${db}_r:"*"@postgres:5432/$db" ]] || fail 'runtime URL shape'
client "$url?sslrootcert=/ca.crt&sslmode=verify-full" -c "INSERT INTO fixture_note (body) VALUES ('mine'); SELECT body FROM fixture_note" |
    grep -qx mine || fail 'the runtime credential cannot use its own database'
if client "$url?sslrootcert=/ca.crt&sslmode=verify-full" -c 'CREATE TABLE intruder (x int)' >/dev/null 2>&1; then
    fail 'the runtime credential created a table'
fi
other=$(names org.example.other)
provision org.example.other req-2 fence-2 "$fast" >/dev/null
for database in fp_identity fp_registry fp_provisioner postgres "$other"; do
    if client "${url%/*}/$database?sslrootcert=/ca.crt&sslmode=verify-full" -c 'SELECT 1' >/dev/null 2>&1; then
        fail "the runtime credential reached $database"
    fi
done
other_url=$(runtime_url org.example.other req-2 fence-2)
if client "${other_url%/*}/$db?sslrootcert=/ca.crt&sslmode=verify-full" -c 'SELECT 1' >/dev/null 2>&1; then
    fail 'another plugin reached this database'
fi
if client "postgresql://fp_identity_runtime:$(fixture_secret second-runtime)@postgres/$db?sslrootcert=/ca.crt&sslmode=verify-full" \
    -c 'SELECT 1' >/dev/null 2>&1; then fail 'a platform runtime role reached the plugin database'; fi
pass "acceptance 3: $db and its roles exist, migrations ran, and its runtime credential is refused by fp_identity, fp_registry, fp_provisioner, postgres and $other"

# Generated secrets are 32 random bytes, written once and kept; the egress binding delivers the operator's document.
scope=$(controller application-scope org-live "$plugin" | tr -d '\r')
key_hash() {
    docker run --rm --network none -v "$root/inputs:/inputs:ro" --user 999:999 --entrypoint sh "$postgres" -ec \
        'stat -c "%a %s" "/inputs/$1/secret.sealing-key"; sha256sum < "/inputs/$1/secret.sealing-key"' sh "$scope"
}
first=$(key_hash)
[[ "$first" == "440 32"* ]] || fail "generated secret mode and size: $first"
provision "$plugin" req-1 fence-1 "$fast" >/dev/null
[[ "$(key_hash)" == "$first" ]] || fail 'the generated secret changed on rerun'
[[ "$url" == "$(runtime_url "$plugin" req-1 fence-1)" ]] || fail 'a rerun changed the runtime credential'
docker run --rm --network none -v "$root/inputs:/inputs:ro" -v "$root/config:/config:ro" --user 999:999 --entrypoint sh "$postgres" \
    -ec 'cmp "/inputs/$1/egress.destinations.json" /config/destinations.json' sh "$scope" || fail 'egress document'
pass 'generated secret written once (0440, 32 bytes) and kept on rerun; egress binding resolved to the operator profile'

# Administrator-entered secrets (IN-4): the sealed value the Registry hands over is opened with the controller's input
# key under its organization, plugin, reference and request binding, and written as the workload input. Uses the
# test-only HPKE vector (contracts/fixtures/sealed-input-vectors.json), whose private key is public.
vectors=contracts/fixtures/sealed-input-vectors.json
standard() { local value; value=$(jq -r ".$1" "$vectors" | tr '_-' '/+'); while (( ${#value} % 4 )); do value+='='; done; printf '%s' "$value"; }
{ printf '\x30\x2e\x02\x01\x00\x30\x05\x06\x03\x2b\x65\x6e\x04\x22\x04\x20'; standard privateKey | base64 -d; } >"$root/config/input-key.der"
chmod 0644 "$root/config/input-key.der"
[[ $(stat -c %s "$root/config/input-key.der") == 48 ]] || fail 'fixture input key encoding'
admin_plugin=$(jq -r .plugin "$vectors") admin_org=$(jq -r .organization "$vectors") admin_request=$(jq -r .request "$vectors")
# [CIPHERTEXT] [REQUEST]: a snapshot of the vector's plugin with its api-token bound as an administrator secret.
administrator_snapshot() {
    jq -n --arg plugin "$admin_plugin" --arg organization "$admin_org" --arg request "${2:-$admin_request}" \
        --arg identity "fp.workload.$(printf '%s' "$admin_plugin/${2:-$admin_request}/$project-admin" | sha256sum | cut -c1-64)" \
        --arg fence "$project-admin" --arg image "$fast" --arg encapsulated "$(standard encapsulated)" --arg ciphertext "${1:-$(standard ciphertext)}" \
        '{fence:$fence,snapshot:{organization:$organization,requestId:$request,plugin:$plugin,workloads:{api:$image},
        executionPlans:{api:{cpuMillis:250,memoryMiB:128}},workloadIdentities:{api:$identity},
        provisioning:{api:{database:true,migration:{targetRevision:"1",mode:"expand"},generatedSecrets:[]}},
        inputs:{egress:{},secrets:{"api-token":"administrator"}}},
        sealed:{target:"compose",inputs:[{pluginId:$plugin,reference:"api-token",encapsulated:$encapsulated,ciphertext:$ciphertext}]}}'
}
admin_scope=$(controller application-scope "$admin_org" "$admin_plugin" | tr -d '\r')
token() {
    docker run --rm --network none -v "$root/inputs:/inputs:ro" --user 999:999 --entrypoint sh "$postgres" -ec \
        'test -f "/inputs/$1/secret.api-token"
        printf "%s %s" "$(stat -c %a "/inputs/$1/secret.api-token")" "$(base64 -w0 < "/inputs/$1/secret.api-token")"' \
        sh "$admin_scope"
}
# REASON SNAPSHOT-FILE [INPUT KEY]: provisioning stops at the secrets step with INPUT_REQUIRED and writes nothing.
refused_input() {
    local output
    if output=$(input_key=${3:-} controller provision-snapshot compose <"$2" 2>&1); then fail "$1 was accepted"; fi
    grep -q '"code":"INPUT_REQUIRED","state":"failed","step":"generated-secrets"' <<<"$output" || fail "$1: $output"
    if inputs | grep -x "$admin_scope" >/dev/null && token >/dev/null 2>&1; then fail "$1 wrote a secret"; fi
}
tampered=$(standard ciphertext | sed 's/^..../AAAA/')
administrator_snapshot "$tampered" >"$root/work/tampered.json"
refused_input 'a tampered ciphertext' "$root/work/tampered.json"
administrator_snapshot "" 00000000-0000-4000-8000-000000000000 >"$root/work/rebound.json"
refused_input 'a value sealed for another request' "$root/work/rebound.json"
administrator_snapshot >"$root/work/administrator.json"
refused_input 'a controller without its input key' "$root/work/administrator.json" /config/absent.der
jq 'del(.sealed)' "$root/work/administrator.json" >"$root/work/unsealed.json"
refused_input 'a missing administrator secret' "$root/work/unsealed.json"
output=$(controller provision-snapshot compose <"$root/work/administrator.json")
reported <(printf '%s\n' "$output") done done || fail "administrator secret provisioning: $output"
jq -Rne '[inputs | fromjson? | select(.inputs == "delivered")] | length == 1' <<<"$output" >/dev/null ||
    fail 'delivery was not reported'
[[ "$(token)" == "440 $(standard plaintext)" ]] || fail "administrator secret mode and value: $(token)"
pass 'an administrator secret opens only with the controller key and its exact binding, is written 0440 and reported delivered; tampered, rebound, keyless or missing inputs stop at INPUT_REQUIRED'

# A second organization installing the same plugin shares its database and roles. The runtime password is the
# plugin's stored one, so the first organization's running workload keeps connecting.
second_scope=$(controller application-scope org-second "$plugin" | tr -d '\r')
provision "$plugin" req-6 fence-6 "$fast" org-second >/dev/null
[[ "$(objects "$db")" == "2|1" ]] || fail 'a second organization duplicated the roles or database'
[[ "$(runtime_url "$plugin" req-6 fence-6)" == "$url" ]] || fail 'the second organization received a different runtime password'
client "$url?sslrootcert=/ca.crt&sslmode=verify-full" -c 'SELECT body FROM fixture_note' | grep -qx mine ||
    fail 'the first organization lost its database connection after the second installed the plugin'
[[ "$(docker run --rm --network none -v "$root/inputs:/inputs:ro" --user 999:999 --entrypoint sh "$postgres" -ec \
    'stat -c "%a %s" "/inputs/fp-database-$1/runtime-password"' sh "${db#fp_a}")" == "440 64" ]] ||
    fail 'stored runtime password mode and size'
[[ "$second_scope" != "$scope" ]] || fail 'organizations share an input scope'
pass 'a second organization installing the same plugin shares its database; the first organization still connects with the one stored runtime password'

# A failed migration records MIGRATION_FAILED, disables the login and leaves no container or credential behind.
failed_db=$(names org.example.failing)
if output=$(provision org.example.failing req-3 fence-3 "$failing" 2>&1); then fail 'failing migration succeeded'; fi
grep -q '"code":"MIGRATION_FAILED"' <<<"$output" || fail "failing migration code: $output"
[[ "$(admin postgres -c "SELECT rolpassword IS NULL FROM pg_authid WHERE rolname = '${failed_db}_m'")" == t ]] ||
    fail 'the migration login stayed enabled after a failure'
leftovers
pass 'a failing migration reports MIGRATION_FAILED, removes its container and credential, and disables the migration login'

# Acceptance 4, provisioning half. Interrupted after the roles (the database cannot be created), after the
# database (the second connection is refused), and by SIGKILL mid-migration; each retry converges.
plugin=org.example.interrupted
db=$(names "$plugin")
admin postgres -c 'ALTER ROLE fp_provisioner NOCREATEDB' >/dev/null
if provision "$plugin" req-4 fence-4 "$slow" >/dev/null 2>&1; then fail 'provisioning without CREATEDB succeeded'; fi
[[ "$(objects "$db")" == "2|0" ]] || fail 'interrupted after the roles'
admin postgres -c 'ALTER ROLE fp_provisioner CREATEDB CONNECTION LIMIT 1' >/dev/null
if provision "$plugin" req-4 fence-4 "$slow" >/dev/null 2>&1; then fail 'provisioning with one connection succeeded'; fi
[[ "$(objects "$db")" == "2|1" ]] || fail 'interrupted after the database'
admin postgres -c 'ALTER ROLE fp_provisioner CONNECTION LIMIT 4' >/dev/null
snapshot "$plugin" req-4 fence-4 "$slow" >"$root/work/interrupted.json"
controller provision-snapshot compose <"$root/work/interrupted.json" >"$root/work/killed.log" 2>&1 &
killed=$!
# Kill only once the migration runs and the controller has reported it.
mid_migration() {
    [[ -n "$(migrations -q --filter status=running)" ]] &&
        reported "$root/work/killed.log" migration:api running
}
for _ in $(seq 1 60); do
    mid_migration && break
    sleep 1
done
mid_migration || fail 'controller was not mid-migration'
run=$(migrations --format '{{.Names}}')
run_owner=$(docker inspect --format '{{index .Config.Labels "fuzzypeanut.io/migration"}}' "$run")
docker kill "$project-controller" >/dev/null
wait "$killed" || true
controller provision-snapshot compose <"$root/work/interrupted.json" >"$root/work/resumed.log"
reported "$root/work/resumed.log" done done || fail 'retry did not complete'
[[ "$(objects "$db")" == "2|1" ]] || fail 'retry left duplicate or missing roles or databases'
[[ "$(admin "$db" -c 'SELECT count(*) FROM fixture_migration_run')" == 1 ]] || fail 'the interrupted migration ran twice'
[[ "$(admin postgres -c "SELECT rolpassword IS NULL FROM pg_authid WHERE rolname = '${db}_m'")" == t ]] ||
    fail 'migration login enabled after resume'
leftovers
pass 'acceptance 4: interrupted after roles, after database and mid-migration; the retry left 2 roles, 1 database, one migration run and no stray container'

# An engine too slow for the controller's request finishes creating the migration container after the controller gave
# up and deleted its credential directory. That container can never start, so the next pass must replace it.
mkdir "$root/work/late"
docker create --name "$run" --label "fuzzypeanut.io/migration=$run_owner" --network "$network" \
    --mount "type=bind,source=$root/work/late,target=/run/fp/migration,readonly" "$fast" migrate >/dev/null
rmdir "$root/work/late"
provision "$plugin" req-4 fence-4 "$fast" >"$root/work/late.log" 2>&1 &
late=$!
for _ in $(seq 1 90); do
    kill -0 "$late" 2>/dev/null || break
    sleep 1
done
if kill -0 "$late" 2>/dev/null; then
    docker kill "$project-controller" >/dev/null || true
    fail 'the controller waited for a migration container that never started'
fi
wait "$late" || fail 'provisioning after a migration container that never started'
reported "$root/work/late.log" done done || fail 'the migration was not started afresh'
[[ "$(admin "$db" -c 'SELECT count(*) FROM fixture_migration_run')" == 2 ]] || fail 'the replaced migration did not run once'
leftovers
pass 'a migration container that was created but never started is replaced by a fresh run'

# Retained-data purge drops the database and both roles through the provisioner, and refuses another owner's.
if controller drop-provisioned "$plugin" fp_identity >/dev/null 2>&1; then fail 'drop accepted a mismatched name'; fi
controller drop-provisioned "$plugin" "$db" >/dev/null
controller drop-provisioned "$plugin" "$db" >/dev/null
[[ "$(objects "$db")" == "0|0" ]] || fail 'drop left objects'
if inputs | grep -x "fp-database-${db#fp_a}" >/dev/null; then fail 'drop left the stored runtime password'; fi
admin postgres -c "CREATE ROLE ${db}_m" -c "CREATE DATABASE $db OWNER ${db}_m" >/dev/null
if controller drop-provisioned "$plugin" "$db" >/dev/null 2>&1; then fail 'dropped a database the provisioner did not create'; fi
if provision "$plugin" req-5 fence-5 "$fast" >/dev/null 2>&1; then fail 'adopted a foreign database'; fi
pass 'drop-provisioned removes the database and roles, is idempotent, and never adopts or drops foreign objects'

# Registry: provisioning records and queue gating (migration 0029), as the Registry runtime role.
printf 'postgresql://fp_registry_migration:%s@postgres/fp_registry?sslrootcert=/fixture/ca.crt' \
    "$(fixture_secret first-migration)" >"$root/work/registry-url"
docker run --rm --network "${project}_postgres" -v "$root/client:/fixture:ro" -v "$root/work/registry-url:/registry-url:ro" \
    -e FP_DATABASE_URL_FILE=/registry-url "$FP_TEST_REGISTRY_IMAGE" catalog migrate >/dev/null
owner_url="postgresql://fp_registry_migration:$(fixture_secret first-migration)@postgres/fp_registry?sslrootcert=/ca.crt&sslmode=verify-full"
runtime="postgresql://fp_registry_runtime:$(fixture_secret first-runtime)@postgres/fp_registry?sslrootcert=/ca.crt&sslmode=verify-full"
request=11111111-1111-4111-8111-111111111111
legacy=22222222-2222-4222-8222-222222222222
fence=33333333-3333-4333-8333-333333333333
legacy_fence=44444444-4444-4444-8444-444444444444
client "$owner_url" >/dev/null <<SQL
INSERT INTO registry_candidate VALUES ('sha256:$(printf 'a%.0s' {1..64})','amd64','org.example.fixture','1.0.0','{}','{}');
INSERT INTO registry_organization VALUES ('org-live',1);
INSERT INTO registry_intent VALUES
    ('org-live','$request','org.example.fixture','sha256:$(printf 'a%.0s' {1..64})','amd64',1,0,'{"provisioning":{"api":{"database":true}},"inputs":{}}'),
    ('org-live','$legacy','org.example.legacy','sha256:$(printf 'a%.0s' {1..64})','amd64',1,0,'{}');
INSERT INTO registry_execution_fence (organization,request_id,nonce) VALUES
    ('org-live','$request','$fence'),('org-live','$legacy','$legacy_fence');
INSERT INTO registry_install_receipt VALUES
    ('org-live','$request','55555555-5555-4555-8555-555555555555','{"target":"compose"}'),
    ('org-live','$legacy','55555555-5555-4555-8555-555555555555','{"target":"compose"}');
INSERT INTO registry_controller_key (issuer,organization,key_id,public_key) VALUES ('ctl','org-live','k','pem');
INSERT INTO registry_controller_key (issuer,organization,key_id,public_key,allow_activation) VALUES ('act','org-live','k','pem-a',true);
SQL
queue() { client "$runtime" -c "SELECT registry_native_controller_queue('org-live','compose',false,'ctl','k','pem',clock_timestamp()+interval '5 seconds')->'installations'"; }
pending() { client "$runtime" -c "SELECT registry_native_provisioning_queue('org-live','compose','ctl','k','pem',clock_timestamp()+interval '5 seconds')->'installations'"; }
record() {
    client "$runtime" -c "SELECT coalesce(registry_record_provisioning('org-live','$request','$fence','compose','$1','$2',$3,
        '${4:-ctl}','k','${5:-pem}',clock_timestamp()+interval '5 seconds')::text,'denied')"
}
[[ "$(queue | jq -c '[.[].requestId]')" == "[\"$legacy\"]" ]] || fail 'reconcile queue released an unprovisioned fence'
[[ "$(pending | jq -c '[.[]|[.requestId,.completed]]')" == "[[\"$request\",[]]]" ]] || fail 'provisioning queue'
[[ "$(record roles running NULL)" == *'"state": "running"'* ]] || fail 'record running'
[[ "$(record roles 'done' NULL)" == *'"state": "done"'* ]] || fail 'record done'
[[ "$(record roles 'done' NULL)" == *'"state": "done"'* ]] || fail 'repeat record'
[[ "$(record roles 'done' NULL act pem-a)" == denied ]] || fail 'the activator key recorded provisioning'
[[ "$(record roles failed NULL)" == denied ]] || fail 'a failure without a code was recorded'
if record nonsense 'done' NULL >/dev/null 2>&1; then fail 'an unknown step was recorded'; fi
[[ "$(client "$owner_url" -c "SELECT count(*) FROM registry_journal WHERE action = 'provisioning'")" == 1 ]] ||
    fail 'a repeated record appended a journal entry'
if client "$runtime" -c 'SELECT * FROM registry_provisioning' >/dev/null 2>&1; then fail 'runtime role read provisioning rows'; fi
[[ "$(pending | jq -c '.[0].completed')" == '["roles"]' ]] || fail 'completed steps'
[[ "$(record migration:api failed "'MIGRATION_FAILED'")" == *'"state": "failed"'* ]] || fail 'record failure'
[[ "$(queue | jq -c '[.[].requestId]')" == "[\"$legacy\"]" ]] || fail 'a failed provisioning was released'
record 'done' 'done' NULL >/dev/null
[[ "$(pending)" == '[]' ]] || fail 'provisioned fence still pending'
[[ "$(queue | jq -c '[.[].requestId]|sort')" == "$(jq -cn --arg a "$request" --arg b "$legacy" '[$a,$b]|sort')" ]] ||
    fail 'reconcile queue did not release the provisioned fence'
pass 'Registry records provisioning steps for the controller key only, journals changes once, and releases a fence for reconcile only once provisioning is done'

# Issue #115 (migration 0035): re-enabling a disabled plugin in the Shell sends no inputs. The Registry approves it
# with the inputs of its last activated installation, so the controller provisions the same bindings; the Available
# view lists it as disabled instead of offering an installation; and the controller can take (no) administrator
# inputs for the re-enabled fence.
reenabled=77777777-7777-4777-8777-777777777777
candidate="sha256:$(printf 'b%.0s' {1..64})"
inputs='{"egress": {"out": "household-out"}, "secrets": {"key": "generated"}}'
client "$owner_url" >/dev/null <<SQL
INSERT INTO registry_candidate VALUES ('$candidate','amd64','org.example.reenable','1.0.0','{}','{}');
INSERT INTO registry_organization VALUES ('org-reenable',2);
INSERT INTO registry_intent VALUES ('org-reenable','66666666-6666-4666-8666-666666666666','org.example.reenable',
    '$candidate','amd64',2,0,'{"inputs":$inputs,"provisioning":{}}');
INSERT INTO registry_activation_history VALUES
    ('org-reenable','org.example.reenable','$candidate','amd64','66666666-6666-4666-8666-666666666666');
INSERT INTO registry_approval VALUES ('org-reenable','org.example.reenable','$candidate','amd64',0,'[]',false,'$inputs');
INSERT INTO registry_controller_key (issuer,organization,key_id,public_key,allow_catalog_admin)
    VALUES ('shell','org-reenable','k','pem-c',true);
INSERT INTO registry_controller_key (issuer,organization,key_id,public_key) VALUES ('ctl','org-reenable','k','pem');
SELECT * FROM registry_withdraw_plugin('org-reenable','org.example.reenable',2,'admin',NULL);
SQL
deadline="clock_timestamp()+interval '5 seconds'"
enable_command() {
    printf '{"requestId":"%s","candidate":"%s","architecture":"amd64","generation":3,"grants":[],"frontend":false,"operation":"enable","target":"compose"%s}' \
        "$reenabled" "$candidate" "${1:-}"
}
shell_call() {
    client "$runtime" -c "SELECT $1('org-reenable','55555555-5555-4555-8555-555555555555','shell','k','pem-c',$deadline,'$2',$3)"
}
disabled() { client "$runtime" -c "SELECT registry_source_install_state('org-reenable','shell','k','pem-c',$deadline)->'disabled'"; }
[[ "$(disabled)" == '["org.example.reenable"]' ]] || fail 'the Available view does not list the disabled plugin'
[[ "$(shell_call registry_browser_install_state "$(enable_command)" false | jq -c .inputs)" == "$(jq -c . <<<"$inputs")" ]] ||
    fail 're-enabling without inputs did not reuse the approved ones'
[[ "$(shell_call registry_browser_install_state "$(enable_command ',"inputs":{"egress":{"out":"other"}}')" false |
    jq -c .inputs)" == '{"egress":{"out":"other"}}' ]] || fail 'a command with its own inputs did not keep them'
[[ "$(shell_call registry_save_browser_install "$(enable_command)" "'{\"generation\":4,\"trustGeneration\":0}'" |
    jq -r .code)" == STALE_GENERATION ]] || fail 'a re-enable plan without the reused inputs was saved'
[[ "$(shell_call registry_save_browser_install "$(enable_command)" "'{\"generation\":4,\"trustGeneration\":0,\"inputs\":$inputs}'" |
    jq -r .accepted)" == true ]] || fail 'the re-enable was not saved'
approved=$(client "$owner_url" -c "SELECT inputs FROM registry_approval WHERE organization='org-reenable'" | jq -c .)
[[ "$approved" == "$(jq -c . <<<"$inputs")" ]] || fail 'the re-enabled approval lost its inputs'
[[ "$(disabled)" == '[]' ]] || fail 'a re-enabled plugin is still listed as disabled'
reenabled_fence=$(client "$owner_url" -c "SELECT nonce FROM registry_execution_fence WHERE request_id='$reenabled'")
take() { client "$runtime" -c "SELECT coalesce(registry_take_pending_inputs('org-reenable','$reenabled','$reenabled_fence','$1','ctl','k','pem',$deadline)::text,'denied')"; }
[[ "$(take compose | jq -c .)" == '{"inputs":[],"target":"compose"}' ]] || fail 'the re-enabled fence has no inputs to take'
[[ "$(take kubernetes)" == denied ]] || fail 'another target took the re-enabled fence'
pass 'a disabled plugin is listed as disabled, and its re-enable reuses the approved egress bindings and secret sources (issue #115)'

# Issue #124 (migration 0036): an uninstalled plugin is offered for installation again, after a retained uninstall and
# after a completed purge. A disabled plugin, a pending uninstall and a confirmed purge still hold it, and so does the
# reinstalled intent. So does an uninstall or a purge that Authorization has not confirmed yet (PRD 0102, migration 0055).
# Each line: the state, whether the plugin is held, and whether the native install offers it.
reinstall_candidate="sha256:$(printf 'c%.0s' {1..64})"
held() { printf "SELECT '%s',registry_plugin_held('org-reinstall','org.example.reinstall'),
    (SELECT count(*) FROM registry_native_release_candidates('org-reinstall','install'));\n" "$1"; }
confirmed="UPDATE registry_permission_event SET delivered_at=clock_timestamp() WHERE organization='org-reinstall' AND delivered_at IS NULL;"
held_states=$(client "$owner_url" <<SQL | grep '|'
INSERT INTO registry_candidate VALUES ('$reinstall_candidate','amd64','org.example.reinstall','1.0.0','{}','{}');
INSERT INTO registry_organization VALUES ('org-reinstall',2);
INSERT INTO registry_admission VALUES ('org-reinstall','$reinstall_candidate','amd64','55555555-5555-4555-8555-555555555555');
$(held new)
INSERT INTO registry_intent VALUES ('org-reinstall','first','org.example.reinstall','$reinstall_candidate','amd64',2,0,'{}');
INSERT INTO registry_execution_fence(organization,request_id,nonce) VALUES ('org-reinstall','first',gen_random_uuid());
$(held disabled)
SELECT registry_uninstall_retained('org-reinstall','org.example.reinstall','retained','compose',2,'admin',NULL,NULL);
$(held cleanupPending)
INSERT INTO registry_execution_observation(organization,request_id,target,state) VALUES ('org-reinstall','first','compose','cleaned');
SELECT registry_uninstall_retained('org-reinstall','org.example.reinstall','retained','compose',2,'admin',NULL,NULL);
$(held uninstalledUnconfirmed)
$confirmed
$(held uninstalled)
INSERT INTO registry_purge(organization,request_id,plugin,uninstall,plan,confirmation_hash)
    VALUES ('org-reinstall','purge','org.example.reinstall','retained','{}','fixture');
UPDATE registry_purge SET confirmed_at=clock_timestamp() WHERE organization='org-reinstall';
$(held purgeConfirmed)
UPDATE registry_purge SET completed_at=clock_timestamp(),receipt='fixture' WHERE organization='org-reinstall';
$(held purgedUnconfirmed)
$confirmed
$(held purged)
INSERT INTO registry_intent VALUES ('org-reinstall','second','org.example.reinstall','$reinstall_candidate','amd64',3,0,'{}');
$(held reinstalled)
SQL
)
expected_states='new|f|1
disabled|t|0
cleanupPending|t|0
uninstalledUnconfirmed|t|0
uninstalled|f|1
purgeConfirmed|t|0
purgedUnconfirmed|t|0
purged|f|1
reinstalled|t|0'
[[ "$held_states" == "$expected_states" ]] || fail "reinstall states: $held_states"
pass 'an uninstalled plugin is offered for installation again after a retained uninstall and after a completed purge; a disabled plugin, a pending uninstall, a confirmed purge, the reinstalled intent and an end that Authorization has not confirmed hold it (issue #124, PRD 0102)'

# A shared plugin database is dropped only after the last organization that installed the plugin purged its
# retained data (PRD 0031 IN-5): eligibility, the claim that blocks provisioning while the drop runs, and the record.
drop() {
    client "$runtime" -c "SELECT coalesce(registry_database_drop('org-live','compose','$1','${2:-}','${3:-ctl}','k','${4:-pem}',
        clock_timestamp()+interval '5 seconds')::text,'denied')"
}
listed() { drop list | jq -c .plugins; }
candidate="sha256:$(printf 'a%.0s' {1..64})"
client "$owner_url" >/dev/null <<SQL
INSERT INTO registry_organization VALUES ('org-other-live',1);
INSERT INTO registry_intent VALUES
    ('org-other-live','$request','org.example.fixture','$candidate','amd64',1,0,'{"provisioning":{"api":{"database":true}},"inputs":{}}');
SQL
# UNINSTALL ORGANIZATION REQUEST GENERATION: a completed uninstallation and its completed retained-data purge.
purged() {
    client "$owner_url" >/dev/null <<SQL
INSERT INTO registry_uninstall (organization,request_id,plugin,target,generation,completed_at)
    VALUES ('$1','$2','org.example.fixture','compose',$3,clock_timestamp());
INSERT INTO registry_purge (organization,request_id,plugin,uninstall,plan,confirmation_hash,confirmed_at,completed_at)
    VALUES ('$1','purge-$2','org.example.fixture','$2','{}','fixture',clock_timestamp(),clock_timestamp());
SQL
}
[[ "$(listed)" == '[]' ]] || fail 'a database still installed by two organizations was eligible'
[[ "$(drop list x act pem-a)" == denied ]] || fail 'the activator key listed database drops'
purged org-live uninstall-old 0
[[ "$(listed)" == '[]' ]] || fail 'a purge of an uninstallation older than the last intent made the database eligible'
purged org-live uninstall-1 1
[[ "$(listed)" == '[]' ]] || fail 'the database became eligible while another organization still had it'
[[ "$(drop claim org.example.fixture | jq -c .claimed)" == false ]] || fail 'claimed a database still in use'
purged org-other-live uninstall-2 1
[[ "$(listed)" == '["org.example.fixture"]' ]] || fail 'the database was not eligible after the last organization purged'
client "$owner_url" -c "INSERT INTO registry_approval VALUES ('org-other-live','org.example.fixture','$candidate','amd64',0,'[]',false)" >/dev/null
[[ "$(listed)" == '[]' ]] || fail 'an organization approving the plugin again left the database eligible'
client "$owner_url" -c "DELETE FROM registry_approval WHERE organization='org-other-live'" >/dev/null
[[ "$(drop claim org.example.fixture | jq -c .claimed)" == true ]] || fail 'claim'
[[ "$(record roles running NULL)" == denied ]] || fail 'a provisioning step started while the database was being dropped'
[[ "$(listed)" == '["org.example.fixture"]' ]] || fail 'an unfinished drop is listed again so that it is retried'
[[ "$(drop dropped org.example.fixture | jq -c .dropped)" == true ]] || fail 'dropped'
[[ "$(listed)" == '[]' ]] || fail 'a dropped database was listed'
[[ "$(client "$owner_url" -c "SELECT string_agg(action,',' ORDER BY id) FROM registry_journal WHERE action LIKE 'database-%'")" == \
    database-drop-claimed,database-dropped ]] || fail 'database drop journal'
[[ "$(record roles running NULL)" == *'"state": "running"'* ]] || fail 'reinstalling after the drop was refused'
[[ "$(client "$owner_url" -c "SELECT state FROM registry_provisioned_database WHERE plugin='org.example.fixture'")" == provisioned ]] ||
    fail 'reinstallation did not record the database as provisioned again'
if client "$runtime" -c 'SELECT * FROM registry_provisioned_database' >/dev/null 2>&1; then
    fail 'runtime role read provisioned databases'
fi
pass 'a shared database is dropped only after every organization that installed it purged; the claim blocks provisioning until the drop is recorded, and reinstallation provisions it again'

[[ "${FP_TEST_K3S:-0}" == 1 ]] || exit 0

# IN-7, Restricted K3s: the controller provisions a plugin with a database, a generated and an administrator secret,
# holding only create, patch and delete on Secrets. The runtime password is derived from its database key; the
# provisioned secrets go to its labelled fp-generated-* Secret; the migration runs as an admitted Pod.
node="$project-k3s"
kube() { docker exec -i "$node" kubectl "$@"; }
docker network create "$node" >/dev/null
docker run -d --privileged --restart on-failure:3 --name "$node" --network "$node" \
    rancher/k3s@sha256:2074403abe1bded11ef3dde09d457e13be8e0b64c218b1c4f8269b4565cfbc65 server \
    --disable traefik --disable servicelb --disable metrics-server >/dev/null
for _ in $(seq 1 90); do
    kube get node -o name 2>/dev/null | grep -q '^node/' && break
    [[ "$(docker inspect --format '{{.State.Running}}' "$node")" == true ]] || fail 'K3s stopped during startup'
    sleep 1
done
kube wait --for=condition=Ready nodes --all --timeout=120s >/dev/null
for _ in $(seq 1 60); do kube -n kube-system get deployment coredns -o name >/dev/null 2>&1 && break; sleep 1; done
kube -n kube-system rollout status deployment/coredns --timeout=120s >/dev/null
docker update --restart=no "$node" >/dev/null # A crash after the start must fail the test.
echo "K3s restarts during the start: $(docker inspect --format '{{.RestartCount}}' "$node")"
docker network connect "${project}_postgres" "$node"
docker save "$FP_TEST_CONTROLLER_IMAGE" | docker exec -i "$node" ctr -n k8s.io images import - >/dev/null
docker save "$fixture_repository:fast" | docker exec -i "$node" ctr -n k8s.io images import - >/dev/null
docker exec "$node" ctr -n k8s.io images tag "$fixture_repository:fast" "$fast" >/dev/null
actor=system:serviceaccount:fp-control:controller
sed "s/system:serviceaccount:fuzzypeanut-system:controller/$actor/" \
    components/deployment-controller/kubernetes/connected-admission.yaml | kube apply -f - >/dev/null
postgres_ip=$(docker inspect --format "{{(index .NetworkSettings.Networks \"${project}_postgres\").IPAddress}}" \
    "$(compose ps -q postgres)")
# Cluster DNS answers the bare name `postgres` from every namespace, as the fixture certificate names it; admission
# admits no Service in the connected namespace. k3s CoreDNS serves its NodeHosts file; restarted Pods mount it current.
hosts="$(kube -n kube-system get configmap coredns -o jsonpath='{.data.NodeHosts}')"$'\n'"$postgres_ip postgres"
kube -n kube-system patch configmap coredns --type=merge -p "$(jq -cn --arg hosts "$hosts" '{data:{NodeHosts:$hosts}}')" >/dev/null
kube -n kube-system rollout restart deployment/coredns >/dev/null
kube -n kube-system rollout status deployment/coredns --timeout=120s >/dev/null
{
    printf 'apiVersion: v1\nkind: Namespace\nmetadata: {name: fp-control, labels: {pod-security.kubernetes.io/enforce: restricted}}\n---\n'
    printf 'apiVersion: v1\nkind: Namespace\nmetadata: {name: fp-workloads, labels: {pod-security.kubernetes.io/enforce: restricted, fuzzypeanut.io/connected-workloads: "true"}}\n---\n'
    printf 'apiVersion: v1\nkind: ServiceAccount\nmetadata: {name: controller, namespace: fp-control}\n---\n'
    # The Helm chart's Secret and migration Pod rules (components/deploy/helm/suite/templates/access.yaml).
    printf 'apiVersion: rbac.authorization.k8s.io/v1\nkind: Role\nmetadata: {name: executor, namespace: fp-workloads}\nrules:\n'
    printf -- '- {apiGroups: [""], resources: [pods], verbs: [create, get, delete]}\n'
    printf -- '- {apiGroups: [""], resources: [secrets], verbs: [create, patch, delete]}\n'
    printf -- '- {apiGroups: [apps], resources: [deployments], verbs: [get, list, create, delete]}\n'
    printf -- '- {apiGroups: [""], resources: [services], verbs: [get, list, create, delete]}\n'
    printf -- '- {apiGroups: [""], resources: [pods], verbs: [list]}\n'
    printf -- '- {apiGroups: [networking.k8s.io], resources: [networkpolicies], verbs: [get, list, create]}\n---\n'
    printf 'apiVersion: rbac.authorization.k8s.io/v1\nkind: RoleBinding\nmetadata: {name: executor, namespace: fp-workloads}\n'
    printf 'subjects: [{kind: ServiceAccount, name: controller, namespace: fp-control}]\n'
    printf 'roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: executor}\n---\n'
} | kube apply -f - >/dev/null
[[ "$(kube --as="$actor" -n fp-workloads auth can-i get secrets || true)" == no ]] || fail 'the controller may read Secrets'
[[ "$(kube --as="$actor" -n fp-workloads auth can-i list secrets || true)" == no ]] || fail 'the controller may list Secrets'
head -c 32 /dev/urandom >"$root/config/database-key"
printf '{"egressProfiles":{}}' >"$root/config/kube-inputs.json"
printf 'postgresql://fp_provisioner:%s@postgres/fp_provisioner?sslrootcert=/trust/ca.crt' \
    "$(fixture_secret provisioner-password)" >"$root/config/kube-provisioner-url"
kube -n fp-control create secret generic controller --from-file=ca.crt=/dev/stdin <"$root/config/ca.crt" >/dev/null
for file in database-key input-key.der kube-inputs.json kube-provisioner-url; do
    kube -n fp-control patch secret controller --type=json -p "[{\"op\":\"add\",\"path\":\"/data/${file}\",\"value\":\"$(base64 -w0 <"$root/config/$file")\"}]" >/dev/null
done
# SNAPSHOT-FILE NAME: provision-snapshot kubernetes in a controller Pod as the controller's service account.
kube_provision() {
    local overrides
    overrides=$(jq -cn --arg image "$FP_TEST_CONTROLLER_IMAGE" '{spec:{serviceAccountName:"controller",
        securityContext:{runAsNonRoot:true,runAsUser:999,runAsGroup:999,fsGroup:999,seccompProfile:{type:"RuntimeDefault"}},
        containers:[{name:"controller",image:$image,imagePullPolicy:"Never",args:["provision-snapshot","kubernetes"],
        stdin:true,stdinOnce:true,
        securityContext:{allowPrivilegeEscalation:false,readOnlyRootFilesystem:true,capabilities:{drop:["ALL"]}},
        env:[{name:"FP_WORKLOAD_NAMESPACE",value:"fp-workloads"},
             {name:"FP_PROVISIONER_URL_FILE",value:"/trust/kube-provisioner-url"},
             {name:"FP_APPLICATION_INPUT_POLICY",value:"/trust/kube-inputs.json"},
             {name:"FP_CONTROLLER_INPUT_KEY_FILE",value:"/trust/input-key.der"},
             {name:"FP_CONTROLLER_DATABASE_KEY_FILE",value:"/trust/database-key"}],
        volumeMounts:[{name:"trust",mountPath:"/trust",readOnly:true}]}],
        volumes:[{name:"trust",secret:{secretName:"controller",defaultMode:288}}]}}')
    kube -n fp-control run "$2" -i --quiet --rm --restart=Never --image="$FP_TEST_CONTROLLER_IMAGE" \
        --overrides="$overrides" <"$1"
}
jq '.fence = "fence-kube" | .sealed.target = "kubernetes" | .snapshot.provisioning.api.generatedSecrets = ["sealing-key"]
    | .snapshot.inputs.secrets["sealing-key"] = "generated"' "$root/work/administrator.json" >"$root/work/kube.json"
output=$(kube_provision "$root/work/kube.json" kube-provision-1) || fail "K3s provisioning: $output"
reported <(printf '%s\n' "$output") done done || fail "K3s provisioning did not complete: $output"
generated="$(controller application-scope "$admin_org" "$admin_plugin" | tr -d '\r')"
generated="fp-generated-${generated#fp-application-}"
kube_secret() { kube -n fp-workloads get secret "$generated" -o json; }
kube_secret | jq -e --arg token "$(standard plaintext)" '.type == "Opaque"
    and .metadata.labels["fuzzypeanut.io/enrolled-by"] == "controller"
    and (.data | keys) == ["secret.api-token", "secret.sealing-key"] and .data["secret.api-token"] == $token
    and (.data["secret.sealing-key"] | length) == 44' >/dev/null || fail 'the provisioned-secret Secret'
sealing=$(kube_secret | jq -r '.data["secret.sealing-key"]')
[[ -z "$(kube -n fp-workloads get pods -o name)" ]] || fail 'a migration Pod remains'
password=$(docker run --rm --network none -v "$root/config/database-key:/key:ro" "$python" python -I -c '
import hashlib, hmac, sys
print(hmac.new(open("/key", "rb").read(), b"fp.database-runtime.v1\0" + sys.argv[1].encode(), hashlib.sha256).hexdigest())' "$admin_plugin")
admin_db=$(names "$admin_plugin")
client "postgresql://${admin_db}_r:$password@postgres/$admin_db?sslrootcert=/ca.crt&sslmode=verify-full" \
    -c 'SELECT count(*) FROM fixture_migration_run' >/dev/null || fail 'the derived runtime password does not connect'
# A rerun keeps the generated value and the derived password; a Secret the controller did not label is refused.
output=$(kube_provision "$root/work/kube.json" kube-provision-2) || fail "K3s reprovisioning: $output"
[[ "$(kube_secret | jq -r '.data["secret.sealing-key"]')" == "$sealing" ]] || fail 'the generated secret changed on rerun'
client "postgresql://${admin_db}_r:$password@postgres/$admin_db?sslrootcert=/ca.crt&sslmode=verify-full" -c 'SELECT 1' >/dev/null ||
    fail 'the derived runtime password changed on rerun'
zeros=000000000000000000000000000000000000000000000000
if kube --as="$actor" -n fp-workloads create secret generic "fp-generated-$zeros" --from-literal=secret.x=y \
    >"$root/work/unlabelled" 2>&1; then fail 'admission admitted an unlabelled provisioned-secret Secret'; fi
grep -q 'may write and delete only' "$root/work/unlabelled" || fail "unexpected refusal: $(cat "$root/work/unlabelled")"
pass 'Restricted K3s: provisioning without Secret get set the derived runtime password, ran the admitted migration Pod and wrote generated and administrator secrets to the labelled Secret, kept on rerun'

# I7-15, Restricted K3s: once every holder has purged a plugin, the controller's own watcher drops its database and
# deletes the Secret it wrote. The Registry's eligibility rule is checked above; here nothing holds either plugin. A
# Secret of the same name that the operator made for another plugin stays.
operator_plugin=org.example.operator-secret
operator_scope="$(controller application-scope "$admin_org" "$operator_plugin" | tr -d '\r')"
operator_secret="fp-generated-${operator_scope#fp-application-}"
kube -n fp-workloads create secret generic "$operator_secret" --from-literal=secret.x=y >/dev/null
docker run --rm --network none --user "$(id -u):$(id -g)" -v "$root/config:/config" --entrypoint sh "$postgres" -ec '
    openssl genpkey -algorithm ED25519 -outform DER -out /config/controller.key
    chmod 0600 /config/controller.key
    openssl pkey -inform DER -in /config/controller.key -pubout -out /config/controller.pem'
printf 'postgresql://fp_registry_runtime:%s@postgres/fp_registry?sslrootcert=/run/fp/ca.crt' \
    "$(fixture_secret first-runtime)" >"$root/config/registry-runtime-url"
client "$owner_url" >/dev/null <<SQL
INSERT INTO registry_organization VALUES ('$admin_org',1);
INSERT INTO registry_controller_key (issuer,organization,key_id,public_key)
    VALUES ('controller','$admin_org','key-1','$(cat "$root/config/controller.pem")
');
INSERT INTO registry_provisioned_database(plugin,state) VALUES ('$admin_plugin','provisioned'),('$operator_plugin','provisioned');
SQL
docker run -d --name "$project-registry" --network "${project}_postgres" -v "$root/client:/run/fp:ro" \
    -v "$root/config/registry-runtime-url:/registry-url:ro" -e FP_DATABASE_URL_FILE=/registry-url \
    "$FP_TEST_REGISTRY_IMAGE" serve-handoff >/dev/null
registry_ip=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$project-registry")
hosts+=$'\n'"$registry_ip client"
kube -n kube-system patch configmap coredns --type=merge -p "$(jq -cn --arg hosts "$hosts" '{data:{NodeHosts:$hosts}}')" >/dev/null
kube -n kube-system rollout restart deployment/coredns >/dev/null
kube -n kube-system rollout status deployment/coredns --timeout=120s >/dev/null
kube -n fp-control patch secret controller --type=json \
    -p "[{\"op\":\"add\",\"path\":\"/data/controller.key\",\"value\":\"$(base64 -w0 <"$root/config/controller.key")\"}]" >/dev/null
# POD ARGUMENTS: a controller Pod with the Registry credentials.
controller_pod() {
    kube apply -f - >/dev/null <<MANIFEST
apiVersion: v1
kind: Pod
metadata: {name: $1, namespace: fp-control}
spec:
  restartPolicy: Never
  serviceAccountName: controller
  securityContext: {runAsNonRoot: true, runAsUser: 999, runAsGroup: 999, fsGroup: 999, seccompProfile: {type: RuntimeDefault}}
  containers:
  - name: controller
    image: $FP_TEST_CONTROLLER_IMAGE
    imagePullPolicy: Never
    args: [$2]
    securityContext: {allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: {drop: [ALL]}}
    env:
    - {name: FP_WORKLOAD_NAMESPACE, value: fp-workloads}
    - {name: FP_REGISTRY_ORIGIN, value: "https://client:8443"}
    - {name: FP_REGISTRY_CA_FILE, value: /trust/ca.crt}
    - {name: FP_CONTROLLER_ISSUER, value: controller}
    - {name: FP_CONTROLLER_KEY_ID, value: key-1}
    - {name: FP_CONTROLLER_PRIVATE_KEY_FILE, value: /trust/controller.key}
    - {name: FP_PROVISIONER_URL_FILE, value: /trust/kube-provisioner-url}
    volumeMounts:
    - {name: trust, mountPath: /trust, readOnly: true}
  volumes:
  - name: trust
    secret: {secretName: controller, defaultMode: 288}
MANIFEST
}
controller_pod watcher "watch-native-installs, kubernetes, $admin_org"
drop_states() {
    client "$owner_url" -c "SELECT string_agg(state,',' ORDER BY plugin) FROM registry_provisioned_database
        WHERE plugin IN ('$admin_plugin','$operator_plugin')"
}
# The watcher looks for drops on its first pass and then about once a minute.
for _ in $(seq 1 100); do [[ "$(drop_states)" == dropped,dropped ]] && break; sleep 1; done
[[ "$(drop_states)" == dropped,dropped ]] || { kube -n fp-control logs watcher >&2; fail "the watcher did not finish the drops: $(drop_states)"; }
[[ -z "$(kube -n fp-workloads get secret "$generated" --ignore-not-found -o name)" ]] || fail 'the generated Secret survived the drop'
[[ "$(kube -n fp-workloads get secret "$operator_secret" -o 'jsonpath={.data.secret\.x}')" == eQ== ]] ||
    fail "the operator's Secret was deleted or changed"
[[ "$(objects "$admin_db")" == "0|0" ]] || fail 'the drop left the database or a role'
pass "Restricted K3s: the controller's watcher dropped a purged plugin's database and roles and deleted its generated Secret, and kept an operator's Secret of that name"

# PRD 0061, cross-adapter uninstall: a fence that only ran on Compose keeps a Kubernetes uninstall pending until the
# Kubernetes controller has checked it, as components/registry/README.md tells the operator to do.
moved_fence=88888888-8888-4888-8888-888888888888
client "$owner_url" >/dev/null <<SQL
INSERT INTO registry_candidate VALUES ('$candidate','amd64','org.example.moved','1.0.0','{}','{}') ON CONFLICT DO NOTHING;
INSERT INTO registry_intent VALUES ('$admin_org','moved','org.example.moved','$candidate','amd64',0,0,'{}');
INSERT INTO registry_execution_fence (organization,request_id,nonce) VALUES ('$admin_org','moved','$moved_fence');
INSERT INTO registry_execution_observation (organization,request_id,target,state) VALUES ('$admin_org','moved','compose','cleaned');
SQL
uninstall_moved() {
    client "$owner_url" -c "SELECT registry_uninstall_retained('$admin_org','org.example.moved','leave','kubernetes',1,'operator',NULL,NULL)"
}
[[ "$(uninstall_moved)" == cleanupPending ]] || fail 'a fence unknown to Kubernetes did not keep the uninstall pending'
controller_pod moved "reconcile-connected, kubernetes, $admin_org, moved, $moved_fence"
for _ in $(seq 1 60); do [[ "$(kube -n fp-control get pod moved -o 'jsonpath={.status.phase}')" =~ ^(Failed|Succeeded)$ ]] && break; sleep 1; done
kube -n fp-control logs moved 2>&1 | grep -qx HANDOFF_DENIED || fail "cleanup check: $(kube -n fp-control logs moved 2>&1)"
[[ "$(uninstall_moved)" == uninstalled ]] || fail 'the uninstall stayed pending after the Kubernetes cleanup check'
pass 'a Kubernetes uninstall after a Compose execution stays pending until the Kubernetes controller has checked that fence, and then completes'
