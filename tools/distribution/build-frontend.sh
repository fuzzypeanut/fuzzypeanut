#!/usr/bin/env bash
# Build the pinned standalone native module for the release.
set -euo pipefail
cd "$(dirname "$0")/../.."
[[ $# == 3 ]] || { echo 'Usage: build-frontend.sh APP amd64|arm64 OUTPUT_DIRECTORY' >&2; exit 2; }
app=$1 arch=$2
[[ "$arch" == amd64 || "$arch" == arm64 ]] || exit 2
case "$app" in
    contacts | calendar | mail | documents | spreadsheets | presentations | files) ;;
    *) echo "Not an application: $app" >&2; exit 2 ;;
esac
mkdir -p "$3"
output=$(cd "$3" && pwd -P)
work=$(mktemp -d "$output/.frontend.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
source tools/installer/components.sh
unset "FP_COMPONENT_DIR_${app^^}"
context=$(XDG_CACHE_HOME="$work/pins" component_source "$app")
echo "$app: building the frontend from $(component_pin "$app" repository) at $(component_pin "$app" commit)"
docker buildx build --platform "linux/$arch" --file "$context/Web.Dockerfile" --output "type=local,dest=$work/out" "$context"
[[ -s "$work/out/dist/main.js" ]] || { echo "$app: the build produced no main.js" >&2; exit 1; }
mv "$work/out/dist/main.js" "$output/$app.main.js"
