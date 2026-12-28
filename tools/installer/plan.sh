#!/usr/bin/env bash
set -euo pipefail
usage='Usage: plan.sh MANIFEST SIGNATURE TRUST_KEY amd64|arm64 [--channel development|stable] [--format FORMAT | --prepare DIRECTORY]'
[[ $# -ge 4 ]] || { echo "$usage" >&2; exit 2; }
directory=$(cd "$(dirname "$0")" && pwd -P)
for file in "$1" "$2" "$3"; do [[ -f "$file" ]] || { echo "Missing input: $file" >&2; exit 2; }; done
mount=()
args=("$4")
inputs=("${@:1:3}")
shift 4
if [[ $# -ge 2 && "$1" == --channel ]]; then
    args+=(--channel "$2")
    shift 2
fi
[[ $# == 0 || $# == 2 && ( "$1" == --format || "$1" == --prepare ) ]] || { echo "$usage" >&2; exit 2; }
if [[ "${1:-}" == --prepare ]]; then
    [[ -d "$2" ]] || { echo 'Create a private installation directory first.' >&2; exit 2; }
    state=$(realpath "$2")
    mount=(--mount "type=bind,source=$state,target=/installation")
    args+=(--prepare /installation)
else
    args+=("$@")
fi
exec docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
    "${mount[@]}" --user "$(id -u):$(id -g)" --tmpfs /tmp:rw,nosuid,nodev,noexec,size=1m,mode=1777 \
    --mount "type=bind,source=$directory/plan.py,target=/plan.py,readonly" \
    --mount "type=bind,source=$(realpath "${inputs[0]}"),target=/manifest,readonly" \
    --mount "type=bind,source=$(realpath "${inputs[1]}"),target=/signature,readonly" \
    --mount "type=bind,source=$(realpath "${inputs[2]}"),target=/release.pem,readonly" \
    python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7 \
    python -B /plan.py /manifest /signature /release.pem "${args[@]}"
