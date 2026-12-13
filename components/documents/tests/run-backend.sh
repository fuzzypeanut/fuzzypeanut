#!/usr/bin/env bash
set -euo pipefail
root=$(mktemp -d /tmp/fp-documents-test.XXXXXXXX)
project="fp-documents-$(basename "$root" | cut -d . -f 2 | tr '[:upper:]' '[:lower:]')"
export FP_SECRETS_DIR="$root"
postgres=postgres@sha256:64c8b0d31e4ab6ea665e8426ea406a94bf52de3c05b3a4a8bf713704eefa9328
python=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
authorization=${FP_TEST_AUTHORIZATION_IMAGE:-fuzzypeanut-authorization:controlled-0004}
documents=${FP_TEST_DOCUMENTS_IMAGE:-fuzzypeanut-documents:implementation}
compose() { docker compose -p "$project" -f components/deploy/compose.yaml -f components/deploy/tests/compose.test.yaml "$@"; }
cleanup() {
    docker rm -f "$project-documents" "$project-authorization" "$project-identity" >/dev/null 2>&1 || true
    compose down --volumes >/dev/null 2>&1 || true
    docker run --rm --network none -v "$root:/fixture" --entrypoint sh "$postgres" -ec 'find /fixture -mindepth 1 -delete'
    rmdir "$root"
}
trap cleanup EXIT
docker run --rm --network none -v "$root:/fixtures" -v "$PWD/components/deploy/tests:/tests:ro" \
    --entrypoint sh "$postgres" /tests/make-fixtures.sh
fixture() {
    docker run --rm --network "${project}_postgres" --user 999:999 -v "$root/client:/fixture" \
        -v "$PWD/components/documents/tests:/tests:ro" "$python" python -B /tests/backend.py "$@"
}
compose up -d --wait postgres
fixture prepare
compose exec -T postgres sh -ec 'export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)"
    sh /etc/fp/provision-db.sh authorization /fixture/first-migration /fixture/first-runtime >/dev/null
    sh /etc/fp/provision-db.sh documents /fixture/second-migration /fixture/second-runtime application >/dev/null'
run_authority() {
    docker run --rm --network "${project}_postgres" --user 999:999 -v "$root/client:/fixture:ro" \
        -e FP_DATABASE_URL_FILE=/fixture/authorization-migration "$authorization" "$@"
}
run_authority migrate
run_authority workload-key admit documents-test fixture-issuer /fixture/issuer.pub
run_authority workload-key admit documents-test "fp.workload.$(printf '%064d' 0)" /fixture/readiness.pub
for org in org-first org-second; do run_authority install-policy documents-test "$org" 0 "/fixture/policy-$org"; done
source components/deploy/tests/sharing-identity-stub.sh
start_sharing_identity "$root" "$project" "${project}_postgres" "$postgres" "$python"
docker run -d --name "$project-authorization" --network "${project}_postgres" --network-alias fp-client \
    --user 999:999 -v "$root/client:/run/fp:ro" -v "$root/client:/fixture:ro" -e FP_DATABASE_URL_FILE=/run/fp/authorization-runtime \
    -e FP_WORKLOAD_TRUST_FILE=/run/fp/trust -e FP_INSTALLATION_CEILING_FILE=/run/fp/ceiling \
    -e FP_SHARING_DIRECTORY_ADMISSION_FILE=/run/fp/sharing-admission.json -e FP_SHARING_IDENTITY_ORIGIN=https://identity:8443 \
    -e FP_SHARING_IDENTITY_CA_FILE=/run/fp/ca.crt -e FP_SHARING_IDENTITY_KEY_FILE=/run/fp/sharing-identity.key \
    -e FP_SHARING_CURSOR_KEY_FILE=/run/fp/sharing-cursor.key "$authorization" >/dev/null
docker run --rm --network "${project}_postgres" -v "$root/client:/fixture:ro" \
    -e FP_DATABASE_URL_FILE=/fixture/documents-migration "$documents" migrate
docker run -d --name "$project-documents" --network "${project}_postgres" --network-alias client \
    --read-only --cap-drop ALL --security-opt no-new-privileges -v "$root/client:/run/fp/workload:ro" -v "$root/client:/fixture:ro" "$documents" >/dev/null
fixture crud || { docker logs "$project-documents"; docker logs "$project-authorization"; exit 1; }
docker restart "$project-documents" >/dev/null
fixture persisted
