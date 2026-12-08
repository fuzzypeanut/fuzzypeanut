#!/usr/bin/env bash
set -euo pipefail
root=$(mktemp -d /tmp/fp-contacts-test.XXXXXXXX)
project="fp-contacts-$(basename "$root" | cut -d . -f 2 | tr '[:upper:]' '[:lower:]')"
export FP_SECRETS_DIR="$root"
postgres=postgres@sha256:64c8b0d31e4ab6ea665e8426ea406a94bf52de3c05b3a4a8bf713704eefa9328
python=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
authorization=${FP_TEST_AUTHORIZATION_IMAGE:-fuzzypeanut-authorization:controlled-0004}
contacts=${FP_TEST_CONTACTS_IMAGE:-fuzzypeanut-contacts:starter}
compose() { docker compose -p "$project" -f components/deploy/compose.yaml -f components/deploy/tests/compose.test.yaml "$@"; }
cleanup() {
    docker rm -f "$project-contacts" "$project-authorization" >/dev/null 2>&1 || true
    compose down --volumes >/dev/null 2>&1 || true
    docker run --rm --network none -v "$root:/fixture" --entrypoint sh "$postgres" -ec 'find /fixture -mindepth 1 -delete'
    rmdir "$root"
}
trap cleanup EXIT
docker run --rm --network none -v "$root:/fixtures" -v "$PWD/components/deploy/tests:/tests:ro" \
    --entrypoint sh "$postgres" /tests/make-fixtures.sh
fixture() {
    docker run --rm --network "${project}_postgres" --user 999:999 -v "$root/client:/fixture" \
        -v "$PWD/components/contacts-starter/tests:/tests:ro" "$python" python -B /tests/crud.py "$@"
}
compose up -d --wait postgres
fixture prepare
compose exec -T postgres sh -ec 'export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)"
    sh /etc/fp/provision-db.sh authorization /fixture/first-migration /fixture/first-runtime >/dev/null
    sh /etc/fp/provision-db.sh contacts /fixture/second-migration /fixture/second-runtime >/dev/null'
run_authority() {
    docker run --rm --network "${project}_postgres" --user 999:999 -v "$root/client:/fixture:ro" \
        -e FP_DATABASE_URL_FILE=/fixture/authorization-migration "$authorization" "$@"
}
run_authority migrate
run_authority workload-key admit contacts-test fixture-issuer /fixture/issuer.pub
for org in org-first org-second; do run_authority install-policy contacts-test "$org" 0 "/fixture/policy-$org"; done
docker run -d --name "$project-authorization" --network "${project}_postgres" --network-alias fp-client \
    --user 999:999 -v "$root/client:/run/fp:ro" -v "$root/client:/fixture:ro" -e FP_DATABASE_URL_FILE=/run/fp/authorization-runtime \
    -e FP_WORKLOAD_TRUST_FILE=/run/fp/trust -e FP_INSTALLATION_CEILING_FILE=/run/fp/ceiling "$authorization" >/dev/null
docker run --rm --network "${project}_postgres" -v "$root/client:/fixture:ro" \
    -e FP_DATABASE_URL_FILE=/fixture/contacts-migration "$contacts" migrate
docker run -d --name "$project-contacts" --network "${project}_postgres" --network-alias client \
    --read-only --cap-drop ALL --security-opt no-new-privileges -v "$root/client:/run/fp/workload:ro" -v "$root/client:/fixture:ro" "$contacts" >/dev/null
fixture crud || { docker logs "$project-contacts"; docker logs "$project-authorization"; exit 1; }
docker restart "$project-contacts" >/dev/null
fixture persisted
compose exec -T postgres sh -ec 'export PGUSER=fp_contacts_runtime PGPASSWORD="$(cat /fixture/second-runtime)"
    psql -X -Atq -v ON_ERROR_STOP=1 -d fp_contacts         -c "SELECT count(*) FROM contact_mutation" | grep -qx 4
    if psql -X -v ON_ERROR_STOP=1 -d fp_contacts -c "DELETE FROM contact_mutation" >/dev/null 2>&1; then exit 1; fi
    if psql -X -v ON_ERROR_STOP=1 -d fp_authorization -c "SELECT 1" >/dev/null 2>&1; then exit 1; fi'
echo 'PASS independent PostgreSQL ownership and protected mutation journal'
fixture gallery
compose exec -T postgres sh -ec 'export PGUSER=fp_contacts_migration PGPASSWORD="$(cat /fixture/second-migration)"
    psql -Xq -v ON_ERROR_STOP=1 -d fp_contacts' <<'SQL'
INSERT INTO contact (organization, actor, id, name, email, telephone)
SELECT 'org-first','bffffa2f-48e8-4113-9d7c-d0c24c34b64e',gen_random_uuid(),
    'Synthetic Person '||lpad(i::text,5,'0'), 'member'||i||'@example.invalid', '550'||lpad(i::text,5,'0')
FROM generate_series(1,25000) i;
ANALYZE contact;
SQL
fixture browsing

fixture books
fixture bulk
fixture exchange
fixture guided_import
fixture merge
fixture suggestions
fixture carddav
