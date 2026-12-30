#!/usr/bin/env bash
# The stable releases that release-smoke.sh updates between (PRD 0095 A-8, A-9), made with the real release.sh and
# test-only keys after promote.sh published 1.0.0: 1.0.0 is withdrawn, and 1.0.1 is promoted from a later development
# release.
#
#   next-stable.sh DESTINATION CANDIDATE DEVELOPMENT PROMOTION WORK
#       DESTINATION holds the published development release CANDIDATE, signed as DEVELOPMENT describes, and 1.0.0.
#       PROMOTION is promote.sh's WORK. Makes WORK/withdrawn/site, 1.0.0 with its packages revoked, and WORK/next/site,
#       1.0.1. Environment: FP_STAGING and FP_PLAIN_HTTP as for release.sh.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
[[ $# == 5 ]] || { sed -n '6,9p' "$0" >&2; exit 2; }
destination=$1 candidate=$2 development=$(realpath "$3") promotion=$(realpath "$4")
[[ "$destination" == localhost:* && "${FP_STAGING:-localhost:5000/fuzzypeanut}" == localhost:* ]] ||
    { echo 'This test writes only to registries on localhost.' >&2; exit 2; }
mkdir -p "$5"
work=$(realpath "$5") repo=$PWD
export FP_RELEASE_ARCHITECTURES=amd64
FP_TRIVY_IMAGE=$(cat "$promotion/clean-scanner") # promote.sh scanned the same image digests with the real scanner.
export FP_TRIVY_IMAGE
oras() {
    docker run --rm --network host --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$work:$work" -w "$work" \
        "$(sed -n 's/^oras_image=//p' "$repo/tools/distribution/release.sh")" "$@"
}
http=()
[[ "${FP_PLAIN_HTTP:-0}" != 1 ]] || http=(--plain-http)

# promote.sh ends with later releases under source:stable.
oras tag "${http[@]}" "$destination/source:1.0.0" stable >/dev/null
install -d -m 700 "$work/index-only" "$work/index-only/index"
cp "$promotion/keys/index/index.key" "$work/index-only/index/"
FP_RELEASE_KEYS=$work/index-only bash tools/distribution/release.sh revoke "$destination" "$(date -u +%s)" \
    "$promotion/official.json" "$work/withdrawn" 1.0.0 'Does not start'

# A release after 1.0.0 needs a candidate with higher versions of all seven applications. A development release cannot
# have them yet: the Registry refuses Calendar 1.0.1-dev.N, whose range for Contacts names 1.0.0-dev.1 (PRD 0095 R-3). So
# a throwaway checkout raises them during the promotion instead. Everything else in it is the committed release.sh.
git worktree add -q --detach "$work/checkout" HEAD
trap 'git worktree remove --force "$work/checkout"' EXIT
sed -Ei '/@suite/s/ 1\.0\.0$/ 1.0.1/' "$work/checkout/tools/distribution/images.tsv"
sed -i 's/^    return match\[1\]$/    return {"1.0.0": "1.0.1"}[match[1]]/' "$work/checkout/tools/distribution/promote.py"
sed -i 's|git show "$revision:tools/distribution/images.tsv"|cat tools/distribution/images.tsv|' "$work/checkout/tools/distribution/release.sh"
[[ "$(git -C "$work/checkout" diff --numstat | awk '{ printf "%s ", $1 }')" == '7 1 1 ' ]] ||
    { git -C "$work/checkout" diff >&2; echo 'FAIL the application versions were not raised' >&2; exit 1; }

oras pull "${http[@]}" -o "$work/candidate" "$destination/source:dev.${candidate##*-dev.}" >/dev/null
# A test record, as in promote.sh.
jq -n --arg candidate "$candidate" --arg digest "sha256:$(sha256sum "$work/candidate/site/suite.json" | cut -d' ' -f1)" '
    {outcome: "passed", candidate: $digest, evidence: ["https://example.org/dry-run"]} as $passed |
    {schemaVersion: 1, version: "1.0.1", candidate: {version: $candidate, digest: $digest},
     gates: ([range(1; 9) | {key: "G-\(.)", value: $passed}] | from_entries |
         .["G-9"] = $passed + {outcome: "approved", by: "dry-run", date: "2026-01-01"})}' >"$work/1.0.1.json"
# shellcheck source=tools/distribution/tests/office-output.sh
source tools/distribution/tests/office-output.sh
office_outputs "$work" 1.0.1 "$candidate" "sha256:$(sha256sum "$work/candidate/site/suite.json" | cut -d' ' -f1)"
FP_RELEASE_KEYS=$promotion/keys bash "$work/checkout/tools/distribution/release.sh" promote "$destination" "$work/1.0.1.json" \
    "$development" "$promotion/official.json" "$work/next"
jq -e '[.plugins[].versions] | length == 7 and all([.[] | {version, revoked}] ==
    [{version: "1.0.1", revoked: false}, {version: "1.0.0", revoked: true}])' "$work/next/site/index.json" >/dev/null ||
    { jq -c '.plugins[].versions[] | {version, revoked}' "$work/next/site/index.json" >&2; exit 1; }
rm -rf "$work"/*/layouts
docker image rm --no-prune "$FP_TRIVY_IMAGE" >/dev/null
echo 'PASS 1.0.0 is withdrawn, and 1.0.1 is promoted with all seven applications at 1.0.1 and the withdrawn versions still revoked'
