#!/usr/bin/env bash
# OIDC wrapper conformance: a real Dex authorization-code login and platform session
# over private HTTPS, against an isolated PostgreSQL with the images' own executables.
set -euo pipefail
: "${FP_TEST_OIDC_IMAGE:?Set FP_TEST_OIDC_IMAGE to the OIDC wrapper image under test}"
: "${FP_TEST_IDENTITY_IMAGE:?Set FP_TEST_IDENTITY_IMAGE to the Identity image the wrapper establishes sessions with}"
root=$(mktemp -d /tmp/fp-oidc-conformance.XXXXXXXX)
project="fp-oidc-$(basename "$root" | cut -d . -f 2 | tr '[:upper:]' '[:lower:]')"
export FP_SECRETS_DIR="$root"
postgres=postgres@sha256:64c8b0d31e4ab6ea665e8426ea406a94bf52de3c05b3a4a8bf713704eefa9328
python=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
dex=ghcr.io/dexidp/dex@sha256:5d0656fce7d453c0e3b2706abf40c0d0ce5b371fb0b73b3cf714d05f35fa5f86
compose() { docker compose -p "$project" -f components/deploy/compose.yaml -f components/deploy/tests/compose.test.yaml "$@"; }
cleanup() {
    docker rm -f "$project-dex" "$project-identity" "$project-oidc-wrapper" >/dev/null 2>&1 || true
    compose down --volumes >/dev/null 2>&1 || true
    docker run --rm --network none -v "$root:/fixture" --entrypoint sh "$postgres" -ec 'find /fixture -mindepth 1 -delete'
    rmdir "$root"
}
trap cleanup EXIT
docker run --rm --network none -v "$root:/fixtures" -v "$PWD/components/deploy/tests:/tests:ro" \
    --entrypoint sh "$postgres" /tests/make-fixtures.sh
compose up -d --wait postgres
compose exec -T postgres sh -ec 'export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)"
    sh /etc/fp/provision-db.sh identity /fixture/first-migration /fixture/first-runtime >/dev/null
    sh /etc/fp/provision-db.sh oidc_wrapper /fixture/first-migration /fixture/first-runtime >/dev/null'
docker run -d --name "$project-dex" --network "${project}_postgres" --network-alias fp-client --read-only --user 999:999 \
    --tmpfs /tmp -v "$PWD/components/oidc-wrapper/tests/dex.yaml:/etc/dex/conformance.yaml:ro" -v "$root/client:/fixture:ro" \
    "$dex" dex serve /etc/dex/conformance.yaml >/dev/null
dex_address=$(docker inspect --format "{{(index .NetworkSettings.Networks \"${project}_postgres\").IPAddress}}" "$project-dex")
mkdir "$root/bin" "$root/deps"
for pair in "$FP_TEST_IDENTITY_IMAGE:identity" "$FP_TEST_OIDC_IMAGE:oidc-wrapper"; do
    docker create --name "$project-${pair##*:}" --network none "${pair%:*}" >/dev/null
    docker cp "$project-${pair##*:}:/usr/local/bin/fp-${pair##*:}" "$root/bin/"
    docker rm "$project-${pair##*:}" >/dev/null
done
# The private PostgreSQL network has no route out: install the hash-locked fixture dependencies first.
docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$root/deps:/deps" \
    -v "$PWD/components/oidc-wrapper/tests/requirements.lock:/requirements.lock:ro" "$python" \
    python -m pip install --disable-pip-version-check --no-cache-dir --require-hashes -r /requirements.lock --target /deps
docker run --rm --network "${project}_postgres" --user 999:999 -e HOME=/tmp -e PYTHONPATH=/deps \
    -e FP_OIDC_APPROVED_IP="$dex_address" \
    -v "$root/client:/fixture:ro" -v "$root/client:/run/fp:ro" -v "$root/bin:/app:ro" \
    -v "$root/deps:/deps:ro" -v "$PWD/components/oidc-wrapper/tests:/tests:ro" "$python" python -Bu /tests/conformance.py \
    || { docker logs "$project-dex"; exit 1; }
