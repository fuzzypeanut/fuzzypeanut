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

extract() { sed -n "/^$2() {/,/^}\$/p" "$1" | sed "/^$2() {.*}\$/q"; }
functions='query_registry revoked_publishers named_publishers carry_revocations refuse_unfinished_restore check_restored_trust record_revocations rollback_update restore data_mark new_data_mark keep_data_mark finish sort_missing start_dump finish_dump'
# shellcheck disable=SC1090
source <(for name in $functions; do
    extract tools/installer/suite.sh "$name"
done
sed -n '/^dump_kept=/,/^dump_database() /p' tools/installer/suite.sh)
for name in $functions dump_database; do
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
    secure_sources reconcile_applications require_images release_previous renew_due_certificates renewable_backup; do eval "$name() { :; }"; done
database_up() { [[ -z "$unreadable" ]]; }
# The state of PostgreSQL: data is empty without a volume, database_running fails while stopped is set.
data=1 stopped=''
database_exists() { [[ -n "$data" ]]; }
database_running() { [[ -z "$stopped" ]]; }
database_stop() { echo 'PostgreSQL stopped' >>"$work/log"; }
platform_stop() { echo 'platform stopped' >>"$work/log"; }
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

entry() { printf '"%s": {"publisher": "%s", "namespace": "%s", "status": "%s", "public_key": "%s"}' "$1" "${3:-org.fuzzypeanut}" "${3:-org.fuzzypeanut}" "$2" "$(printf "$1%.0s" {1..42})A"; }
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
missing_applications() { cat "$work/missing" 2>/dev/null || true; }
run() { set +e; (set -e; rollback_update "$@"; exit "$unstarted") >"$work/out" 2>&1; status=$?; set -e; }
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
grep -qx 'Changes made after that update are lost: this is the data from before it.' "$work/out"
grep -qx 'Rolled back to 1.0.0.' "$work/out"

# PRD 0103: applications learn that older data was put back, also if the restore stopped just before it did.
updated "$dropped" '' '[]'
new_data_mark
before=$(data_mark)
run
rolled=$(data_mark)
eval "real_$(declare -f reset_data)"
reset_data() { return 1; }
(set -e; restore "$home/backup" --replace-data --ignore-revocations) >"$work/out" 2>&1 || true
eval "$(declare -f real_reset_data | sed '1s/real_//')"
[[ $status == 0 && "$before$rolled$(data_mark)" =~ ^[0-9a-f]{192}$ && "$before" != "$rolled" && "$rolled" != "$(data_mark)" ]] ||
    { echo 'FAIL a rollback and an interrupted restore did not each make a new mark' >&2; cat "$work/out" >&2; exit 1; }
pass 'a rollback and an interrupted restore each make a new mark before the old data is back'
for script in suite.sh kubernetes.sh; do
    # The start itself, up to its first step after the mark.
    begin() (
        renew_due_certificates() { exit 7; }
        eval "$(extract "tools/installer/$script" start_platform)"
        start_platform
    )
    rm "$home/data-mark"
    status=0; begin || status=$?
    first=$(data_mark)
    begin || true
    [[ $status == 7 && "$first" =~ ^[0-9a-f]{64}$ && "$(data_mark)" == "$first" ]] ||
        { echo "FAIL the start in $script makes a missing mark once" >&2; exit 1; }
    pass "the start in $script makes a missing mark and keeps an existing one"
done

# The rollback is done, so it is not repeated, but its end must not read as if everything ran.
updated "$dropped" '' '[]'
echo 'r f org.fuzzypeanut.mail' >"$work/missing"
run
expect 'a rollback after which an application did not start names it and does not succeed' \
    75 'started with A:active,B:active,T:active' 'A:active,B:active,T:active'
