#!/usr/bin/env bash
# check-pin-versions.sh against changed copies of the suite manifest. Needs bash and jq, no network.
set -euo pipefail
cd "$(dirname "$0")/../../.."
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
main=compat/suite.json
change() { jq "$1" "$main" >"$work/suite.json"; }
check() { FP_SUITE_MANIFEST="$work/suite.json" bash tools/distribution/check-pin-versions.sh "$main" >"$work/out" 2>&1; }
refused() { if check; then echo "Accepted: $1" >&2; exit 1; fi; }
files='(.components[] | select(.id == "org.fuzzypeanut.files"))'
other=1111111111111111111111111111111111111111

change .
check
change "$files.commit = \"$other\""
refused 'the same version at another commit'
grep -q "^org.fuzzypeanut.files .* and $other here$" "$work/out"
[[ $(grep -c '^org.fuzzypeanut' "$work/out") == 1 ]]
change "$files.commit = \"$other\" | $files.version = \"99.0.0\""
check
change "$files.version = \"99.0.0\""
check
change "(.components[] | select(.image == \"fp-auth\")).commit = \"$other\""
check
change '.components = []'
refused 'a manifest without applications'
change "del($files.commit)"
refused 'an application without a commit'
printf '{' >"$work/suite.json"
refused 'a broken manifest'
echo 'PASS the pin check accepts new versions and refuses a version with two commits'
