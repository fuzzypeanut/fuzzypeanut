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
mkdir "$work/source"
git archive "$revision" | tar -xf - -C "$work/source"
# An application that moved to its own repository (PRD 0052 R-6) is built from the commit compat/suite.json pins, with
# that repository's Dockerfile, in place of its components/ directory; a release never builds a local checkout.
component=$(basename "$(dirname "$dockerfile")")
source_url=https://github.com/fuzzypeanut/fuzzypeanut source_revision=$revision
# shellcheck source=tools/installer/components.sh
source tools/installer/components.sh
if [[ "$image" == fp-auth || ( "$frontend" != - && "$image" != shell ) ]]; then
    override="FP_COMPONENT_DIR_${image^^}"
    unset "${override//-/_}"
    pinned=$(XDG_CACHE_HOME="$work/pins" component_source "$image")
    source_url=$(component_pin "$image" repository) source_revision=$(component_pin "$image" commit)
    rm -rf -- "${work:?}/source/components/$component"
    cp -a "$pinned" "$work/source/components/$component"
    # Vite must collect notices with the same design system as the standalone Web.Dockerfile.
    if [[ "$frontend" != - ]]; then
        platform=$(jq -er '.platform | select(.repository == "https://github.com/fuzzypeanut/fuzzypeanut") | .commit' "$pinned/compat/suite.json")
        [[ "$platform" =~ ^[0-9a-f]{40}$ ]] || { echo "Invalid platform pin for $image" >&2; exit 1; }
        git init -q "$work/platform"
        git -C "$work/platform" -c transfer.fsckObjects=true fetch -q --depth 1 https://github.com/fuzzypeanut/fuzzypeanut "$platform"
        [[ $(git -C "$work/platform" rev-parse --verify 'FETCH_HEAD^{commit}') == "$platform" ]]
        rm -rf -- "${work:?}/source/components/design-system"
        git -C "$work/platform" archive FETCH_HEAD components/design-system/src | tar -xf - -C "$work/source"
    fi
    echo "$image: building $source_url at $source_revision (compat/suite.json)"
fi
# The image's license notice bundle (PRD 0061 N-1 to N-5), from the same source tree and locked dependencies.
configs=()
[[ "$frontend" == - ]] || IFS=, read -ra configs <<<"$frontend"
bash tools/distribution/notices.sh "$work/source" "$component" "$arch" "$work/notices" \
    "${configs[@]}"
awk '
    /^RUN .*cargo |^RUN target=/ {
        sub(/^RUN /, "RUN --mount=type=cache,id=fp-cargo-registry,target=/usr/local/cargo/registry,sharing=locked ")
    }
    {print}
    /^FROM .* AS .*$/ {print "ENV CARGO_BUILD_JOBS=4"}
'  "$work/source/$dockerfile" >"$work/Dockerfile"
# The bundle is added to the final stage as files; the runtime image gains no tooling.
printf 'COPY --from=fp-notices / /usr/share/licenses/fuzzypeanut/%s/\n' "$image" >>"$work/Dockerfile"
args=(--build-context "fp-notices=$work/notices")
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
# Every image says what it is (PRD 0040 R-7): no image of this repository is a production release.
docker buildx build --platform "linux/$arch" --provenance=mode=max --sbom=true \
    --label "org.opencontainers.image.description=FuzzyPeanut $image: development release, not for production" \
    --label "org.opencontainers.image.source=$source_url" \
    --label "org.opencontainers.image.revision=$source_revision" --label org.opencontainers.image.licenses=Apache-2.0 \
    --tag "ghcr.io/fuzzypeanut/$image:git-$revision" \
    --output "type=oci,dest=$work/$image.oci.tar,rewrite-timestamp=true" \
    "${args[@]}" --file "$work/Dockerfile" "$work/source/$context"
python3 tools/distribution/describe_image.py "$work/$image.oci.tar" "$arch" "$source_revision" >"$work/$image.digest"
printf '%s\n' "$revision" >"$work/$image.revision"
tar --sort=name --owner=0 --group=0 --numeric-owner --mtime="@$SOURCE_DATE_EPOCH" -cf "$work/$image.notices.tar" \
    -C "$work/notices" .
mv "$work/$image.oci.tar" "$work/$image.digest" "$work/$image.revision" "$work/$image.notices.tar" "$output/"
