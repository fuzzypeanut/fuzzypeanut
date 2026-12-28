#!/usr/bin/env bash
# Can everyone pull a published development release? Asks GHCR without any credential for each image of images.tsv and
# for the source tree (PRD 0040 owner action 7). A package that is still private, or that the release did not publish,
# is named with a link to its settings, and the check fails. Reads only; needs curl, jq and awk.
#
#   check-public.sh N      N is the number of the Release run, the last part of its suite version BASE-dev.N
set -euo pipefail
[[ $# == 1 && "$1" =~ ^[1-9][0-9]*$ ]] || { sed -n '2,6p' "$0" >&2; exit 2; }
organization=fuzzypeanut
types='application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json'
failed=0 count=0
while read -r name tag; do
    count=$((count + 1))
    token=$(curl -sS --max-time 30 "https://ghcr.io/token?service=ghcr.io&scope=repository:$organization/$name:pull" | jq -r '.token? // empty' 2>/dev/null) || token=
    status=$(curl -sS --max-time 30 -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $token" -H "Accept: $types" \
        "https://ghcr.io/v2/$organization/$name/manifests/$tag") || status='no answer'
    if [[ "$status" == 200 ]]; then
        echo "public      $name:$tag"
    else
        echo "NOT public  $name:$tag ($status)  https://github.com/orgs/$organization/packages/container/$name/settings"
        failed=$((failed + 1))
    fi
done < <(awk -v n="$1" '!/^#/ && NF { print $1, $5 "-dev." n } END { print "source", "dev." n }' "$(dirname "$0")/images.tsv")
((count > 1)) || { echo 'images.tsv names no image.' >&2; exit 1; }
((failed == 0)) || { echo "$failed of $count packages cannot be pulled by everyone." >&2; exit 1; }
echo "All $count packages are public."
