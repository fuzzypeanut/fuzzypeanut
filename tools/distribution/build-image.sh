#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
[[ $# == 3 ]] || { echo 'Usage: build-image.sh IMAGE amd64|arm64 OUTPUT_DIRECTORY' >&2; exit 2; }
image=$1 arch=$2
[[ "$arch" == amd64 || "$arch" == arm64 ]] || exit 2
mkdir -p "$3"
output=$(cd "$3" && pwd -P)
read -r _ context dockerfile frontend _ < <(awk -v name="$image" '$1 == name { print; exit }' tools/distribution/images.tsv)
revision=$(git rev-parse HEAD)
work=$(mktemp -d "$output/.build.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
# @suite images build directly from a fresh, verified standalone checkout.
# Never substitute a contributor checkout or an in-tree application.
source_url=https://github.com/fuzzypeanut/fuzzypeanut source_revision=$revision
# shellcheck source=tools/installer/components.sh
source tools/installer/components.sh
notice_args=()
if [[ "$context" == @suite ]]; then
    override="FP_COMPONENT_DIR_${image^^}"
    unset "${override//-/_}"
    tree=$(XDG_CACHE_HOME="$work/pins" component_source "$image")
    source_url=$(component_pin "$image" repository) source_revision=$(component_pin "$image" commit)
    component=$image context=.
    notice_args=(--standalone)
    echo "$image: building $source_url at $source_revision (compat/suite.json)"
else
    if component_pin "$image" repository >/dev/null; then
        echo "$image: a pinned component requires an @suite build context." >&2
        exit 1
    fi
    component=$(basename "$(dirname "$dockerfile")")
    tree="$work/source"
    mkdir "$tree"
    git archive "$revision" | tar -xf - -C "$tree"
fi
# The image's license notice bundle (PRD 0061 N-1 to N-5), from the same source tree and locked dependencies.
configs=()
[[ "$frontend" == - ]] || IFS=, read -ra configs <<<"$frontend"
bash tools/distribution/notices.sh "${notice_args[@]}" "$tree" "$component" "$arch" "$work/notices" \
    "${configs[@]}"
awk '
    /^RUN .*cargo |^RUN target=/ {
        sub(/^RUN /, "RUN --mount=type=cache,id=fp-cargo-registry,target=/usr/local/cargo/registry,sharing=locked ")
    }
    {print}
    /^FROM .* AS .*$/ {print "ENV CARGO_BUILD_JOBS=4"}
'  "$tree/$dockerfile" >"$work/Dockerfile"
# The bundle is added to the final stage as files; the runtime image gains no tooling.
printf 'COPY --from=fp-notices / /usr/share/licenses/fuzzypeanut/%s/\n' "$image" >>"$work/Dockerfile"
# Verify the archive in isolation, with only that image and the inspector mounted.
describe_image() {
    local archive=$1
    shift
    docker run --rm --network none -v "$archive:/image.tar:ro" \
        -v "$PWD/tools/distribution/describe_image.py:/describe_image.py:ro" \
        python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7 \
        python -I /describe_image.py /image.tar "$@"
}
args=(--build-context "fp-notices=$work/notices")
if [[ "$image" == shell ]]; then
    [[ "$(cat "$output/gateway.revision")" == "$revision" ]] || {
        echo 'Build Gateway from the same source revision before building Shell.' >&2
        exit 1
    }
    mkdir "$work/gateway"
    tar -xf "$output/gateway.oci.tar" -C "$work/gateway"
    gateway=$(describe_image "$output/gateway.oci.tar" "$arch")
    args+=(--build-context "fp-gateway=oci-layout://$work/gateway@$gateway" --build-arg FP_GATEWAY_IMAGE=fp-gateway)
fi
export SOURCE_DATE_EPOCH
SOURCE_DATE_EPOCH=$(git log -1 --format=%ct "$revision")
# Every image says what it is (PRD 0040 R-7): no image of this repository is a production release.
docker buildx build --platform "linux/$arch" --provenance=mode=max --sbom=true \
    --label "org.opencontainers.image.description=FuzzyPeanut $image: development release, not for production" \
    --label "org.opencontainers.image.source=$source_url" \
    --label "org.opencontainers.image.revision=$source_revision" --label org.opencontainers.image.licenses=Apache-2.0 \
    --tag "ghcr.io/fuzzypeanut/$image:git-$revision" \
    --output "type=oci,dest=$work/$image.oci.tar,rewrite-timestamp=true" \
    "${args[@]}" --file "$work/Dockerfile" "$tree/$context"
describe_image "$work/$image.oci.tar" "$arch" "$source_revision" >"$work/$image.digest"
printf '%s\n' "$revision" >"$work/$image.revision"
tar --sort=name --owner=0 --group=0 --numeric-owner --mtime="@$SOURCE_DATE_EPOCH" -cf "$work/$image.notices.tar" \
    -C "$work/notices" .
mv "$work/$image.oci.tar" "$work/$image.digest" "$work/$image.revision" "$work/$image.notices.tar" "$output/"