grep -qx 'Error: Rolled back to 1.0.0, but these applications are not running: mail. To start them: bash tools/installer/suite.sh start' "$work/out"
[[ ! -e "$home/last-update" ]] && ! grep -q 'Rolled back to 1.0.0\.$\|Restore complete' "$work/out"
rm "$work/missing"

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
    # A failed update had no use, so nothing is lost.
    ! grep -q 'Changes made after' "$work/out" || { echo 'FAIL the rollback of a failed update speaks of lost changes' >&2; exit 1; }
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

# The newer release names A, nobody revoked it here, and the update failed before it revoked A itself.
updated "$backup_trust" '' '["A"]'
mv "$home/last-update" "$home/update-in-progress"
run
expect 'the rollback of a failed update to a release that names a trusted key as compromised says so' \
    0 'started with A:active,B:active,T:active' 'A:active,B:active,T:active'
grep -q 'Warning: release 1.0.1 names this publisher key as compromised, but this installation still trusts it: A\. Revoke it in the Administrative Shell' "$work/out"

# A power cut after the database is deleted and before the backup's files are back.
updated "$dropped" '' '[]'
eval "real_$(declare -f reset_data)"
reset_data() { return 1; }
run
[[ $status != 0 && "$(cat "$home/tag")" == 1.0.1 && "$(cat "$home/revoked-publishers.json")" == '{}' ]]
eval "$(declare -f real_reset_data | sed '1s/real_//')"
# No data is left; it becomes readable when the backup is loaded.
data=''
eval "real_$(declare -f load_database)"
load_database() { unreadable=''; real_load_database; }
real_database_up=$(declare -f database_up)
database_up() { :; }
unreadable=1
restored_trust=$(declare -f carry_revocations)
eval "inner_$restored_trust"
carry_revocations() { unreadable=''; inner_carry_revocations; }
run
expect 'an interrupted rollback without revocations, run again without a database, needs no option' \
    0 'started with A:active,B:active,T:active' 'A:active,B:active,T:active'
eval "$restored_trust"; eval "$real_database_up"
data=1
eval "$(declare -f real_load_database | sed '1s/real_//')"
unreadable=''

# The rollback of a failed update keeps A revoked; after the next update A still counts as revoked for good.
updated "$dropped" A '[]'
mv "$home/last-update" "$home/update-in-progress"
run
[[ $status == 0 && "$(sql "SELECT operator||' '||subject FROM registry_journal WHERE action='publisher-revoke'")" == \
    "suite.sh rollback 8 A org.fuzzypeanut org.fuzzypeanut $(jq -rn '"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="' | base64 -d | sha256sum | cut -d' ' -f1)" ]] ||
    { cat "$work/out" >&2; sql 'TABLE registry_journal' >&2; exit 1; }
echo 1.0.1 >"$home/tag"
echo "1.0.0 1.0.1 $home/backup" >"$home/last-update"
: >"$work/log"
run
expect 'a key kept revoked by a rollback is still refused by a rollback after the next update' 1 '' 'A:revoked,B:active,T:active'
grep -q 'Refused: the publisher key A, which signed 1.0.0, was revoked' "$work/out"

