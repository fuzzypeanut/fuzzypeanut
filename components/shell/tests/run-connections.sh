#!/usr/bin/env bash
# PRD 0100: the browser test connections.mjs with the built Shell. FP_TEST_SHELL_DIST is its dist directory. Without it
# the files come from FP_TEST_SHELL_IMAGE. FP_TEST_SCREENSHOTS: an existing directory for pictures of the page.
set -euo pipefail
work=$(mktemp -d "${TMPDIR:-/tmp}/fp-connections.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
dist=${FP_TEST_SHELL_DIST:-}
if [[ -z "$dist" ]]; then
    dist="$work/dist"
    cid=$(docker create --pull never --network none "${FP_TEST_SHELL_IMAGE:-fp-ci-shell:local}")
    docker cp "$cid:/usr/share/fuzzypeanut/shell" "$dist"
    docker rm "$cid" >/dev/null
fi
pictures=()
if [[ -n "${FP_TEST_SCREENSHOTS:-}" ]]; then pictures=(-v "$FP_TEST_SCREENSHOTS:/pictures" -e FP_TEST_SCREENSHOTS=/pictures); fi
docker run --rm --init --network none --cpus 2 --memory 2g --user "$(id -u):$(id -g)" -e HOME=/tmp "${pictures[@]}" -v "$dist:/dist:ro" \
    -v "$PWD/components/shell/tests/connections.mjs:/fixture-test/connections.mjs:ro" --entrypoint timeout \
    "${FP_TEST_BROWSER_IMAGE:-fp-ci-browser:local}" 120 node connections.mjs
