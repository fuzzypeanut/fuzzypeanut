#!/usr/bin/env bash
# Runs confirmation-live.mjs against the built Shell, with simulated services.
#   FP_TEST_SHELL_IMAGE    an image that holds the built Shell in FP_TEST_SHELL_DIST
#   FP_TEST_BROWSER_IMAGE  built from components/shell/tests/Dockerfile
#   FP_TEST_SHOTS          optional: a directory for screenshots
set -euo pipefail
cd "$(dirname "$0")/../../.."
work=$(mktemp -d)
container=
trap '[[ -z "$container" ]] || docker rm "$container" >/dev/null; rm -rf -- "$work"' EXIT
container=$(docker create --pull never --network none "${FP_TEST_SHELL_IMAGE:?}")
docker cp "$container:${FP_TEST_SHELL_DIST:-/usr/share/fuzzypeanut/shell}" "$work/site" >/dev/null
for engine in ${FP_TEST_ENGINES:-chromium firefox}; do
    echo "== $engine"
    # Firefox needs a home directory that belongs to its user.
    docker run --rm --pull never --network none --memory 2g -e HOME=/root -e "FP_TEST_ENGINE=$engine" ${FP_TEST_SHOTS:+-e FP_TEST_SHOT=/shots -v "$FP_TEST_SHOTS:/shots"} -v "$work/site:/site:ro" \
        -v "$PWD/components/shell/tests/confirmation-live.mjs:/fixture-test/live.mjs:ro" \
        --entrypoint node "${FP_TEST_BROWSER_IMAGE:?}" live.mjs
done