# suite.sh restore of a backup that the operator names, with a real dump.
restoring() { set +e; (set -e; restore "$home/backup" --replace-data "$@") >"$work/out" 2>&1; status=$?; set -e; }
dump_to() { rm -f "$work/dump.sql"; start_dump "$work/dump.sql" 0; finish_dump; gzip -c "$work/dump.sql" >"$1"; }
dumped() { # TRUST_NOW SHELL_KEYS: a backup with backup_trust, then the present trust
    updated "$backup_trust" '' '[]'
    dump_to "$work/dump.gz"
    updated "$1" "$2" '[]'
    cp "$work/dump.gz" "$home/backup/postgres.sql.gz"
}
dumped "{$(entry A revoked), $(entry B active), $(entry T revoked org.example)}" 'A T'
restoring
expect 'restore of a backup that trusts keys revoked since is refused before anything stops' 1 '' 'A:revoked,B:active,T:revoked'
grep -q 'Refused: this backup trusts a publisher key that was revoked since: A, T\..*--ignore-revocations.*Nothing was changed' "$work/out"
restoring --ignore-revocations
expect 'restore goes back to those keys with the explicit option' 0 'started with A:active,B:active,T:active' 'A:active,B:active,T:active'
grep -q 'Warning: a publisher key that was revoked after this backup is trusted again' "$work/out"
dumped "$dropped" ''
restoring
expect 'restore trusts a key again that an update only dropped' 0 'started with A:active,B:active,T:active' 'A:active,B:active,T:active'
[[ ! -s "$work/out" ]]
dumped "$dropped" A
unreadable=1 data=''
load_database() { cat >/dev/null; unreadable=''; sql "UPDATE registry_authority SET generation=7, trust='$backup_trust'; DELETE FROM registry_journal"; }
eval "$(declare -f database_up | sed '1s/database_up/quiet_database_up/')"
calls=0
database_up() { calls=$((calls + 1)); [[ -z "$unreadable" || -e "$work/loading" ]]; }
reset_data() { touch "$work/loading"; }
restoring
rm -f "$work/loading"
unreadable='' data=1
expect 'without a current database, as on a new host, restore goes on and warns' 0 'started with A:active,B:active,T:active' 'A:active,B:active,T:active'
grep -q 'Warning: there is no current database to compare the backup with' "$work/out"

# The data exists, but PostgreSQL does not answer.
present="{$(entry A revoked), $(entry B active), $(entry T active org.example)}"
eval "$(declare -f quiet_database_up | sed '1s/quiet_database_up/database_up/')"
reset_data() { :; }
dumped "$present" A
unreadable=1
restoring
unreadable=''
expect 'restore is refused while the current data exists but PostgreSQL does not answer' 1 '' 'A:revoked,B:active,T:active'
grep -q 'The current database does not answer.*Nothing was changed.*--ignore-revocations' "$work/out"
unreadable=1 stopped=1
restoring
unreadable='' stopped=''
expect 'that refusal stops PostgreSQL if restore had started it, and nothing else' 1 'PostgreSQL stopped' 'A:revoked,B:active,T:active'

# The kept installer of the installed release is damaged: its list of compromised keys cannot be read.
dumped "$present" A
echo broken >"$home/installers/1.0.1/fuzzypeanut-installer.tar.gz"
restoring
expect 'a damaged installer bundle does not hide a revocation from restore' 1 '' 'A:revoked,B:active,T:active'
grep -q 'was revoked since: A\.' "$work/out"

# One failed query, as when docker exec fails once, on a platform that runs.
dumped "$present" A
touch "$work/once"
eval "steady_$(declare -f query_registry)"
query_registry() { if [[ -e "$work/once" ]]; then rm "$work/once"; return 1; fi; steady_query_registry "$@"; }
restoring
eval "$(declare -f steady_query_registry | sed '1s/steady_//')"
expect 'a refused restore after one failed query stops nothing' 1 '' 'A:revoked,B:active,T:active'
grep -q 'was revoked since: A\.' "$work/out"

# An earlier restore passed the comparison, deleted the data and failed while it loaded the backup.
dumped "$present" ''
# The list of errors is longer than a pipe holds.
load_database() { cat >/dev/null; for _ in {1..20000}; do echo 'ERROR: fixture'; done >&2; }
restoring
[[ $status != 0 && -f "$home/.restoring" ]] || { echo 'FAIL a restore with a long list of errors was reported as good' >&2; exit 1; }
grep -q 'The database restore reported errors' "$work/out"
pass 'a restore with a long list of PostgreSQL errors is refused'
load_database() { cat >/dev/null; unreadable=''; sql "UPDATE registry_authority SET generation=7, trust='$backup_trust'; DELETE FROM registry_journal"; }
eval "strict_$(declare -f database_up)"
reset_data() { database_up() { :; }; }
unreadable=1
restoring
expect 'restore can be run again after it failed to load the backup' 0 'started with A:active,B:active,T:active' 'A:active,B:active,T:active'
grep -q 'Warning: an earlier restore did not finish' "$work/out"
[[ ! -e "$home/.restoring" ]]
unreadable=''
eval "$(declare -f strict_database_up | sed '1s/strict_//')"
reset_data() { :; }

