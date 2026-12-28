# shellcheck shell=bash
# PRD 0055 on a real installation, sourced by upgrade.sh (Compose) and helm.sh (Helm) once rollback returned the
# installation to an earlier revision whose Contacts declares no import inputs:
#   1. an update to a Contacts release that declares them stops, rolls back and prints the command that approves them;
#   2. that command updates, keeps the data and leaves imports closed;
#   3. approved sources stay out of reach until contacts-migration-access on, which survives stop and start, an
#      interruption, a conflicting environment and a backup, and ends with off;
#   4. rollback returns to the earlier release and approval.
#
# The release under test is a fixture: this checkout with the pinned Contacts, whose packager declares the two inputs.
# Its service does not read them, so reachability is measured from the running workload's own network namespace. Set
# FP_TEST_CONTACTS_SOURCE to a Contacts checkout that has direct imports to run its real service instead.
#
# The caller defines pass and data_intact SUITE LABEL (the account and data are still there), and sets work.

migration_target=${FP_TARGET:-compose}
migration_cleanup() {
    docker rm -f fp-ci-import-source >/dev/null 2>&1 || true
    [[ ! -d "$work/migration" ]] || git worktree remove --force "$work/migration" >/dev/null 2>&1 || true
}
migration_fixture() {
    local source python
    python=$(sed -n "s/^python_image=//p" tools/installer/suite.sh)
    git worktree add -q --detach "$work/migration" HEAD
    jq '(.components[] | select(.id == "org.fuzzypeanut.contacts") | .version) |=
        (split(".") | .[-1] |= (tonumber + 9 | tostring) | join("."))' compat/suite.json >"$work/migration-suite.json"
    cp "$work/migration-suite.json" "$work/migration/compat/suite.json"
    git -C "$work/migration" -c user.name=qualification -c user.email=qualification@invalid \
        commit -q -am 'Qualification of a Contacts release that declares import inputs'
    source=${FP_TEST_CONTACTS_SOURCE:-$(source tools/installer/components.sh; component_source contacts)}
    mkdir "$work/contacts-source"
    tar --exclude=./.git --exclude=./node_modules --exclude=./target -C "$source" -cf - . | tar -x -C "$work/contacts-source"
    grep -q '"contacts-migration-oauth"' "$work/contacts-source/package.py" ||
        sed -i 's/^\( *\)"storage": {"database": True}, /\1"egressProfiles": ["contacts-migration"], "secretRefs": ["contacts-migration-oauth"],\n&/' \
        "$work/contacts-source/package.py"
    [[ $(grep -c '"contacts-migration-oauth"' "$work/contacts-source/package.py") == 1 ]]
    export FP_COMPONENT_DIR_CONTACTS=$work/contacts-source
    # A source outside the installation, pinned by address: a listener on Docker's default bridge.
    migration_address=$(docker network inspect bridge --format '{{range .IPAM.Config}}{{.Gateway}}{{end}}')
    docker run -d --name fp-ci-import-source -p "$migration_address:9455:9455" --entrypoint python "$python" -B -c '
from http.server import BaseHTTPRequestHandler, HTTPServer
class Source(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.end_headers(); self.wfile.write(b"import source")
    def log_message(self, *args): pass
HTTPServer(("0.0.0.0", 9455), Source).serve_forever()' >/dev/null
    jq -n --arg address "$migration_address" --arg redirect \
        "https://fp-app.localhost:8443/apps/household/org.fuzzypeanut.contacts" '{destinations: [
            {origin: "https://dav.example.test:9455", carddav: true, address: $address},
            {origin: "https://oauth2.googleapis.com"}, {origin: "https://people.googleapis.com"}],
        redirectUri: $redirect, google: {clientId: "fixture", clientSecret: "fixture-client-secret"}}' >"$work/sources.json"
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
# Whether the running Contacts workload can open the source, from its own network namespace.
migration_reaches() {
    local pod pid
    if [[ "$migration_target" == helm ]]; then
        pod=$(docker exec "$node" crictl pods -q --state ready --label "fuzzypeanut.io/workload=$(migration_host)" | head -1)
        pid=$(docker exec "$node" crictl inspectp "$pod" | jq -er .info.pid)
        docker exec "$node" nsenter -t "$pid" -n wget -q -T 4 -O - "http://$migration_address:9455/" 2>/dev/null | grep -q 'import source'
    else
        docker run --rm --network "container:$(migration_host)" --entrypoint python \
            "$(sed -n "s/^python_image=//p" tools/installer/suite.sh)" -c \
            'import sys, urllib.request; print(urllib.request.urlopen(sys.argv[1], timeout=4).read().decode())' \
            "http://$migration_address:9455/" 2>/dev/null | grep -q 'import source'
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

# contacts_migration_update EARLIER_SUITE: EARLIER_SUITE is the installed revision's own suite.sh.
contacts_migration_update() {
    local earlier=$1 old command approvals before backup
    old=$(cat "$FP_HOME/tag")
    migration_fixture
    if migration_suite update >"$work/unapproved.out" 2>&1; then
        cat "$work/unapproved.out" >&2; echo 'an update approved new inputs by itself' >&2; exit 1
    fi
    cat "$work/unapproved.out"
    if grep -q 'Retired the affected applications' "$work/unapproved.out"; then exit 1; fi
    approvals='--approve-input org.fuzzypeanut.contacts:egress:contacts-migration --approve-input org.fuzzypeanut.contacts:secret:contacts-migration-oauth'
    command="bash $work/migration/tools/installer/suite.sh update $approvals"
    [[ "$(tail -1 "$work/unapproved.out")" == "  $command" ]]
    [[ "$(cat "$FP_HOME/tag")" == "$old" && ! -e "$FP_HOME/update-in-progress" ]]
    data_intact "$earlier" 'the refused update'
    pass 'PRD 0055: an update to a Contacts release that declares new inputs retired nothing, rolled back and named both inputs and the command that approves them'

    $command | tee "$work/approved.out"
    grep -q '^    contacts -> ' "$work/approved.out"
    data_intact "$work/migration/tools/installer/suite.sh" 'the approved update'
    migration_expect closed 'after the approved update'
    migration_suite contacts-migration "$work/sources.json" | tee "$work/sources.out"
    grep -q 'contacts-migration-access on' "$work/sources.out"
    migration_expect closed 'with approved sources and no access'
    pass 'PRD 0055: the printed command updated Contacts with its data, and approved import sources alone gave no network access'

    migration_suite contacts-migration-access on
    migration_expect open 'after contacts-migration-access on'
    if [[ "$migration_target" == compose ]]; then
        before=$(migration_workload)
        migration_suite contacts-migration-access on
        [[ "$(migration_workload)" == "$before" ]] || { echo 'a repeated on replaced Contacts or its network' >&2; exit 1; }
    fi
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
    pass 'PRD 0055: contacts-migration-access on opened exactly the approved path, survived a restart, an interruption, a conflicting environment and a restore, and off closed it'

    unset FP_COMPONENT_DIR_CONTACTS
    migration_suite rollback
    [[ "$(cat "$FP_HOME/tag")" == "$old" ]]
    data_intact "$earlier" 'rollback'
    pass 'PRD 0055: rollback returned Contacts to the earlier release and approval with its data'
    migration_cleanup
}
