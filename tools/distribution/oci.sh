# shellcheck shell=bash
# Shared by the suite release builder and the independent plugin candidate builder.
distribution=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)

# The same words in every image, so that a qualified digest can be promoted without a rebuild (PRD 0095 R-7). The channel
# is in the signed metadata instead. release-image.py requires exactly this text.
# shellcheck disable=SC2034  # used by the scripts that source this file
image_notice='for production only when a signed stable release names its digest'

# Verify the archive in isolation, with only that image and the inspector mounted.
describe_image() {
    local archive=$1
    shift
    docker run --rm --network none -v "$archive:/image.tar:ro" \
        -v "$distribution/describe_image.py:/describe_image.py:ro" \
        python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7 \
        python -I /describe_image.py /image.tar "$@"
}

# attach or check: the notices of a frontend MODULE inside the module, from its image's notice bundle.
module_notices() {
    local command=$1 notices module
    notices=$(realpath "$2") module=$(realpath "$3")
    docker run --rm --network none --user "$(id -u):$(id -g)" -v "$distribution/module-notices.py:/module-notices.py:ro" \
        -v "$notices:/notices.tar:ro" -v "$module:/main.js$([[ "$command" == attach ]] || echo :ro)" \
        python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7 \
        python -I /module-notices.py "$command" /notices.tar /main.js
}

# The caller selects the source, prepares WORK/notices and sets SOURCE_DATE_EPOCH.
# Build the same neutrally labelled image, attestations and notice sidecar on both paths.
build_oci() {
    local work=$1 arch=$2 image=$3 context=$4 dockerfile=$5 source_url=$6 source_revision=$7
    shift 7
    awk '
        /^RUN .*cargo |^RUN target=/ {
            sub(/^RUN /, "RUN --mount=type=cache,id=fp-cargo-registry,target=/usr/local/cargo/registry,sharing=locked ")
        }
        {print}
        /^FROM .* AS .*$/ {print "ENV CARGO_BUILD_JOBS=4"}
    ' "$dockerfile" >"$work/Dockerfile"
    # The bundle is added to the final stage as files; the runtime image gains no tooling.
    printf '\nCOPY --from=fp-notices / /usr/share/licenses/fuzzypeanut/%s/\n' "$image" >>"$work/Dockerfile"
    docker buildx build --platform "linux/$arch" --provenance=mode=max --sbom=true \
        --label "org.opencontainers.image.source=$source_url" \
        --label "org.opencontainers.image.revision=$source_revision" \
        --build-context "fp-notices=$work/notices" \
        --output "type=oci,dest=$work/$image.oci.tar,rewrite-timestamp=true" \
        "$@" --file "$work/Dockerfile" "$context"
    describe_image "$work/$image.oci.tar" "$arch" "$source_revision" >"$work/$image.digest"
    tar --sort=name --owner=0 --group=0 --numeric-owner --mtime="@$SOURCE_DATE_EPOCH" -cf "$work/$image.notices.tar" \
        -C "$work/notices" .
}