# An earlier restore loaded the publisher keys but not the journal, and PostgreSQL answers.
dumped "$present" ''
echo restore >"$home/.restoring"
restoring
expect 'restore after an unfinished one counts every revoked key, because the journal may be missing' 1 '' 'A:revoked,B:active,T:active'
grep -q 'Warning: an earlier restore did not finish' "$work/out"
grep -q 'was revoked since: A\..*Nothing was changed' "$work/out"
dumped "$backup_trust" ''
echo restore >"$home/.restoring"
restoring
expect 'restore after an unfinished one goes on if no revoked key returns' 0 'started with A:active,B:active,T:active' 'A:active,B:active,T:active'
grep -q 'Warning: an earlier restore did not finish' "$work/out"

# A rollback after a restore of another backup that did not finish. That backup already holds the revocation of A or T,
# the backup from before the update trusts both, and the restore stops with the keys loaded and the journal not.
good_load=$(declare -f load_database)
halfway() { # TRUST_LOADED TAG_LOADED [RECORD], RECORD being left over from an earlier rollback
    dumped "$1" 'A T'
    mkdir "$home/other"
    cp "$home/backup/storage.tar.gz" "$home/other"
    dump_to "$home/other/postgres.sql.gz"
    [[ -z "${3:-}" ]] || echo "$3" >"$home/revoked-publishers.json"
    halfway_trust=$1
    load_database() { cat >/dev/null; sql "UPDATE registry_authority SET trust='$halfway_trust'; DELETE FROM registry_journal"; echo 'ERROR: No space left on device' >&2; }
    status=0
    (set -e; restore "$home/other" --replace-data) >"$work/out" 2>&1 || status=$?
    [[ $status != 0 && -f "$home/.restoring" ]] || { echo 'FAIL the restore did not stop halfway' >&2; cat "$work/out" >&2; exit 1; }
    eval "$good_load"
    echo "$2" >"$home/tag"
    : >"$work/log"
}
refused() { # DESCRIPTION TRUST
    expect "$1" 1 '' "$2"
    grep -q 'An earlier restore did not finish.*Nothing was rolled back.*rollback --ignore-revocations' "$work/out"
}
for tag in 1.0.1 1.0.0; do
    halfway "$present" "$tag"
    run
    refused "a rollback is refused after a restore that loaded the keys and not the journal (tag $tag)" 'A:revoked,B:active,T:active'
    [[ ! -e "$home/revoked-publishers.json" ]]
done
run --ignore-revocations
expect 'the operator can go back after an unfinished restore' 0 'started with A:active,B:active,T:active' 'A:active,B:active,T:active'
halfway '{}' 1.0.1
run
refused 'the same after a restore that loaded neither' ''
halfway "{$(entry A active), $(entry B active), $(entry T revoked org.example)}" 1.0.1 '{}'
run
refused 'a record left by an earlier rollback does not vouch for an unfinished restore' 'A:active,B:active,T:revoked'
# Nothing starts on the incomplete data.
for unfinished in 'restore|A restore did not finish.*Run restore again' 'rollback|A rollback did not finish.*Run rollback again'; do
    echo "${unfinished%%|*}" >"$home/.restoring"
    : >"$state/directory"
    printf 'FP_ORGANIZATION=org\nFP_APP_HOST=fp-app.localhost\nFP_ADMIN_HOST=fp-admin.localhost\nFP_APP_PORT=8443\nFP_ADMIN_PORT=8444\nFP_TARGET=compose\n' >"$settings"
    for command in start update; do
        status=0
        FP_HOME=$home FP_SOURCE=local FP_TARGET=compose bash tools/installer/suite.sh "$command" >"$work/out" 2>&1 || status=$?
        [[ $status != 0 && -f "$home/.restoring" ]] && grep -q "${unfinished#*|}" "$work/out" ||
            { echo "FAIL $command after an unfinished ${unfinished%%|*}: status $status" >&2; cat "$work/out" >&2; exit 1; }
        pass "$command is refused after an unfinished ${unfinished%%|*}, and says what to do"
    done
