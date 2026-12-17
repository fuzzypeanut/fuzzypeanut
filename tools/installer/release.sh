# shellcheck shell=bash
# The release path of the released installer (PRD 0040 increments 4 and 5: R-8, R-9, R-15, R-16). suite.sh sources
# this file when it runs from a release bundle, which carries tools/installer/RELEASE (its release version) and the
# official-release.json it was signed against.
#
# The installer fetches its own release: suite.json and suite.sig, verified with the publisher key it carries
# through the signed plan path (plan.sh, fp.sh prepare); then the source index, verified against the index key
# fingerprint it carries by the release's own Registry image; then every image blob by digest. It builds nothing.
# Images are loaded into the local image store from an OCI layout of exactly the verified blobs, under the names the
# Compose files use; nothing pulls them again (R-15). The seven applications are installed from the release's own
# tree, copied with their image blobs into FP_HOME/runtime/sources/official, a local directory source the platform
# fetches, verifies, provisions and activates from like any other.
#
# With FP_TARGET=helm (increment 5, R-9) the same verified blobs are also imported into the cluster node, each under
# the digest reference suite.json or the source index names, and the chart runs exactly those references; neither the
# kubelet nor Docker pulls anything.
#
# Where the release comes from: FP_MIRROR, a directory made by `suite.sh mirror` or an HTTPS copy of one, from which
# everything is taken and nothing else is contacted (R-16); otherwise FP_RELEASE_URL, by default the official source
# URL, with each image blob the tree lacks fetched from its registry (FP_IMAGE_REGISTRY, by default
# ghcr.io/fuzzypeanut, or a private registry holding the same digests; a loopback registry is reached over plain
# HTTP). Every blob is checked against its digest wherever it comes from.
official=$installer/official-release.json
release_version=$(cat "$installer/RELEASE")
official_registry=$(jq -er .registry "$official")
image_registry=${FP_IMAGE_REGISTRY:-$official_registry}
# ORAS 1.4.0, as in the release workflow (tools/distribution/release.sh): anonymous fetches by digest.
oras_image=ghcr.io/oras-project/oras@sha256:5fabb4e523de1781443c227fca62782a51aeacd044413c07f54dc64935d7f013
tree=${FP_MIRROR:-${FP_RELEASE_URL:-$(jq -er .source.url "$official")}}
if [[ ! -d "$tree" && ! "$tree" =~ ^https://[^/?#]+/([^?#]*/)?$ ]]; then
    echo 'FP_MIRROR must be a directory or an https:// URL ending in /; so must FP_RELEASE_URL.' >&2
    exit 2
fi
# Where release_blob puts what it fetches: FP_HOME/release while installing, the mirror directory while mirroring.
store=$home/release
release_manifest=

release_keys() {
    docker run --rm --network none -v "$checkout/tools/distribution/release-keys.py:/release-keys.py:ro" \
        -v "$checkout/$official:/official.json:ro" "$python_image" python -B /release-keys.py "$1" /official.json
}

# Copies RELATIVE of the release tree to DESTINATION; fails, quietly, when the tree lacks it.
tree_get() {
    local partial="$2.partial"
    rm -f "$partial"
    if [[ -d "$tree" ]]; then
        [[ -f "$tree/$1" ]] && cp "$tree/$1" "$partial"
    else
        # The release is served directly; a redirect is refused, as the platform's source fetcher refuses it.
        curl --proto '=https' --tlsv1.2 --max-redirs 0 -fsS -o "$partial" "$tree$1" 2>/dev/null
    fi || { rm -f "$partial"; return 1; }
    mv "$partial" "$2"
}

oras_fetch() {
    local kind=$1 reference=$2 plain=()
    [[ "$reference" =~ ^(localhost|127\.0\.0\.1)(:[0-9]+)?/ ]] && plain=(--plain-http)
    docker run --rm --network host --user "$(id -u):$(id -g)" -e HOME=/tmp --tmpfs /tmp:rw,mode=1777 "$oras_image" \
        "$kind" fetch "${plain[@]}" --output - "$reference"
}

# Puts DIGEST into the store: from the tree, or else, without a mirror, from REPOSITORY's registry as a KIND
# (manifest or blob). Nothing is kept unless it matches its digest.
release_blob() {
    local digest=$1 repository=${2:-} kind=${3:-blob} hex target
    [[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]] || fail "The release names an invalid digest: $digest"
    hex=${digest#sha256:}
    target=$store/blobs/sha256/$hex
    [[ -f "$target" ]] && return
    if ! tree_get "blobs/sha256/$hex" "$target.fetch"; then
        [[ -n "$repository" && -z "${FP_MIRROR:-}" ]] || fail "The release at $tree lacks $digest${repository:+ of $repository}."
        [[ "$repository" != "$official_registry/"* ]] || repository=$image_registry/${repository#"$official_registry/"}
        oras_fetch "$kind" "$repository@$digest" >"$target.fetch" ||
            { rm -f "$target.fetch"; fail "Could not fetch $repository@$digest."; }
    fi
    [[ "$(sha256sum "$target.fetch" | cut -d' ' -f1)" == "$hex" ]] ||
        { rm -f "$target.fetch"; fail "Refused: $digest does not match its content. Nothing was installed."; }
    mv "$target.fetch" "$target"
}

# Fetches REPOSITORY@TOP for ARCH: the top document, the platform manifest an index selects, its configuration and
# layers. Sets release_manifest to the platform manifest's digest.
release_image() {
    local repository=$1 top=$2 arch=$3 document digest
    release_blob "$top" "$repository" manifest
    release_manifest=$top
    document=$store/blobs/sha256/${top#sha256:}
    if jq -e 'has("manifests")' "$document" >/dev/null; then
        release_manifest=$(jq -er --arg arch "$arch" '[.manifests[] | select(.platform.os == "linux" and
            .platform.architecture == $arch)] | if length == 1 then .[0].digest else error("") end' "$document") ||
            fail "$repository@$top has no single linux/$arch image."
        release_blob "$release_manifest" "$repository" manifest
    fi
    for digest in $(jq -r '.config.digest, .layers[].digest' "$store/blobs/sha256/${release_manifest#sha256:}"); do
        release_blob "$digest" "$repository" blob
    done
}

# Loads REPOSITORY@TOP for ARCH from the store into the image store as NAME (a full repository:tag), unless it is
# already there. The engine checks every blob against its digest while loading; NAME must then resolve to TOP.
release_load() {
    local name=$1 repository=$2 top=$3 arch=$4
    if docker image inspect "${name%:*}@$top" >/dev/null 2>&1 && docker image inspect "$name" >/dev/null 2>&1; then
        return
    fi
    release_image "$repository" "$top" "$arch"
    release_archive "$name" "$top" | docker load -q >/dev/null || fail "Loading $name failed."
    docker image inspect "${name%:*}@$top" >/dev/null 2>&1 || fail "$name was not loaded as $top."
}

# Writes an OCI layout archive of TOP, which release_image just fetched (with release_manifest, its platform
# manifest), named NAME (a full repository:tag), to standard output.
release_archive() {
    local name=$1 top=$2 layout digest media
    layout=$(mktemp -d "$home/.layout.XXXXXX")
    mkdir -p "$layout/blobs/sha256"
    for digest in "$top" "$release_manifest" $(jq -r '.config.digest, .layers[].digest' "$store/blobs/sha256/${release_manifest#sha256:}"); do
        ln -f "$store/blobs/sha256/${digest#sha256:}" "$layout/blobs/sha256/"
    done
    media=$(jq -r 'if .mediaType then .mediaType elif has("manifests") then "application/vnd.oci.image.index.v1+json"
        else "application/vnd.oci.image.manifest.v1+json" end' "$store/blobs/sha256/${top#sha256:}")
    printf '{"imageLayoutVersion":"1.0.0"}' >"$layout/oci-layout"
    jq -nc --arg media "$media" --arg digest "$top" --arg name "$name" --arg tag "${name##*:}" \
        --argjson size "$(stat -c %s "$store/blobs/sha256/${top#sha256:}")" \
        '{schemaVersion: 2, mediaType: "application/vnd.oci.image.index.v1+json", manifests: [{mediaType: $media,
          digest: $digest, size: $size, annotations: {"io.containerd.image.name": $name,
          "org.opencontainers.image.ref.name": $tag}}]}' >"$layout/index.json"
    tar -cf - -C "$layout" oci-layout index.json blobs
    rm -rf "$layout"
}

# The digest an image of the cluster node named NAME refers to; empty if there is none.
node_target() { node_ctr images ls </dev/null | awk -v name="$1" '$1 == name {print $3}'; }

# FP_TARGET=helm: loads REPOSITORY@TOP for ARCH from the store into the cluster node under REFERENCE, its digest
# reference, which the chart or the controller's Deployment runs. A name the node already holds is kept only if it
# refers to exactly TOP; anything else under it is replaced, so the kubelet never runs other content under a digest
# of this release. The node's containerd checks every blob against its digest while importing.
release_node_load() {
    local reference=$1 repository=$2 top=$3 arch=$4 staging
    [[ "$(node_target "$reference")" == "$top" ]] && return
    release_image "$repository" "$top" "$arch"
    # Imported under a plain tag, as `docker save` names images, then named by digest as prepare_image names a build.
    staging=${reference%@*}:fp-${top:7:12}
    release_archive "$staging" "$top" | node_ctr images import - >/dev/null || fail "Loading $reference into the cluster node failed."
    [[ "$(node_target "$staging")" == "$top" ]] || fail "The cluster node did not load $reference as $top."
    node_ctr images tag --force "$staging" "$reference" </dev/null >/dev/null
    node_ctr images rm "$staging" </dev/null >/dev/null
    [[ "$(node_target "$reference")" == "$top" ]] || fail "The cluster node did not name $reference."
}

# FP_TARGET=helm: every image the installation runs, from this release's verified blobs, into the cluster node: the
# platform and infrastructure images suite.json pins, the installer's helper image (its operator Pods), and each
# application's image at the platform manifest the verified source index names for this architecture.
release_node_images() {
    local arch name reference verified=$home/verified-plan/plan.json
    arch=$(architecture)
    say 'Loading the release images into the cluster node by digest'
    for name in identity fp-auth authorization audit registry shell deployment-controller postgres object-storage; do
        reference=$(jq -er --arg name "$name" '.images[$name]' "$verified")
        release_node_load "$reference" "${reference%@*}" "${reference#*@}" "$arch"
    done
    release_node_load "docker.io/library/$python_image" docker.io/library/python "${python_image#*@}" "$arch"
    # node_ctr may be `docker exec -i`, which would consume the list on standard input, so it is read from fd 3.
    while read -r -u 3 name reference; do
        release_node_load "$(node_reference "$name@$reference")" "$name" "$reference" "$arch"
    done 3< <(jq -r --arg arch "$arch" '.plugins[].versions[].images[] | "\(.repository) \(.platforms[$arch])"' "$store/index.json")
}

# The image store name of an infrastructure or helper image REPOSITORY@DIGEST, as the controller names loaded images.
loaded_name() { printf '%s:fp-%s' "$1" "${2:7:12}"; }

# The installer's helper image, from the mirror: everything after this runs in it.
release_helper() {
    local top=${python_image#*@}
    docker image inspect "$python_image" >/dev/null 2>&1 && return
    release_load "$(loaded_name docker.io/library/python "$top")" docker.io/library/python "$top" "$(architecture)"
}

# Fails unless suite.json, verified with the publisher key, is this installer's own release: its version and
# installer bundle digest. Leaves the verified plan for ARCH in the store.
release_verify() {
    local arch=$1 bundle=$checkout/fuzzypeanut-installer.tar.gz version
    release_keys pem >"$store/publisher.pem" ||
        fail "This installer's official-release.json holds no publisher key. Nothing was installed."
    for name in suite.json suite.sig; do
        tree_get "$name" "$store/$name" || fail "Could not fetch $name from $tree. Nothing was installed."
    done
    bash "$installer/plan.sh" "$store/suite.json" "$store/suite.sig" "$store/publisher.pem" "$arch" >"$store/plan-$arch.json" ||
        fail "Refused: suite.json from $tree is not a release signed by the FuzzyPeanut publisher key. Nothing was installed."
    version=$(jq -r .version "$store/suite.json")
    [[ "$version" == "$release_version" ]] ||
        fail "Refused: $tree offers release $version, but this installer belongs to $release_version. Use that release's own install.sh. Nothing was installed."
    [[ -f "$bundle" ]] || fail "This installer's own bundle, $bundle, is missing; unpack releases with install.sh."
    [[ "$(jq -r '.installer["fuzzypeanut-installer.tar.gz"]' "$store/suite.json")" == "sha256:$(sha256sum "$bundle" | cut -d' ' -f1)" ]] ||
        fail "Refused: suite.json from $tree names another installer than this one. Nothing was installed."
}

# Every blob the manifest names by {path, digest}, as the Registry collects them: frontend assets, migrations and
# other packaged files.
manifest_references() {
    jq -r '[.. | objects | select((.path | type) == "string" and (.digest | type) == "string") | .digest] | unique[]' \
        "$store/blobs/sha256/${1#sha256:}"
}

# Fetches, verifies and loads this installer's release; the applications' blobs stay in FP_HOME/release.
release_fetch() {
    local arch name reference plugin version entry summary fingerprint
    arch=$(architecture)
    say "Fetching FuzzyPeanut $release_version (development release, not for production) from $tree"
    install -d -m 700 "$store" "$store/blobs" "$store/blobs/sha256"
    [[ -z "${FP_MIRROR:-}" ]] || release_helper
    release_verify "$arch"
    bash "$installer/fp.sh" prepare "$store/suite.json" "$store/suite.sig" "$store/publisher.pem" "$arch" "$home" >/dev/null ||
        fail 'Refused: this installation already took another release. Nothing was changed.'
    plan=$home/verified-plan/plan.json
    # The release's own Registry, pinned by the verified suite.json, verifies the index before anything else is fetched.
    tree_get index.json "$store/index.json" || fail "Could not fetch index.json from $tree. Nothing was installed."
    reference=$(jq -er '.images.registry' "$plan")
    release_load "docker.io/library/fuzzypeanut-registry:$FP_SUITE_TAG" "${reference%@*}" "${reference#*@}" "$arch"
    fingerprint=$(jq -er .source.indexKeyFingerprint "$official")
    verify_index() {
        docker run --rm --pull never --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
            --user "$(id -u):$(id -g)" -v "$store/index.json:/index.json:ro" "fuzzypeanut-registry:$FP_SUITE_TAG" \
            verify-index /index.json "$fingerprint" "$@" 2>"$store/index.refusal"
    }
    # The refusal names the Registry's code: INDEX_KEY_MISMATCH for an index signed by another key than this
    # installer's (after an index key change, the newer release's installer carries the new fingerprint; R-11), and
    # VERSION_REVOKED for a pinned version the publisher revoked.
    summary=$(verify_index) ||
        fail "Refused: the source index from $tree is not signed by the official index key, or has expired ($(cat "$store/index.refusal")). Nothing was installed."
    while read -r plugin version; do
        verify_index --select "org.fuzzypeanut.$plugin" "$version" >/dev/null ||
            fail "Refused: the source index does not offer $plugin $version, which suite.json pins ($(cat "$store/index.refusal")). Nothing was installed."
    done < <(jq -r '.activation[] | "\(.application) \(.version)"' "$plan")
    printf '    source index serial %s, verified\n' "$(jq -r .serial <<<"$summary")"

    say 'Loading the platform and infrastructure images by digest'
    for name in identity fp-auth authorization audit shell deployment-controller; do
        reference=$(jq -er --arg name "$name" '.images[$name]' "$plan")
        release_load "docker.io/library/fuzzypeanut-$name:$FP_SUITE_TAG" "${reference%@*}" "${reference#*@}" "$arch"
        printf '    %s\n' "$reference"
    done
    # The same PostgreSQL and object storage the bundle's Compose files and helpers name.
    [[ "$(jq -r '.images.postgres' "$plan")" == "docker.io/library/$postgres_image" ]] ||
        fail "The release's PostgreSQL image differs from this installer's."
    [[ "$(jq -r '.images["object-storage"]' "$plan")" == "docker.io/versity/versitygw@$(grep -oPm1 'versitygw@\Ksha256:[a-f0-9]{64}' "$installer/compose.yaml")" ]] ||
        fail "The release's object storage image differs from this installer's."
    for name in postgres object-storage; do
        reference=$(jq -er --arg name "$name" '.images[$name]' "$plan")
        release_load "$(loaded_name "${reference%@*}" "${reference#*@}")" "${reference%@*}" "${reference#*@}" "$arch"
        printf '    %s\n' "$reference"
    done

    say 'Fetching the seven applications by digest'
    while read -r entry; do
        reference=$(jq -r .manifest.digest <<<"$entry")
        release_blob "$reference"
        for reference in $(manifest_references "$reference"); do release_blob "$reference"; done
        for reference in $(jq -r '.frontend[].digest' <<<"$entry"); do release_blob "$reference"; done
        while read -r name reference version; do
            release_image "$name" "$reference" "$arch"
            [[ "$release_manifest" == "$version" ]] || fail "The source index names another $arch image than its own index."
        done < <(jq -r --arg arch "$arch" '.images[] | "\(.repository) \(.index.digest) \(.platforms[$arch])"' <<<"$entry")
        printf '    %s\n' "$(jq -r '.version' <<<"$entry")"
    done < <(jq -c '.plugins[].versions[] | select(.revoked | not)' "$store/index.json")
}

# The official local directory source and the Registry trust in the release publisher key (release.py).
release_py() {
    docker run --rm --network none -v "$FP_SECRETS_DIR:/owner" -v "$store:/release:ro" \
        -v "$checkout/$official:/official.json:ro" -v "$checkout/$installer/release.py:/release.py:ro" \
        "$python_image" python -B /release.py "$@"
}

# suite.sh mirror DIRECTORY [ARCH...]: this installer's release, complete for each ARCH (default both), in DIRECTORY.
release_mirror() {
    local target=${1:-} arch name reference
    [[ -n "$target" ]] || fail 'Usage: suite.sh mirror DIRECTORY [amd64|arm64 ...]'
    shift
    local arches=("$@")
    (( ${#arches[@]} )) || arches=(amd64 arm64)
    for arch in "${arches[@]}"; do [[ "$arch" =~ ^(amd64|arm64)$ ]] || fail "Unsupported architecture: $arch"; done
    [[ ! -e "$target" || -z "$(ls -A "$target")" ]] || fail "$target exists and is not empty."
    mkdir -p "$target/blobs/sha256"
    store=$(cd "$target" && pwd -P)
    say "Mirroring FuzzyPeanut $release_version from $tree into $store"
    [[ -z "${FP_MIRROR:-}" ]] || release_helper
    for arch in "${arches[@]}"; do release_verify "$arch"; done
    rm -f "$store"/plan-*.json
    for name in index.json install.sh install.sh.sig fuzzypeanut-installer.tar.gz fuzzypeanut-installer.tar.gz.sig; do
        tree_get "$name" "$store/$name" || fail "Could not fetch $name from $tree."
    done
    for name in install.sh fuzzypeanut-installer.tar.gz; do
        [[ "$(jq -r --arg name "$name" '.installer[$name]' "$store/suite.json")" == "sha256:$(sha256sum "$store/$name" | cut -d' ' -f1)" ]] ||
            fail "$name from $tree is not the one suite.json pins."
    done
    for reference in $(jq -r '.plugins[].versions[] | select(.revoked | not) | .manifest.digest, .frontend[].digest, .images[].index.digest' "$store/index.json"); do
        release_blob "$reference"
    done
    for name in $(jq -r '.plugins[].versions[] | select(.revoked | not) | .manifest.digest' "$store/index.json"); do
        for reference in $(manifest_references "$name"); do release_blob "$reference"; done
    done
    for arch in "${arches[@]}"; do
        say "Copying every image of $arch"
        while read -r name reference; do
            release_image "$name" "$reference" "$arch"
            printf '    %s\n' "$name"
        done < <(jq -r --arg arch "$arch" '.platforms[$arch].images[]' "$store/suite.json" | sed 's/@/ /'
                 printf 'docker.io/library/python %s\n' "${python_image#*@}")
    done
    rm -f "$store/publisher.pem"
    chmod -R a+rX "$store"
    cat <<EOF
Mirrored FuzzyPeanut $release_version to $store.
Verify install.sh and the bundle with the publisher key (INSTALL.md), then on the target host run:
  FP_MIRROR=$store bash $store/install.sh
EOF
}
