#!/usr/bin/env bash
# OIDC wrapper conformance: a real Dex authorization-code login and platform session
# over private HTTPS, against an isolated PostgreSQL with the images' own executables.
set -euo pipefail
: "${FP_TEST_OIDC_IMAGE:?Set FP_TEST_OIDC_IMAGE to the OIDC wrapper image under test}"
: "${FP_TEST_IDENTITY_IMAGE:?Set FP_TEST_IDENTITY_IMAGE to the Identity image the wrapper establishes sessions with}"
root=$(mktemp -d /tmp/fp-oidc-conformance.XXXXXXXX)
project="fp-oidc-$(basename "$root" | cut -d . -f 2 | tr '[:upper:]' '[:lower:]')"
export FP_SECRETS_DIR="$root"
postgres=postgres@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc
python=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
dex=ghcr.io/dexidp/dex@sha256:5d0656fce7d453c0e3b2706abf40c0d0ce5b371fb0b73b3cf714d05f35fa5f86
keycloak=quay.io/keycloak/keycloak@sha256:9409c59bdfb65dbffa20b11e6f18b8abb9281d480c7ca402f51ed3d5977e6007
compose() { docker compose -p "$project" -f components/deploy/compose.yaml -f components/deploy/tests/compose.test.yaml "$@"; }
cleanup() {
    docker rm -f "$project-dex" "$project-keycloak" "$project-identity" "$project-oidc-wrapper" >/dev/null 2>&1 || true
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
# PRD 0041: TEST FIXTURE ONLY. Keycloak returns auth_time and honours prompt=login and max_age, which the
# administrator step-up needs and Dex v2.44 lacks. Its certificate comes from the disposable test CA.
docker run --rm --network none -v "$root:/fixtures" --entrypoint sh "$postgres" -ec '
    mkdir -p /fixtures/keycloak && cd /fixtures/keycloak
    openssl req -new -newkey rsa:2048 -nodes -subj /CN=fp-keycloak -keyout tls.key -out request 2>/dev/null
    printf "subjectAltName=DNS:fp-keycloak\nextendedKeyUsage=serverAuth\nbasicConstraints=critical,CA:FALSE\n" >extensions
    openssl x509 -req -in request -CA /fixtures/ca/cert -CAkey /fixtures/ca/key -CAcreateserial -days 2 \
        -extfile extensions -out tls.crt 2>/dev/null
    rm request extensions
    chown -R 1000:0 /fixtures/keycloak'
docker run -d --name "$project-keycloak" --network "${project}_postgres" --network-alias fp-keycloak --memory 2g \
    -v "$root/keycloak:/fixture:ro" \
    -v "$PWD/components/oidc-wrapper/tests/keycloak-realm.json:/opt/keycloak/data/import/realm.json:ro" \
    "$keycloak" start-dev --import-realm --http-enabled=false --https-port=8443 \
    --https-certificate-file=/fixture/tls.crt --https-certificate-key-file=/fixture/tls.key \
    --hostname=https://fp-keycloak:8443 >/dev/null
# Read the entire log. With pipefail, grep -q can close the pipe on the
# startup message and make docker logs fail while writing the next line.
for attempt in $(seq 0 120); do
    if docker logs "$project-keycloak" 2>&1 | grep -F 'started in' >/dev/null; then break; fi
    if (( attempt == 120 )); then docker logs "$project-keycloak"; exit 1; fi
    sleep 2
done
keycloak_address=$(docker inspect --format "{{(index .NetworkSettings.Networks \"${project}_postgres\").IPAddress}}" "$project-keycloak")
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
cp components/deploy/tests/given_up.py "$root/deps/"
docker run --rm --network "${project}_postgres" --user 999:999 -e HOME=/tmp -e PYTHONPATH=/deps \
    -e FP_OIDC_APPROVED_IP="$dex_address" -e FP_KEYCLOAK_APPROVED_IP="$keycloak_address" \
    -v "$root/client:/fixture:ro" -v "$root/client:/run/fp:ro" -v "$root/bin:/app:ro" \
    -v "$root/deps:/deps:ro" -v "$PWD/components/oidc-wrapper/tests:/tests:ro" "$python" python -Bu /tests/conformance.py \
    || { docker logs "$project-dex"; docker logs --tail 80 "$project-keycloak"; exit 1; }
