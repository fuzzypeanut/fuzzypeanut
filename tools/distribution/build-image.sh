#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
[[ $# == 3 ]] || { echo 'Usage: build-image.sh IMAGE amd64|arm64 OUTPUT_DIRECTORY' >&2; exit 2; }
image=$1 arch=$2
[[ "$arch" == amd64 || "$arch" == arm64 ]] || exit 2
mkdir -p "$3"
output=$(cd "$3" && pwd -P)
read -r _ context dockerfile < <(awk -v name="$image" '$1 == name { print; exit }' tools/distribution/images.tsv)
revision=$(git rev-parse HEAD)
work=$(mktemp -d "$output/.build.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/source"
git archive "$revision" | tar -xf - -C "$work/source"
awk '
    /^RUN .*cargo |^RUN target=/ {
        sub(/^RUN /, "RUN --mount=type=cache,id=fp-cargo-registry,target=/usr/local/cargo/registry,sharing=locked ")
    }
    {print}
    /^FROM .* AS .*$/ {print "ENV CARGO_BUILD_JOBS=4"}
'  "$work/source/$dockerfile" >"$work/Dockerfile"
args=()
if [[ "$image" == shell ]]; then
    [[ "$(cat "$output/gateway.revision")" == "$revision" ]] || {
        echo 'Build Gateway from the same source revision before building Shell.' >&2
        exit 1
    }
    mkdir "$work/gateway"
    tar -xf "$output/gateway.oci.tar" -C "$work/gateway"
    gateway=$(python3 tools/distribution/describe_image.py "$output/gateway.oci.tar" "$arch")
    args+=(--build-context "fp-gateway=oci-layout://$work/gateway@$gateway" --build-arg FP_GATEWAY_IMAGE=fp-gateway)
fi
export SOURCE_DATE_EPOCH
SOURCE_DATE_EPOCH=$(git log -1 --format=%ct "$revision")
docker buildx build --platform "linux/$arch" --provenance=mode=max --sbom=true \
    --tag "ghcr.io/fuzzypeanut/$image:git-$revision" \
    --output "type=oci,dest=$work/$image.oci.tar,rewrite-timestamp=true" \
    "${args[@]}" --file "$work/Dockerfile" "$work/source/$context"
python3 tools/distribution/describe_image.py "$work/$image.oci.tar" "$arch" >"$work/$image.digest"
printf '%s\n' "$revision" >"$work/$image.revision"
mv "$work/$image.oci.tar" "$work/$image.digest" "$work/$image.revision" "$output/"
