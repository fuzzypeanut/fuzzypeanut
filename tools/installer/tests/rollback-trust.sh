#!/usr/bin/env bash
# A rollback restores the Registry's database from before the update, and with it the publisher trust of that time
# (PRD 0095 R-19, A-14). The installer's own rollback, restore and queries run here against a real PostgreSQL with the
# Registry's two tables they read; the backup, the platform and `registry trust` are stand-ins.
# The earlier release is signed with key A, the later one with B.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
python_image=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
postgres_image=$(sed -n 's/^postgres_image=//p' tools/installer/suite.sh)
work=$(mktemp -d)
database=fp-rollback-trust-$$
trap 'docker rm -f "$database" >/dev/null 2>&1 || true
    docker run --rm --network none -v "$work:/work" "$python_image" rm -rf /work/owner; rm -rf -- "$work"' EXIT
pass() { printf 'PASS %s\n' "$*"; }
mkdir "$work/admin"
echo fixture >"$work/admin/admin-password"
chmod -R a+rX "$work/admin"
docker run -d --name "$database" --network none -e POSTGRES_PASSWORD=fixture -v "$work/admin:/run/fp:ro" "$postgres_image" >/dev/null
sql() { docker exec -i "$database" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d "${2:-fp_registry}" -Atc "$1"; }
for _ in $(seq 1 60); do
    # The image starts a first server for its set-up, which listens on the socket only.
    if docker exec "$database" pg_isready -q -h 127.0.0.1 -U postgres; then break; fi
    sleep 1
done
sql 'CREATE DATABASE fp_registry' postgres
sql "CREATE TABLE registry_authority (singleton boolean, generation bigint, trust jsonb);
    CREATE TABLE registry_journal (id bigserial, operator text, action text, subject text);
    INSERT INTO registry_authority VALUES (true, 1, '{}')"

extract() { sed -n "/^$2() {\$/,/^}\$/p" "$1"; }
# shellcheck disable=SC1090
source <(for name in query_registry revoked_publishers carry_revocations rollback_update restore; do
    extract tools/installer/suite.sh "$name"
done)
for name in query_registry revoked_publishers carry_revocations rollback_update restore; do
    declare -F "$name" >/dev/null || { echo "FAIL $name was not found in the installer" >&2; exit 1; }
done

# shellcheck disable=SC2034
fp_source=release FP_TARGET=compose installer=tools/installer official=tools/installer/official-release.json
checkout=$work/checkout home=$work/home state=$work/home/state settings=$work/home/settings FP_SECRETS_DIR=$work/owner
mkdir -p "$FP_SECRETS_DIR/operator" "$checkout"
say() { :; }
fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }
dc() { shift 3; docker exec -i "$database" "$@"; }  # exec -T postgres COMMAND...
for name in check_backup record_cluster teardown reset_data import_images restore_objects restore_cluster secure_packages \
    secure_sources reconcile_applications require_images release_previous; do eval "$name() { :; }"; done
database_up() { [[ -z "$unreadable" ]]; }
eval "real_$(declare -f query_registry)"
query_registry() { [[ -z "$unreadable" ]] && real_query_registry "$@"; }
trust() { sql "SELECT string_agg(key||':'||(value->>'status'), ',' ORDER BY key) FROM registry_authority, jsonb_each(trust)"; }
start_platform() { echo "started with $(trust)" >>"$work/log"; }
load_database() { cat >/dev/null; sql "UPDATE registry_authority SET generation=7, trust='$backup_trust'; DELETE FROM registry_journal"; }
registry() {
    [[ "$1 $3" == 'trust /bootstrap/publisher-trust.json' && "$2" == "$(sql 'SELECT generation FROM registry_authority')" ]] || return 1
    sql "UPDATE registry_authority SET generation=generation+1, trust='$(cat "$FP_SECRETS_DIR/operator/publisher-trust.json")'"
}
installer_revision() { cat "$work/revision"; }
# Extracting the installation from the backup brings back the earlier tag.
docker() {
    if [[ "$*" == *installation.tar.gz* ]]; then echo 1.0.0 >"$home/tag"; else command docker "$@"; fi
}

