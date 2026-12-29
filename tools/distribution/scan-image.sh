#!/usr/bin/env bash
set -euo pipefail
[[ $# == 2 ]] || { echo 'Usage: scan-image.sh OCI_ARCHIVE REPORT_PATH' >&2; exit 2; }
# shellcheck source=tools/distribution/scanner.sh
source "$(dirname "$0")/scanner.sh"
archive=$(realpath "$1")
report=$2
# Trivy reads an OCI image layout as a directory, so unpack the archive privately first.
layout=$(mktemp -d)
trap 'rm -rf "$layout"' EXIT
tar -xf "$archive" -C "$layout"
chmod -R a+rX "$layout"
# Scan the OCI artifact directly. Vulnerability database access belongs to the scanner only.
docker run --rm --cap-drop ALL --security-opt no-new-privileges \
    --mount "type=bind,source=$layout,target=/image,readonly" \
    "$scanner" image --no-progress --input /image --scanners vuln --severity HIGH,CRITICAL \
    --exit-code 1 --format json >"$report"
