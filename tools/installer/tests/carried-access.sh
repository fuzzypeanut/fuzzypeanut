#!/usr/bin/env bash
# PRD 0102: access to a permission that a new release replaces, in an update. The installer's own functions against a
# stand-in Registry and Authorization: what the plan says before anything stops, when the access is carried over and when
# it is left to an administrator. The decision itself is tested in components/registry/src/manifest.rs, the change of the
# policy in components/authorization/tests/carry_permissions.py.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
base=$(mktemp -d)
trap 'rm -rf -- "$base"' EXIT
functions=(mark stage_application inputs_of refuse_inputs refuse_selections describe_access plan_access carry_access replace_applications)
extract() { sed -n "/^$1() {\$/,/^}\$/p" tools/installer/suite.sh; }
# shellcheck disable=SC1090
source <(for name in "${functions[@]}"; do extract "$name"; done
    grep '^mark() ' tools/installer/suite.sh; grep '^apps=(' tools/installer/suite.sh)
declare -F "${functions[@]}" >/dev/null || { echo 'FAIL functions not found' >&2; exit 1; }
# shellcheck disable=SC2034
FP_ORGANIZATION=org fp_target=compose source_name=official state=$base/state home=$base store=$base/store FP_SUITE_TAG=new
approved_inputs=()
mail=org.fuzzypeanut.mail
say() { printf '%s\n' "$*"; }
fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }
sleep() { :; }
architecture() { echo amd64; }
source_version() { echo 2.0.0; }
installed_apps() { printf '%s\n' files mail; }
installed_version() { if [[ $1 == mail ]]; then echo 1.0.0; else echo 2.0.0; fi; }
operator_inputs() { :; }
prepare_image() { :; }
sources() { echo '{"state":"staged","candidate":"new"}'; }
controller() { echo HANDOFF_DENIED; return 1; }
source_install() { step "install $4"; printf 'fence\nhost\nrequest\n' >"$state/workload-$1"; }
step() { echo "$*" >>"$base/log"; }
registry() {
    case "$1" in
      check-replacement) echo '{"grants":["successor"],"requires":[],"missing":[]}' ;;
      check-replacement-requirements | check-replacement-selections) ;;
      carried-permissions)
        [[ "$*" == "carried-permissions org $mail new amd64" ]] || return 1
        [[ -z "$refusal" ]] || { echo "$refusal" >&2; return 1; }
        echo "$said" ;;
      revoke-approval) step revoke; echo '{"generation":2}' ;;
      uninstall-retain) echo '{"state":"uninstalled","data":"retained"}' ;;
      inspect-execution) echo '{"candidate":"new"}' ;;
      *) echo "unexpected: registry $*" >&2; return 1 ;;
    esac
}
operator() {
    [[ "$1 $2 $3 $4 $5 $6 $7" == "authorization authorization carry-permissions fp.installer org $mail new" ]] || return 1
    step "carry $(jq -r 'map(.action | split(".")[-1]) | join(",")' <<<"$8")"
    [[ -n "$answer" ]] || return 1
    echo "$answer"
}
query_registry() {
    if [[ "${2:-}" == fp_authorization ]]; then cat "$base/policy.json"; else
        [[ -n "$database" ]] || return 1
        jq -nc '{manifest: {id: "running"}, grants: ["g"], candidate: "old"}'
    fi
}
# The new release's Registry, without network, with the two packages.
docker() {
    [[ "$1 $2" == 'run --rm' && "$*" == *'--network none'* && "$*" == *"$store/blobs/sha256/abc:/release.json:ro"* &&
        "$*" == *'fuzzypeanut-registry:new carried-permissions /running.json ["g"] /release.json' ]] || { echo "unexpected: docker $*" >&2; return 1; }
    echo "$said"
}
mkdir -p "$store" "$base/.update-plan"
jq -n --arg id "$mail" '{plugins: [{id: $id, versions: [{version: "2.0.0", manifest: {digest: "sha256:abc"}}]}]}' >"$store/index.json"
jq -n '{activation: [{application: "files", version: "2.0.0", digest: "same"}, {application: "mail", version: "2.0.0", digest: "new"}]}' >"$base/plan.json"
jq -n --arg use "$mail.use" '{groups: {members: {}, writers: {allow: [$use]}, others: {allow: ["x"]}},
    members: {a: {scopes: {allow: [$use]}}, b: {scopes: {}}, c: {scopes: {allow: ["x"]}}}, entitlements: [
        {groupId: "members", effect: "allow", action: $use}, {groupId: "members", effect: "allow", action: $use},
        {actorId: "a", effect: "allow", action: $use}, {actorId: "b", effect: "allow", action: $use},
        {actorId: "c", effect: "deny", action: $use}]}' >"$base/policy.json"