done

# The rollback itself stops at the same point. Its record is complete, so it can be run again.
for tag in 1.0.1 1.0.0; do
    dumped "{$(entry A revoked), $(entry B active), $(entry T revoked org.example)}" T
    load_database() { cat >/dev/null; sql "UPDATE registry_authority SET trust='$backup_trust'; DELETE FROM registry_journal"; echo 'ERROR: No space left on device' >&2; }
    run
    [[ $status != 0 && -f "$home/.restoring" && "$(jq -r 'keys[]' "$home/revoked-publishers.json")" == T ]]
    eval "$good_load"
    echo "$tag" >"$home/tag"
    : >"$work/log"
    run
    expect "a rollback that stopped halfway can be run again and keeps the key revoked (tag $tag)" \
        0 'started with A:active,B:active,T:revoked' 'A:active,B:active,T:revoked'
done
# Also the rollback of an update that failed before it wrote its tag, when nothing could have been revoked.
dumped "$backup_trust" ''
echo 1.0.0 >"$home/tag"
mv "$home/last-update" "$home/update-in-progress"
load_database() { cat >/dev/null; sql 'DELETE FROM registry_authority'; echo 'ERROR: No space left on device' >&2; }
run
[[ $status != 0 && -f "$home/.restoring" ]]
load_database() { cat >/dev/null; sql "INSERT INTO registry_authority VALUES (true, 7, '$backup_trust')"; }
: >"$work/log"
run
expect 'the rollback of an update that failed early can be run again too' 0 'started with A:active,B:active,T:active' 'A:active,B:active,T:active'
eval "$good_load"

# After a finished restore of the earlier release's backup the tag is the old one, but the platform ran.
dumped "{$(entry A active), $(entry B active), $(entry T revoked org.example)}" T
echo 1.0.0 >"$home/tag"
run
expect 'a rollback after a finished restore of the earlier release keeps a later revocation' \
    0 'started with A:active,B:active,T:revoked' 'A:active,B:active,T:revoked'

# The same while the update still counts as unfinished: a restore finished in between, or an earlier rollback stopped after
# it had started the platform. A key revoked then stays revoked.
dumped "{$(entry A active), $(entry B active), $(entry T revoked org.example)}" T
echo 1.0.0 >"$home/tag"
mv "$home/last-update" "$home/update-in-progress"
run
expect 'the rollback of an unfinished update keeps a key revoked after a restore finished in between' \
    0 'started with A:active,B:active,T:revoked' 'A:active,B:active,T:revoked'
dumped "$backup_trust" ''
mv "$home/last-update" "$home/update-in-progress"
eval "real_$(declare -f reconcile_applications)"
reconcile_applications() { return 1; }
run
[[ $status != 0 && ! -e "$home/.restoring" && -f "$home/update-in-progress" ]]
eval "$(declare -f real_reconcile_applications | sed '1s/real_//')"
sql "UPDATE registry_authority SET trust=jsonb_set(trust,'{T,status}','\"revoked\"');
    INSERT INTO registry_journal (operator,action,subject) VALUES ('administrator','publisher-revoke','8 T org.example org.example 00')"
: >"$work/log"
run
expect 'a rollback that stopped after it started the platform, run again, keeps a key revoked since' \
    0 'started with A:active,B:active,T:revoked' 'A:active,B:active,T:revoked'

