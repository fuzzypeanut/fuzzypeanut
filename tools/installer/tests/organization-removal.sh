#!/usr/bin/env bash
# INSTALL.md section 13, "Removing one organization's data for good", once as a whole on Docker Compose. Installs this
# checkout for the organization household, adds the organization workshop, gives both of them all seven applications and
# records in each, removes workshop's data of the applications in FP_TEST_APPS as the section says, and shows that
# nothing of workshop is left in their databases and in Files' storage, and that household has exactly the rows it had
# before. With all seven applications, household then leaves too: the last organization, with no application running.
#
# The installer runs the applications of one organization. This test does by hand what a second one needs: it admits the
# controller's keys for it and starts a second controller and activator with the settings of the installed ones.
#
# AMD64 only. Destroys the installation it creates; never run it against an installation you want to keep.
#
#   FP_HOME                disposable installation directory (required)
#   FP_TEST_BROWSER_IMAGE  image built from components/shell/tests/Dockerfile (required)
#   FP_TEST_APPS           the applications to remove, each after those that need it   default all seven
#   FP_PROJECT, FP_APP_PORT, FP_ADMIN_PORT, FP_COMPOSE_OVERRIDE  as suite.sh reads them, to run beside other suites
#   FP_COMPONENT_DIR_<APP> as suite.sh reads it. maintenance/purge.sql comes from the source that the application is built from
#   FP_TEST_KEEP=1         keep the installation
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
export FP_HOME=${FP_HOME:?Set FP_HOME to a disposable directory} FP_TARGET=compose
export FP_PROJECT=${FP_PROJECT:-fuzzypeanut} FP_APP_PORT=${FP_APP_PORT:-8443} FP_ADMIN_PORT=${FP_ADMIN_PORT:-8444}
evidence=${FP_EVIDENCE:-$FP_HOME-evidence}
browser_image=${FP_TEST_BROWSER_IMAGE:?Build components/shell/tests/Dockerfile and set FP_TEST_BROWSER_IMAGE}
suite=tools/installer/suite.sh
python_image=$(sed -n "s/^python_image=//p" "$suite")
read -ra removed <<<"${FP_TEST_APPS:-calendar contacts mail documents spreadsheets presentations files}"
work=$FP_HOME-state
[[ ! -e "$FP_HOME" && ! -e "$work" ]] || { echo "$FP_HOME and $work must not exist yet" >&2; exit 2; }
mkdir -p "$evidence" "$work"
chmod 0755 "$work"
results=$evidence/organization-removal.txt
pass() { printf 'PASS %s\n' "$*" | tee -a "$results"; }
fail() { printf 'FAIL %s\n' "$*" | tee -a "$results" >&2; exit 1; }
# shellcheck disable=SC2034 # read by browser.sh
browser_app_port=$FP_APP_PORT browser_admin_port=$FP_ADMIN_PORT
# shellcheck source=tools/installer/tests/browser.sh
source tools/installer/tests/browser.sh
# shellcheck source=tools/installer/tests/withhold.sh
source tools/installer/tests/withhold.sh
# shellcheck source=tools/installer/components.sh
source tools/installer/components.sh
browser() {
    browser_run -e "FP_APP_ORIGIN=https://fp-app.localhost:$FP_APP_PORT" -e "FP_ADMIN_ORIGIN=https://fp-admin.localhost:$FP_ADMIN_PORT" \
        -e "FP_ORGANIZATION=${organization:-household}" -e FP_SECOND_ORGANIZATION -v "$work:/state" -v "$evidence:/evidence" \
        -v "$PWD/tools/installer/tests/suite-browser.mjs:/fixture-test/test.mjs:ro" -- /fixture-test/test.mjs "$@" | tee -a "$results"
}
service_container() {
    docker ps -q --filter "label=com.docker.compose.project=$FP_PROJECT" --filter "label=com.docker.compose.service=$1" \
        --filter label=com.docker.compose.oneoff=False
}
# postgres_sql DATABASE [SQL]: as the PostgreSQL administrator, SQL or standard input.
postgres_sql() {
    # shellcheck disable=SC2016 # expands in the container
    docker exec -i "$(service_container postgres)" sh -c \
        'PGPASSWORD="$(cat /run/fp/admin-password)" exec psql -X -U postgres -d "$0" -v ON_ERROR_STOP=1 -qAt "$@"' "$1" ${2:+-c "$2"}
}
registry_sql() { postgres_sql fp_registry "$1" </dev/null; }
# The Registry's operator CLI, with the settings that suite.sh gives it; --input FILE is readable at /input/file.
registry_catalog() {
    local registry input=()
    [[ "$1" != --input ]] || { input=(-v "$2:/input/file:ro"); shift 2; }
    registry=$(service_container registry)
    docker run --rm --network "container:$registry" --user 999:999 "${input[@]}" -v "$FP_HOME/runtime/operator:/bootstrap:ro" \
        -v "$FP_HOME/runtime/packages:/packages:ro" -e FP_DATABASE_URL_FILE=/bootstrap/registry-url -e FP_REGISTRY_PACKAGE_BLOBS=/packages \
        -e FP_REGISTRY_PACKAGE_ARCH=amd64 -e FP_REGISTRY_NATIVE_INSTALL_TARGET=compose \
        "$(docker inspect --format '{{.Config.Image}}' "$registry")" catalog "$@"
}
second_services=()
cleanup() {
    [[ "${FP_TEST_KEEP:-0}" != 1 ]] || return 0
    [[ ${#second_services[@]} == 0 ]] || docker rm -f "${second_services[@]}" >/dev/null 2>&1 || true
    bash "$suite" remove --delete-data >/dev/null 2>&1 || true
    rm -rf "$work"
}
trap cleanup EXIT

declare -A purge_sql
for app in "${removed[@]}"; do
    directory=$(component_source "$app")
    purge_sql[$app]=$directory/maintenance/purge.sql
    [[ -f "${purge_sql[$app]}" ]] || fail "$app has no maintenance/purge.sql in $directory: its data cannot be removed yet"
done

run_withheld "$work/install.out" bash "$suite" install >"$evidence/install.log" 2>&1 || { tail -40 "$evidence/install.log" >&2; exit 1; }
install -m 0600 "$FP_HOME/runtime/credentials/enrollment-invitation" "$work/enrollment-invitation"
browser enroll
administrator=$(cat "$work/actor")
# Creates workshop with household's permissions and admits both Gateways for it.
# shellcheck source=tools/installer/tests/second-organization.sh
source tools/installer/tests/second-organization.sh
# The installer lets the applications of household ask Authorization about its groups, for sharing. The same for workshop.
docker run --rm --network none -v "$FP_HOME/runtime/authorization:/owner" "$python_image" python -Bc '
import json, sys
for name in ("sharing-admission.json", "group-admission.json"):
    with open("/owner/" + name, "r+") as file:
        entries = json.load(file)
        others = json.loads(json.dumps(entries).replace("\"household\"", json.dumps(sys.argv[1])))
        file.seek(0)
        json.dump(entries + others, file)' "$second"
docker restart "$(service_container authorization)" >/dev/null
for _ in $(seq 1 30); do bash "$suite" health >/dev/null 2>&1 && break; sleep 2; done
# records ORGANIZATION seed|verify: synthetic records in all seven applications. The browser keeps them in one file.
records() {
    [[ "$2" == seed ]] || cp "$work/seed-$1.json" "$work/seed.json"
    organization=$1 browser "$2"
    [[ "$2" != seed ]] || mv "$work/seed.json" "$work/seed-$1.json"
}
records household seed
records household verify

database_of() { printf 'fp_a%s' "$(printf '%s' "org.fuzzypeanut.$1" | sha256sum | cut -c1-16)"; }
tables_of() {
    postgres_sql "$(database_of "$1")" "SELECT table_name FROM information_schema.tables
        WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY 1" </dev/null
}
# Every table of the application, with the number and a digest of its rows. What the rows say is not shown. The
# times when a member last used Mail and last opened a file are left out, because this test does both in between.
contents() {
    local table row
    for table in $(tables_of "$1"); do
        row=t::text
        case $1/$table in
            mail/actor_access) row="(to_jsonb(t) - 'authorized_at')::text" ;;
            files/recent) row="(to_jsonb(t) - 'at')::text" ;;
        esac
        postgres_sql "$(database_of "$1")" "SELECT '$table', count(*), coalesce(md5(string_agg($row, ',' ORDER BY $row COLLATE \"C\")), '-')
            FROM public.\"$table\" t" </dev/null
    done
}
# The tables that name the organization in any column.
naming() {
    local table
    for table in $(tables_of "$1"); do
        [[ "$(postgres_sql "$(database_of "$1")" "SELECT EXISTS (SELECT FROM public.\"$table\" t WHERE position('$2' IN t::text) > 0)" </dev/null)" != t ]] ||
            echo "$table"
    done
}
for app in "${removed[@]}"; do contents "$app" >"$work/before-$app"; done

# A second controller and activator, with the image, user, limits, mounts, networks and settings of the installed ones.
registry_catalog controller-key admit-admin owner-registry "$second" default /bootstrap/owner-registry.pub >/dev/null
registry_catalog controller-key admit owner-controller "$second" default /bootstrap/owner-controller.pub >/dev/null
registry_catalog controller-key admit-activator owner-activator "$second" default /bootstrap/owner-activator.pub >/dev/null
second_service() {
    local installed name="$FP_PROJECT-$second-$1" options=()
    installed=$(service_container "$1")
    mapfile -t options < <(docker inspect "$installed" | jq -r '.[0] | [
        "--user", .Config.User, "--memory", (.HostConfig.Memory | tostring), "--read-only", "--cap-drop", "ALL",
        "--security-opt", "no-new-privileges:true",
        (.HostConfig.Tmpfs // {} | to_entries[] | "--tmpfs", "\(.key):\(.value)"),
        (.HostConfig.GroupAdd // [] | .[] | "--group-add", .),
        (.HostConfig.Binds // [] | .[] | "--volume", .),
        (.Config.Env // [] | .[] | "--env", .),
        (.NetworkSettings.Networks | keys[] | "--network", .)] | .[]')
    docker run -d --name "$name" "${options[@]}" "$(docker inspect --format '{{.Config.Image}}' "$installed")" \
        "$2" compose "$second" >/dev/null
    second_services+=("$name")
}
second_service controller watch-native-installs
second_service activator watch-native-activation
controller_image=$(docker inspect --format '{{.Config.Image}}' "$(service_container controller)")
for app in contacts files documents spreadsheets presentations mail calendar; do
    plugin=org.fuzzypeanut.$app
    version=$(registry_sql "SELECT c.manifest->>'version' FROM registry_active a JOIN registry_candidate c
        ON c.digest=a.candidate AND c.architecture=a.architecture WHERE a.organization='household' AND a.plugin='$plugin'")
    # Files' storage credential and Contacts' import clients, as suite.sh gives them to household.
    if [[ "$app" =~ ^(files|contacts)$ ]]; then
        scope=$(docker run --rm --network none "$controller_image" application-scope "$second" "$plugin" | tr -d '\r')
        docker run --rm --network none -e FP_TARGET -v "$FP_HOME/runtime:/owner" -v "$PWD/tools/installer/configure.py:/configure.py:ro" \
            "$python_image" python -B /configure.py inputs "$app" "$scope" "$(id -u)"
    fi
    request=$(cat /proc/sys/kernel/random/uuid)
    registry_catalog source-install "$second" "$administrator" owner-registry default "$request" local "$plugin" "$version" amd64 >/dev/null
    state=
    for _ in $(seq 1 200); do
        status=$(registry_catalog source-install-status "$second" "$request")
        state=$(jq -r .state <<<"$status")
        [[ ! "$state" =~ ^(active|refused|withdrawn)$ ]] || break
        sleep 3
    done
    [[ "$state" == active ]] || { for name in "${second_services[@]}"; do docker logs --tail 20 "$name" >&2; done; fail "$app was not installed for $second: $status"; }
done
pass "$second has all seven applications too, with a controller of its own"
records "$second" seed
records "$second" verify
records household verify
for app in "${removed[@]}"; do
    naming "$app" "$second" >"$work/named-$app"
    [[ -s "$work/named-$app" ]] || fail "$app stored nothing for $second, so its removal would prove nothing"
done

postgres_image=$(docker inspect --format '{{.Config.Image}}' "$(service_container postgres)")
data_owner() { docker run --rm --network none --user "$(id -u):$(id -g)" -v "$work:/work" --entrypoint sh "$postgres_image" -euc "$1" sh "${@:2}"; }
# The objects that Files keeps for an organization, under the first 32 digits of the digest of its identifier.
# The storage image has no tools, so another container reads its volume. If that fails, the count is -1, never 0.
objects_of() {
    local files
    files=$(docker run --rm --network none --user 999:999 --volumes-from "$(service_container storage):ro" --entrypoint find "$postgres_image" \
        /data -type f -path "*$(printf '%s' "$1" | sha256sum | cut -c1-32)*") || { echo -1; return; }
    grep -c . <<<"$files" || true
}
# Files' content is outside the database: a command of its image removes it, without a running service.
remove_content() {
    local organization=$1 database=$2 scope inputs image
    inputs=$FP_HOME/runtime/application-inputs
    scope=$inputs/$(docker run --rm --network none "$controller_image" application-scope "$organization" org.fuzzypeanut.files | tr -d '\r')
    image=$(cat "$work/image-files")
    docker run --rm --network none --user 0:0 -v "$inputs:/inputs:ro" -v "$FP_HOME/runtime/operator/ca.crt:/ca.crt:ro" -v "$work:/work" \
        --entrypoint sh "$postgres_image" -euc 'umask 077
            printf "postgres://%s_r:%s@postgres/%s?sslmode=verify-full&sslrootcert=/run/fp/ca.crt" "$1" "$(cat "/inputs/fp-database-${1#fp_a}/runtime-password")" "$1" >/work/files-url
            chown 999:999 /work/files-url' sh "$database"
    docker create --name "$FP_PROJECT-content" --network "${FP_PROJECT}_postgres" --network "${FP_PROJECT}_storage" --user 999:999 --memory 256m \
        --read-only --cap-drop ALL --security-opt no-new-privileges -e FP_DATABASE_URL_FILE=/run/fp/database-url \
        -v "$work/files-url:/run/fp/database-url:ro" -v "$FP_HOME/runtime/operator/ca.crt:/run/fp/ca.crt:ro" \
        -v "$scope/egress.files-object-storage.json:/run/fp/application/egress/files-object-storage.json:ro" \
        -v "$scope/secret.files-storage-credential:/run/fp/application/secrets/files-storage-credential:ro" \
        "$image" remove-content "$organization" >/dev/null
    docker start -a "$FP_PROJECT-content" | tee -a "$evidence/remove-content.txt" | jq -e '.left == 0' >/dev/null || { docker rm -f "$FP_PROJECT-content" >/dev/null; return 1; }
    docker rm "$FP_PROJECT-content" >/dev/null
}
declare -A passwords
# remove_data ORGANIZATION APP: the steps of the section for one application.
remove_data() {
    local org=$1 app=$2 plugin=org.fuzzypeanut.$2 database scope=$1-$2 waiting key request plan status
    database=$(database_of "$app")
    # Calendar delivers its audit records before it is uninstalled.
    if [[ "$app" == calendar ]]; then
        for _ in $(seq 1 90); do
            waiting=$(postgres_sql "$database" "SELECT count(*) FROM calendar_event_changes WHERE organization_id='$org' AND audit_delivered_at IS NULL")
            [[ "$waiting" != 0 ]] || break
            sleep 2
        done
        [[ "$waiting" == 0 ]] || fail "Calendar did not deliver $waiting audit records of $org"
    fi
    organization=$org browser uninstall "$app"
    # Once for each application: the function, as its migration role, and a maintenance login that may only call it.
    if [[ -z "${passwords[$app]:-}" ]]; then
        passwords[$app]=$(data_owner 'openssl rand -hex 24')
        { echo "SET SESSION AUTHORIZATION \"${database}_m\";"; cat "${purge_sql[$app]}"; } | postgres_sql "$database" >/dev/null
        postgres_sql "$database" >/dev/null <<SQL
CREATE ROLE "fp_purge_$app" LOGIN PASSWORD '${passwords[$app]}';
GRANT CONNECT ON DATABASE "$database" TO "fp_purge_$app";
GRANT USAGE ON SCHEMA fp_retained TO "fp_purge_$app";
GRANT EXECUTE ON FUNCTION fp_retained.purge(text,text,text,text) TO "fp_purge_$app";
SQL
    fi
    # The scope of the data and the key for the receipt.
    # shellcheck disable=SC2016 # expands in the container
    key=$(data_owner 'umask 077; openssl genpkey -algorithm ED25519 -out "/work/$1.pem"
        openssl pkey -in "/work/$1.pem" -pubout -outform DER | tail -c 32 | openssl base64 -A | tr "/+" "_-" | tr -d "="' "$scope")
    postgres_sql "$database" "INSERT INTO fp_retained.${app}_scope (organization, scope_id) VALUES ('$org', '$scope')"
    registry_catalog purge bind-owner "$org" registration "$plugin" "$scope" "$key" | jq -e '.state == "bound"' >/dev/null
    organization=$org browser purge "$app"
    request=$(registry_sql "SELECT request_id FROM registry_purge WHERE organization='$org' AND plugin='$plugin'
        AND confirmed_at IS NOT NULL AND completed_at IS NULL")
    plan=$(registry_catalog purge status "$org" "$request" | jq -er 'select(.state == "confirmed") | .planHash')
    worker() {
        docker run --rm --network "${FP_PROJECT}_postgres" --user "$(id -u):$(id -g)" --memory 128m -v "$PWD/components/deploy/data-owner/purge.sh:/purge.sh:ro" \
            -v "$work/$scope.pem:/receipt.pem:ro" -v "$FP_HOME/runtime/operator/ca.crt:/ca.crt:ro" -e FP_PURGE_RECEIPT_KEY_FILE=/receipt.pem \
            -e PGSSLROOTCERT=/ca.crt -e PGHOST=postgres -e "PGDATABASE=$database" -e "PGUSER=fp_purge_$app" -e "PGPASSWORD=${passwords[$app]}" \
            --entrypoint sh "$postgres_image" /purge.sh "$plan" "$org" "$plugin" "$scope"
    }
    # Without the data owner's approval nothing is deleted; with it, the worker deletes and signs.
    naming "$app" "$org" >"$work/named"
    ! worker >/dev/null 2>"$work/worker-$app.log" || fail "$app was purged without the data owner's approval"
    grep -q 'ERROR:' "$work/worker-$app.log" || { cat "$work/worker-$app.log" >&2; fail "the worker of $app did not reach the function"; }
    cmp <(naming "$app" "$org") "$work/named" || fail "the refused purge of $app changed something"
    postgres_sql "$database" "INSERT INTO fp_retained.${app}_purge_grant (plan_hash, organization, scope_id) VALUES ('$plan', '$org', '$scope')"
    # Another organization can go on using the application. A purge that meets one of its writes stops and is run again.
    for _ in 1 2 3 4 5; do
        status=0
        worker >"$work/receipt.json" 2>"$work/worker-$app.log" || status=$?
        [[ "$status" != 0 ]] || break
        if [[ "$app" == files && "$status" == 3 ]]; then remove_content "$org" "$database" || fail "the content of $org was not removed"; continue; fi
        sleep 3
    done
    [[ "$status" == 0 ]] || { cat "$work/worker-$app.log" >&2; fail "the purge of $app"; }
    worker | cmp - "$work/receipt.json" || fail "running the worker of $app again gave another receipt"
    chmod 0644 "$work/receipt.json"
    [[ "$app" != files || "$(objects_of "$org")" == 0 ]] || fail "$org still has $(objects_of "$org") objects in storage"
    left=$(naming "$app" "$org")
    [[ -z "$left" ]] || fail "$app still names $org in: $left"
    registry_catalog --input "$work/receipt.json" purge complete "$org" "$request" /input/file | jq -e '.state == "purged"' >/dev/null
}
has_files() { [[ " ${removed[*]} " == *' files '* ]]; }
if has_files; then
    docker ps -q --filter label=fuzzypeanut.io/execution --filter "network=${FP_PROJECT}_storage" | xargs docker inspect --format '{{.Config.Image}}' |
        sort -u | grep -v object-storage | head -1 >"$work/image-files"
    kept_objects=$(objects_of household)
    [[ "$(objects_of "$second")" -ge 1 && "$kept_objects" -ge 1 ]] || fail 'an organization has no content in storage'
fi
for app in "${removed[@]}"; do
    remove_data "$second" "$app"
    contents "$app" >"$work/after-$app"
    diff "$work/before-$app" "$work/after-$app" >"$evidence/difference-$app.txt" ||
        { cat "$evidence/difference-$app.txt" >&2; fail "$app does not have the rows it had before $second used it (table, rows, digest)"; }
    pass "$app: nothing names $second any more, and every table has exactly the rows it had before $second used it"
done
! has_files || [[ "$(objects_of household)" -ge 1 ]] || fail "household's content is gone"
# The controller drops a database only when no organization uses it, and looks about once a minute.
database_state() { registry_sql "SELECT state FROM registry_provisioned_database WHERE plugin='org.fuzzypeanut.$1'"; }
sleep 130
for app in "${removed[@]}"; do
    [[ "$(database_state "$app")" == provisioned ]] || fail "the controller dropped the database of $app, which household uses"
done
records household verify
organization=household browser apps
bash "$suite" health
pass "household has its records in all seven applications after the removal of $second from: ${removed[*]}"

# Then the last organization leaves. No application runs any more, and the controller deletes the databases.
[[ ${#removed[@]} == 7 ]] || { echo 'The last organization leaves only when all seven applications are removed.'; exit 0; }
for app in "${removed[@]}"; do remove_data household "$app"; done
for app in "${removed[@]}"; do
    for _ in $(seq 1 60); do
        [[ "$(database_state "$app")" != dropped ]] || break
        sleep 3
    done
    [[ "$(database_state "$app")" == dropped &&
        "$(postgres_sql postgres "SELECT count(*) FROM pg_database WHERE datname='$(database_of "$app")'")" == 0 ]] || fail "the database of $app is still there"
done
pass 'the last organization was removed from all seven applications, without a running Files, and their databases are gone'
