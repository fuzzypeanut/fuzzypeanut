#!/usr/bin/env bash
# Identity conformance against an isolated PostgreSQL with the images' own executables.
set -euo pipefail
: "${FP_TEST_IDENTITY_IMAGE:?Set FP_TEST_IDENTITY_IMAGE to the Identity image under test}"
: "${FP_TEST_AUTHORIZATION_IMAGE:?Set FP_TEST_AUTHORIZATION_IMAGE to the Authorization image used by the delegation checks}"
root=$(mktemp -d /tmp/fp-identity-conformance.XXXXXXXX)
project="fp-identity-$(basename "$root" | cut -d . -f 2 | tr '[:upper:]' '[:lower:]')"
export FP_SECRETS_DIR="$root"
postgres=postgres@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc
python=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
compose() { docker compose -p "$project" -f components/deploy/compose.yaml -f components/deploy/tests/compose.test.yaml "$@"; }
cleanup() {
    docker rm -f "$project-identity" "$project-authorization" "$project-base" "$project-proofs" >/dev/null 2>&1 || true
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
    sh /etc/fp/provision-db.sh authorization /fixture/first-migration /fixture/first-runtime >/dev/null'
mkdir "$root/bin" "$root/deps"
for pair in "$FP_TEST_IDENTITY_IMAGE:identity" "$FP_TEST_AUTHORIZATION_IMAGE:authorization"; do
    docker create --name "$project-${pair##*:}" --network none "${pair%:*}" >/dev/null
    docker cp "$project-${pair##*:}:/usr/local/bin/fp-${pair##*:}" "$root/bin/"
    docker rm "$project-${pair##*:}" >/dev/null
done
if [[ -n ${FP_TEST_IDENTITY_UPGRADE_IMAGE:-} ]]; then
    docker create --name "$project-base" --network none "$FP_TEST_IDENTITY_UPGRADE_IMAGE" >/dev/null
    docker cp "$project-base:/usr/local/bin/fp-identity" "$root/bin/fp-identity-base"
    docker rm "$project-base" >/dev/null
fi
# The private PostgreSQL network has no route out: install the hash-locked fixture dependencies first.
docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$root/deps:/deps" \
    -v "$PWD/components/identity/tests/requirements.lock:/requirements.lock:ro" "$python" \
    python -m pip install --disable-pip-version-check --no-cache-dir --require-hashes -r /requirements.lock --target /deps
cp components/deploy/tests/given_up.py "$root/deps/"
docker run --rm --network "${project}_postgres" --user 999:999 -e HOME=/tmp -e PYTHONPATH=/deps \
    -v "$root/client:/fixture:ro" -v "$root/client:/run/fp:ro" -v "$root/bin:/app:ro" \
    -v "$root/deps:/deps:ro" -v "$PWD/components/identity/tests:/tests:ro" "$python" python -Bu /tests/conformance.py
# Controller workload-key admission (PRD 0031 increment 3).
docker run --rm --network "${project}_postgres" --user 999:999 -e HOME=/tmp -e PYTHONPATH=/deps \
    -v "$root/client:/fixture:ro" -v "$root/client:/run/fp:ro" -v "$root/bin:/app:ro" \
    -v "$root/deps:/deps:ro" -v "$PWD/components/identity/tests:/tests:ro" "$python" python -Bu /tests/workload_admission.py
# One-time proofs and the deletion of expired ones (PRD 0061). The test asks for a crash of PostgreSQL in the middle.
docker run -d --name "$project-proofs" --network "${project}_postgres" --user 999:999 -e HOME=/tmp -e PYTHONPATH=/deps \
    -v "$root/client:/fixture:ro" -v "$root/client:/run/fp:ro" -v "$root/bin:/app:ro" \
    -v "$root/deps:/deps:ro" -v "$PWD/components/identity/tests:/tests:ro" "$python" python -Bu /tests/proofs.py >/dev/null
asked() {
    for _ in $(seq 240); do
        docker logs "$project-proofs" 2>&1 | grep -q "^$1$" && return
        [[ $(docker inspect -f '{{.State.Running}}' "$project-proofs") == true ]] || return
        sleep 0.5
    done
    return 1
}
# Commits wait for a standby that does not exist, at the point where they otherwise wait for the disk.
standby() {
    compose exec -T postgres sh -ec 'export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)"
        psql -X -q -v ON_ERROR_STOP=1 -o /dev/null -v name="$1" -f -' sh "$1" \
        <<<"ALTER SYSTEM SET synchronous_standby_names=:'name'; SELECT pg_reload_conf();"
}
if asked CRASH; then
    compose kill -s KILL postgres
    compose up -d --wait postgres
fi
if asked HOLD; then
    standby missing
    asked RELEASE || true
    standby ''
fi
result=$(docker wait "$project-proofs")
docker logs "$project-proofs"
[[ $result == 0 ]]
# Provider profile administration and browser binding migration functions (PRD 0019), rolled back afterwards.
compose exec -T postgres sh -ec 'export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)"
    psql -X -q -v ON_ERROR_STOP=1 -o /dev/null -d fp_identity -f -' < components/identity/tests/provider-migration.sql
