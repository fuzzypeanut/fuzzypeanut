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
    docker rm -f "$project-contacts" "$project-authorization" "$project-identity" >/dev/null 2>&1 || true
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
# The Contacts workload signs recipient-directory requests with its readiness key.
run_authority workload-key admit contacts-test "fp.workload.$(printf '%064d' 0)" /fixture/readiness.pub
for org in org-first org-second org-legacy; do run_authority install-policy contacts-test "$org" 0 "/fixture/policy-$org"; done
source components/deploy/tests/sharing-identity-stub.sh
start_sharing_identity "$root" "$project" "${project}_postgres" "$postgres" "$python"
docker run -d --name "$project-authorization" --network "${project}_postgres" --network-alias fp-client \
    --user 999:999 -v "$root/client:/run/fp:ro" -v "$root/client:/fixture:ro" -e FP_DATABASE_URL_FILE=/run/fp/authorization-runtime \
    -e FP_SHARING_DIRECTORY_ADMISSION_FILE=/run/fp/sharing-admission.json -e FP_SHARING_IDENTITY_ORIGIN=https://identity:8443 \
    -e FP_SHARING_IDENTITY_CA_FILE=/run/fp/ca.crt -e FP_SHARING_IDENTITY_KEY_FILE=/run/fp/sharing-identity.key \
    -e FP_SHARING_CURSOR_KEY_FILE=/run/fp/sharing-cursor.key -e FP_GROUP_CHECK_POLICY_FILE=/run/fp/group-admission.json \
    -e FP_WORKLOAD_TRUST_FILE=/run/fp/trust -e FP_INSTALLATION_CEILING_FILE=/run/fp/ceiling "$authorization" >/dev/null
migrate_contacts() {
    docker run --rm --network "${project}_postgres" -v "$root/client:/fixture:ro" \
        -e FP_DATABASE_URL_FILE=/fixture/contacts-migration "$1" migrate
}
# Retained-data upgrade: migrate with the previous release, store books, contacts and DAV state the way it wrote
# them, then migrate the same database with the candidate.
upgrade=${FP_TEST_CONTACTS_UPGRADE_IMAGE:-}
if [[ -n "$upgrade" ]]; then
    migrate_contacts "$upgrade"
    compose exec -T postgres sh -ec 'export PGUSER=fp_contacts_migration PGPASSWORD="$(cat /fixture/second-migration)"
        psql -Xq -v ON_ERROR_STOP=1 -d fp_contacts' <<'SQL'
INSERT INTO address_book (organization,id,owner,name,access) VALUES
    ('org-legacy','10000000-0000-4000-8000-000000000001','bffffa2f-48e8-4113-9d7c-d0c24c34b64e','Legacy private','private'),
    ('org-legacy','10000000-0000-4000-8000-000000000002','bffffa2f-48e8-4113-9d7c-d0c24c34b64e','Legacy readers','view'),
    ('org-legacy','10000000-0000-4000-8000-000000000003','bffffa2f-48e8-4113-9d7c-d0c24c34b64e','Legacy editors','edit');
INSERT INTO contact (organization,actor,id,name,email,telephone,book_id) VALUES
    ('org-legacy','bffffa2f-48e8-4113-9d7c-d0c24c34b64e','20000000-0000-4000-8000-000000000001','Legacy Private Card','private@example.invalid','','10000000-0000-4000-8000-000000000001'),
    ('org-legacy','bffffa2f-48e8-4113-9d7c-d0c24c34b64e','20000000-0000-4000-8000-000000000002','Legacy Reader Card','reader@example.invalid','','10000000-0000-4000-8000-000000000002'),
    ('org-legacy','bffffa2f-48e8-4113-9d7c-d0c24c34b64e','20000000-0000-4000-8000-000000000003','Legacy Editor Card','editor@example.invalid','','10000000-0000-4000-8000-000000000003');
SQL
    echo "PASS previous release $upgrade migrated and seeded retained books and contacts"
fi
migrate_contacts "$contacts"
docker run -d --name "$project-contacts" --network "${project}_postgres" --network-alias client \
    --read-only --cap-drop ALL --security-opt no-new-privileges -v "$root/client:/run/fp/workload:ro" -v "$root/client:/fixture:ro" "$contacts" >/dev/null
logs() { docker logs "$project-contacts"; docker logs "$project-authorization"; docker logs "$project-identity"; exit 1; }
fixture crud || { docker logs "$project-contacts"; docker logs "$project-authorization"; exit 1; }
docker restart "$project-contacts" >/dev/null
fixture persisted
compose exec -T postgres sh -ec 'export PGUSER=fp_contacts_runtime PGPASSWORD="$(cat /fixture/second-runtime)"
    psql -X -Atq -v ON_ERROR_STOP=1 -d fp_contacts         -c "SELECT count(*) FROM contact_mutation" | grep -qx 4
    if psql -X -v ON_ERROR_STOP=1 -d fp_contacts -c "DELETE FROM contact_mutation" >/dev/null 2>&1; then exit 1; fi
    if psql -X -v ON_ERROR_STOP=1 -d fp_authorization -c "SELECT 1" >/dev/null 2>&1; then exit 1; fi'
echo 'PASS independent PostgreSQL ownership and protected mutation journal'
if [[ -n "$upgrade" ]]; then fixture legacy_books || logs; fi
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
# PRD 0005 CardDAV protocol conformance.
for case in options properties conditions preconditions vcard query copy_move expand acl adversarial; do
    fixture "carddav_$case" || logs
done
compose exec -T postgres sh -ec 'export PGUSER=fp_contacts_migration PGPASSWORD="$(cat /fixture/second-migration)"
    psql -X -Atq -v ON_ERROR_STOP=1 -d fp_contacts' <<'SQL' | grep -qx 3
SELECT count(DISTINCT operation) FROM dav_mutation WHERE operation IN ('copy','move-from','move-to');
SQL
echo 'PASS CardDAV COPY and MOVE are journaled in each affected book'

# PRD 0017 named address-book sharing.
fixture sharing_manage || logs
fixture sharing_roles || logs
fixture book_delete || logs
fixture sharing_before || logs
# Policy revision 1 removes the group member from the granted group and suspends one grantee's membership.
run_authority install-policy contacts-test org-first 1 /fixture/policy-withdrawn
fixture sharing_after || logs
