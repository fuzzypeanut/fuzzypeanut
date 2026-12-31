#!/usr/bin/env bash
# run-pool.sh CARGO_HOME TARGET BUILD: the Registry's ignored unit tests, which need a PostgreSQL over TLS. The three
# directories are those of the unit tests, which have compiled everything (tools/distribution/qualify-ci.sh unit registry).
set -euo pipefail
cargo=$1 target=$2 build=$3
root=$(mktemp -d "${TMPDIR:-/tmp}/fp-pool.XXXXXXXX")
chmod 755 "$root"
project="fp-pool-$(basename "$root" | cut -d . -f 2 | tr '[:upper:]' '[:lower:]')"
export FP_SECRETS_DIR="$root"
postgres=postgres@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc
rust=$(sed -n 's/^FROM \(rust@sha256:[0-9a-f]*\) AS build$/\1/p' components/registry/Dockerfile)
compose() { docker compose -p "$project" -f components/deploy/compose.yaml -f components/deploy/tests/compose.test.yaml "$@"; }
cleanup() {
    docker rm -f "$project-test" >/dev/null 2>&1 || true
    compose down --volumes >/dev/null 2>&1 || true
    docker run --rm --network none -v "$root:/fixture" --entrypoint sh "$postgres" -ec 'find /fixture -mindepth 1 -delete'
    rmdir "$root"
}
trap cleanup EXIT
docker run --rm --network none -v "$root:/fixtures" -v "$PWD/components/deploy/tests:/tests:ro" --entrypoint sh "$postgres" \
    /tests/make-fixtures.sh
compose up -d --wait postgres
compose exec -T postgres sh -ec 'export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)"
    sh /etc/fp/provision-db.sh registry /fixture/first-migration /fixture/first-runtime >/dev/null'
docker run --rm --network none -v "$root/client:/client" --entrypoint sh "$postgres" -ec '
    printf "postgresql://fp_registry_migration:%s@postgres/fp_registry?sslrootcert=/client/ca.crt" "$(cat /client/first-migration)" >/client/url
    chmod 444 /client/url /client/ca.crt; chmod 755 /client'
timeout 300 docker run --rm --name "$project-test" --network "${project}_postgres" --user "$(id -u):$(id -g)" --memory 6g \
    -e CARGO_HOME=/cargo -e CARGO_TARGET_DIR=/target -e FP_DATABASE_URL_FILE=/client/url \
    -e FP_MANIFEST_SCHEMA=/src/contracts/plugin-manifest.schema.json -e FP_SOURCES_SCHEMA=/src/contracts/sources/v1.schema.json \
    -e FP_SERVICE_INTERFACES=/src/contracts/services/interfaces.json -e FP_SDK_RELEASES=/build/sdk-releases.json -v "$cargo:/cargo" -v "$target:/target" -v "$build:/build:ro" \
    -v "$root/client:/client:ro" -v "$PWD/components:/src/components:ro" -v "$PWD/contracts:/src/contracts:ro" \
    -w /src/components/registry "$rust" cargo test --locked --offline -j 4 -- --ignored | tee "$root/result"
# A filter or a renamed attribute must not turn this into a run without tests.
grep -Eq '^test result: ok\. [1-9][0-9]* passed' "$root/result"
echo 'PASS the Registry pool returns no connection inside a transaction, and the administrative pages get their answers at once'
