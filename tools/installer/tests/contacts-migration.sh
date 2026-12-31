#!/usr/bin/env bash
# PRD 0055: the installer's own functions for Contacts' direct imports, without a platform: configure.py's validation, the
# Helm policy, the saved setting, the Compose network with a stand-in workload on real Docker networks, the approval of
# newly declared inputs and its hand-over to a newer installer. contacts-migration-update.sh covers an installation.
set -euo pipefail
cd "$(dirname "$0")/../../.."
suite=tools/installer/suite.sh
python_image=$(sed -n "s/^python_image=//p" "$suite")
helm_image=alpine/helm@sha256:a3b9d617c0c30a6c488cebb429c4ba83995a26dc2184599af5fd408a361b2e67
docker run --rm --network none --tmpfs /owner -v "$PWD/tools/installer/configure.py:/configure.py:ro" \
    -v "$PWD/tools/installer/test-contacts-migration.py:/test.py:ro" "$python_image" python -B /test.py

policy() {
    docker run --rm --network none --user "$(id -u):$(id -g)" --tmpfs /tmp:rw,mode=1777 -e HOME=/tmp \
        -v "$PWD/components/deploy/helm/suite:/chart:ro" "$helm_image" template fuzzypeanut /chart \
        --namespace fuzzypeanut-system --set tag=fixture --set installation=fixture "$@" |
        awk 'BEGIN {RS="---\n"} /name: fp-egress-profile-contacts-migration\n/'
}
[[ -z "$(policy)" && -z "$(policy --set-json 'contactsMigration.pinned=[{"cidr":"10.0.0.9/32","ports":[8443]}]')" ]]
opened=$(policy --set contactsMigration.enabled=true --set-json 'contactsMigration.pinned=[{"cidr":"10.0.0.9/32","ports":[8443]}]')
grep -q 'egress.fuzzypeanut.io/contacts-migration: approved' <<<"$opened"
grep -A2 'cidr: "10.0.0.9/32"' <<<"$opened" | grep -q 'port: 8443'
[[ $(grep -c 'ipBlock' <<<"$opened") == 2 && $(grep -c 'port: 443}' <<<"$opened") == 1 ]]
# connected-admission.yaml refuses a profile policy with a selector destination. The controller gives each workload DNS.
if grep -q 'namespaceSelector\|port: 53' <<<"$opened"; then echo 'the import policy names more than address blocks' >&2; exit 1; fi
echo 'PASS the chart admits import sources only when enabled: public HTTPS and each pinned address on its port'

work=$(mktemp -d)
project=fp-migration-test-$$ name=fp-migration-test-$$_contacts-migration
cleanup() {
    docker rm -f "$project-contacts" "$project-other" >/dev/null 2>&1 || true
    docker network rm "$name" >/dev/null 2>&1 || true
    rm -rf "$work"
}
trap cleanup EXIT

# The environment sets the network access at the first install only.
mkdir "$work/home"
settings=$work/home/settings
load() { # the header of suite.sh, up to its last setting
    sed -n '/^requested_identity=/,/^for value in "\$FP_APP_HOST"/p' "$suite" | sed '$d'
}
value() { (home=$work/home; export "${1:-UNUSED=1}"; source <(load); printf '%s' "$FP_CONTACTS_MIGRATION"); }
[[ "$(value)" == 0 && "$(value FP_CONTACTS_MIGRATION=1)" == 1 ]]
printf 'FP_ORGANIZATION=household\nFP_APP_HOST=a\nFP_ADMIN_HOST=b\nFP_TARGET=compose\n' >"$settings"
chmod 600 "$settings"
[[ "$(value)" == 0 && "$(value FP_CONTACTS_MIGRATION=0)" == 0 ]]
if value FP_CONTACTS_MIGRATION=1 >"$work/out" 2>&1; then echo 'the environment changed a saved setting' >&2; exit 1; fi
grep -q 'contacts-migration-access on|off' "$work/out"
take() { source <(sed -n "/^$1() {\$/,/^}\$/p" "${2:-$suite}"); declare -F "$1" >/dev/null; }
fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }
for function in save_setting egress_network parse_update inputs_of refuse_inputs unapproved_notice \
    refuse_selections stage_application carry_access replace_applications; do take "$function"; done
