#!/usr/bin/env bash
# Offline regression cases for the GitHub-hosted qualification runner.
set -euo pipefail
source tools/distribution/qualification-images.sh
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
pin=rust@sha256:c0a38f5662afdb298898da1d70b909af4bda4e0acff2dc52aea6360a9b9c6956
printf 'FROM %s AS build\nFROM build AS test\nFROM scratch\n' "$pin" > "$tmp/Dockerfile"
docker() {
    if [[ "$*" == "image inspect $pin" ]]; then [[ "$cached" == yes ]]; return; fi
    [[ "$*" == "pull --quiet $pin" ]] || { echo unexpected >>"$tmp/pulls"; return 1; }
    echo "$pin" >>"$tmp/pulls"
    if (( $(wc -l <"$tmp/pulls") <= failures )); then echo "$error" >&2; return 1; fi
}
sleep() { echo "$1" >>"$tmp/delays"; }

exercise() {
    local cached=$1 failures=$2 error=$3 expected=$4 pulls=$5 delays=$6 status=0
    : >"$tmp/pulls"
    : >"$tmp/delays"
    qualification_bases "$tmp/Dockerfile" 2>"$tmp/log" || status=$?
    [[ "$status" == "$expected" && $(wc -l <"$tmp/pulls") == "$pulls" ]]
    [[ "$(paste -sd, "$tmp/delays")" == "$delays" ]]
    if grep -vxF "$pin" "$tmp/pulls"; then exit 1; fi
}
hub="failed to fetch oauth token: unexpected status from POST request to https://auth.docker.io/token: 403 Forbidden"
manifest="unexpected status code https://registry-1.docker.io/v2/library/rust/manifests/some: 502 Bad Gateway"
exercise yes 9 "$hub" 0 0 ""
exercise no 0 "" 0 1 ""
exercise no 1 "$manifest" 0 2 "2"
exercise no 2 "$hub" 0 3 "2,5"
exercise no 9 "$manifest" 1 3 "2,5"
for refusal in "unauthorized: access denied" "content digest mismatch" \
    "https://registry-1.docker.io/v2/library/rust: 403 Forbidden" "https://another.example/token: 502 Bad Gateway"; do
    exercise no 1 "$refusal" 1 1 ""
done
echo "PASS cached and exact Docker Hub pins, bounded retries, persistent failure, authorization and digest refusal"
