#!/usr/bin/env bash
# Builds the fixture plugin of PRD 0031 IN-8 (tools/installer/tests/fixture-plugin) and publishes it as a second
# local directory source, "fixture", of the installation at FP_HOME: runtime/sources/fixture, served to the fetcher
# as file:///sources/fixture/. Its publisher (net.example) and index keys are made for this run and kept in WORK; the
# values an administrator confirms in the Shell are written to WORK/fixture.json. Test use only.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
home=${1:?FP_HOME} work=${2:?WORK}
python_image=$(sed -n "s/^python_image=//p" tools/installer/suite.sh)
fixture=tools/installer/tests/fixture-plugin
image=fuzzypeanut-fixture-ledger:test
DOCKER_BUILDKIT=1 docker build -q -t "$image" "$fixture" >/dev/null
reference=$(docker image inspect "$image" --format '{{range .RepoDigests}}{{println .}}{{end}}' |
    grep -m1 '^fuzzypeanut-fixture-ledger@sha256:')
incoming=$(mktemp -d)
mkdir "$incoming/blobs"
docker save "$image" | tar -xf - -C "$incoming/blobs" --strip-components=2 blobs/sha256
mkdir -p "$work/fixture-keys"
docker run --rm --network none -v "$PWD/$fixture:/fixture:ro" -v "$incoming:/incoming" -v "$work/fixture-keys:/keys" \
    -v "$home/runtime/sources:/sources" "$python_image" python -B /fixture/package.py "docker.io/$reference" \
    "$(docker version --format '{{.Server.Arch}}')" "$(id -u)" >"$work/fixture.json"
rm -rf "$incoming"
docker run --rm --network none --user "$(id -u):999" -v "$work/fixture-keys:/keys:ro" \
    "fuzzypeanut-registry:$(cat "$home/tag")" sign-index /keys/index-unsigned.json /keys/index.key |
    tr -d '\n' >"$work/fixture-index.json"
docker run --rm --network none -v "$work/fixture-index.json:/index.json:ro" -v "$home/runtime/sources:/sources" \
    --entrypoint sh "$python_image" -ec \
    'install -o "$1" -g 999 -m 0640 /index.json /sources/fixture/index.json' sh "$(id -u)"
cat "$work/fixture.json"
