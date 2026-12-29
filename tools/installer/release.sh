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
#
# Update and rollback (release_update, release_previous): update verifies the newer release's suite.json with the
# carried publisher key and hands over to that release's installer, checked against the digest suite.json names,
# which fetches its own release the same way and updates in place with suite.sh's update. Each installer keeps its
# bundle in FP_HOME/installers, so rollback restores the pre-update backup with the earlier release's own installer.
official=$installer/official-release.json
release_version=$(cat "$installer/RELEASE")
# The one channel this installer belongs to (PRD 0095 R-4). It refuses a suite, an index and an installation of the
# other, with one exception: update moves an installation from development to stable, never back (R-11, release_update).
release_channel=$(jq -er .channel "$official")
release_notice=$(jq -er .notice "$official")
official_registry=$(jq -er .registry "$official")
image_registry=${FP_IMAGE_REGISTRY:-$official_registry}
# ORAS 1.5.0, as in the release workflow (tools/distribution/release.sh): anonymous fetches by digest.
oras_image=ghcr.io/oras-project/oras@sha256:c5ae490bc6a3a095a6400107134433414bce6bf7f95610eaff1b82d8c935d4d4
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

# Compose runs local aliases of the signed plan's images, including the provider used
# before enrollment. Re-read the current plan after update or restore. No tag fallback.
release_compose_images() {
    jq -e --arg tag "${1:-}" '
        if $tag != "" and .suite != $tag then error("Wrong release in verified plan") else . end |
        .images as $images |
        {identity:"identity", "fp-auth":"fp-auth", "admin-auth":"fp-auth",
         authorization:"authorization", audit:"audit", registry:"registry", fetcher:"registry",
         app:"shell", admin:"shell", controller:"deployment-controller", activator:"deployment-controller"}
        | map_values(. as $name | $images[$name] |
            if type == "string" and startswith("ghcr.io/fuzzypeanut/\($name)@") and
                test("^[^@]+@sha256:[0-9a-f]{64}\\z") then
                {image: sub("^ghcr.io/fuzzypeanut/"; "fuzzypeanut-"), pull_policy:"never"}
            else error("Invalid verified image for \($name)") end)
        | {services: .}'
}

# Before stopping the installation, check the actual images of the requested
# revision. For rollback and restore the plan comes from the checked backup.
require_release_images() {
    local tag=$1 references reference
    references=$(release_compose_images "$tag" | jq -er '[.services[].image] | unique[]') ||
        fail "The verified plan of $tag is missing or invalid. Nothing was changed."
    while read -r reference; do
        [[ "$(docker image inspect "${reference%@*}:$tag" --format '{{.Id}}' 2>/dev/null)" == "${reference#*@}" ]] ||
            fail "The verified image of ${reference%@*} for $tag is not available. Nothing was changed."
    done <<<"$references"
}

