#!/usr/bin/env bash
# The order in which suite.sh update changes the trusted publisher keys (PRD 0095 R-17, A-12): the installer's own
# update and the real release.py against a stand-in Registry, which refuses the trust transitions the real one
# refuses and records which keys are active at each step.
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
source <(extract tools/installer/suite.sh update; extract tools/installer/release.sh release_py
    extract tools/installer/release.sh release_trust)
declare -F update release_py release_trust >/dev/null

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
for name in quiesce import_images operator start_platform reconcile_applications secure_packages index_fingerprint \
    secure_sources configure_source directory require_images; do eval "$name() { :; }"; done
architecture() { echo amd64; }
installer_revision() { echo 1.0.1; }
installed_apps() { printf '%s\n' "${apps[@]}"; }
installed_version() { cat "$state/active/$1"; }
source_version() { if [[ " $unchanged " == *" $1 "* ]]; then echo 1.0.0; else echo 1.0.1; fi; }
replacement_plan() { echo '{}'; }
backup() { mkdir -p "$1"; }
rollback_update() { echo 'rolled back' >>"$work/log"; }
release_fetch() {
    mkdir -p "$1/verified-plan"
    jq -n --arg digest "$pinned" '{activation: [{application: "contacts", digest: $digest}, {application: "files", digest: "new"}]}' \
        >"$1/verified-plan/plan.json"
}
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
      inspect-execution) echo '{"candidate":"old"}' ;;
      *) echo "unexpected: registry $*" >&2; return 1 ;;
    esac
}
replace_applications() {
    echo "replacing with $(active)" >>"$work/log"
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
    unchanged='' interrupted='' pinned=new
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
expect 'a key the administrator already revoked in the Shell is never trusted again' \
    0 'trust B,C;replacing with B,C;replaced'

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
