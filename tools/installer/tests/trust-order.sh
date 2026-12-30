#!/usr/bin/env bash
# The order in which suite.sh update changes the trusted publisher keys (PRD 0095 R-17, A-12): the installer's own
# update and the real release.py against a stand-in Registry, which refuses the trust transitions the real one
# refuses and records which keys are active at each step. Its replacement-plan answers as the real one does, which
# components/registry/tests/source_install.py checks: it plans an application whose publisher key was revoked, and
# refuses one that does not run for another reason. An application without an approval is named as disabled or absent.
# The installed release is signed with key A and also trusts B; the new one is signed with B, adds C and drops A.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
repo=$PWD
python_image=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
work=$(mktemp -d)
# release.py writes as root.
trap 'docker run --rm --network none -v "$work:/work" "$python_image" rm -rf /work/owner; rm -rf -- "$work"' EXIT
pass() { printf 'PASS %s\n' "$*"; }

extract() { sed -n "/^$2() {\$/,/^}\$/p" "$1"; }
# shellcheck disable=SC1090
source <(for name in update replacement_plan pinned_package refuse_unfinished_restore refuse_inputs unapproved_notice; do extract tools/installer/suite.sh "$name"; done
    # trust_digest was the helper of the order this test refuses, so that it names the fault on that code as well.
    for name in release_py release_trust trust_digest; do extract tools/installer/release.sh "$name"; done)
for name in update replacement_plan release_py refuse_inputs unapproved_notice; do
    declare -F "$name" >/dev/null || { echo "FAIL $name was not found in the installer" >&2; exit 1; }
done

# What update reads. shellcheck disable=SC2034
fp_source=release fp_target=compose FP_ORGANIZATION=fixture auth_db=identity auth_services=(identity)
apps=(contacts files)
checkout=$work/checkout installer=tools/installer official=tools/installer/official-release.json
home=$work/home state=$work/home/state store=$work/store FP_SECRETS_DIR=$work/owner
mkdir -p "$checkout/tools/installer" "$store"
echo '{"plugins": []}' >"$store/index.json"
cp tools/installer/release.py "$checkout/tools/installer/"

key() { printf '%s' "$1" | sha256sum | cut -c1-43; }
entry() { jq -nc --arg key "$(key "$1")" --arg status "$2" --arg name "${3:-org.fuzzypeanut}" \
    '{publisher: $name, namespace: $name, status: $status, public_key: $key}'; }
jq -n --arg b "$(key B)" --arg c "$(key C)" '{namespace: "org.fuzzypeanut", publisher: {keyId: "B", publicKey: $b},
    overlapPublishers: [{keyId: "C", publicKey: $c}]}' >"$checkout/$official"

say() { :; }
fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }
for name in quiesce certificates sync_secrets import_images operator start_platform reconcile_applications secure_packages index_fingerprint \
    secure_sources configure_source directory require_images administration_notice plan_access; do eval "$name() { :; }"; done
