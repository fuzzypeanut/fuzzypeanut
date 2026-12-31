#!/usr/bin/env bash
# Authorization conformance against an isolated PostgreSQL with the image's own executable.
set -euo pipefail
: "${FP_TEST_AUTHORIZATION_IMAGE:?Set FP_TEST_AUTHORIZATION_IMAGE to the Authorization image under test}"
root=$(mktemp -d /tmp/fp-authorization-conformance.XXXXXXXX)
project="fp-authorization-$(basename "$root" | cut -d . -f 2 | tr '[:upper:]' '[:lower:]')"
export FP_SECRETS_DIR="$root"
postgres=postgres@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc
python=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
compose() { docker compose -p "$project" -f components/deploy/compose.yaml -f components/deploy/tests/compose.test.yaml "$@"; }
cleanup() {
    docker rm -f "$project-binary" "$project-base" >/dev/null 2>&1 || true
    compose down --volumes >/dev/null 2>&1 || true
    docker run --rm --network none -v "$root:/fixture" --entrypoint sh "$postgres" -ec 'find /fixture -mindepth 1 -delete'
    rmdir "$root"
}
trap cleanup EXIT
docker run --rm --network none -v "$root:/fixtures" -v "$PWD/components/deploy/tests:/tests:ro" \
    --entrypoint sh "$postgres" /tests/make-fixtures.sh
compose up -d --wait postgres
compose exec -T postgres sh -ec 'export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)"
    sh /etc/fp/provision-db.sh authorization /fixture/first-migration /fixture/first-runtime >/dev/null'
docker create --name "$project-binary" --network none "$FP_TEST_AUTHORIZATION_IMAGE" >/dev/null
docker cp "$project-binary:/usr/local/bin/fp-authorization" "$root/fp-authorization"
upgrade=()
if [[ -n ${FP_TEST_AUTHORIZATION_UPGRADE_IMAGE:-} ]]; then
    docker create --name "$project-base" --network none "$FP_TEST_AUTHORIZATION_UPGRADE_IMAGE" >/dev/null
    docker cp "$project-base:/usr/local/bin/fp-authorization" "$root/fp-base"
    upgrade=(-v "$root/fp-base:/app/fp-base:ro" -e FP_UPGRADE_FROM=/app/fp-base)
fi
# The private PostgreSQL network has no route out: install the hash-locked fixture dependencies first.
mkdir "$root/deps"
docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$root/deps:/deps" \
    -v "$PWD/components/authorization/tests/requirements.lock:/requirements.lock:ro" "$python" \
    python -m pip install --disable-pip-version-check --no-cache-dir --require-hashes -r /requirements.lock --target /deps
cp components/deploy/tests/given_up.py "$root/deps/"
docker run --rm --network "${project}_postgres" --user 999:999 -e HOME=/tmp -e PYTHONPATH=/deps \
    "${upgrade[@]}" -v "$root/client:/fixture:ro" -v "$root/client:/run/fp:ro" -v "$root/fp-authorization:/app/fp-authorization:ro" \
    -v "$root/deps:/deps:ro" -v "$PWD/components/authorization/tests:/tests:ro" "$python" python -B /tests/conformance.py
# Controller sharing-directory key admission (issue #125).
docker run --rm --network "${project}_postgres" --user 999:999 -e HOME=/tmp -e PYTHONPATH=/deps \
    -v "$root/client:/fixture:ro" -v "$root/client:/run/fp:ro" -v "$root/fp-authorization:/app/fp-authorization:ro" \
    -v "$root/deps:/deps:ro" -v "$PWD/components/authorization/tests:/tests:ro" "$python" python -B /tests/workload_admission.py
# Grants and calls between applications (PRD 0100).
docker run --rm --network "${project}_postgres" --user 999:999 -e HOME=/tmp -e PYTHONPATH=/deps \
    -v "$root/client:/fixture:ro" -v "$root/client:/run/fp:ro" -v "$root/fp-authorization:/app/fp-authorization:ro" \
    -v "$root/deps:/deps:ro" -v "$PWD/components/authorization/tests:/tests:ro" "$python" python -B /tests/service_calls.py
# Background access of an application's members (PRD 0098).
docker run --rm --network "${project}_postgres" --user 999:999 -e HOME=/tmp -e PYTHONPATH=/deps \
    -v "$root/client:/fixture:ro" -v "$root/client:/run/fp:ro" -v "$root/fp-authorization:/app/fp-authorization:ro" \
    -v "$root/deps:/deps:ro" -v "$PWD/components/authorization/tests:/tests:ro" "$python" python -B /tests/application_access.py
# Holds on a member's access (PRD 0103).
docker run --rm --network "${project}_postgres" --user 999:999 -e HOME=/tmp -e PYTHONPATH=/deps \
    -v "$root/client:/fixture:ro" -v "$root/client:/run/fp:ro" -v "$root/fp-authorization:/app/fp-authorization:ro" \
    -v "$root/deps:/deps:ro" -v "$PWD/components/authorization/tests:/tests:ro" "$python" python -B /tests/access_holds.py
# Permissions through the life of a plugin, and access of groups (PRD 0102).
docker run --rm --network "${project}_postgres" --user 999:999 -e HOME=/tmp -e PYTHONPATH=/deps \
    -v "$root/client:/fixture:ro" -v "$root/client:/run/fp:ro" -v "$root/fp-authorization:/app/fp-authorization:ro" \
    -v "$root/deps:/deps:ro" -v "$PWD/components/authorization/tests:/tests:ro" "$python" python -B /tests/permission_lifecycle.py
# Access that an update by the installer carries over (PRD 0102).
docker run --rm --network "${project}_postgres" --user 999:999 -e HOME=/tmp -e PYTHONPATH=/deps \
    -v "$root/client:/fixture:ro" -v "$root/client:/run/fp:ro" -v "$root/fp-authorization:/app/fp-authorization:ro" \
    -v "$root/deps:/deps:ro" -v "$PWD/components/authorization/tests:/tests:ro" "$python" python -B /tests/carry_permissions.py
