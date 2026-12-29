# shellcheck shell=bash
# PRD 0055 on a real installation, sourced by upgrade.sh (Compose) and helm.sh (Helm) once rollback returned the
# installation to an earlier revision:
#   1. an update to a Contacts release that newly declares the import inputs stops, rolls back and prints the command
#      that approves them;
#   2. that command updates, keeps the data and leaves imports closed;
#   3. approved sources stay out of reach until contacts-migration-access on. Then a member imports an address book
#      from a synthetic CardDAV server in the Shell (contacts-import.mjs, contacts-import-source.py). Addresses that are
#      not approved, a second member, a source that misbehaves and a restart of Contacts are refused or survived. The
#      password is in neither Contacts' log nor its database, and its journal names who read which source;
#   4. the access survives stop and start, an interruption, a conflicting environment and a backup, and ends with off;
#   5. rollback returns to the earlier release and approval, without direct imports.
#
# The release under test is this checkout with a real Contacts that has direct imports: the pinned one if it declares the
# inputs, otherwise migration_contacts, a commit of the Contacts repository. FP_TEST_CONTACTS_SOURCE names a Contacts
# checkout to use instead. If the installed Contacts already has the inputs approved, step 1 runs with one more input, a
# secret that the platform generates and Contacts never reads. A release that no longer declares the approved inputs is
# then refused as well: the Registry approves no such change without an administrator.
#
# The caller defines pass and data_intact SUITE LABEL (the account and data are still there; it signs the browser in),
# sources browser.sh, and sets work, results and evidence.