# The update stopped before its backup was complete, so rollback only starts the earlier release, but a restore of another
# backup then failed: nothing starts on its data, whatever the operator accepts.
eval "real_$(declare -f installed_apps 2>/dev/null || echo 'installed_apps() { :; }')"
installed_apps() { :; }
for option in '' --ignore-revocations; do
    for mark in restore '' rollback; do
        updated "$backup_trust" '' '[]'
        echo 1.0.0 >"$home/tag"
        mv "$home/last-update" "$home/update-in-progress"
        rm -r "$home/backup"
        echo "$mark" >"$home/.restoring"
        run $option
        expect "a rollback without a backup starts nothing after an unfinished restore (mark '$mark', option '$option')" 1 '' 'A:active,B:active,T:active'
        grep -q 'A restore did not finish.*Nothing was started' "$work/out"
        [[ -f "$home/.restoring" && -f "$home/update-in-progress" ]]
    done
done
rm "$home/.restoring"
run
expect 'without an unfinished restore that rollback starts the earlier release' 0 'started with A:active,B:active,T:active' 'A:active,B:active,T:active'
eval "$(declare -f real_installed_apps | sed '1s/real_//')"
# A mark without its text, as after a power cut, counts as an unfinished restore.
updated "{$(entry A active), $(entry B active), $(entry T revoked org.example)}" '' '[]'
: >"$home/.restoring"
run
expect 'an empty mark counts as an unfinished restore' 1 '' 'A:active,B:active,T:revoked'
grep -q 'An earlier restore did not finish' "$work/out"

# The installers' own functions of both targets, with a command that fails: what cannot be told counts as running, so a
# refused restore stops nothing, and a running installation is never replaced by one of PostgreSQL alone.
# steps TARGET FAILS [HELM_ERROR]: the calls numbered in FAILS fail; HELM_ERROR is Helm's answer, none if the release exists.
steps() {
    local fails=$2 helm_error=${3:-}
    dumped "$present" A
    rm -f "$work/n" "$work/steps"; : >"$work/steps"
    status=0
    (
        set -e
        if [[ "$1" == helm ]]; then source=tools/installer/kubernetes.sh; else source=tools/installer/suite.sh; fi
        for name in database_exists database_running database_up query_registry; do
            [[ "$1 $name" != 'compose database_up' ]] || continue
            extract "$source" "$name" | grep -q . || { echo "FAIL $name was not found in $source" >&2; exit 3; }
            eval "$(extract "$source" "$name")"
        done
        eval "$(grep '^database_stop() ' "$source")"
        namespace=fuzzypeanut-system project=fp
        call() {
            local n=$(( $(cat "$work/n" 2>/dev/null || echo 0) + 1 ))
            echo "$n" >"$work/n"
            [[ " $fails " != *" $n "* ]]
        }
        ns() { kubectl -n "$namespace" "$@"; }
        kubectl() {
            call || return 1
            case "$*" in
              *persistentvolumeclaims*) echo persistentvolumeclaim/data-postgres-0 ;;
              *spec.replicas*) echo 1 ;;
              *psql*) echo '{"A":{"status":"revoked"}}' ;;
              *scale*) echo "scale ${*: -1}" >>"$work/steps" ;;
            esac
        }
        helm() { [[ -z "$helm_error" ]] || { echo "$helm_error" >&2; return 1; }; }
        ensure_cluster() { :; }
        release() { echo "release $1" >>"$work/steps"; }
        dc() {
            call || return 1
            case "$*" in
              ps*) echo container ;;
              *psql*) echo '{"A":{"status":"revoked"}}' ;;
              stop*|up*) echo "$*" >>"$work/steps" ;;
            esac
        }
        database_up_compose() { echo up >>"$work/steps"; }
        [[ "$1" == helm ]] || database_up() { database_up_compose; }
        docker() { echo fp_postgres-data; }
        if [[ -n "${only_up:-}" ]]; then database_up; else check_restored_trust "$home/backup" ''; fi
    ) >"$work/out" 2>&1 || status=$?
}
stepped() { # DESCRIPTION STATUS STEPS
    [[ $status == "$2" && "$(paste -sd';' "$work/steps")" == "$3" ]] ||
        { printf 'FAIL %s\nstatus %s, steps %s\nexpected %s, %s\n' "$1" "$status" "$(paste -sd';' "$work/steps")" "$2" "$3" >&2; cat "$work/out" >&2; exit 1; }
    pass "$1"
}
for target in compose helm; do
    # The calls of a refused restore: whether data exists (Helm only), whether PostgreSQL runs, the query.
    if [[ $target == helm ]]; then running=2; else running=1; fi
    steps $target ''
    stepped "a refused restore stops nothing on a running installation ($target)" 1 ''
    grep -q 'was revoked since: A\.' "$work/out"
    steps $target $running
    stepped "a refused restore stops nothing when it cannot tell whether PostgreSQL runs ($target)" 1 ''
    grep -q 'was revoked since: A\.' "$work/out"
