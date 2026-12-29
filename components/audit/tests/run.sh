#!/usr/bin/env bash
# Audit black-box suite, including independent checkpoint custody and signed retention,
# against an isolated PostgreSQL with the image's own executable.
set -euo pipefail
: "${FP_TEST_AUDIT_IMAGE:?Set FP_TEST_AUDIT_IMAGE to the Audit image under test}"
root=$(mktemp -d /tmp/fp-audit-blackbox.XXXXXXXX)
project="fp-audit-$(basename "$root" | cut -d . -f 2 | tr '[:upper:]' '[:lower:]')"
export FP_SECRETS_DIR="$root"
postgres=postgres@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc
python=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
compose() { docker compose -p "$project" -f components/deploy/compose.yaml -f components/deploy/tests/compose.test.yaml "$@"; }
cleanup() {
    docker rm -f "$project-binary" >/dev/null 2>&1 || true
    compose down --volumes >/dev/null 2>&1 || true
    docker run --rm --network none -v "$root:/fixture" --entrypoint sh "$postgres" -ec 'find /fixture -mindepth 1 -delete'
    rmdir "$root"
}
trap cleanup EXIT
docker run --rm --network none -v "$root:/fixtures" -v "$PWD/components/deploy/tests:/tests:ro" \
    --entrypoint sh "$postgres" /tests/make-fixtures.sh
compose up -d --wait postgres
# Separate custody and retention operator roles share one synthetic fixture password;
# the suite grants their function permissions as migration owner.
compose exec -T postgres sh -ec 'export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)" FP_OPERATOR_PASSWORD="$(cat /fixture/second-runtime)"
    sh /etc/fp/provision-db.sh audit /fixture/first-migration /fixture/first-runtime >/dev/null
    psql -X -q -v ON_ERROR_STOP=1 -d postgres' <<'SQL'
\getenv password FP_OPERATOR_PASSWORD
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', 'fp_audit_' || role, :'password'),
       format('GRANT CONNECT ON DATABASE fp_audit TO %I', 'fp_audit_' || role)
FROM unnest(ARRAY['custodian', 'expirer', 'purger', 'archiver']) AS role \gexec
SQL
docker create --name "$project-binary" --network none "$FP_TEST_AUDIT_IMAGE" >/dev/null
mkdir "$root/bin" "$root/deps" "$root/results"
# The suite records its measurements to /results as the fixture user.
docker run --rm --network none -v "$root/results:/results" --entrypoint chown "$postgres" 999:999 /results
docker cp "$project-binary:/usr/local/bin/fp-audit" "$root/bin/fp-audit"
# The private PostgreSQL network has no route out: install the hash-locked fixture dependencies first.
docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$root/deps:/deps" \
    -v "$PWD/components/audit/tests/requirements.lock:/requirements.lock:ro" "$python" \
    python -m pip install --disable-pip-version-check --no-cache-dir --require-hashes -r /requirements.lock --target /deps
cp components/deploy/tests/given_up.py "$root/deps/"
docker run --rm --network "${project}_postgres" --user 999:999 -e HOME=/tmp -e PYTHONPATH=/deps -e FP_TEST_CUSTODY=1 \
    -e FP_TEST_AUDIT_RECORDS="${FP_TEST_AUDIT_RECORDS:-20000}" \
    -v "$root/client:/fixture:ro" -v "$root/client:/run/fp:ro" -v "$root/bin:/app:ro" \
    -v "$root/results:/results" -v "$root/deps:/deps:ro" -v "$PWD/components/audit/tests:/tests:ro" "$python" \
    python -Bu /tests/blackbox.py
# Controller writer-key admission (PRD 0031 increment 3).
docker run --rm --network "${project}_postgres" --user 999:999 -e HOME=/tmp -e PYTHONPATH=/deps \
    -v "$root/client:/fixture:ro" -v "$root/client:/run/fp:ro" -v "$root/bin:/app:ro" \
    -v "$root/deps:/deps:ro" -v "$PWD/components/audit/tests:/tests:ro" "$python" python -Bu /tests/workload_admission.py
cat "$root/results/measurements.json"
