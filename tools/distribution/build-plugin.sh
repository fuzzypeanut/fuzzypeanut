#!/usr/bin/env bash
# Run from a standalone Rust plugin checkout. Builds only committed sources and writes local artifacts.
set -euo pipefail
if [[ $# -lt 3 || ! $1 =~ ^[a-z0-9][a-z0-9-]*/[a-z0-9][a-z0-9-]*$ || ! $2 =~ ^(amd64|arm64)$ ]]; then
    echo 'Usage: build-plugin.sh OWNER/REPOSITORY amd64|arm64 OUTPUT_DIRECTORY [VITE_CONFIG...]' >&2
    exit 2
fi
repository=$1 image=${1#*/} arch=$2
mkdir -p "$3"
output=$(cd "$3" && pwd -P)
shift 3
# shellcheck source=tools/distribution/oci.sh
source "$(dirname "$0")/oci.sh"
revision=$(git rev-parse --verify 'HEAD^{commit}')
work=$(mktemp -d "$output/.candidate.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
tree="$work/source"
mkdir "$tree"
git archive "$revision" | tar -xf - -C "$tree"
for name in Dockerfile Cargo.toml Cargo.lock; do
    [[ -f "$tree/$name" && ! -L "$tree/$name" && -s "$tree/$name" ]] || { echo "Expected $name at $revision" >&2; exit 1; }
done
if [[ -L "$tree/Web.Dockerfile" || ( -e "$tree/Web.Dockerfile" && $# == 0 ) || ( $# -gt 0 && ! -f "$tree/Web.Dockerfile" ) ]]; then
    echo 'A web plugin requires Web.Dockerfile and its Vite notice configurations together.' >&2
    exit 1
fi
for config in "$@"; do
    [[ "$config" != /* && "/$config/" != */../* && -f "$tree/$config" && ! -L "$tree/$config" ]] ||
        { echo "Expected a Vite configuration in the committed tree: $config" >&2; exit 1; }
done
license=$(docker run --rm --network none -v "$tree/Cargo.toml:/Cargo.toml:ro" \
    python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7 \
    python -I -c '
import tomllib
with open("/Cargo.toml", "rb") as manifest:
    cargo = tomllib.load(manifest)
license = cargo.get("package", {}).get("license")
if license == {"workspace": True}:
    license = cargo.get("workspace", {}).get("package", {}).get("license")
if not isinstance(license, str) or not license.strip():
    raise SystemExit("Cargo.toml needs an SPDX expression in package.license for the OCI label")
print(license)')
echo "Building $repository at $revision for linux/$arch"
export SOURCE_DATE_EPOCH
SOURCE_DATE_EPOCH=$(git log -1 --format=%ct "$revision")
bash "$distribution/notices.sh" --standalone "$tree" "$image" "$arch" "$work/notices" "$@"
build_oci "$work" "$arch" "$image" "$tree" "$tree/Dockerfile" "https://github.com/$repository" "$revision" \
    --label "org.opencontainers.image.description=$repository: development release, not for production" \
    --label "org.opencontainers.image.licenses=$license" --tag "ghcr.io/$repository:git-$revision"
if [[ $# -gt 0 ]]; then
    docker buildx build --platform "linux/$arch" --file "$tree/Web.Dockerfile" --output "type=local,dest=$work/web" "$tree"
    [[ -s "$work/web/dist/main.js" && ! -L "$work/web/dist/main.js" ]] || { echo 'Expected a native main.js' >&2; exit 1; }
    module_notices attach "$work/$image.notices.tar" "$work/web/dist/main.js"
    mv "$work/web/dist/main.js" "$output/$image.main.js"
fi
printf '%s\n' "$revision" >"$work/$image.revision"
mv "$work/$image.oci.tar" "$work/$image.digest" "$work/$image.revision" "$work/$image.notices.tar" "$output/"
