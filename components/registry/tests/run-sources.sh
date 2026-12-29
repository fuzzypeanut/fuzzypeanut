#!/usr/bin/env bash
# PRD 0031 increment 2: source fetching with the Registry image's own executable against an isolated PostgreSQL,
# the fixture HTTPS static source (sources_server.py), a digest-pinned OCI Distribution registry and local
# directories. The HTTPS phase runs with the internal sources network; the offline phase runs with only the
# PostgreSQL network, as the Compose fetcher does without its sources network.
set -euo pipefail
: "${FP_TEST_REGISTRY_IMAGE:?Set FP_TEST_REGISTRY_IMAGE to the Registry image under test}"
root=$(mktemp -d /tmp/fp-sources.XXXXXXXX)
chmod 755 "$root"
project="fp-sources-$(basename "$root" | cut -d . -f 2 | tr '[:upper:]' '[:lower:]')"
export FP_SECRETS_DIR="$root"
postgres=postgres@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc
python=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
# CNCF Distribution 3.0.0 (Apache-2.0), test-only.
distribution=registry@sha256:6c5666b861f3505b116bb9aa9b25175e71210414bd010d92035ff64018f9457e
network="$project-sources"
compose() { docker compose -p "$project" -f components/deploy/compose.yaml -f components/deploy/tests/compose.test.yaml "$@"; }
cleanup() {
    status=$?
    if ((status)); then
        docker logs "$project-oci" 2>&1 | tail -n 40 || true
        cat "$root/work/fetcher.log" 2>/dev/null | tail -n 80 || true
    fi
    docker rm -f "$project-binary" "$project-static" "$project-oci" "$project-https" "$project-offline" "$project-admin" \
        "$project-install" "$project-providers" \
        >/dev/null 2>&1 || true
    docker network rm "$network" >/dev/null 2>&1 || true
    compose down --volumes >/dev/null 2>&1 || true
    docker run --rm --network none -v "$root:/fixture" --entrypoint sh "$postgres" -ec 'find /fixture -mindepth 1 -delete'
    rmdir "$root"
}
trap cleanup EXIT
docker run --rm --network none -v "$root:/fixtures" -v "$PWD/components/deploy/tests:/tests:ro" \
    --entrypoint sh "$postgres" /tests/make-fixtures.sh
# One test-only certificate for every fixture host, signed by the fixture CA; directories the runner (999) writes.
docker run --rm --network none -v "$root:/fixtures" --entrypoint sh "$postgres" -ec '
    mkdir -p /fixtures/hosts /fixtures/served /fixtures/records /fixtures/work/packages /fixtures/work/sources
    cd /fixtures/hosts
    openssl req -new -newkey rsa:2048 -nodes -subj /CN=static.test -keyout tls.key -out /tmp/request 2>/dev/null
    printf "subjectAltName=DNS:static.test,DNS:public.test,DNS:cdn.test,DNS:evil.test,DNS:token-oci.test,DNS:oci.test\nextendedKeyUsage=serverAuth\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\n" >/tmp/extensions
    openssl x509 -req -in /tmp/request -CA /fixtures/ca/cert -CAkey /fixtures/ca/key -CAserial /tmp/serial \
        -CAcreateserial -days 2 -extfile /tmp/extensions -out tls.crt 2>/dev/null
    cp /fixtures/ca/cert ca.crt
    chmod 0644 tls.key tls.crt ca.crt
    touch /fixtures/records/requests.jsonl
    chmod 0644 /fixtures/records/requests.jsonl
    chown -R 999:999 /fixtures/served /fixtures/work'
compose up -d --wait postgres
compose exec -T postgres sh -ec 'export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)"
    sh /etc/fp/provision-db.sh registry /fixture/first-migration /fixture/first-runtime >/dev/null'
docker create --name "$project-binary" --network none "$FP_TEST_REGISTRY_IMAGE" >/dev/null
docker cp "$project-binary:/usr/local/bin/fp-registry" "$root/fp-registry"
# The fixture networks have no route out: install the hash-locked fixture dependencies first.
mkdir "$root/deps"
docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$root/deps:/deps" \
    -v "$PWD/components/identity/tests/requirements.lock:/requirements.lock:ro" "$python" \
    python -m pip install --disable-pip-version-check --no-cache-dir --require-hashes -r /requirements.lock --target /deps