# Loads REPOSITORY@TOP for ARCH from the store into the image store as NAME (a full repository:tag), unless it is
# already there. The engine checks every blob against its digest while loading; NAME must then resolve to TOP.
release_load() {
    local name=$1 repository=$2 top=$3 arch=$4
    local reference="${name%:*}@$top"
    if docker image inspect "$reference" >/dev/null 2>&1; then
        # A different tag can keep the expected digest in the store after NAME was reassigned.
        if [[ "$(docker image inspect "$name" --format '{{.Id}}' 2>/dev/null)" != "$top" ]]; then
            docker image tag "$reference" "$name" || fail "Restoring $name failed."
        fi
    else
        release_image "$repository" "$top" "$arch"
        release_archive "$name" "$top" | docker load -q >/dev/null || fail "Loading $name failed."
    fi
    if [[ "$(docker image inspect "$name" --format '{{.Id}}')" != "$top" ]] ||
        ! docker image inspect "$reference" >/dev/null 2>&1; then
        fail "$name was not loaded as $top."
    fi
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

release_node_python() {
    release_node_load "docker.io/library/$python_image" docker.io/library/python "${python_image#*@}" "$1"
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
    release_node_python "$arch"
    [[ "${1:-}" != platform ]] || return 0
    # The fetch cache can contain a newer release. Restore uses the verified
    # directory source already preserved in the installation's backup.
    local index=$store/index.json
    if [[ "${1:-}" == restore ]]; then index=$FP_SECRETS_DIR/sources/official/index.json; fi
    release_node_applications "$arch" "$index"
}

release_application_images() {
    jq -er --arg arch "$1" --arg plugin "$2" '
        .plugins[] | select($plugin == "" or .id == $plugin) | .versions[] | select(.revoked == false) |
        .images[] | .platforms[$arch] as $digest |
        if (.repository | type == "string" and length > 0) and ($digest | test("^sha256:[0-9a-f]{64}$"))
        then "\(.repository) \($digest)" else error("invalid application image") end'
}

release_node_applications() {
    local arch=$1 index=$2 plugin=${3:-} applications name reference
    applications=$(release_application_images "$arch" "$plugin" <"$index") ||
        fail 'The verified application index is missing or invalid.'
    while read -r -u 3 name reference; do
        release_node_load "$(node_reference "$name@$reference")" "$name" "$reference" "$arch"
    done 3<<<"$applications"
}

# The image store name of an infrastructure or helper image REPOSITORY@DIGEST, as the controller names loaded images.
loaded_name() { printf '%s:fp-%s' "$1" "${2:7:12}"; }

# The installer's helper image, from the mirror: everything after this runs in it.
release_helper() {
    local top=${python_image#*@}
    docker image inspect "$python_image" >/dev/null 2>&1 && return
    release_load "$(loaded_name docker.io/library/python "$top")" docker.io/library/python "$top" "$(architecture)"
}

# plan.sh's verdict on a suite.json: STATUS 3 is a release with a good signature that this installer cannot use, for
# the reason in OUTPUT (another channel, or a platform the release does not support).
release_refused() {
    local status=$1 output=$2 outcome=$3
    [[ "$status" != 3 ]] ||
        fail "Refused: the release at $tree cannot be used here. $(sed -n 's/^Suite plan rejected: //p' "$output"). $outcome"
    cat "$output" >&2
    fail "Refused: suite.json from $tree is not a release signed by the FuzzyPeanut publisher key. $outcome"
}

# Fails unless the index INDEX, whose signature the Registry has verified, is this installer's own source. The Registry
# knows an index only by its key; its signed name says which channel it is of.
release_check_source() {
    local expected offered
    expected=$(jq -er .source.name "$official")
    offered=$(jq -r .source.name "$1")
    [[ "$offered" == "$expected" ]] ||
        fail "Refused: the source index from $tree is $offered, but this installer belongs to $expected. Nothing was installed."
}

# Fails unless suite.json, verified with the publisher key, is this installer's own release: its version and
# installer bundle digest. Leaves the verified plan for ARCH in the store.
release_verify() {
    local arch=$1 bundle=$checkout/fuzzypeanut-installer.tar.gz version status=0
    release_keys pem >"$store/publisher.pem" ||
        fail "This installer's official-release.json holds no publisher key. Nothing was installed."
    for name in suite.json suite.sig; do
        tree_get "$name" "$store/$name" || fail "Could not fetch $name from $tree. Nothing was installed."
    done
    bash "$installer/plan.sh" "$store/suite.json" "$store/suite.sig" "$store/publisher.pem" "$arch" --channel "$release_channel" \
        >"$store/plan-$arch.json" 2>"$store/plan.refusal" || status=$?
    [[ $status == 0 ]] || release_refused "$status" "$store/plan.refusal" 'Nothing was installed.'
    rm -f "$store/plan.refusal"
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

# A signed index can offer another build of the same version. The package
# candidate is Registry's canonical digest, distinct from the raw JSON blob.
release_check_package() {
    local registry=$1 plan=$2 app=$3 selection=$4 arch=$5 version candidate image digest manifest actual
    version=$(jq -er --arg app "$app" '.activation[] | select(.application == $app) | .version' "$plan") ||
        fail "Refused: the signed plan lacks $app."
    candidate=$(jq -er --arg app "$app" '.activation[] | select(.application == $app) | .digest' "$plan")
    image=$(jq -er --arg app "$app" '.images[$app]' "$plan")
    digest=$(jq -er '.version.manifest.digest' <<<"$selection")
    release_blob "$digest"
    manifest=$store/blobs/sha256/${digest#sha256:}
    [[ "$(sha256sum "$manifest" | cut -d' ' -f1)" == "${digest#sha256:}" ]] ||
        fail "Refused: the cached manifest for $app differs from the signed source index."
    actual=$(docker run --rm --pull never --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
        --user "$(id -u):$(id -g)" -v "$manifest:/manifest.json:ro" -v "$store/trust.json:/trust.json:ro" \
        "$registry" verify-signature /manifest.json /trust.json) ||
        fail "Refused: the Registry could not verify the published $app package."
    [[ "$actual" == "$candidate" ]] || fail "Refused: the $app package candidate differs from suite.json."
    jq -e --arg id "org.fuzzypeanut.$app" --arg version "$version" --arg image "$image" --arg arch "$arch" \
        --slurpfile package "$manifest" '
        .version.images as $images | $package[0] as $p |
        $p.id == $id and $p.version == $version and ($p.services | length) == 1 and ($images | length) == 1 and
        $p.services[0].image.repository == $images[0].repository and
        $p.services[0].image.digest == $images[0].index.digest and
        ($images[0].repository + "@" + $images[0].platforms[$arch]) == $image' <<<"$selection" >/dev/null ||
        fail "Refused: the $app package metadata or $arch image differs from suite.json."
}

# Fetches, verifies and loads this installer's release; the applications' blobs stay in FP_HOME/release. The verified
# plan is prepared in DIRECTORY/verified-plan (FP_HOME when installing; update prepares the new release's beside it).
# This installer's bundle and suite.json are kept in FP_HOME/installers/VERSION, from which rollback restores it.
release_fetch() {
    local prepared=$1 arch name reference plugin version entry summary fingerprint
    arch=$(architecture)
    say "Fetching FuzzyPeanut $release_version ($release_notice) from $tree"
    [[ "$(cat "$installer/ARCHITECTURES")" != amd64 ]] || echo '    Linux AMD64 (x86-64) only; ARM64 is not supported yet.'
    install -d -m 700 "$store" "$store/blobs" "$store/blobs/sha256"
    [[ -z "${FP_MIRROR:-}" ]] || release_helper
    release_verify "$arch"
    bash "$installer/fp.sh" prepare "$store/suite.json" "$store/suite.sig" "$store/publisher.pem" "$arch" "$prepared" "$release_channel" >/dev/null ||
        fail 'Refused: this installation already took another release. Nothing was changed.'
    plan=$prepared/verified-plan/plan.json
    install -d -m 700 "$home/installers" "$home/installers/$release_version"
    cp "$store/suite.json" "$checkout/fuzzypeanut-installer.tar.gz" "$home/installers/$release_version/"
    # The release's own Registry, pinned by the verified suite.json, verifies the index before anything else is fetched.
    tree_get index.json "$store/index.json" || fail "Could not fetch index.json from $tree. Nothing was installed."
    reference=$(jq -er '.images.registry' "$plan")
    release_load "docker.io/library/fuzzypeanut-registry:$FP_SUITE_TAG" "${reference%@*}" "${reference#*@}" "$arch"
    fingerprint=$(jq -er .source.indexKeyFingerprint "$official")
    verify_index() {
        docker run --rm --pull never --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
            --user "$(id -u):$(id -g)" -v "$store/index.json:/index.json:ro" "fuzzypeanut-registry@${reference#*@}" \
            verify-index /index.json "$fingerprint" "$@" 2>"$store/index.refusal"
    }
    # The refusal names the Registry's code: INDEX_KEY_MISMATCH for an index signed by another key than this
    # installer's (after an index key change, the newer release's installer carries the new fingerprint; R-11), and
    # VERSION_REVOKED for a pinned version the publisher revoked.
    summary=$(verify_index) ||
        fail "Refused: the source index from $tree is not signed by the official index key, or has expired ($(cat "$store/index.refusal")). Nothing was installed."
    release_check_source "$store/index.json"
    release_keys trust >"$store/trust.json" || fail 'Refused: invalid release publisher trust.'
    local selection raw
    local -a manifests=()
    for plugin in "${apps[@]}"; do
        version=$(jq -er --arg app "$plugin" '.activation[] | select(.application == $app) | .version' "$plan") ||
            fail "Refused: the signed plan lacks $plugin."
        selection=$(verify_index --select "org.fuzzypeanut.$plugin" "$version") ||
            fail "Refused: the source index does not offer $plugin $version, which suite.json pins ($(cat "$store/index.refusal")). Nothing was installed."
        release_check_package "fuzzypeanut-registry@${reference#*@}" "$plan" "$plugin" "$selection" "$arch"
        raw=$(jq -er .version.manifest.digest <<<"$selection")
        manifests+=("$store/blobs/sha256/${raw#sha256:}")
    done
    check_suite_dependencies "fuzzypeanut-registry@${reference#*@}" "${manifests[@]}"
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

# Brings the Registry's publisher trust to this release's committed keys in one of two steps, for update (PRD 0095
# R-17): `add` trusts them beside the ones the installation trusts already, and `revoke`, once nothing runs that an
# old key signed, revokes the ones this release no longer commits. Does nothing when the trust is already so.
release_trust() {
    local current next
    current=$(registry trust-generation)
    next=$(release_py "trust-$1" "$(jq -ce .trust <<<"$current")")
    [[ "$(jq -cS . <<<"$next")" != "$(jq -cS .trust <<<"$current")" ]] || return 0
    registry trust "$(jq -er .trustGeneration <<<"$current")" /bootstrap/publisher-trust.json >/dev/null
}

# Writes publisher-N.pem in DIRECTORY for every publisher key this installer commits, the signing key first: during a
# rotation (R-11) a newer release may be signed by a key this installer trusts as an overlap key. A key among REVOKED,
# {KEY_ID: entry}, is left out: a stolen key must not vouch for an update (PRD 0095 R-18).
release_pems() {
    docker run --rm --network none --user "$(id -u):$(id -g)" -v "$checkout/$official:/official.json:ro" -v "$1:/out" \
        "$python_image" python -B -c '
import base64, json, sys
document, revoked = json.load(open("/official.json")), json.loads(sys.argv[1])
for number, key in enumerate([document["publisher"], *document.get("overlapPublishers", [])]):
    if key["keyId"] in revoked or key["publicKey"] in [entry["public_key"] for entry in revoked.values()]:
        continue
    raw = base64.urlsafe_b64decode(key["publicKey"] + "=")
    body = base64.b64encode(bytes.fromhex("302a300506032b6570032100") + raw).decode()
    # The key that verifies a suite decides its channel: a stable key ID begins so, and no other does (R-10, R-11).
    channel = "stable" if key["keyId"].startswith("org.fuzzypeanut.stable-") else "development"
    with open(f"/out/publisher-{number}-{channel}.pem", "w") as output:
        output.write(f"-----BEGIN PUBLIC KEY-----\n{body}\n-----END PUBLIC KEY-----\n")' "$2"
}

# suite.sh mirror DIRECTORY [ARCH...]: this installer's release, complete for each ARCH (default all signed platforms), in DIRECTORY.
release_mirror() {
    local target=${1:-} arch name reference
    [[ -n "$target" ]] || fail 'Usage: suite.sh mirror DIRECTORY [amd64|arm64 ...]'
    shift
    local arches=("$@")
    for arch in "${arches[@]}"; do [[ "$arch" =~ ^(amd64|arm64)$ ]] || fail "Unsupported architecture: $arch"; done
    [[ ! -e "$target" || -z "$(ls -A "$target")" ]] || fail "$target exists and is not empty."
    mkdir -p "$target/blobs/sha256"
    store=$(cd "$target" && pwd -P)
    say "Mirroring FuzzyPeanut $release_version from $tree into $store"
    [[ -z "${FP_MIRROR:-}" ]] || release_helper
    if (( ${#arches[@]} )); then
        for arch in "${arches[@]}"; do release_verify "$arch"; done
    else
        # Resolve defaults only from the publisher-verified suite manifest.
        release_verify amd64
        arches=(amd64)
        if jq -e '.platforms | has("arm64")' "$store/suite.json" >/dev/null; then
            release_verify arm64
            arches+=(arm64)
        fi
    fi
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

# Whether release version $1 precedes $2 in SemVer 2.0 precedence (build metadata ignored). plan.py has checked both.
version_before() {
    local a=${1%%+*} b=${2%%+*} i x y
    local -a left right
    IFS=. read -ra left <<<"${a%%-*}"
    IFS=. read -ra right <<<"${b%%-*}"
    for i in 0 1 2; do
        (( 10#${left[i]} == 10#${right[i]} )) || { (( 10#${left[i]} < 10#${right[i]} )); return; }
    done
    [[ "$a" == *-* ]] || return 1
    [[ "$b" == *-* ]] || return 0
    IFS=. read -ra left <<<"${a#*-}"
    IFS=. read -ra right <<<"${b#*-}"
    for (( i = 0; i < ${#left[@]} && i < ${#right[@]}; i++ )); do
        x=${left[i]} y=${right[i]}
        [[ "$x" != "$y" ]] || continue
        if [[ "$x" =~ ^[0-9]+$ && "$y" =~ ^[0-9]+$ ]]; then (( 10#$x < 10#$y )); return; fi
        [[ ! "$x" =~ ^[0-9]+$ ]] || return 0
        [[ ! "$y" =~ ^[0-9]+$ ]] || return 1
        [[ "$x" < "$y" ]]
        return
    done
    (( ${#left[@]} < ${#right[@]} ))
}

# Unpacks BUNDLE, the verified installer bundle of release VERSION, to DIRECTORY with the bundle beside it, as
# install.sh does. Replaces only an earlier unpacked installer, never another directory.
release_unpack() {
    local bundle=$1 version=$2 target=$3 work
    [[ ! -e "$target" || -f "$target/tools/installer/suite.sh" ]] || fail "$target exists and is not an installer directory. Nothing was changed."
    work=$(mktemp -d "$(dirname "$target")/.installer.XXXXXX")
    tar -xzf "$bundle" -C "$work" --no-same-owner --no-same-permissions || { rm -rf "$work"; fail "The installer of $version cannot be unpacked. Nothing was changed."; }
    chmod -R u+rwX,go+rX,go-w "$work"
    [[ "$(cat "$work/tools/installer/RELEASE" 2>/dev/null)" == "$version" ]] ||
        { rm -rf "$work"; fail "The installer bundle of $version belongs to another release. Nothing was changed."; }
    cp "$bundle" "$work/fuzzypeanut-installer.tar.gz"
    rm -rf -- "$target"
    mv "$work" "$target"
}

# The step from development to stable (PRD 0095 R-11) needs a development release that commits the stable publisher key,
# so that the installation trusts it. An earlier one was never tested with this step.
accepts_stable() {
    local trusted
    trusted=$(trusts_publisher "$(jq -er .publisher.keyId "$official")" "$(jq -er .publisher.publicKey "$official")") ||
        fail 'The Registry cannot be asked which publisher keys it trusts. Start FuzzyPeanut, then run update again. Nothing was changed.'
    [[ "$trusted" == t ]] ||
        fail "Refused: this installation runs the development release $installed, which does not trust the key of the stable releases. Update it to the newest development release first, then to stable. Nothing was changed."
}

# The step to the verified stable release SUITE_JSON, asked of an installation of the development release $installed. A
# stable release holds the code of its candidate. Newer development releases may have changed the data already, and
# comparing 0.1.0-dev.N with 1.0.0 does not show that.
stable_step() {
    local candidate
    candidate=$(jq -er .candidate.version "$1") || fail 'The stable release names no candidate. Nothing was changed.'
    # Only the address decides that an installation leaves development, never what the development address serves.
    [[ "$release_channel" == stable || "$tree" != "$(jq -er .source.url "$official")" ]] ||
        fail "Refused: $tree is the address of the development releases, but it offers the stable release $offered. To move to stable, run update with the address of the stable releases in FP_RELEASE_URL. Nothing was changed."
    ! version_before "$candidate" "$installed" ||
        fail "Refused: the stable release $offered was made from the development release $candidate, and this installation runs the newer $installed. Moving to it would run older code on newer data. Wait for the next stable release, made from $installed or later. Until then this installation goes on as it is. Nothing was changed."
}

# suite.sh update on a release installation (R-8). Fetches suite.json and suite.sig of the release the tree offers
# (FP_MIRROR, FP_RELEASE_URL or the official source) and verifies them with the publisher keys this installer
# carries and the installation has not revoked. An older release is refused, and the installed one is already up to
# date. If the offered release is this installer's own, update installs it in place. Otherwise its installer bundle,
# which must have the digest the verified suite.json names, is unpacked beside this installer in a directory named by
# its version, and that installer continues the update. Everything that can refuse is checked before anything is
# unpacked or changed.
release_update() {
    local installed offered work name target key verified channel status revoked
    [[ -f "$state/directory" || -f "$home/update-in-progress" ]] || fail 'FuzzyPeanut is not installed. Run install first.'
    # An unfinished update is rolled back first, by whichever installer runs update.
    [[ ! -f "$home/update-in-progress" ]] || { update; return; }
    refuse_unfinished_restore
    installed=$(cat "$home/tag")
    # A stable installer continues the update of a development installation that trusts its key already (R-11).
    if [[ "$(release_kind "$release_version") $(release_kind "$installed")" == 'stable development' ]]; then
        accepts_stable
    else
        refuse_other_channel
    fi
    work=$(mktemp -d)
    # shellcheck disable=SC2064
    trap "rm -rf -- '$work'" EXIT
    # The committed keys are checked first; then each, the signing key first, may verify the newer release (R-11).
    release_keys pem >/dev/null || fail 'This installer holds no publisher key. Nothing was changed.'
    revoked=$(revoked_publishers) ||
        fail 'The Registry cannot be asked which publisher keys were revoked. Start FuzzyPeanut, then run update again. Nothing was changed.'
    mkdir "$work/keys"
    release_pems "$work/keys" "$revoked"
    compgen -G "$work/keys/publisher-*.pem" >/dev/null ||
        fail "Refused: every publisher key this installer trusts was revoked on this installation. Get install.sh of the newer release, check its publisher key and run it with update (docs/release-keys.md, Revoking the publisher key). Nothing was changed."
    for name in suite.json suite.sig; do
        tree_get "$name" "$work/$name" || fail "Could not fetch $name from $tree. Nothing was changed."
    done
    verified=
    for key in "$work"/keys/publisher-*.pem; do
        status=0
        channel=${key##*-}
        bash "$installer/plan.sh" "$work/suite.json" "$work/suite.sig" "$key" "$(architecture)" --channel "${channel%.pem}" \
            >/dev/null 2>"$work/plan.refusal" || status=$?
        if [[ $status == 0 ]]; then
            verified=$key
            break
        fi
        [[ $status != 3 ]] || release_refused 3 "$work/plan.refusal" 'Nothing was changed.'
    done
    [[ -n "$verified" ]] ||
        fail "Refused: suite.json from $tree is not a release signed by the FuzzyPeanut publisher key. Nothing was changed."
    offered=$(jq -r .version "$work/suite.json")
    if [[ "$offered" == "$installed" ]]; then
        echo "Already up to date ($installed)."
        return
    fi
    version_before "$offered" "$installed" &&
        fail "Refused: $tree offers release $offered, older than the installed $installed. To return to the release before the last update, use rollback. Nothing was changed."
    [[ "$(release_kind "$installed") $(jq -r .channel "$work/suite.json")" != 'development stable' ]] || stable_step "$work/suite.json"
    if [[ "$offered" == "$release_version" ]]; then
        update
        return
    fi
    say "Fetching the installer of FuzzyPeanut $offered from $tree"
    tree_get fuzzypeanut-installer.tar.gz "$work/bundle" ||
        fail "Could not fetch the installer of $offered from $tree. Nothing was changed."
    [[ "$(jq -r '.installer["fuzzypeanut-installer.tar.gz"]' "$work/suite.json")" == "sha256:$(sha256sum "$work/bundle" | cut -d' ' -f1)" ]] ||
        fail "Refused: suite.json from $tree names another installer than the one it serves. Nothing was changed."
    target=$(dirname "$checkout")/$offered
    release_unpack "$work/bundle" "$offered" "$target"
    rm -rf -- "$work"
    trap - EXIT
    say "Verified the installer of $offered; continuing the update with it ($target)"
    local input approvals=()
    for input in "${approved_inputs[@]}"; do approvals+=(--approve-input "$input"); done
    exec env -u FP_SUITE_TAG bash "$target/$installer/suite.sh" update "${approvals[@]}"
}

# The installer of the earlier release VERSION, kept in FP_HOME/installers when it installed or updated, unpacked
# beside this installer in a directory named by its version. Its bundle must have the digest its kept suite.json
# names. Works offline.
release_previous() {
    local version=$1 kept=$home/installers/$1
    [[ -f "$kept/fuzzypeanut-installer.tar.gz" && -f "$kept/suite.json" ]] ||
        fail "The installer of $version is not kept in $kept, so rollback cannot return to it. Nothing was changed."
    [[ "$(jq -r .version "$kept/suite.json")" == "$version" &&
       "$(jq -r '.installer["fuzzypeanut-installer.tar.gz"]' "$kept/suite.json")" == "sha256:$(sha256sum "$kept/fuzzypeanut-installer.tar.gz" | cut -d' ' -f1)" ]] ||
        fail "The installer of $version kept in $kept does not match its suite.json. Nothing was changed."
    release_unpack "$kept/fuzzypeanut-installer.tar.gz" "$version" "$(dirname "$checkout")/$version"
}
