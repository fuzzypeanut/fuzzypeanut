#!/usr/bin/env bash
set -euo pipefail
[[ $# == 4 || $# == 6 && ( "$5" == --format || "$5" == --prepare ) ]] || { echo 'Usage: plan.sh MANIFEST SIGNATURE TRUST_KEY amd64|arm64 [--format FORMAT | --prepare DIRECTORY]' >&2; exit 2; }
directory=$(cd "$(dirname "$0")" && pwd -P)
for file in "$1" "$2" "$3"; do [[ -f "$file" ]] || { echo "Missing input: $file" >&2; exit 2; }; done
mount=()
args=("${@:4}")
if [[ $# == 6 && "$5" == --prepare ]]; then
    [[ -d "$6" ]] || { echo 'Create a private installation directory first.' >&2; exit 2; }
    state=$(realpath "$6")
    mount=(--mount "type=bind,source=$state,target=/installation")
    args=("$4" --prepare /installation)
fi
exec docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
    "${mount[@]}" --user "$(id -u):$(id -g)" --tmpfs /tmp:rw,nosuid,nodev,noexec,size=1m,mode=1777 \
    --mount "type=bind,source=$directory/plan.py,target=/plan.py,readonly" \
    --mount "type=bind,source=$(realpath "$1"),target=/manifest,readonly" \
    --mount "type=bind,source=$(realpath "$2"),target=/signature,readonly" \
    --mount "type=bind,source=$(realpath "$3"),target=/release.pem,readonly" \
    python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7 \
    python -B /plan.py /manifest /signature /release.pem "${args[@]}"
