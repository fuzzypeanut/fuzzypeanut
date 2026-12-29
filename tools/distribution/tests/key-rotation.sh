#!/usr/bin/env bash
# Rotation and revocation of the release keys (PRD 0040 increment 6: R-11, A-40 to A-44), run by the release workflow's
# pull-request dry-run on its release N, with test-only keys generated here. It follows docs/release-keys.md with the
# same tools the owner uses (release-keys.py), stages further releases with release.sh exactly as the publish job
# does, builds each installation's publisher trust with the released installer's own release.py, and checks every
# package and index with the release's Registry. Nothing here is a release key.
#
#   key-rotation.sh ARTIFACTS RELEASE OFFICIAL KEYS N WORK
#
# ARTIFACTS: the build matrix outputs; RELEASE: the dry-run's `release.sh stage` output for N; OFFICIAL: the
# official-release.json it was staged with; KEYS: its test keys (publisher/publisher.key, index/index.key); WORK: a
# new private directory for the further test keys and releases. Writes WORK/revoked-index.json, release N's index
# with N's versions revoked (case 4), for the released installer's refusal phase.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
[[ $# == 6 && "$5" =~ ^[1-9][0-9]*$ ]] || { sed -n '8,14p' "$0" >&2; exit 2; }
artifacts=$(realpath "$1") release=$(realpath "$2") official=$(realpath "$3") keys=$(realpath "$4") n=$5
install -d -m 700 "$6"
work=$(realpath "$6")
python_image=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
registry=localhost:5000/fuzzypeanut/registry@$(awk '$1 == "registry" { print $3 }' "$release/images.txt")
results=$work/key-rotation.txt
mounts=(-v "$PWD:/repo:ro" -v "$work:$work" -v "$release:$release:ro" -v "$keys:$keys:ro")

pass() { printf 'PASS %s\n' "$*" | tee -a "$results"; }
py() { docker run --rm --network none --user "$(id -u):$(id -g)" "${mounts[@]}" -w /repo "$python_image" python -B "$@"; }
keytool() { py tools/distribution/release-keys.py "$@"; }
verify() {
    docker run --rm --pull never --network none --read-only --cap-drop ALL --user "$(id -u):$(id -g)" "${mounts[@]}" \
        "$registry" "$@"
}
# Runs a command that must fail and print EXPECTED.
refused() {
    local expected=$1 output
    shift
    if output=$("$@" 2>&1); then echo "Accepted, expected $expected: $*" >&2; exit 1; fi
    [[ "$output" == *"$expected"* ]] || { echo "Expected $expected, got: $output" >&2; exit 1; }
}
# The installation's publisher trust that the released installer (release.py trust) writes from OFFICIAL, starting
# from the trust file EARLIER (an installation's current trust) or from none (a new installation).
installer_trust() {
    local official=$1 earlier=${2:-} owner
    owner=$(mktemp -d "$work/owner.XXXXXX")
    mkdir "$owner/operator"
    [[ -z "$earlier" ]] || cp "$earlier" "$owner/operator/publisher-trust.json"
    docker run --rm --network none -v "$owner:/owner" -v "$official:/official.json:ro" \
        -v "$PWD/tools/installer/release.py:/release.py:ro" "$python_image" python -B /release.py trust
    docker run --rm --network none -v "$owner:/owner" --entrypoint cat "$python_image" /owner/operator/publisher-trust.json
}
# The signed manifest of PLUGIN's version that is not revoked, in the release tree SITE.
manifest() {
    printf '%s/blobs/sha256/%s' "$1" "$(jq -r --arg id "org.fuzzypeanut.$2" '.plugins[] | select(.id == $id) |
        .versions[] | select(.revoked | not) | .manifest.digest | ltrimstr("sha256:")' "$1/index.json")"
}
# Stages release M with the key directory KEYS, OFFICIAL and the previous release tree PREVIOUS, as the publish job.
stage() {
    local m=$1 stage_keys=$2 stage_official=$3 previous=$4
    FP_RELEASE_KEYS=$stage_keys FP_PREVIOUS_SOURCE=$previous \
        bash tools/distribution/release.sh stage "$artifacts" "$m" "$stage_official" "$work/release-$m" | tee "$work/stage-$m.log"
    # The merged image layouts are not needed further; the runner's disk holds the release and four more.
    rm -rf "$work/release-$m/layouts"
}
base() { awk -v name="$1" '$1 == name { print $5; exit }' tools/distribution/images.tsv; }

# Test-only keys: B, a new publisher key, and I2, a new index key. A and I1 are the dry-run's.
install -d -m 700 "$work/new"
docker run --rm --network none --user "$(id -u):$(id -g)" -v "$work/new:/keys" "$python_image" sh -ec '
    umask 077
    openssl genpkey -algorithm ED25519 -out /keys/publisher-b.key
    openssl genpkey -algorithm ED25519 -out /keys/index-2.key'
a=$keys/publisher/publisher.key i1=$keys/index/index.key b=$work/new/publisher-b.key i2=$work/new/index-2.key
first=$(jq -r .publisher.keyId "$official")
second=org.fuzzypeanut.release-2

# The committed official-release.json at each step of docs/release-keys.md.
cp "$official" "$work/overlap.json"
keytool add-publisher "$work/overlap.json" "$b" "$second"
cp "$work/overlap.json" "$work/signing-b.json"
keytool sign-with "$work/signing-b.json" "$second"
cp "$work/signing-b.json" "$work/without-a.json"
keytool remove-publisher "$work/without-a.json" "$first"
refused 'is the signing key' keytool remove-publisher "$work/without-a.json" "$second"
cp "$work/without-a.json" "$work/index-2.json"
keytool index-key "$work/index-2.json" "$i2" org.fuzzypeanut.index-2
# Revocation of A: the new key signs at once and A leaves the committed trust in the same change, with no overlap.
cp "$official" "$work/revoke-a.json"
keytool add-publisher "$work/revoke-a.json" "$b" "$second"
keytool sign-with "$work/revoke-a.json" "$second"
keytool revoke-publisher "$work/revoke-a.json" "$first"
[[ "$(jq -c .revokedPublishers "$work/revoke-a.json")" == "[\"$first\"]" ]]

# The publish job's keys at each step, written by write-keys.sh from the environment's secrets: A in
# FP_RELEASE_PUBLISHER_KEY and B waiting in FP_RELEASE_PUBLISHER_KEY_NEXT; the committed signing key picks one.
secrets() {
    PUBLISHER_KEY=$(cat "$2") PUBLISHER_KEY_NEXT=$(cat "$3") INDEX_KEY=$(cat "$4") \
        bash tools/distribution/write-keys.sh "$work/$1.json" "$work/keys-$1" >/dev/null
}
secrets overlap "$a" "$b" "$i1"
secrets signing-b "$a" "$b" "$i1"
secrets index-2 "$a" "$b" "$i2"
secrets revoke-a /dev/null "$b" "$i1"
cmp "$work/keys-overlap/publisher/publisher.key" "$a"
cmp "$work/keys-signing-b/publisher/publisher.key" "$b"
cmp "$work/keys-revoke-a/publisher/publisher.key" "$b"
refused 'No release publisher secret holds the signing key' env PUBLISHER_KEY="$(cat "$a")" INDEX_KEY="$(cat "$i1")" \
    bash tools/distribution/write-keys.sh "$work/signing-b.json" "$work/keys-refused"

# 1. Rotation, the overlap release: still signed with A, it commits B beside A, and installations trust both.
stage $((n + 10)) "$work/keys-overlap" "$work/overlap.json" "$release/site"
jq -e '[.plugins[].versions[] | select(.revoked)] | length == 0' "$work/release-$((n + 10))/site/index.json" >/dev/null
installer_trust "$official" >"$work/trust-before.json"
installer_trust "$work/overlap.json" "$work/trust-before.json" >"$work/trust-overlap.json"
jq -e --arg a "$first" --arg b "$second" '.[$a].status == "active" and .[$b].status == "active" and length == 2' \
    "$work/trust-overlap.json" >/dev/null
# The next release is signed with B (the secret is replaced and B made the signing key); A stays trusted.
stage $((n + 11)) "$work/keys-signing-b" "$work/signing-b.json" "$work/release-$((n + 10))/site"
signed_a=$(manifest "$release/site" contacts)
signed_b=$(manifest "$work/release-$((n + 11))/site" contacts)
[[ "$(jq -r .integrity.keyId "$signed_a")" == "$first" && "$(jq -r .integrity.keyId "$signed_b")" == "$second" ]]
verify verify-signature "$signed_a" "$work/trust-overlap.json" >/dev/null
verify verify-signature "$signed_b" "$work/trust-overlap.json" >/dev/null
refused PUBLISHER_UNTRUSTED verify verify-signature "$signed_b" "$work/trust-before.json"
jq -e '[.plugins[].versions[] | select(.revoked)] | length == 0' "$work/release-$((n + 11))/site/index.json" >/dev/null
pass "A-40: during the overlap an installation trusts both keys: a package signed with the old key and one signed with the new key are both admitted, and the overlap release revokes nothing; without the overlap the new key's package is refused (PUBLISHER_UNTRUSTED)"

# 2. The old key removed: the installation's trust keeps A, revoked, and A's package is refused.
installer_trust "$work/without-a.json" "$work/trust-overlap.json" >"$work/trust-after.json"
jq -e --arg a "$first" --arg b "$second" '.[$a].status == "revoked" and .[$b].status == "active"' \
    "$work/trust-after.json" >/dev/null
installer_trust "$work/without-a.json" >"$work/trust-new-installation.json"
jq -e --arg a "$first" '.[$a] == null and length == 1' "$work/trust-new-installation.json" >/dev/null
refused PUBLISHER_UNTRUSTED verify verify-signature "$signed_a" "$work/trust-after.json"
refused PUBLISHER_UNTRUSTED verify verify-signature "$signed_a" "$work/trust-new-installation.json"
verify verify-signature "$signed_b" "$work/trust-after.json" >/dev/null
refused 'does not match the public key committed' keytool check "$work/without-a.json" "$a" "$i1"
pass 'A-41: after the old key is removed from the committed trust, the installation holds it revoked and a package it signed is refused (PUBLISHER_UNTRUSTED), on an updated and on a new installation; the new key still admits, and the old secret can no longer publish'

# 3. A new index key: its index is refused with INDEX_KEY_MISMATCH against the fingerprint installations have, and
# verifies against the fingerprint the new release's installer carries, which suite.sh update configures.
# The description must name the last release, or the new one would silently lose the revoked versions. The refused
# attempt has a number of its own, because it has already staged its images.
FP_RELEASE_KEYS=$work/keys-index-2 FP_PREVIOUS_SOURCE=$work/release-$((n + 11))/site refused \
    'its revoked versions cannot be carried forward' \
    bash tools/distribution/release.sh stage "$artifacts" "$((n + 14))" "$work/index-2.json" "$work/refused-$((n + 14))"
rm -rf "$work/refused-$((n + 14))"
for name in suite index; do cp "$work/release-$((n + 11))/site/$name.json" "$work/last-$name.json"; done
keytool previous "$work/index-2.json" "$work/last-suite.json" "$work/last-index.json"
stage $((n + 12)) "$work/keys-index-2" "$work/index-2.json" "$work/release-$((n + 11))/site"
installed=$(keytool fingerprint "$work/without-a.json")
carried=$(keytool fingerprint "$work/index-2.json")
[[ "$installed" != "$carried" ]]
index=$work/release-$((n + 12))/site/index.json
refused INDEX_KEY_MISMATCH verify verify-index "$index" "$installed"
verify verify-index "$index" "$carried" >/dev/null
mkdir "$work/bundle"
tar -xzf "$work/release-$((n + 12))/site/fuzzypeanut-installer.tar.gz" -C "$work/bundle" tools/installer/official-release.json
[[ "$(jq -r .source.indexKeyFingerprint "$work/bundle/tools/installer/official-release.json")" == "$carried" ]]
pass "A-42: an index signed with a new index key is refused with INDEX_KEY_MISMATCH against the installed fingerprint and verifies against the new one, which the new release's installer carries"

# 4. Revocation of A: the next release, signed with B, lists release N's versions, signed with A, as revoked.
stage $((n + 13)) "$work/keys-revoke-a" "$work/revoke-a.json" "$release/site"
index=$work/release-$((n + 13))/site/index.json
fingerprint=$(keytool fingerprint "$work/revoke-a.json")
for app in contacts calendar mail documents spreadsheets presentations files; do
    old=$(base "$app")-dev.$n
    jq -e --arg id "org.fuzzypeanut.$app" --arg old "$old" '.plugins[] | select(.id == $id) | .versions[] |
        select(.version == $old) | .revoked and .revokedReason == "signed by a withdrawn publisher key"' "$index" >/dev/null
    refused VERSION_REVOKED verify verify-index "$index" "$fingerprint" --select "org.fuzzypeanut.$app" "$old"
    verify verify-index "$index" "$fingerprint" --select "org.fuzzypeanut.$app" "$(base "$app")-dev.$((n + 13))" >/dev/null
done
# An update must still derive the new approvals from the signed index verified
# above. The withdrawn releases' manifests are not in this site's blob store.
owner=$(mktemp -d "$work/owner.XXXXXX")
mkdir "$owner/operator"
docker run --rm --network none -v "$owner:/owner" -v "${index%/*}:/release:ro" \
    -v "$work/revoke-a.json:/official.json:ro" -v "$PWD/tools/installer/release.py:/release.py:ro" \
    "$python_image" python -B /release.py approvals "$(id -u)"
for app in contacts calendar mail documents spreadsheets presentations files; do
    jq -e --slurpfile manifest "$(manifest "${index%/*}" "$app")" \
        '.grants == [$manifest[0].permissions.requests[].id] and .frontend == ($manifest[0] | has("frontend"))' \
        "$owner/operator/$app-approval.json" >/dev/null
done
pass 'A-43: installer approvals use the active manifest of every application despite retained revoked versions'
cp "$index" "$work/revoked-index.json"
pass "A-43: revoking the publisher key marks every version it signed revoked in the next release's index, and selecting one is refused with VERSION_REVOKED; the new release's versions select"
echo "PASS rotation and revocation of the release keys (test-only keys, release $n)" | tee -a "$results"
