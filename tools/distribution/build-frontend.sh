#!/usr/bin/env bash
# Build one application's signed frontend module (main.js) for the release, exactly as the installer builds it
# (suite.sh build_images): the application's Web.Dockerfile, or tools/installer/web.Dockerfile with the installer's
# pinned Node image. Writes OUTPUT_DIRECTORY/APP.main.js.
set -euo pipefail
cd "$(dirname "$0")/../.."
[[ $# == 3 ]] || { echo 'Usage: build-frontend.sh APP amd64|arm64 OUTPUT_DIRECTORY' >&2; exit 2; }
app=$1 arch=$2
[[ "$arch" == amd64 || "$arch" == arm64 ]] || exit 2
case "$app" in
    contacts) directory=contacts-starter ;;
    calendar | mail | documents | spreadsheets | presentations | files) directory=$app ;;
    *) echo "Not an application: $app" >&2; exit 2 ;;
esac
mkdir -p "$3"
output=$(cd "$3" && pwd -P)
node_image=$(sed -n 's/^node_image=//p' tools/installer/suite.sh)
[[ "$node_image" =~ ^node@sha256:[a-f0-9]{64}$ ]] || { echo 'suite.sh pins no Node image' >&2; exit 1; }
work=$(mktemp -d "$output/.frontend.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/source"
git archive HEAD | tar -xf - -C "$work/source"
context=$work/source
args=(--file "$work/source/components/$directory/Web.Dockerfile")
if [[ ! -f "$work/source/components/$directory/Web.Dockerfile" ]]; then
    args=(--file "$work/source/tools/installer/web.Dockerfile" --build-arg "APP=$directory" --build-arg "NODE_IMAGE=$node_image")
fi
# An application that moved to its own repository (PRD 0052 R-6): that repository's Web.Dockerfile at the commit
# compat/suite.json pins, as build-image.sh builds its image; a release never builds a local checkout.
# shellcheck source=tools/installer/components.sh
source tools/installer/components.sh
if component_pin "$app" commit >/dev/null; then
    unset "FP_COMPONENT_DIR_${app^^}"
    context=$(component_source "$app")
    args=(--file "$context/Web.Dockerfile")
    echo "$app: building the frontend from $(component_pin "$app" repository) at $(component_pin "$app" commit)"
fi
docker buildx build --platform "linux/$arch" "${args[@]}" --output "type=local,dest=$work/out" "$context"
[[ -s "$work/out/dist/main.js" ]] || { echo "$app: the build produced no main.js" >&2; exit 1; }
mv "$work/out/dist/main.js" "$output/$app.main.js"
