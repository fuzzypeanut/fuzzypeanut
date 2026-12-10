#!/usr/bin/env bash
set -euo pipefail
python=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
postgres=postgres@sha256:64c8b0d31e4ab6ea665e8426ea406a94bf52de3c05b3a4a8bf713704eefa9328
node=node@sha256:49f7adaf9f1574bc45c20ea317139b39a59d7e758d0e93745e112fd85cb42623
rust=rust@sha256:c0a38f5662afdb298898da1d70b909af4bda4e0acff2dc52aea6360a9b9c6956
fixture=$(mktemp -d /tmp/fp-sdk-https.XXXXXXXX)
project="fp-sdk-$(basename "$fixture" | cut -d . -f 2 | tr '[:upper:]' '[:lower:]')"
chmod 755 "$fixture"
cleanup() {
    docker rm -f "$project" >/dev/null 2>&1 || true
    docker network rm "$project" >/dev/null 2>&1 || true
    docker run --rm --network none -v "$fixture:/fixture" --entrypoint sh "$postgres" -ec 'find /fixture -mindepth 1 -delete'
    rmdir "$fixture"
}
trap cleanup EXIT
# Generated models, operations and operationId coverage for all three SDKs.
mkdir -m 777 "$fixture/generator" "$fixture/typescript"
docker run --rm --user 999:999 -e HOME=/tmp -v "$PWD/contracts/conformance:/conformance:ro" -v "$fixture/generator:/deps" \
    "$python" python -m pip install --disable-pip-version-check --no-cache-dir --no-deps --require-hashes \
    -r /conformance/generator-requirements.lock --target /deps >/dev/null
docker run --rm --network none --user 999:999 -e PYTHONPATH=/deps -v "$fixture/generator:/deps:ro" -v "$PWD:/work:ro" \
    -w /work "$python" python -B contracts/conformance/generate_sdk.py --check
# The TypeScript conformance client runs from its compiled package.
docker run --rm --user 999:999 -e HOME=/tmp -v "$PWD/components/sdk-typescript:/source:ro" -v "$fixture/typescript:/build" \
    "$node" sh -ec 'cp -R /source/* /build/ && cd /build && npm ci --no-audit --no-fund >/dev/null && npm run build >/dev/null'
docker run --rm --network none -v "$fixture:/fixtures" -v "$PWD/components/deploy/tests:/tests:ro" \
    --entrypoint sh "$postgres" /tests/make-fixtures.sh
docker network create "$project" >/dev/null
docker run -d --name "$project" --network "$project" --network-alias fp-client --user 999:999 \
    -v "$PWD:/work:ro" -v "$fixture/client:/fixture:ro" "$python" python -Bu /work/contracts/conformance/sdk_https.py >/dev/null
run() {
    docker run --rm --network "$project" --user 999:999 -e FP_SDK_TEST_ORIGIN=https://fp-client:8443 \
        -e FP_SDK_TEST_CA=/fixture/ca.crt -v "$PWD:/work:ro" -v "$fixture/client:/fixture:ro" -w /work "$@"
}
run -e PYTHONPATH=/work/components/sdk-python "$python" python -B components/sdk-python/tests/https_conformance.py
run -e NODE_EXTRA_CA_CERTS=/fixture/ca.crt -v "$fixture/typescript:/typescript:ro" "$node" \
    node /typescript/tests/https-conformance.mjs
run -e CARGO_HOME=/tmp/cargo -e CARGO_TARGET_DIR=/tmp/target "$rust" \
    cargo test --locked --manifest-path components/sdk-rust/Cargo.toml --test https -- --ignored
docker logs "$project" > "$fixture/requests.log" 2>&1
test "$(grep -c 'GET /api/v1/fixture/redirect ' "$fixture/requests.log")" -eq 3
! grep -F '/api/v1/fixture/no-forward' "$fixture/requests.log"
echo 'PASS no SDK followed the redirect target'