migration_contacts=466465883e95de7032812449f3f4ee2c1de22a02
migration_target=${FP_TARGET:-compose}
migration_source=${FP_TEST_IMPORT_SOURCE:-fp-ci-import-source}
migration_approved=
migration_python=$(sed -n "s/^python_image=//p" tools/installer/suite.sh)
migration_cleanup() {
    [[ -z "${restart:-}" ]] || kill "$restart" 2>/dev/null || true
    docker rm -f "$migration_source" >/dev/null 2>&1 || true
    local tree
    for tree in migration migration-without; do
        [[ ! -d "$work/$tree" ]] || git worktree remove --force "$work/$tree" >/dev/null 2>&1 || true
    done
}
# migration_release NAME STEP: a commit on top of this checkout, in $work/NAME, with Contacts' release raised by STEP.
migration_release() {
    git worktree add -q --detach "$work/$1" HEAD
    jq --argjson step "$2" '(.components[] | select(.id == "org.fuzzypeanut.contacts") | .version) |=
        (split(".") | .[-1] |= (tonumber + $step | tostring) | join("."))' compat/suite.json >"$work/$1.json"
    cp "$work/$1.json" "$work/$1/compat/suite.json"
    git -C "$work/$1" -c user.name=qualification -c user.email=qualification@invalid \
        commit -q -am "Qualification of Contacts' import inputs: $1"
}
# migration_changed NAME EXPRESSION: a copy of the Contacts under test in $work/NAME with its package.py changed by sed.
migration_changed() {
    mkdir "$work/$1"
    tar --exclude=./.git --exclude=./node_modules --exclude=./target -C "$migration_imports" -cf - . | tar -x -C "$work/$1"
    sed -i "$2" "$work/$1/package.py"
}
# One read-only query of the Registry's database.
migration_registry() {
    local run=(kubectl -n fuzzypeanut-system exec statefulset/postgres --)
    [[ "$migration_target" == helm ]] || run=(docker exec "$(docker ps -q \
        --filter "label=com.docker.compose.project=${FP_PROJECT:-fuzzypeanut}" --filter label=com.docker.compose.service=postgres)")
    "${run[@]}" sh -ec 'PGPASSWORD="$(cat /run/fp/admin-password)" exec psql -XAtU postgres -v ON_ERROR_STOP=1 -d fp_registry -c "$1"' \
        sh "$1" </dev/null
}
migration_declares() { grep -q '"contacts-migration-oauth"' "$1/package.py" && grep -q '"contacts-migration"\]' "$1/package.py"; }
migration_fixture() {
    local pinned source=${FP_TEST_CONTACTS_SOURCE:-}
    # shellcheck source=tools/installer/components.sh
    pinned=$(source tools/installer/components.sh; unset FP_COMPONENT_DIR_CONTACTS; component_source contacts)
    if [[ -z "$source" ]] && migration_declares "$pinned"; then source=$pinned; fi
    if [[ -z "$source" ]]; then
        source=$work/contacts-imports
        mkdir "$source"
        git init -q "$work/contacts-imports.git"
        # Git checks every object against its hash, so this is exactly that commit.
        (source tools/installer/components.sh
            fetch_component_commit "$work/contacts-imports.git" "$(component_pin contacts repository)" "$migration_contacts")
        git -C "$work/contacts-imports.git" archive "$migration_contacts" | tar -x -C "$source"
    fi
    migration_declares "$source" || { echo "The Contacts in $source declares no import inputs." >&2; exit 1; }
    migration_imports=$(cd "$source" && pwd -P)
    migration_release migration 9
    migration_approved=$(migration_registry "SELECT coalesce(inputs->'egress' ? 'contacts-migration', false) FROM registry_approval
        WHERE organization = 'household' AND plugin = 'org.fuzzypeanut.contacts'")
    [[ "$migration_approved" == [tf] ]] || { echo 'The approval of the installed Contacts could not be read.' >&2; exit 1; }
    if [[ "$migration_approved" == t ]]; then
        migration_changed contacts-without 's/"secretRefs": \["contacts-migration-oauth"\], "egressProfiles": \["contacts-migration"\],//'
        if grep -q 'contacts-migration' "$work/contacts-without/package.py"; then
            echo 'Contacts declares its import inputs in another form; adapt this fixture.' >&2; exit 1
        fi
        migration_release migration-without 8
        migration_changed contacts-more \
            's/"secretRefs": \["contacts-migration-oauth"\],/"secretRefs": ["contacts-migration-oauth", "qualification"], "generatedSecrets": ["qualification"],/'
        grep -q '"generatedSecrets": \["qualification"\]' "$work/contacts-more/package.py"
        migration_imports=$work/contacts-more
    fi
    # A source outside the installation, pinned by address: a server on Docker's default bridge.
    migration_address=$(docker network inspect bridge --format '{{range .IPAM.Config}}{{.Gateway}}{{end}}')
    mkdir -m 0755 "$work/import-source"
    docker run --rm --network none --user "$(id -u):$(id -g)" -v "$work/import-source:/out" -w /out "$migration_python" sh -ec '
        openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 2 -subj /CN=qualification-import-ca \
            -keyout ca.key -out ca.crt 2>/dev/null
        openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj /CN=dav.example.test -keyout tls.key -out tls.csr 2>/dev/null
        printf "subjectAltName=DNS:dav.example.test\nextendedKeyUsage=serverAuth\nbasicConstraints=critical,CA:FALSE\n" >tls.ext
        openssl x509 -req -in tls.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 2 -extfile tls.ext -out tls.crt 2>/dev/null
        : >requests'
    docker run -d --name "$migration_source" --user "$(id -u):$(id -g)" --read-only --cap-drop ALL \
        --security-opt no-new-privileges -p "$migration_address:9455-9457:9455-9457" -v "$work/import-source:/source" \
        -v "$PWD/tools/installer/tests/contacts-import-source.py:/source.py:ro" --entrypoint python "$migration_python" \
        -B /source.py >/dev/null
    # The port that is never approved answers, so that a later refusal of it means something.
    curl -fsS --retry 10 --retry-delay 1 --retry-all-errors --max-time 5 "http://$migration_address:9457/" | grep -q 'import source'
    grep -qx UNLISTED "$work/import-source/requests"
    : >"$work/import-source/requests"
    jq -n --rawfile ca "$work/import-source/ca.crt" --arg address "$migration_address" --arg redirect \
        "https://fp-app.localhost:${FP_APP_PORT:-8443}/apps/household/org.fuzzypeanut.contacts" '{destinations: [
            {origin: "https://dav.example.test:9456", carddav: true, address: $address, ca: $ca},
            {origin: "https://reachable.example.test:9455", address: $address},
            {origin: "https://oauth2.googleapis.com"}, {origin: "https://people.googleapis.com"}],
        redirectUri: $redirect, google: {clientId: "fixture", clientSecret: "fixture-client-secret"}}' >"$work/sources.json"
}
migration_browser() {
    if declare -F forward >/dev/null; then forward; fi
    browser_run -e "FP_APP_ORIGIN=https://fp-app.localhost:${FP_APP_PORT:-8443}" -e FP_ORGANIZATION=household \
        -e "FP_ADMIN_ORIGIN=https://fp-admin.localhost:${FP_ADMIN_PORT:-8444}" \
        -v "$work:/state" -v "$evidence:/evidence" \
        -v "$PWD/tools/installer/tests/contacts-import.mjs:/fixture-test/test.mjs:ro" -- /fixture-test/test.mjs "$1" | tee -a "$results"
}
# Runs SCRIPT as the PostgreSQL administrator for the one database that has Contacts' journal, named by $database.
migration_database() {
    local run=(kubectl -n fuzzypeanut-system exec statefulset/postgres --)
    [[ "$migration_target" == helm ]] || run=(docker exec "$(docker ps -q \
        --filter "label=com.docker.compose.project=${FP_PROJECT:-fuzzypeanut}" --filter label=com.docker.compose.service=postgres)")
    "${run[@]}" sh -ec 'export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)"
        for database in $(psql -XAtc "SELECT datname FROM pg_database WHERE datname ~ '"'^fp_a[0-9a-f]{16}\$'"'"); do
            [ "$(psql -XAtd "$database" -c "SELECT to_regclass('"'public.contact_source_access'"') IS NOT NULL")" = t ] || continue
            eval "$1"
        done' sh "$1"
}
# Contacts' own journal of source uses, one JSON object for each.
migration_journal() {
    # shellcheck disable=SC2016 # expanded in the database container
    migration_database 'psql -XAtd "$database" -v ON_ERROR_STOP=1 -c "SELECT to_jsonb(a) || jsonb_build_object('"'result'"', to_jsonb(o))
        FROM contact_source_access a LEFT JOIN contact_source_outcome o
        ON (o.organization, o.actor, o.access_id) = (a.organization, a.actor, a.id) ORDER BY a.occurred_at"'
}
migration_host() { sed -n 2p "$FP_HOME/state/workload-contacts"; }
# The Contacts workload as something that changes whenever it is replaced.
migration_workload() {
    if [[ "$migration_target" == helm ]]; then
        kubectl -n fp-workloads get pods -l "fuzzypeanut.io/workload=$(migration_host)" -o jsonpath='{.items[*].metadata.uid}'
    else
        docker inspect "$(migration_host)" --format '{{.Id}} {{json .NetworkSettings.Networks}}' | sed 's/"EndpointID[^}]*//g'
    fi
}
migration_log() {
    if [[ "$migration_target" == helm ]]; then
        kubectl -n fp-workloads logs -l "fuzzypeanut.io/workload=$(migration_host)" --tail=-1 >>"$work/contacts.log" 2>&1
    else
        docker logs "$(migration_host)" >>"$work/contacts.log" 2>&1
    fi
}
# Restarts Contacts once /state/restart-contacts of contacts-import.mjs failures appears, and removes that file.
migration_restart_on_request() {
    local attempt
    for attempt in $(seq 1200); do
        [[ ! -e "$work/restart-contacts" ]] || break
        sleep 0.5
    done
    [[ -e "$work/restart-contacts" ]] || return 1
    # A new Pod starts a new log.
    migration_log
    if [[ "$migration_target" == helm ]]; then
        kubectl -n fp-workloads delete pod -l "fuzzypeanut.io/workload=$(migration_host)" --grace-period=1 >/dev/null
        kubectl -n fp-workloads rollout status "deployment/$(migration_host)" --timeout=120s >/dev/null
    else
        docker restart -t 1 "$(migration_host)" >/dev/null
    fi
    rm "$work/restart-contacts"
}
# The forms of SECRET that migration_secrets looks for, one on each line: the text, hex, and Base64 at each of the three
# offsets it can have in a longer value such as a Basic header, without the characters that depend on its neighbours.
migration_forms() {
    local before encoded bits
    printf '%s\n' "$1"
    printf '%s' "$1" | od -An -v -tx1 | tr -d ' \n'
    echo
    for before in '' x xx; do
        encoded=$(printf '%s' "$before$1" | base64 -w0)
        bits=$(((${#before} + ${#1}) * 8 / 6))
        encoded=${encoded:0:bits}
        printf '%s\n' "${encoded:$((${#before} * 8 / 6 + (${#before} > 0)))}"
    done
}
# After the failures: neither Contacts' log nor a dump of its whole database holds the password of the source or the
# client secret as text, hex or Base64. The dump does hold what was imported, and not the photograph as the source sent
# it; contacts-import.mjs checks the photograph that Contacts would show.
migration_secrets() {
    local planted dump=$work/contacts.sql log=$work/contacts.log forms=$work/secret-forms
    migration_log
    # shellcheck disable=SC2016 # expanded in the database container
    migration_database 'pg_dump -d "$database"' >"$dump"
    grep -q 'one@import.invalid' "$dump" && grep -q 'dav.example.test:9456' "$dump" || { echo 'the dump is not that of Contacts' >&2; exit 1; }
    # Contacts writes a line only for a configuration it cannot use, so an empty log is what to expect.
    [[ -e "$log" ]] || { echo 'the log of Contacts was not read' >&2; exit 1; }
    { migration_forms fixture-secret-password; migration_forms fixture-client-secret; } >"$forms"
    # The search finds what it is meant to find: each value alone at the end of a copy of the dump.
    for planted in fixture-secret-password "$(printf fixture-secret-password | base64)" "$(printf fixture-client-secret | base64)" \
        "$(printf source-user:fixture-secret-password | base64 | tr -d =)" "$(printf 'u:fixture-secret-password' | base64)" \
        "$(printf 'me:fixture-secret-password;' | base64)" "$(printf fixture-secret-password | od -An -v -tx1 | tr -d ' \n' | tr a-f A-F)"; do
        { cat "$dump"; printf '%s\n' "$planted"; } >"$dump.planted"
        grep -qiF -f "$forms" "$dump.planted" || { echo "the search misses ${planted:0:12}..." >&2; exit 1; }
    done
    if grep -qiF -f "$forms" "$dump" "$log"; then echo "Contacts' log or database holds a credential of the source." >&2; exit 1; fi
    if grep -qF 'iVBORw0KGgoAAAANSUhEUg' "$dump"; then echo 'a direct import stored a photograph as the source sent it' >&2; exit 1; fi
    pass "PRD 0055: Contacts' log ($(wc -c <"$log") bytes) and database hold neither the password of the source nor the client secret as text, hex or Base64"
    rm "$dump" "$dump.planted" "$forms"
}
# Whether the running Contacts workload can open the source, or PORT at its address, from its own network namespace.
migration_reaches() {
    local pod pid port=${1:-9455}
    if [[ "$migration_target" == helm ]]; then
        pod=$(docker exec "$node" crictl pods -q --state ready --label "fuzzypeanut.io/workload=$(migration_host)" | head -1)
        pid=$(docker exec "$node" crictl inspectp "$pod" | jq -er .info.pid)
        docker exec "$node" nsenter -t "$pid" -n wget -q -T 4 -O - "http://$migration_address:$port/" 2>/dev/null | grep -q 'import source'
    else
        docker run --rm --network "container:$(migration_host)" --entrypoint python \
            "$migration_python" -c \
            'import sys, urllib.request; print(urllib.request.urlopen(sys.argv[1], timeout=4).read().decode())' \
            "http://$migration_address:$port/" 2>/dev/null | grep -q 'import source'
    fi
}
migration_expect() { # open|closed LABEL. A policy can take a moment to apply to a new Pod.
    local seen=closed attempt
    for attempt in 1 2 3 4 5; do
        seen=closed
        if migration_reaches; then seen=open; fi
        [[ "$seen" != "$1" ]] || break
        sleep 2
    done
    [[ "$seen" == "$1" ]] || { echo "$2: the import source is $seen, expected $1" >&2; exit 1; }
}
migration_suite() { bash "$work/migration/tools/installer/suite.sh" "$@"; }
# Every use of a source is in Contacts' journal with its member and outcome, and without credentials or contacts. Only
# the read that a restart interrupted has no outcome.
migration_recorded() {
    migration_journal >"$evidence/contacts-import-journal.jsonl"
    jq -se --arg actor "$(cat "$work/actor")" '
        all(.[]; .organization == "household" and .actor == $actor and .provider == "carddav" and
            (.destination == "https://dav.example.test:9456" or .result.outcome == "denied")) and
        ([.[] | select(.result.outcome == null) | .operation] == ["read"]) and
        (map([.operation, .result.outcome, .result.contacts]) as $uses |
            all((["connect", "denied", 0], ["connect", "failed", 0], ["connect", "refused", 0], ["connect", "success", 0],
                ["read", "success", 2], ["read", "failed", 0], ["read", "refused", 0]); . as $use | $uses | index([$use]) != null))' \
        "$evidence/contacts-import-journal.jsonl" >/dev/null ||
        { cat "$evidence/contacts-import-journal.jsonl" >&2; echo "Contacts' journal does not show the imports." >&2; exit 1; }
    if grep -qiE 'fixture-secret|source-user|import (one|two)|import\.invalid|family' "$evidence/contacts-import-journal.jsonl"; then
        echo "Contacts' journal holds a credential or a contact." >&2; exit 1
    fi
    pass "PRD 0055: Contacts' journal names the member, the source and the outcome of every use, refused and failed ones too, and holds no credential or contact"
}

# contacts_migration_update EARLIER_SUITE: EARLIER_SUITE is the installed revision's own suite.sh.
contacts_migration_update() {
    local earlier=$1 old command approvals before backup restart unavailable=absent
    local named='org.fuzzypeanut.contacts:egress:contacts-migration org.fuzzypeanut.contacts:secret:contacts-migration-oauth'
    migration_fixture
    old=$(cat "$FP_HOME/tag")
    if [[ "$migration_approved" == t ]]; then
        # The inputs are approved, and no source is: Contacts offers no import then either.
        unavailable=refused named=org.fuzzypeanut.contacts:secret:qualification
        if FP_COMPONENT_DIR_CONTACTS=$work/contacts-without bash "$work/migration-without/tools/installer/suite.sh" update \
            >"$work/without.out" 2>&1; then
            cat "$work/without.out" >&2; echo 'an update dropped approved inputs by itself' >&2; exit 1
        fi
        cat "$work/without.out"
        grep -q '^Error: contacts .* cannot be installed with the existing approval\. No applications have been retired\.$' "$work/without.out"
        if grep -q 'Retired the affected applications' "$work/without.out"; then exit 1; fi
        [[ "$(cat "$FP_HOME/tag")" == "$old" && ! -e "$FP_HOME/update-in-progress" ]]
        data_intact "$earlier" 'the refused update without the inputs'
        pass 'PRD 0055: an update to a Contacts release without the approved import inputs retired nothing and rolled back'
    fi
    export FP_COMPONENT_DIR_CONTACTS=$migration_imports
    if migration_suite update >"$work/unapproved.out" 2>&1; then
        cat "$work/unapproved.out" >&2; echo 'an update approved new inputs by itself' >&2; exit 1
    fi
    cat "$work/unapproved.out"
    if grep -q 'Retired the affected applications' "$work/unapproved.out"; then exit 1; fi
    approvals="--approve-input ${named// / --approve-input }"
    command="bash $work/migration/tools/installer/suite.sh update $approvals"
    [[ "$(tail -1 "$work/unapproved.out")" == "  $command" ]]
    [[ "$(cat "$FP_HOME/tag")" == "$old" && ! -e "$FP_HOME/update-in-progress" ]]
    data_intact "$earlier" 'the refused update'
    migration_browser "$unavailable"
    pass 'PRD 0055: an update to a Contacts release that declares new inputs retired nothing, rolled back and named them and the command that approves them'

    $command | tee "$work/approved.out"
    grep -q '^    contacts -> ' "$work/approved.out"
    data_intact "$work/migration/tools/installer/suite.sh" 'the approved update'
    migration_expect closed 'after the approved update'
    migration_browser refused
    migration_suite contacts-migration "$work/sources.json" | tee "$work/sources.out"
    grep -q 'contacts-migration-access on' "$work/sources.out"
    migration_expect closed 'with approved sources and no access'
    migration_browser closed
    pass 'PRD 0055: the printed command updated Contacts with its data, and approved import sources alone gave no network access'

    migration_suite contacts-migration-access on
    migration_expect open 'after contacts-migration-access on'
    if [[ "$migration_target" == compose ]]; then
        before=$(migration_workload)
        migration_suite contacts-migration-access on
        [[ "$(migration_workload)" == "$before" ]] || { echo 'a repeated on replaced Contacts or its network' >&2; exit 1; }
    fi
    migration_browser import
    if [[ "$migration_target" == helm ]]; then
        # The chart opens only the approved ports of a pinned address. On Compose the network has no such rule.
        if migration_reaches 9457; then echo 'Contacts reached a port that is not approved' >&2; exit 1; fi
        ! grep -q UNLISTED "$work/import-source/requests" || { echo 'a port that is not approved received a connection' >&2; exit 1; }
        migration_expect open 'while another port of the same address is closed'
        pass 'PRD 0055: the network policy kept a port of the same address closed that is not approved'
    fi
    migration_restart_on_request &
    restart=$!
    migration_browser failures
    wait "$restart"
    restart=
    migration_expect open 'after a restart of Contacts during a read'
    migration_secrets
    migration_suite stop
    migration_suite start
    migration_expect open 'after stop and start'
    if FP_CONTACTS_MIGRATION=0 migration_suite status >"$work/conflict.out" 2>&1; then exit 1; fi
    grep -q 'contacts-migration-access on|off' "$work/conflict.out"
    if [[ "$migration_target" == compose ]]; then
        # Interrupted after the network was removed: start completes it.
        docker rm -f "$(migration_host)" >/dev/null
        docker network rm "${FP_PROJECT:-fuzzypeanut}_contacts-migration" >/dev/null
        migration_suite start
        migration_expect open 'after start completed an interrupted change'
    fi
    data_intact "$work/migration/tools/installer/suite.sh" 'the access changes'
    backup=$work/migration-backup
    migration_suite backup "$backup" >/dev/null
    migration_suite contacts-migration-access off
    migration_expect closed 'after contacts-migration-access off'
    migration_suite restore "$backup" --replace-data
    migration_expect open 'after restoring a backup made with access on'
    migration_suite contacts-migration-access off
    migration_expect closed 'after the final off'
    data_intact "$work/migration/tools/installer/suite.sh" 'restore and off'
    migration_browser closed
    migration_recorded
    pass 'PRD 0055: contacts-migration-access on opened the path to the approved source, survived a restart, an interruption, a conflicting environment and a restore, and off closed it'

    unset FP_COMPONENT_DIR_CONTACTS
    migration_suite rollback
    [[ "$(cat "$FP_HOME/tag")" == "$old" ]]
    data_intact "$earlier" 'rollback'
    migration_expect closed 'after rollback'
    migration_browser "$unavailable"
    pass 'PRD 0055: rollback returned Contacts to the earlier release and approval with its data, and closed the path'
    migration_cleanup
}
