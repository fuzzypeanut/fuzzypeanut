#!/usr/bin/env bash
# What the public Pages site serves (PRD 0095 R-5). Needs curl and jq, no credential and no key.
#
#   check-served.sh first-publication [URL]
#       Succeeds only if the site has no index at all. A release run may declare itself the first publication only then:
#       that option skips the comparison with the last stable release and the revocations that carry forward.
#   check-served.sh expiry [URL]
#       Fails if an index that is served expires in less than 20 days. The weekly signing leaves at least 23, so this
#       reports a signing that failed, or that still waits for an approval, while installations still accept the index.
#
# URL is https://fuzzypeanut.github.io/fuzzypeanut/. FP_PLAIN_HTTP=1 is for the test alone.
set -euo pipefail
fail() { printf 'check-served.sh: %s\n' "$*" >&2; exit 1; }
[[ $# == 1 || $# == 2 ]] || fail 'Usage: check-served.sh first-publication|expiry [URL]'
url=${2:-https://fuzzypeanut.github.io/fuzzypeanut/}
protocol='=https'
[[ "${FP_PLAIN_HTTP:-0}" != 1 ]] || protocol='=http'
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

# served TREE: 0 with the index in $work/TREE.json, 1 if the site has none. Any other answer stops the check.
served() {
    local status
    status=$(curl --proto "$protocol" --max-redirs 0 --max-time 60 --retry 3 -sS -o "$work/$1.json" -w '%{http_code}' \
        "${url%/}/$1/index.json?check=$(date +%s)") || fail "$url$1/index.json cannot be read"
    case "$status" in
        200) return 0 ;;
        404) return 1 ;;
        *) fail "$url$1/index.json answered $status" ;;
    esac
}

case "$1" in
    first-publication)
        for tree in dev stable; do
            ! served "$tree" || fail "$url$tree/ already serves a release, so this is not the first publication. Leave the option out"
        done
        echo 'The site serves no release yet'
        ;;
    expiry)
        late=0
        for tree in dev stable; do
            if ! served "$tree"; then echo "$tree: no release is served"; continue; fi
            days=$(jq -er '(.source.expiresAt | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601) - now | . / 86400 | floor' "$work/$tree.json") ||
                fail "$url$tree/index.json has no readable expiry"
            if (( days < 20 )); then
                late=1
                echo "::error title=The $tree index was not signed again::It expires in $days days. Then nothing can be installed or updated from it. Look for a weekly signing that failed or waits for an approval."
            else
                echo "$tree: the index expires in $days days"
            fi
        done
        exit "$late"
        ;;
    *) fail "Unknown check: $1" ;;
esac
