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
    python@sha256:8ecf205d1da0963036b80808e1d91b2a92c6eb305ecf9e663b5b4934e33d0f1f \
    python -B /plan.py /manifest /signature /release.pem "${args[@]}"
