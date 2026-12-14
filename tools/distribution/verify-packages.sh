#!/usr/bin/env bash
set -euo pipefail
[[ $# == 5 ]] || {
    echo 'Usage: verify-packages.sh REGISTRY_IMAGE ARCH PACKAGE_DIRECTORY TRUST_FILE OCI_DIRECTORY' >&2
    exit 2
}
registry=$1 arch=$2
[[ "$registry" =~ ^[a-zA-Z0-9./:_-]+@sha256:[a-f0-9]{64}$ && ( "$arch" == amd64 || "$arch" == arm64 ) ]] || exit 2
packages=$(realpath "$3")
trust=$(realpath "$4")
oci=$(realpath "$5")
work=$(mktemp)
trap 'rm -f -- "$work"' EXIT
for app in contacts calendar mail documents spreadsheets presentations files; do
    manifest="$packages/$app.json"
    id="org.fuzzypeanut.$app"
    digest=$(cat "$oci/$app.digest")
    [[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]]
    version=$(jq -er --arg id "$id" --arg digest "$digest" --arg repo "ghcr.io/fuzzypeanut/$app" '
        select(.id == $id and (.services | length) == 1
               and .services[0].image.repository == $repo and .services[0].image.digest == $digest)
        | .version' "$manifest")
    # The Registry runs natively and checks ARCH's image in each package: a multi-architecture image index
    # (the release workflow) is verified for each target architecture on one runner.
    candidate=$(docker run --rm --pull never --network none --read-only --cap-drop ALL \
        --security-opt no-new-privileges \
        --mount "type=bind,source=$packages,target=/packages,readonly" \
        --mount "type=bind,source=$trust,target=/trust.json,readonly" \
        "$registry" verify-package "/packages/$app.json" /trust.json /packages/blobs "$arch")
    [[ "$candidate" =~ ^sha256:[a-f0-9]{64}$ ]]
    jq -cn --arg app "$app" --arg version "$version" --arg digest "$candidate" \
        '{($app):{version:$version,digest:$digest}}' >>"$work"
done
jq -s add "$work"