done
steps helm 3 'Error: Kubernetes cluster unreachable'
stepped 'restore is refused and changes nothing when the query and Helm both fail once' 1 ''
grep -q 'The current database does not answer.*Nothing was changed' "$work/out"
only_up=1 steps helm '' 'Error: release: not found'
stepped 'PostgreSQL alone is installed only when Helm says that there is no release' 0 'release false'
only_up=1 steps helm '' ''
stepped 'PostgreSQL of an existing release is only scaled up' 0 'scale --replicas=1'

# A rollback that is refused late changes nothing and leaves no record. T is revoked afterwards, and then PostgreSQL stops
# answering.
updated "$dropped" '' '[]'
installer_revision() { echo 1.0.1; }
mkdir -p "$checkout/$installer"
jq -n '{revokedPublishers: []}' >"$checkout/$official"
teardown() { echo 'torn down' >>"$work/log"; }
renewable_backup() { false; }
run
expect 'a rollback to an installer that cannot renew the expired certificates of its backup changes nothing' 1 '' 'A:revoked,B:active,T:active'
grep -q 'have expired, and the installer of 1.0.0 cannot renew them.*Nothing was changed' "$work/out"
[[ ! -e "$home/revoked-publishers.json" ]]
release_previous() { fail 'The installer of 1.0.0 is not kept. Nothing was changed.'; }
run
expect 'a rollback refused before the teardown changes nothing' 1 '' 'A:revoked,B:active,T:active'
[[ ! -e "$home/revoked-publishers.json" ]]
# The same with a record that a rollback left when it stopped before the data was gone.
echo '{}' >"$home/revoked-publishers.json"
sql "UPDATE registry_authority SET trust=jsonb_set(trust,'{T,status}','\"revoked\"');
    INSERT INTO registry_journal (operator,action,subject) VALUES ('administrator','publisher-revoke','4 T org.example org.example 00')"
unreadable=1
run
unreadable=''
expect 'an earlier record does not stand in for a database that exists and does not answer' 1 '' 'A:revoked,B:active,T:revoked'
grep -q 'rollback --ignore-revocations' "$work/out"
# But it does once a rollback has started to replace the data, which an unfinished database then holds.
echo rollback >"$home/.restoring"
unreadable=1
load_database() { cat >/dev/null; unreadable=''; sql "UPDATE registry_authority SET generation=7, trust='$backup_trust'; DELETE FROM registry_journal"; }
jq -n '{T: {publisher: "org.example", namespace: "org.example", public_key: "AAAA", status: "revoked"}}' >"$home/revoked-publishers.json"
status=0
(rollback_update) >"$work/late" 2>&1 || status=$?
unreadable=''
! grep -q 'database cannot be read' "$work/late" || { echo 'FAIL the record was not used after an unfinished restore' >&2; cat "$work/late" >&2; exit 1; }
pass 'the record of an interrupted rollback is used when its restore did not finish'