split=$(jq -nc --arg id "$mail" '{review: false, replacements: [["read","mailbox"],["send","sending"]] |
    map({from: ($id + ".use"), fromRouteId: "mailbox", action: ($id + "." + .[0]), routeId: .[1]})}')
nothing='{"review":false,"replacements":[]}' review='{"review":true,"replacements":[]}'
retire=$(jq -nc --arg id "$mail" '{generation: 1, retire: [{pluginId: $id, version: "1.0.0", candidate: "old", requestId: "r",
    fence: "f", grants: []}], disabled: [], absent: []}')

# run PLANNED FOUND: what the plan and what the Registry says after the package was staged
run() {
    declare -gA planned_access=()
    rm -rf "$state" "$base/.undecided-access"; mkdir -p "$state/active"; : >"$base/log"
    said=$1
    plan_access "$base/plan.json" >"$base/plan"
    said=$2
    (set -e; replace_applications "$retire") >"$base/out" 2>&1 || return 1
}
expect() { # DESCRIPTION LOG UNDECIDED
    local undecided
    undecided=$(cat "$base/.undecided-access" 2>/dev/null || true)
    [[ "$(paste -sd';' "$base/log")" == "$2" && "$undecided" == "$3" ]] ||
        { printf 'FAIL %s\ngot      %s (%s)\nexpected %s (%s)\n' "$1" "$(paste -sd';' "$base/log")" "$undecided" "$2" "$3" >&2; cat "$base/plan" "$base/out" >&2; exit 1; }
    printf 'PASS %s\n' "$1"
}
refusal='' answer='{"carried":true,"revision":2}' database=1

run "$split" "$split"
grep -qxF "    Mail: $mail.use becomes $mail.read and $mail.send. Who has it now keeps the same access: groups 2, members named singly 2." "$base/plan" ||
    { cat "$base/plan" >&2; exit 1; }
! grep -q 'becomes' "$base/out"
expect 'the plan names the permissions and how many have them; the access is carried over once, before anything is retired' 'carry read,send;revoke;install ["successor"]' ''
[[ -z "$(find "$base/.update-plan" -name 'access.*')" ]]

run "$nothing" "$nothing"
[[ ! -s "$base/plan" ]]
expect 'a release that replaces nothing says nothing' 'revoke;install ["successor"]' ''

run "$review" "$review"
grep -q 'Mail: the new release replaces a permission.*under Manage plugins' "$base/plan"
expect 'what needs a decision is left to an administrator, and the update goes on' 'revoke;install ["successor"]' mail

run "$review" "$split"
expect 'more than the plan showed is not carried over' 'revoke;install ["successor"]' mail

answer='{"carried":false,"revision":null}'
run "$split" "$split"
expect 'what Authorization does not take over is left to an administrator' 'carry read,send;revoke;install ["successor"]' mail

answer='{"carried":true,"revision":2}' refusal=PERMISSIONS_PENDING
run "$split" "$split"
expect 'while a report to Authorization is on its way, nothing is carried over' 'revoke;install ["successor"]' mail

refusal=CATALOG_UNAVAILABLE
if run "$split" "$split"; then echo 'FAIL a fault did not stop the update' >&2; exit 1; fi
grep -q 'CATALOG_UNAVAILABLE' "$base/out" && grep -q 'No applications have been retired' "$base/out"
refusal='' answer=''
if run "$split" "$split"; then echo 'FAIL a failed change did not stop the update' >&2; exit 1; fi
expect 'a fault stops the update before anything is retired' 'carry read,send' ''

answer='{"carried":true,"revision":2}' database=''
run "$split" "$split"
[[ ! -s "$base/plan" ]] && grep -q "Mail: $mail.use becomes" "$base/out"
expect 'without the database, and in a source checkout, the same lines appear before the change' 'carry read,send;revoke;install ["successor"]' ''