architecture() { echo amd64; }
installer_revision() { echo 1.0.1; }
installed_apps() { printf '%s\n' "${apps[@]}"; }
installed_version() { cat "$state/active/$1"; }
source_version() { if [[ " $unchanged " == *" $1 "* ]]; then echo 1.0.0; else echo 1.0.1; fi; }
backup() { mkdir -p "$1"; }
finish() { printf '%s%s\n' "$1" "$2"; }
rollback_update() { echo 'rolled back' >>"$work/log"; }
release_fetch() {
    mkdir -p "$1/verified-plan"
    jq -n --arg digest "$pinned" --arg files "${pinned_files:-new}" '{activation: [{application: "contacts", digest: $digest}, {application: "files", digest: $files}]}' \
        >"$1/verified-plan/plan.json"
}
active_key() { jq -e --arg key "$1" '.[$key].status == "active"' "$work/registry.json" >/dev/null; }
active() { jq -r '[to_entries[] | select(.value.status == "active") | .key] | sort | join(",")' "$work/registry.json"; }
registry() {
    case "$1" in
      migrate) ;;
      trust-generation) jq -c --argjson generation "$(cat "$work/generation")" '{trustGeneration: $generation, trust: .}' "$work/registry.json" ;;
      trust)
        [[ "$2" == "$(cat "$work/generation")" ]] || { echo STALE_GENERATION >&2; return 1; }
        # catalog.rs, check_trust_transition: keys are never removed or changed, and a revoked key stays as it is.
        docker run --rm --network none -v "$FP_SECRETS_DIR/operator:/operator:ro" "$python_image" cat /operator/publisher-trust.json >"$work/next.json"
        jq -e --slurpfile next "$work/next.json" 'all(to_entries[]; . as $old | $next[0][$old.key] as $new | $new != null and
            ($old.value | del(.status)) == ($new | del(.status)) and ($old.value.status != "revoked" or $old.value == $new))' \
            "$work/registry.json" >/dev/null || { echo INVALID_TRUST_TRANSITION >&2; return 1; }
        cp "$work/next.json" "$work/registry.json"
        echo $(( $2 + 1 )) >"$work/generation"
        echo "trust $(active)" >>"$work/log" ;;
      inspect-execution)
        case "$inspected" in
          runs) if active_key A; then echo '{"candidate":"old"}'; else echo EXECUTION_FENCE_INVALID >&2; return 1; fi ;;
          *) echo "$inspected" >&2; return 1 ;;
        esac ;;
      replacement-plan)
        shift 4
        if [[ "$planned" =~ ^(disabled|absent)$ ]]; then
            # contacts has no approval; the others run.
            printf '%s\n' "$@" | jq -Rnc --arg state "$planned" '[inputs] | (. - ["org.fuzzypeanut.contacts"]) as $running |
                (. - $running) as $stopped | {generation: 1,
                retire: [$running[] | {pluginId: ., version: "1.0.0", candidate: "old", withdrawn: false}],
                disabled: [if $state == "disabled" then $stopped[] | {pluginId: ., version: "1.0.0", candidate: "old"} else empty end],
                absent: (if $state == "absent" then $stopped else [] end)}'
            return
        fi
        [[ "$planned" == runs ]] || { echo "$planned" >&2; return 1; }
        local withdrawn=true
        if active_key A; then withdrawn=false; fi
        printf '%s\n' "$@" | jq -Rnc --argjson withdrawn "$withdrawn" \
            '{generation: 1, retire: [inputs | {pluginId: ., version: "1.0.0", candidate: "old", withdrawn: $withdrawn}]}' ;;
      *) echo "unexpected: registry $*" >&2; return 1 ;;
    esac
}
replace_applications() {
    echo "replacing with $(active)" >>"$work/log"
    jq -c '[(.retire | map(.pluginId)), (.disabled // [] | map(.pluginId)), .absent // []]' <<<"$1" >"$work/replaced"
    [[ -z "$interrupted" ]] || return 1
    echo 'replaced' >>"$work/log"
}

# An installation of 1.0.0 whose Registry holds TRUST; the installer's own trust file never held a third party's key.
installation() {
    docker run --rm --network none -v "$work:/work" "$python_image" rm -rf /work/owner
    rm -rf "$home"
    mkdir -p "$state/active" "$home/installers/1.0.0" "$FP_SECRETS_DIR/operator"
    touch "$state/directory" "$state/source" "$home/installers/1.0.0/fuzzypeanut-installer.tar.gz"
    echo 1.0.0 | tee "$home/tag" "$state/active/contacts" >"$state/active/files"
    for app in "${apps[@]}"; do printf 'fence\nhost\nrequest\n' >"$state/workload-$app"; done
    jq -c '.' <<<"$1" >"$work/registry.json"
    jq -c 'with_entries(select(.value.namespace == "org.fuzzypeanut") | .value.status = "active")' <<<"$1" >"$FP_SECRETS_DIR/operator/publisher-trust.json"
    echo 1 >"$work/generation"
    : >"$work/log"
    approved_inputs=() pinned_files=''
    unchanged='' interrupted='' pinned=new inspected=runs planned=runs
}
# Not as a condition, which would switch off errexit inside update.
run() { set +e; (set -e; update) >"$work/out" 2>&1; status=$?; set -e; }
expect() { # DESCRIPTION STATUS LOG
    [[ $status == "$2" && "$(paste -sd';' "$work/log")" == "$3" ]] ||
        { printf 'FAIL %s\nstatus %s, steps: %s\nexpected %s: %s\n' "$1" "$status" "$(paste -sd';' "$work/log")" "$2" "$3" >&2; cat "$work/out" >&2; exit 1; }
    pass "$1"
}

