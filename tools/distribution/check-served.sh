#!/usr/bin/env bash
# What the public Pages site serves (PRD 0095 R-5). Needs curl and jq, no credential and no key.
#
#   check-served.sh first-publication [URL]
#       Succeeds only if the site has no index at all. A release run may declare itself the first publication only then:
#       that option skips the comparison with the last stable release and the revocations that carry forward.
#   check-served.sh expiry [URL]
#       Fails if an index that is served expires in less than 20 days. The weekly signing leaves at least 23, so this
#       reports a signing that failed, or that still waits for an approval, while installations still accept the index.
#   check-served.sh dev-tag TAG [URL]
#       Prints the published tag of the development tree that a deployment must serve: TAG (dev.N), or without one the
#       release that is served now. A tag older than the served index is refused, because installations would answer
#       INDEX_ROLLBACK. That happens when an earlier run's deployment is run again.
#   check-served.sh serial TREE [URL]
#       Prints the serial of the index that is served below TREE (dev or stable), or nothing if there is none. release.sh
#       takes it as FP_DEV_SERIAL or FP_STABLE_SERIAL and refuses a registry that offers an older tree.
#
# URL is https://fuzzypeanut.github.io/fuzzypeanut/. FP_PLAIN_HTTP=1 is for the test alone.
set -euo pipefail
fail() { printf 'check-served.sh: %s\n' "$*" >&2; exit 1; }
tag=
if [[ "${1:-}" == dev-tag && $# -ge 2 ]]; then
    tag=$2
    set -- "$1" "${@:3}"
    [[ -z "$tag" || "$tag" =~ ^dev\.[1-9][0-9]*$ ]] || fail "$tag is not dev.N"
fi
if [[ "${1:-}" == serial && $# -ge 2 ]]; then
    tag=$2
    set -- "$1" "${@:3}"
    [[ "$tag" == dev || "$tag" == stable ]] || fail "$tag is not dev or stable"
fi
[[ $# == 1 || $# == 2 ]] || fail 'Usage: check-served.sh first-publication|expiry [URL], dev-tag TAG [URL], or serial TREE [URL]'
url=${2:-https://fuzzypeanut.github.io/fuzzypeanut/}
protocol='=https'
[[ "${FP_PLAIN_HTTP:-0}" != 1 ]] || protocol='=http'
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

# The serial in the index of TREE that served has fetched.
serial_of() { jq -er '.source.serial | select(type == "number")' "$work/$1.json" || fail "$url$1/index.json has no serial"; }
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
    dev-tag)
        if ! served dev; then
            [[ -n "$tag" ]] || fail 'No development release is served yet, so there is none to keep'
            echo "$tag"
            exit 0
        fi
        # An index is published as source:dev.SERIAL, by a release and by a re-signing.
        serial=$(serial_of dev)
        [[ -z "$tag" ]] || (( ${tag#dev.} >= serial )) || fail "dev.$serial is served already; $tag is older and does not replace it"
        echo "${tag:-dev.$serial}"
        ;;
    serial)
        [[ -n "$tag" ]] || fail 'Usage: check-served.sh serial TREE [URL]'
        ! served "$tag" || serial_of "$tag"
        ;;
    *) fail "Unknown check: $1" ;;
esac
