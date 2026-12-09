#!/usr/bin/env bash
# Sign only the exact candidate bytes. The key is never copied into the checkout or build artifacts.
set -euo pipefail
[[ $# == 2 && -f "$1" && -f "$2" ]] || {
    echo 'Usage: sign-suite-candidate.sh SUITE_JSON LOCAL_TEST_SIGNING_KEY > SUITE_SIGNATURE' >&2
    exit 2
}
[[ ! -t 1 ]] || { echo 'Redirect the binary signature to a file.' >&2; exit 2; }
exec docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
    --user "$(id -u):$(id -g)" \
    --mount "type=bind,source=$(realpath "$1"),target=/candidate.json,readonly" \
    --mount "type=bind,source=$(realpath "$2"),target=/local-key.pem,readonly" \
    python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7 \
    openssl pkeyutl -sign -rawin -inkey /local-key.pem -in /candidate.json