both=$(jq -nc --argjson a "$(entry A active)" --argjson b "$(entry B active)" '{A: $a, B: $b}')
installation "$both"
run
expect 'the applications are replaced while the old and the new keys are trusted, and only then is the dropped key revoked' \
    0 'trust A,B,C;replacing with A,B,C;replaced;trust B,C'
jq -e '.A.status == "revoked"' "$work/registry.json" >/dev/null

installation "$both"
interrupted=1
run
expect 'an update that fails while it replaces the applications has revoked nothing and is rolled back' \
    1 'trust A,B,C;replacing with A,B,C;rolled back'

installation "$(jq -c --argjson other "$(entry T active org.example)" '.T = $other' <<<"$both")"
run
expect "a publisher the administrator trusted in the Shell stays trusted" \
    0 'trust A,B,C,T;replacing with A,B,C,T;replaced;trust B,C,T'

installation "$(jq -c '.A.status = "revoked"' <<<"$both")"
run
expect 'applications withdrawn by revoking their key in the Shell are replaced, and the key is never trusted again' \
    0 'trust B,C;replacing with B,C;replaced'

# Inputs approved for an update that changes no application (--approve-input) are refused before a key is revoked.
installation "$both"
unchanged='contacts files' pinned=old pinned_files=old approved_inputs=(org.fuzzypeanut.contacts:egress:x)
run
expect 'approved inputs that no release declares stop the update before the dropped key is revoked' 1 'trust A,B,C;rolled back'
grep -q 'needs no approval of a new input for the applications that run' "$work/out"

# An application whose version did not change must still be the package the release pins: otherwise it would keep running
# a package signed with the key that is about to be revoked.
installation "$both"
unchanged=contacts
run
expect 'an unchanged version with another signed package is refused before any key changes' 1 'rolled back'
grep -q 'contacts 1.0.0' "$work/out"
installation "$both"
unchanged=contacts pinned=old
run
expect 'an unchanged application that is the pinned package stays, and the others are replaced' \
    0 'trust A,B,C;replacing with A,B,C;replaced;trust B,C'

installation "$(jq -c '.A.status = "revoked"' <<<"$both")"
unchanged=contacts
run
expect 'an update that would leave an application withdrawn by a revoked key is refused' 1 'rolled back'
grep -q 'contacts 1.0.0: its publisher key was revoked' "$work/out"

installation "$both"
planned=ACTIVATION_REQUIRED
run
expect 'an application that does not run for another reason is not replaced' 1 'rolled back'

# PRD 0095 R-20: a disabled, uninstalled or never installed application does not stop the update.
steps='trust A,B,C;replacing with A,B,C;replaced;trust B,C'
for planned_state in disabled absent; do
    installation "$both"
    planned=$planned_state
    run
    expect "an update that changes the version of an application that is $planned_state succeeds" 0 "$steps"
    stopped='[["org.fuzzypeanut.files"],["org.fuzzypeanut.contacts"],[]]'
    [[ $planned_state == disabled ]] || stopped='[["org.fuzzypeanut.files"],[],["org.fuzzypeanut.contacts"]]'
    [[ "$(cat "$work/replaced")" == "$stopped" ]] || { cat "$work/replaced" >&2; exit 1; }
done
installation "$both"
unchanged=contacts inspected=EXECUTION_FENCE_INVALID planned=disabled
run
expect 'a disabled application with an unchanged version but another signed package gets the pinned package' 0 "$steps"
grep -q '\],\["org.fuzzypeanut.contacts"\],' "$work/replaced"
installation "$both"
unchanged=contacts inspected=EXECUTION_FENCE_INVALID planned=disabled pinned=old
run
expect 'a disabled application that is the pinned package is left alone' 0 "$steps"
[[ "$(cat "$work/replaced")" == '[["org.fuzzypeanut.files"],[],[]]' ]]
installation "$both"
rm "$state/workload-contacts"
unchanged=contacts
run
expect 'an application that was never installed is left alone' 0 "$steps"

for inspected_error in CATALOG_UNAVAILABLE 'no such container'; do
    installation "$both"
    unchanged=contacts inspected=$inspected_error
    run
    expect "an unexpected answer ($inspected_error) about a running application stops the update" 1 'rolled back'
    grep -q 'contacts: the Registry could not say which package runs' "$work/out"
done
