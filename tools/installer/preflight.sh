#!/usr/bin/env bash
set -euo pipefail
[[ $# == 6 || ( $# == 7 && ${7:-} == --require-settings ) ]] || { echo 'Usage: fp.sh preflight MANIFEST SIGNATURE RELEASE_KEY ARCH PACKAGE_DIRECTORY PUBLISHER_TRUST [--require-settings]' >&2; exit 2; }
directory=$(cd "$(dirname "$0")" && pwd -P)
[[ -d "$5/blobs" && -f "$6" ]] ||
    { echo 'A complete local package bundle and an independently approved Registry trust file are required.' >&2; exit 1; }
bundle=$(realpath "$5")
trust=$(realpath "$6")
tool=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
docker compose version >/dev/null
plan=$(bash "$directory/plan.sh" "$1" "$2" "$3" "$4") || exit 1
operations=$(docker run -i --pull never --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
    --user "$(id -u):$(id -g)" --mount "type=bind,source=$directory,target=/tools,readonly" \
    --mount "type=bind,source=$bundle,target=/bundle,readonly" "$tool" python -B /tools/bundle.py /bundle <<<"$plan") ||
    { echo 'Could not validate the complete local application bundle.' >&2; exit 1; }
{
    IFS=$'\t' read -r architecture registry
    host=$(docker info --format '{{.OSType}}/{{.Architecture}}')
    case "$host:$architecture" in linux/x86_64:amd64|linux/amd64:amd64|linux/aarch64:arm64|linux/arm64:arm64) ;;
        *) echo "Docker platform $host does not match Linux $architecture." >&2; exit 1 ;;
    esac
    while IFS=$'\t' read -r kind name value; do
        if [[ "$kind" == image ]]; then
            platform=$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$value") ||
                { echo "Missing local image for $name. Load the approved suite artifacts first." >&2; exit 1; }
            [[ "$platform" == "linux/$architecture" ]] ||
                { echo "Image for $name has the wrong platform." >&2; exit 1; }
        else
            actual=$(docker run --pull never --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
                --user "$(id -u):$(id -g)" --mount "type=bind,source=$bundle,target=/bundle,readonly" \
                --mount "type=bind,source=$trust,target=/trust.json,readonly" "$registry" \
                verify-package "/bundle/$name.json" /trust.json /bundle/blobs "$architecture" "${@:7}") ||
                { echo "Registry rejected the signed package for $name." >&2; exit 1; }
            [[ "$actual" == "$value" ]] || { echo "Registry candidate mismatch for $name." >&2; exit 1; }
        fi
    done
} <<<"$operations"
echo 'Preflight verified all seven packages and the local image inventory. No services were started.'
