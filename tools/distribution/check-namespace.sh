#!/usr/bin/env bash
# PRD 0040 R-12 (decision D-E): the first-party plugins, their capabilities and the installer's publisher trust use the
# org.fuzzypeanut namespace. org.example stays only for test fixtures, applied migrations and recorded history.
# Fails, naming each line, when a first-party manifest source (packager or template), application source, capability
# contract or installer policy file uses org.example, or when the installer trusts its publisher key for anything other
# than exactly org.fuzzypeanut.
#
#   check-namespace.sh [ROOT]     ROOT defaults to this checkout
set -euo pipefail
root=${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}
cd "$root"
found=0
scan() {
    local status=0
    grep -rnI 'org\.example' "$@" || status=$?
    case $status in
      0) found=1 ;;
      1) ;;
      *) echo "Cannot scan $*" >&2; exit 2 ;;
    esac
}
# Inspect the exact suite inputs even on a contributor machine with overrides or a populated cache.
source tools/installer/components.sh
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
export XDG_CACHE_HOME="$scratch"
for app in contacts calendar mail files documents spreadsheets presentations fp-auth; do
    override=${app^^}
    unset "FP_COMPONENT_DIR_${override//-/_}"
    directory=$(component_source "$app")
    # Tests (also test_*.py outside tests/, such as Mail's tools/test_release.py) and qualification fixtures may use
    # org.example; applied migrations are immutable; *.md records history.
    scan "$directory" --exclude-dir=tests --exclude-dir=qualification --exclude-dir=migrations \
        --exclude-dir=node_modules --exclude-dir=dist --exclude-dir=target --exclude='*.md' --exclude='test_*.py'
done
scan contracts/capabilities tools/distribution/verify-packages.sh tools/installer/configure.py tools/installer/publish.py \
    tools/installer/bundle.py tools/installer/plan.py
# The local publisher key is trusted for the official namespace and nothing broader.
trust=$(grep -c 'dict(publisher="org.fuzzypeanut", namespace="org.fuzzypeanut",' tools/installer/configure.py || true)
if [[ "$trust" != 1 ]]; then
    echo 'tools/installer/configure.py: the publisher trust is not exactly org.fuzzypeanut' >&2
    found=1
fi
if ((found)); then
    echo 'First-party plugins use org.fuzzypeanut (PRD 0040 R-12); org.example is for test fixtures only.' >&2
    exit 1
fi
echo 'PASS first-party manifests, application sources, capability contracts and installer trust use org.fuzzypeanut'
