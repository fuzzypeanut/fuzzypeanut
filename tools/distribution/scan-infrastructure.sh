#!/usr/bin/env bash
# Scans the third-party images that the supported installation runs (AMD64) and compares every high and critical
# finding with the register, docs/infrastructure-findings.tsv. Fails on a finding the register does not list, and on a
# register entry for an image that is no longer pinned. Being listed means known and open, never accepted
# (docs/infrastructure-findings.md). --write replaces the register with the scan results, for review.
set -euo pipefail
[[ $# == 0 || ( $# == 1 && $1 == --write ) ]] || { echo 'Usage: scan-infrastructure.sh [--write]' >&2; exit 2; }
: "${FP_TRIVY_IMAGE:?Provide the reviewed scanner digest from .github/workflows/container-candidates.yml}"
[[ "$FP_TRIVY_IMAGE" =~ ^[a-zA-Z0-9./_-]+@sha256:[a-f0-9]{64}$ ]] || exit 2
export LC_ALL=C
cd "${FP_ROOT:-$(dirname "$0")/../..}"
register=docs/infrastructure-findings.tsv
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/cache"

# The images the installer and the suite chart name by digest, and PostgreSQL from the base Compose file. The other
# services in that file belong to the older foundation deployment, which suite.sh never starts.
reference='[a-z0-9][a-z0-9./_-]*(:[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}'
{
    grep -d skip -hoE "$reference" tools/installer/*
    grep -hoE "$reference" components/deploy/helm/suite/values.yaml
    grep -hoE "postgres:[^@ ]+@sha256:[0-9a-f]{64}" components/deploy/compose.yaml
} | sed -E 's/:[A-Za-z0-9._-]+@/@/; s#^docker\.io/(library/)?##' | sort -u >"$work/pins"

while read -r image; do
    docker run --rm --user "$(id -u):$(id -g)" --cap-drop ALL --security-opt no-new-privileges \
        --tmpfs /tmp:rw,mode=1777 --mount "type=bind,source=$work/cache,target=/cache" \
        "$FP_TRIVY_IMAGE" image --cache-dir /cache --quiet --image-src remote --platform linux/amd64 \
        --scanners vuln --severity HIGH,CRITICAL --format json "$image" >"$work/report.json" ||
        { echo "The scan of $image failed." >&2; exit 1; }
    jq -e '.Metadata.ImageConfig.architecture == "amd64" and (.Results | length > 0)' "$work/report.json" >/dev/null ||
        { echo "The scan of $image recognized no AMD64 packages." >&2; exit 1; }
    jq -r --arg image "$image" '.Results[].Vulnerabilities[]? | [$image, .Severity, .VulnerabilityID, .PkgName] | @tsv' \
        "$work/report.json"
done <"$work/pins" | sort -u >"$work/found"

if [[ "${1:-}" == --write ]]; then
    { printf 'image\tseverity\tadvisory\tpackage\n'; cat "$work/found"; } >"$register"
    exit
fi
tail -n +2 "$register" | sort -u >"$work/listed"
status=0
echo '| Image | Open critical | Open high |'
echo '| --- | ---: | ---: |'
while read -r image; do
    awk -F'\t' -v image="$image" '$1 == image { n[$2]++ } END { printf "| `%s` | %d | %d |\n", image, n["CRITICAL"], n["HIGH"] }' "$work/found"
done <"$work/pins"
echo
echo 'Counts are packages with a finding. All of them are open: the register accepts none.'
cut -f1 "$work/listed" | sort -u | comm -13 "$work/pins" - >"$work/unpinned"
if [[ -s "$work/unpinned" ]]; then
    status=1
    printf '\nFAIL: the register lists images that the installation no longer pins:\n'
    sed 's/^/- /' "$work/unpinned"
fi
comm -23 "$work/found" "$work/listed" >"$work/new"
if [[ -s "$work/new" ]]; then
    status=1
    printf '\nFAIL: findings that the register does not list:\n'
    sed 's/^/- /; s/\t/ /g' "$work/new"
fi
# A finding disappears when the scanner's data changes. That is worth a review, but it blocks nothing.
comm -13 "$work/found" "$work/listed" | grep -vFf "$work/unpinned" >"$work/gone" || true
if [[ -s "$work/gone" ]]; then
    printf '\nNOTE: listed findings that the scanner no longer reports:\n'
    sed 's/^/- /; s/\t/ /g' "$work/gone"
fi
exit "$status"
