#!/usr/bin/env bash
# The browser tests connections.mjs (PRD 0100) and content-picker-browser.mjs (PRD 0101) with the built Shell.
# With FP_TEST_DOCUMENTS_DIST, the dist directory of Documents' Web.Dockerfile, also document-draft-browser.mjs (PRD 0103).
# FP_TEST_SHELL_DIST is its dist directory. Without it the files come from FP_TEST_SHELL_IMAGE. FP_TEST_SCREENSHOTS: an existing directory for pictures of the page.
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
run() { # TEST [DOCKER OPTION...]
    local test=$1; shift
    docker run --rm --init --network none --cpus 2 --memory 2g --shm-size 512m --user "$(id -u):$(id -g)" -e HOME=/tmp "${pictures[@]}" "$@" -v "$dist:/dist:ro" \
        -v "$PWD/components/shell/tests/$test:/fixture-test/$test:ro" --entrypoint timeout \
        "${FP_TEST_BROWSER_IMAGE:-fp-ci-browser:local}" 120 node "$test"
}
for browser in chromium firefox; do run connections.mjs -e "FP_BROWSER=$browser"; done
for browser in chromium firefox; do run content-picker-browser.mjs -e "FP_BROWSER=$browser"; done
if [[ -n "${FP_TEST_DOCUMENTS_DIST:-}" ]]; then
    for browser in chromium firefox; do
        run document-draft-browser.mjs -e "FP_BROWSER=$browser" -v "$FP_TEST_DOCUMENTS_DIST:/documents:ro"
    done
else
    echo 'SKIP document-draft-browser.mjs: FP_TEST_DOCUMENTS_DIST is not set'
fi