saved=$(cat "$settings")
save_setting FP_CONTACTS_MIGRATION 1
[[ "$FP_CONTACTS_MIGRATION" == 1 && "$(value)" == 1 && "$(stat -c %a "$settings")" == 600 ]]
save_setting FP_CONTACTS_MIGRATION 1
[[ "$(grep -c FP_CONTACTS_MIGRATION "$settings")" == 1 && "$(grep -v FP_CONTACTS_MIGRATION "$settings")" == "$saved" ]]
if value FP_CONTACTS_MIGRATION=0 >/dev/null 2>&1; then exit 1; fi
echo 'PASS the network setting is saved once, keeps the other settings, and the environment cannot change it afterwards'

state=$work/home/state
mkdir "$state"
printf 'fence\n%s\nrequest\n' "$project-contacts" >"$state/workload-contacts"
stop_workload() { docker stop -t 0 "$project-$1" >/dev/null 2>&1 || true; }
network() { docker network inspect "$name" --format "{{.$1}}"; }
workload() { docker run -d --name "$project-$1" --network "$name" --entrypoint sleep "$python_image" 600 >/dev/null; }
present() { docker inspect "$project-contacts" >/dev/null 2>&1; }
FP_CONTACTS_MIGRATION=0
contacts_migration_network() { egress_network contacts contacts-migration "$FP_CONTACTS_MIGRATION" ""; }
contacts_migration_network
[[ "$(network Internal)" == true && "$(docker network inspect "$name" --format '{{index .Labels "com.fuzzypeanut.installation"}}')" == "$project" ]]
workload contacts
closed=$(network Id)
contacts_migration_network
[[ "$(network Id)" == "$closed" ]]
present
FP_CONTACTS_MIGRATION=1
contacts_migration_network
[[ "$(network Internal)" == false && "$(network Id)" != "$closed" ]]
if present; then echo 'the container on the earlier network was kept' >&2; exit 1; fi
workload contacts
opened=$(network Id)
contacts_migration_network
[[ "$(network Id)" == "$opened" ]]
present
# Interrupted after the network was removed, with the stopped container left: the same call completes it.
docker stop -t 0 "$project-contacts" >/dev/null
docker network rm "$name" >/dev/null
contacts_migration_network
[[ "$(network Internal)" == false ]]
if present; then echo 'the container of a removed network was kept' >&2; exit 1; fi
# Something else on the network is never stopped.
workload contacts
workload other
FP_CONTACTS_MIGRATION=0
if (contacts_migration_network) 2>"$work/out"; then exit 1; fi
grep -q "Another container uses the network $name: $project-other" "$work/out"
[[ "$(network Internal)" == false && "$(docker inspect "$project-contacts" "$project-other" --format '{{.State.Running}}' | sort -u)" == true ]]
docker rm -f "$project-other" >/dev/null
contacts_migration_network
[[ "$(network Internal)" == true ]]
echo 'PASS the import network is replaced only when its kind changes, with the container that named it, also after an interruption'

