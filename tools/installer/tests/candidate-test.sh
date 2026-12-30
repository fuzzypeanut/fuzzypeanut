#!/usr/bin/env bash
# release-smoke.sh with FP_TEST_CANDIDATE runs an install.sh only if the suite.json of the given digest names it.
# Needs no Docker: the script stops at the fixture's install.sh, which only leaves a mark.
set -Eeuo pipefail
harness=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/bin" "$work/tree" "$work/tmp"
printf '#!/bin/sh\necho amd64\n' >"$work/bin/docker"
chmod +x "$work/bin/docker"
printf 'touch "%s/ran"\nexit 7\n' "$work" >"$work/tree/install.sh"
digest() { printf 'sha256:%s' "$(sha256sum "$1" | cut -d' ' -f1)"; }
# NAME, whether install.sh must run, the message of a refusal, and the digest that is asked for.
check() {
    local name=$1 runs=$2 message=$3 candidate=$4 status=0 ran=no
    rm -f "$work/ran"
    PATH="$work/bin:$PATH" TMPDIR=$work/tmp FP_TARGET=compose FP_RELEASE_URL="file://$work/tree/" FP_HOME="$work/home" FP_EVIDENCE="$work/evidence" \
        FP_TEST_REFUSALS='' FP_TEST_BROWSER_IMAGE=none FP_TEST_CANDIDATE=$candidate bash "$harness/release-smoke.sh" >"$work/log" 2>&1 || status=$?
    [[ ! -e "$work/ran" ]] || ran=yes
    [[ $status != 0 && $ran == "$runs" ]] && grep -qF "$message" "$work/log" ||
        { cat "$work/log"; echo "FAIL $name: install.sh ran: $ran, exit $status" >&2; exit 1; }
    echo "PASS $name"
}
revision=$(git -C "$harness" rev-parse HEAD)
suite() { jq -n --arg digest "$1" --arg revision "${2:-$revision}" '{revision: $revision, installer: {"install.sh": $digest}}' >"$work/tree/suite.json"; }
suite "$(digest "$work/tree/install.sh")"
check 'the install.sh that suite.json names runs' yes '' "$(digest "$work/tree/suite.json")"
check 'another suite.json than the one asked for is refused before its install.sh runs' no 'does not have the digest' "sha256:$(printf '%064d' 0)"
suite "$(digest "$work/tree/install.sh")" "$(printf '%040d' 0)"
check 'the tests of another revision than the candidate are refused' no 'the revision of the candidate' "$(digest "$work/tree/suite.json")"
suite "$(digest "$work/tree/install.sh")"
echo '# changed' >>"$work/tree/install.sh"
check 'an install.sh that suite.json does not name is refused before it runs' no 'is not the one that suite.json names' "$(digest "$work/tree/suite.json")"
echo '{}' >"$work/tree/suite.json"
check 'a suite.json that names no install.sh is refused' no 'suite.json names no install.sh' "$(digest "$work/tree/suite.json")"