docker network create --internal "$network" >/dev/null
docker run -d --name "$project-static" --network "$network" \
    --network-alias static.test --network-alias public.test --network-alias cdn.test --network-alias token-oci.test \
    -v "$root/hosts:/tls:ro" -v "$root/served:/srv:ro" -v "$root/records:/records" \
    -v "$PWD/components/registry/tests/sources_server.py:/sources_server.py:ro" "$python" python -Bu /sources_server.py >/dev/null
docker run -d --name "$project-oci" --network "$network" --network-alias oci.test \
    -e REGISTRY_HTTP_ADDR=0.0.0.0:443 -e REGISTRY_HTTP_TLS_CERTIFICATE=/tls/tls.crt -e REGISTRY_HTTP_TLS_KEY=/tls/tls.key \
    -e REGISTRY_LOG_LEVEL=warn -v "$root/hosts:/tls:ro" "$distribution" >/dev/null
runner() {
    local name=$1
    shift
    docker create --name "$name" --network "${project}_postgres" --user 999:999 -e HOME=/tmp -e PYTHONPATH=/deps \
        -v "$root/client:/fixture:ro" -v "$root/fp-registry:/app/fp-registry:ro" -v "$root/deps:/deps:ro" \
        -v "$root/hosts:/hosts:ro" -v "$root/served:/srv" -v "$root/records:/records:ro" -v "$root/work:/work" \
        -v "$PWD/contracts:/contracts:ro" -v "$PWD/components/registry/tests:/tests:ro" "$python" \
        python -Bu /tests/sources.py "$@" >/dev/null
}
runner "$project-https" https
docker network connect "$network" "$project-https"
docker start -a "$project-https"
# Acceptance 7: the same fetcher with no network but PostgreSQL's.
runner "$project-offline" offline
docker start -a "$project-offline"
# PRD 0031 increment 5: source and publisher-trust administration through the Registry API, on the same database,
# with a fixture Audit receiver on the runner's loopback. The fixture certificate names localhost.
docker create --name "$project-admin" --network "${project}_postgres" --user 999:999 -e HOME=/tmp -e PYTHONPATH=/deps \
    -v "$root/client:/fixture:ro" -v "$root/client:/run/fp:ro" -v "$root/fp-registry:/app/fp-registry:ro" \
    -v "$root/deps:/deps:ro" -v "$root/work:/work" -v "$PWD/components/registry/tests:/tests:ro" "$python" \
    python -Bu /tests/source_admin.py >/dev/null
docker start -a "$project-admin"
# PRD 0031 increment 6: one-click installation from a local directory source through the Registry API, with the
# fetcher and the serving Registry on the same database. A test adapter stands in for the deployment controller.
docker create --name "$project-install" --network "${project}_postgres" --user 999:999 -e HOME=/tmp -e PYTHONPATH=/deps \
    -v "$root/client:/fixture:ro" -v "$root/client:/run/fp:ro" -v "$root/fp-registry:/app/fp-registry:ro" \
    -v "$root/deps:/deps:ro" -v "$root/hosts:/hosts:ro" -v "$root/work:/work" -v "$PWD/contracts:/contracts:ro" \
    -v "$PWD/components/registry/migrations:/migrations:ro" \
    -v "$PWD/components/registry/tests:/tests:ro" "$python" python -Bu /tests/source_install.py >/dev/null
docker start -a "$project-install"
# PRD 0054: capability provider administration, the selected bindings and the consumer intents, on the same database.
docker create --name "$project-providers" --network "${project}_postgres" --user 999:999 -e HOME=/tmp -e PYTHONPATH=/deps \
    -v "$root/client:/fixture:ro" -v "$root/client:/run/fp:ro" -v "$root/fp-registry:/app/fp-registry:ro" \
    -v "$root/deps:/deps:ro" -v "$root/work:/work" -v "$PWD/contracts:/contracts:ro" \
    -v "$PWD/components/registry/tests:/tests:ro" "$python" python -Bu /tests/provider_admin.py >/dev/null
docker start -a "$project-providers"
