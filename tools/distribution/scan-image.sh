#!/usr/bin/env bash
set -euo pipefail
[[ $# == 2 ]] || { echo 'Usage: scan-image.sh OCI_ARCHIVE REPORT_PATH' >&2; exit 2; }
: "${FP_TRIVY_IMAGE:?Provide a reviewed digest-pinned Trivy scanner image}"
[[ "$FP_TRIVY_IMAGE" =~ ^[a-zA-Z0-9./:_-]+@sha256:[a-f0-9]{64}$ ]] ||
    { echo "$FP_TRIVY_IMAGE is not pinned by digest" >&2; exit 2; }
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
    "$FP_TRIVY_IMAGE" image --no-progress --input /image --scanners vuln --severity HIGH,CRITICAL \
    --exit-code 1 --format json >"$report"
