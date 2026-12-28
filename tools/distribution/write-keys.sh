#!/usr/bin/env bash
# Writes the release secrets for release.sh (PRD 0040 R-5, R-11) as KEYS/publisher/publisher.key and
# KEYS/index/index.key, mode 0600, from PUBLISHER_KEY, PUBLISHER_KEY_NEXT and INDEX_KEY (the secrets
# FP_RELEASE_PUBLISHER_KEY, FP_RELEASE_PUBLISHER_KEY_NEXT and FP_RELEASE_INDEX_KEY; an unset secret is empty).
# During a publisher key rotation the new key waits in one of the two publisher secrets while the other still signs
# (docs/release-keys.md); the signing key committed in OFFICIAL decides which one is used. The caller removes KEYS.
#
#   write-keys.sh OFFICIAL KEYS
#   write-keys.sh --index-only KEYS   for the weekly re-signing, which gets no publisher secret (PRD 0095 R-10)
set -euo pipefail
[[ $# == 2 ]] || { sed -n '2,9p' "$0" >&2; exit 2; }
if [[ "$1" == --index-only ]]; then
    [[ -z "${PUBLISHER_KEY:-}${PUBLISHER_KEY_NEXT:-}" ]] || { echo 'The re-signing must not receive a publisher key.' >&2; exit 1; }
    umask 077
    install -d -m 700 "$2" "$2/index"
    printf '%s\n' "${INDEX_KEY:?FP_RELEASE_INDEX_KEY is not set}" >"$2/index/index.key"
    exit
fi
official=$(realpath "$1")
umask 077
install -d -m 700 "$2" "$2/publisher" "$2/index" "$2/secrets"
keys=$(realpath "$2")
: >"$keys/secrets/key" && : >"$keys/secrets/next"
[[ -z "${PUBLISHER_KEY:-}" ]] || printf '%s\n' "$PUBLISHER_KEY" >"$keys/secrets/key"
[[ -z "${PUBLISHER_KEY_NEXT:-}" ]] || printf '%s\n' "$PUBLISHER_KEY_NEXT" >"$keys/secrets/next"
printf '%s\n' "${INDEX_KEY:?FP_RELEASE_INDEX_KEY is not set}" >"$keys/index/index.key"
selected=$(docker run --rm --network none --user "$(id -u):$(id -g)" -v "$official:/official.json:ro" \
    -v "$keys/secrets:/secrets:ro" -v "$(realpath "$(dirname "$0")")/release-keys.py:/release-keys.py:ro" \
    python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7 \
    python -B /release-keys.py select /official.json /secrets/key /secrets/next)
mv "$keys/secrets/${selected##*/}" "$keys/publisher/publisher.key"
rm -rf "$keys/secrets"
echo "Signing with the publisher secret ${selected##*/} (key: FP_RELEASE_PUBLISHER_KEY, next: FP_RELEASE_PUBLISHER_KEY_NEXT)"
