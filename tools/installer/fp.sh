#!/usr/bin/env bash
# Keep operator operations scoped to the selected installation project.
set -euo pipefail
directory=$(cd "$(dirname "$0")" && pwd -P)
case "${1:-}" in
  plan|prepare)
    if [[ "$1" == prepare ]]; then
      [[ $# == 6 || $# == 7 ]] || { echo "Usage: fp.sh prepare MANIFEST SIGNATURE TRUST_KEY ARCH DIRECTORY [development|stable]" >&2; exit 2; }
      exec bash "$directory/plan.sh" "$2" "$3" "$4" "$5" ${7:+--channel "$7"} --prepare "$6"
    fi
    shift
    exec bash "$directory/plan.sh" "$@"
    ;;
  preflight)
    shift
    exec bash "$directory/preflight.sh" "$@"
    ;;
  initialize)
    [[ $# == 2 && -d "$2/verified-plan" ]] || { echo 'Supply a prepared installation directory.' >&2; exit 2; }
    state=$(realpath "$2")
    checkout=$(cd "$directory/../.." && pwd -P)
    exec docker run --rm --network none --read-only --cap-drop ALL --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER \
      --security-opt no-new-privileges --tmpfs /tmp:rw,nosuid,nodev,noexec,size=1m,mode=1777 \
      --mount "type=bind,source=$state,target=/installation" \
      --mount "type=bind,source=$directory/initialize.py,target=/initialize.py,readonly" \
      --mount "type=bind,source=$checkout/components/deploy/owner-dev-secrets.py,target=/owner-dev-secrets.py,readonly" \
      python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7 \
      python -B /initialize.py "$(id -u)" "$(id -g)"
    ;;
  status|diagnostics)
    [[ $# == 2 && "$2" =~ ^[a-z0-9][a-z0-9_-]{0,62}$ ]] || {
      echo 'Supply the exact installation Compose project name.' >&2
      exit 2
    }
    project=$2
    docker ps -a --filter "label=com.docker.compose.project=$project" \
      --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}'
    if [[ "$1" == diagnostics ]]; then
      docker compose version
      docker info --format 'Docker server {{.ServerVersion}} {{.OSType}}/{{.Architecture}}, {{.NCPU}} CPUs, {{.MemTotal}} bytes memory'
      docker volume ls --filter "label=com.docker.compose.project=$project" --format '{{.Name}}'
    fi
    ;;
  *)
    echo 'Usage: fp.sh plan ... | prepare ... | initialize DIRECTORY | preflight ... | status PROJECT | diagnostics PROJECT' >&2
    exit 2
    ;;
esac