entry() { printf '"%s": {"publisher": "%s", "namespace": "%s", "status": "%s", "public_key": "key-%s"}' "$1" "${3:-org.fuzzypeanut}" "${3:-org.fuzzypeanut}" "$2" "$1"; }
backup_trust="{$(entry A active), $(entry B active), $(entry T active org.example)}"
bundle() { # VERSION SIGNER REVOKED
    mkdir -p "$home/installers/$1" "$work/bundle/tools/installer"
    jq -n --arg key "$2" --argjson revoked "$3" '{publisher: {keyId: $key}, revokedPublishers: $revoked}' >"$work/bundle/$official"
    tar -czf "$home/installers/$1/fuzzypeanut-installer.tar.gz" -C "$work/bundle" tools
}
# An installation updated from 1.0.0 to 1.0.1, whose Registry then holds TRUST and the Shell revocations of SHELL_KEYS.
# 1.0.1 names REVOKED as compromised.
updated() {
    local key
    rm -rf "$home"
    mkdir -p "$state" "$home/backup"
    : >"$settings"
    printf x | gzip >"$home/backup/postgres.sql.gz"
    : >"$home/backup/storage.tar.gz"
    echo 1.0.1 >"$home/tag"
    echo 1.0.0 >"$work/revision"
    echo "1.0.0 1.0.1 $home/backup" >"$home/last-update"
    bundle 1.0.0 A '[]'
    bundle 1.0.1 B "$3"
    sql "UPDATE registry_authority SET generation=3, trust='$1'; DELETE FROM registry_journal"
    for key in $2; do sql "INSERT INTO registry_journal (operator,action,subject) VALUES ('administrator','publisher-revoke','3 $key org.fuzzypeanut org.fuzzypeanut 00')"; done
    echo '{}' >"$FP_SECRETS_DIR/operator/publisher-trust.json"
    : >"$work/log"
    unreadable=''
}
run() { set +e; (set -e; rollback_update "$@") >"$work/out" 2>&1; status=$?; set -e; }
expect() { # DESCRIPTION STATUS LOG TRUST
    [[ $status == "$2" && "$(paste -sd';' "$work/log")" == "$3" && "$(trust)" == "$4" ]] ||
        { printf 'FAIL %s\nstatus %s, log %s, trust %s\nexpected %s, %s, %s\n' "$1" "$status" "$(paste -sd';' "$work/log")" "$(trust)" "$2" "$3" "$4" >&2
          cat "$work/out" >&2; exit 1; }
    pass "$1"
}
dropped="{$(entry A revoked), $(entry B active), $(entry T active org.example)}"

updated "$dropped" '' '[]'
run
expect 'a rollback trusts a key again that the update only dropped, because it signed the earlier release' \
    0 'started with A:active,B:active,T:active' 'A:active,B:active,T:active'
[[ ! -e "$home/last-update" && ! -e "$home/revoked-publishers.json" ]]

updated "{$(entry A revoked), $(entry B active), $(entry T revoked org.example), $(entry N revoked org.new)}" 'T N' '[]'
run
expect 'keys revoked in the Shell after the update stay revoked, also one the backup never held, before the platform starts' \
    0 'started with A:active,B:active,N:revoked,T:revoked' 'A:active,B:active,N:revoked,T:revoked'

for case in 'A []' '- ["A"]'; do
    read -r shell named <<<"$case"
    updated "$dropped" "${shell#-}" "$named"
    run
    expect "a rollback on request to a release signed with a revoked key is refused ($case)" 1 '' 'A:revoked,B:active,T:active'
    grep -q 'Refused: the publisher key A, which signed 1.0.0, was revoked.*Nothing was changed' "$work/out"
    [[ -f "$home/last-update" && ! -e "$home/revoked-publishers.json" ]]
    # A failed or interrupted update must still end somewhere: its rollback goes on, and the key stays revoked.
    mv "$home/last-update" "$home/update-in-progress"
    run
    expect "the rollback of a failed update keeps that key revoked ($case)" 0 'started with A:revoked,B:active,T:active' 'A:revoked,B:active,T:active'
    grep -q 'stay withdrawn until an update succeeds' "$work/out"
done

# Interrupted after the backup's files are back but before the database is: the tag no longer tells, the record does.
updated "$dropped" A '[]'
mv "$home/last-update" "$home/update-in-progress"
eval "real_$(declare -f restore_objects)"
restore_objects() { return 1; }
run
[[ $status != 0 && -f "$home/revoked-publishers.json" && "$(cat "$home/tag")" == 1.0.0 ]]
eval "$(declare -f real_restore_objects | sed '1s/real_//')"
run
expect 'an interrupted rollback, run again, still keeps the key revoked' 0 'started with A:revoked,B:active,T:active' 'A:revoked,B:active,T:active'

updated "$dropped" A '[]'
unreadable=1
run
unreadable=''
expect 'a rollback that cannot read the revocations is refused' 1 '' 'A:revoked,B:active,T:active'
grep -q 'rollback --ignore-revocations' "$work/out"
run --ignore-revocations
expect 'the operator can go back without them explicitly' 0 'started with A:active,B:active,T:active' 'A:active,B:active,T:active'
grep -q 'Warning: publisher keys revoked since the update started are trusted again' "$work/out"