# The approval of newly declared inputs, with a stand-in Registry that answers as check-replacement does.
home=$work/home checkout=/newer installer=tools/installer FP_ORGANIZATION=household source_name=local
apps=(contacts files calendar)
declare -A declares=([contacts]='egress:contacts-migration secret:contacts-migration-oauth' [files]='' [calendar]='secret:feed')
calls=$work/calls
architecture() { echo amd64; }
source_version() { echo 2.0.0; }
sources() { echo '{"state":"staged","candidate":"candidate"}'; }
operator_inputs() { :; }
prepare_image() { :; }
registry() {
    # Every application runs and no provider was selected here (disabled-update.sh tests the refusals), so both checks of
    # all packages together pass.
    if [[ $1 == check-replacement-requirements || $1 == check-replacement-selections ]]; then echo '{"generation":1}'; return; fi
    # None of these releases replaces a permission: carried-access.sh.
    if [[ $1 == carried-permissions ]]; then echo '{"review":false,"replacements":[]}'; return; fi
    if [[ $1 != check-replacement ]]; then echo "$1" >>"$calls"; return 1; fi
    local app=${3#org.fuzzypeanut.} input
    [[ "$(jq -r 'sort | join(" ")' <<<"$7")" != "${declares[$app]}" ]] || { echo '{"candidate":"candidate","grants":[],"requires":[],"missing":[]}'; return; }
    echo 'Container created' >&2
    for input in ${declares[$app]}; do echo "$3:$input" >&2; done
    echo INPUTS_UNAPPROVED >&2
    return 1
}
plan=$(jq -nc '{generation: 1, retire: [("contacts", "files", "calendar") |
    {pluginId: "org.fuzzypeanut.\(.)", version: "1.0.0", candidate: "earlier", grants: []}], disabled: [], absent: []}')
contacts=org.fuzzypeanut.contacts
exact=("$contacts:egress:contacts-migration" "$contacts:secret:contacts-migration-oauth" org.fuzzypeanut.calendar:secret:feed)
attempt() { # the approved inputs; leaves the notice in WORK/out and the Registry's calls in CALLS
    rm -f "$calls" "$home/.unapproved-inputs"
    local options=() input
    for input in "$@"; do options+=(--approve-input "$input"); done
    approved_inputs=()
    parse_update "${options[@]}"
    if (replace_applications "$plan") >"$work/log" 2>&1; then echo 'the stand-in Registry retired something' >&2; exit 1; fi
    unapproved_notice 2.0.0 2>"$work/out"
}
command="  bash /newer/tools/installer/suite.sh update"
for input in "${exact[@]}"; do command+=" --approve-input $input"; done
for given in '' "${exact[0]}" "${exact[0]} ${exact[1]}" "${exact[*]} $contacts:egress:other" "${exact[*]} org.fuzzypeanut.mail:egress:x"; do
    # shellcheck disable=SC2086
    attempt $given
    [[ ! -e "$calls" ]] || { echo "'$given' retired an application" >&2; exit 1; }
    [[ "$(tail -1 "$work/out")" == "$command" && $(grep -c '^  org' "$work/out") == 3 ]] || { cat "$work/log" "$work/out" >&2; exit 1; }
done
# The exact list, in any order, is the only one that reaches the first withdrawal.
attempt "${exact[2]}" "${exact[1]}" "${exact[0]}"
[[ "$(cat "$calls")" == revoke-approval && ! -s "$work/out" ]]
declares=([contacts]='' [files]='' [calendar]='')
attempt "${exact[0]}"
[[ ! -e "$calls" ]]
grep -q 'needs no approval of a new input for the applications that run' "$work/out"
for wrong in '--approve-input' '--approve-input contacts' '--approve-input org.a:network:x' '--approve-input org.a:egress:X' '--yes' \
    "--approve-input ${exact[0]} --approve-input ${exact[0]}"; do
    # shellcheck disable=SC2086
    if (approved_inputs=(); parse_update $wrong) 2>"$work/out"; then echo "update accepted $wrong" >&2; exit 1; fi
    grep -q 'Nothing was changed' "$work/out"
done
echo 'PASS an update retires nothing until exactly the newly declared inputs are approved, and prints the command that does'

# The hand-over passes the list on. Only the last step of release_update runs, with a newer installer that prints.
mkdir -p "$work/newer/$installer"
printf 'printf "%%s\\n" "$@"\n' >"$work/newer/$installer/suite.sh"
(
    target=$work/newer approved_inputs=("${exact[@]}")
    handover() { :; }
    source <(echo 'handover() {'; sed -n '/^release_update() {$/,/^}$/p' tools/installer/release.sh |
        sed -n '/local input approvals=()/,$p')
    handover
) >"$work/out"
[[ "$(paste -sd ' ' "$work/out")" == "update ${command#*update }" ]]
echo 'PASS the hand-over to a newer installer keeps the approved list'
