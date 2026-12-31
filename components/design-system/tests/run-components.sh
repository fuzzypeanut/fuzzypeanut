#!/usr/bin/env bash
# Runs components.mjs: Dialog and TagPicker in Chromium and Firefox, without services.
#   FP_TEST_BROWSER_IMAGE  built from components/shell/tests/Dockerfile
set -euo pipefail
cd "$(dirname "$0")/../../.."
for engine in ${FP_TEST_ENGINES:-chromium firefox}; do
    timeout -k 10 300 docker run --rm --init --pull never --network none -e HOME=/root -e "FP_TEST_ENGINE=$engine" \
        -v "$PWD/components/design-system:/design-system:ro" --entrypoint sh "${FP_TEST_BROWSER_IMAGE:?}" \
        -ec 'cp -R /design-system . && exec node design-system/tests/components.mjs'
done
