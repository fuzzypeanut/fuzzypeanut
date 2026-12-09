#!/usr/bin/env bash
# Keep operator operations scoped to the selected installation project.
set -euo pipefail
directory=$(cd "$(dirname "$0")" && pwd -P)
case "${1:-}" in
  plan|prepare)
    if [[ "$1" == prepare ]]; then
      [[ $# == 6 ]] || { echo "Usage: fp.sh prepare MANIFEST SIGNATURE TRUST_KEY ARCH DIRECTORY" >&2; exit 2; }
      exec bash "$directory/plan.sh" "$2" "$3" "$4" "$5" --prepare "$6"
    fi
    shift
    exec bash "$directory/plan.sh" "$@"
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
    echo 'Usage: fp.sh plan ... | prepare ... | status PROJECT | diagnostics PROJECT' >&2
    exit 2
    ;;
esac
