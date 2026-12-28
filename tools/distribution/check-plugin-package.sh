#!/usr/bin/env bash
# Verify an independent development package. No release keys or registry writes.
set -euo pipefail
if [[ $# != 5 || ! $1 =~ ^[a-z0-9][a-z0-9-]*/[a-z0-9][a-z0-9-]*$ || ! $2 =~ ^[a-z0-9-]+(\.[a-z0-9-]+)+$ ||
      ! $3 =~ ^[0-9]+\.[0-9]+\.[0-9]+-dev\.[1-9][0-9]*$ ]]; then
    echo 'Usage: check-plugin-package.sh OWNER/REPOSITORY PLUGIN_ID X.Y.Z-dev.N ARTIFACTS OUTPUT_DIRECTORY' >&2
    exit 2
fi
repo=$1 name=${1#*/} plugin=$2 version=$3
inputs=$(cd "$4" && pwd -P)
output=$5
# As in release.sh, only an explicit qualification scope leaves out ARM64 (fuzzypeanut/fuzzypeanut#246).
release_arches=${FP_RELEASE_ARCHITECTURES-amd64,arm64}
case "$release_arches" in
    amd64) arches=(amd64); scope=(--amd64-only) ;;
    amd64,arm64) arches=(amd64 arm64); scope=() ;;
    *) echo 'FP_RELEASE_ARCHITECTURES must be amd64 or amd64,arm64' >&2; exit 2 ;;
esac
[[ ! -e "$output" && ! -L "$output" ]] || { echo 'Use a new output directory' >&2; exit 1; }
tools=$(cd "$(dirname "$0")" && pwd -P)
# shellcheck source=tools/distribution/oci.sh
source "$tools/oci.sh"
revision=$(git rev-parse --verify 'HEAD^{commit}')
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
uid="$(id -u):$(id -g)"
python=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
offline=(--rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges --user "$uid")

# Verify the exact contents received from each native runner again before merging.
mkdir "$work/index"
inspect() {
    docker run "${offline[@]}" -v "$tools:/tools:ro" -v "$inputs:/inputs:ro" -v "$work/index:/index" \
        "$python" python -I "/tools/$1" "${@:2}"
}
archives=()
for arch in "${arches[@]}"; do
    archives+=("/inputs/$arch/$name.oci.tar")
    base="$inputs/$arch/$name"
    [[ $(cat "$base.revision") == "$revision" ]] || { echo "Wrong source revision on $arch" >&2; exit 1; }
    image=$(inspect describe_image.py "/inputs/$arch/$name.oci.tar" "$arch" "$revision" "/inputs/$arch/$name")
    [[ "$image" == "$(cat "$base.digest")" ]] || { echo "Wrong image digest on $arch" >&2; exit 1; }
done
for arch in "${arches[@]:1}"; do cmp "$inputs/amd64/$name.main.js" "$inputs/$arch/$name.main.js"; done
[[ -s "$inputs/amd64/$name.main.js" ]] || { echo "Empty plugin frontend" >&2; exit 1; }
module_notices check "$inputs/amd64/$name.notices.tar" "$inputs/amd64/$name.main.js"
index=$(inspect release-image.py "${scope[@]}" merge "$name" "$version" "https://github.com/$repo" "$revision" \
    "${archives[@]}" /index/layout)
[[ "$index" =~ ^sha256:[a-f0-9]{64}$ ]]
echo "Verified $release_arches: reports, notices and frontend for $repo at $revision"

# The repository gets an isolated staging area and a disposable signing key in tmpfs.
# It has no access to the checked image layers, the Registry verifier or host credentials.
package="$work/package"
mkdir -p "$package/blobs" "$work/source"
git archive "$revision" | tar -xf - -C "$work/source"
cp "$work/index/layout/blobs/sha256/${index#sha256:}" "$package/blobs/"
frontend="$inputs/amd64/$name.main.js"
repository="ghcr.io/$repo"
key_id="$plugin-fixture-key"
public=$(docker run "${offline[@]}" --tmpfs /tmp:rw,nosuid,nodev,noexec,size=32m \
    -v "$work/source:/source:ro" -v "$frontend:/main.js:ro" -v "$package:/package" \
    "$python" sh -ec '
        openssl genpkey -algorithm ED25519 -out /tmp/fixture.key
        openssl pkey -in /tmp/fixture.key -pubout -outform DER -out /tmp/public
        python -I -c "import base64; print(base64.urlsafe_b64encode(open(\"/tmp/public\",\"rb\").read()[-32:]).decode().rstrip(\"=\"))"
        python -B /source/package.py /package/blobs "$1" /main.js /tmp/fixture.key /package/manifest.json \
            --version "$2" --key-id "$3" >&2
    ' sh "$repository@$index" "$version" "$key_id")
[[ "$public" =~ ^[A-Za-z0-9_-]{43}$ ]]
[[ -f "$package/manifest.json" && ! -L "$package/manifest.json" && -d "$package/blobs" && ! -L "$package/blobs" ]] ||
    { echo 'Expected package manifest and blobs' >&2; exit 1; }
for blob in "$package"/blobs/*; do
    [[ -f "$blob" && ! -L "$blob" && ${blob##*/} =~ ^[a-f0-9]{64}$ ]] ||
        { echo 'Invalid staged blob' >&2; exit 1; }
    [[ "$(sha256sum "$blob" | cut -d" " -f1)" == "${blob##*/}" ]] || { echo 'Blob digest mismatch' >&2; exit 1; }
done
jq -n --arg id "$key_id" --arg ns "${plugin%.*}" --arg key "$public" \
    '{($id): {publisher:$ns, namespace:$ns, status:"active", public_key:$key}}' >"$work/trust.json"
asset=sha256:$(sha256sum "$frontend" | cut -d" " -f1)
jq -e --arg id "$plugin" --arg version "$version" --arg repo "$repository" --arg digest "$index" --arg asset "$asset" '
    .id == $id and .version == $version and (.services | length) == 1 and
    .services[0].image.repository == $repo and .services[0].image.digest == $digest and
    .frontend.entrypoint == "/main.js" and any(.frontend.assets[]; .path == "/main.js" and .digest == $asset)
' "$package/manifest.json" >/dev/null
# The independently verified OCI tree supplies the full set of image blobs.
cp "$work/index/layout/blobs/sha256/"* "$package/blobs/"
platform=$(cd "$tools/../.." && pwd -P)
registry=$(docker build -q -f "$platform/components/registry/Dockerfile" "$platform")
for arch in "${arches[@]}"; do
    digest=$(docker run "${offline[@]}" --pull never -v "$package:/package:ro" -v "$work/trust.json:/trust.json:ro" \
        "$registry" verify-package /package/manifest.json /trust.json /package/blobs "$arch")
    [[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]]
    echo "PASS Registry verified $plugin $version for linux/$arch ($digest)"
done
mkdir "$output"
mv "$package/manifest.json" "$package/blobs" "$work/trust.json" "$output/"
