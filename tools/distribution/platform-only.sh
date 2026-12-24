#!/usr/bin/env bash
# PRD 0052 R-7. Only change the disposable CI checkout. A historical upgrade
# worktree still needs the exact source layout of its original revision.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_WORKSPACE:-} == "$PWD" ]]
git diff --quiet
git diff --cached --quiet
copies=(contacts-starter calendar mail files documents spreadsheets presentations fp-auth)
# Sparse checkout also filters linked upgrade worktrees. Move only these
# disposable working files outside the build context, leaving Git intact.
excluded=$(mktemp -d "${RUNNER_TEMP:?}/excluded-plugins.XXXXXXXX")
for copy in "${copies[@]}"; do
    if [[ -d components/$copy ]]; then mv "components/$copy" "$excluded/"; fi
    [[ ! -e components/$copy ]] || { echo "Unexpected local source for $copy" >&2; exit 1; }
done
test -f components/registry/Dockerfile
test -f components/authorization/Dockerfile
test -f components/deploy/helm/suite/Chart.yaml
test -f tools/installer/suite.sh
