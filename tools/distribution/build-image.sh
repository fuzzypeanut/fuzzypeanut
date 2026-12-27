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
# shellcheck source=tools/distribution/oci.sh
source tools/distribution/oci.sh
args=()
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
build_oci "$work" "$arch" "$image" "$tree/$context" "$tree/$dockerfile" "$source_url" "$source_revision" \
    --label "org.opencontainers.image.description=FuzzyPeanut $image: development release, not for production" \
    --label org.opencontainers.image.licenses=Apache-2.0 --tag "ghcr.io/fuzzypeanut/$image:git-$revision" "${args[@]}"
printf '%s\n' "$revision" >"$work/$image.revision"
mv "$work/$image.oci.tar" "$work/$image.digest" "$work/$image.revision" "$work/$image.notices.tar" "$output/"
