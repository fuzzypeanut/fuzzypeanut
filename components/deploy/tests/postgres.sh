#!/bin/sh
set -eu
export PGPASSWORD="$(cat /run/fp/admin-password)"
export PGCONNECT_TIMEOUT=2
# The CNI can admit a newly scheduled, labeled client after process startup.
attempt=0
until pg_isready -q -d postgres; do
    attempt=$((attempt + 1))
    if [ "$attempt" -eq 30 ]; then
        echo 'Approved client could not reach PostgreSQL within its readiness budget' >&2
        exit 1
    fi
    sleep 1
done
for service in first second; do
    sh /etc/fp/provision-db.sh "$service" "/fixture/$service-migration" "/fixture/$service-runtime" > /dev/null
    sh /etc/fp/provision-db.sh "$service" "/fixture/$service-migration" "/fixture/$service-runtime" > /dev/null
    PGUSER="fp_${service}_migration" PGPASSWORD="$(cat "/fixture/$service-migration")" \
        psql -X -v ON_ERROR_STOP=1 -d "fp_$service" -qc \
        'CREATE TABLE IF NOT EXISTS records (id integer GENERATED ALWAYS AS IDENTITY, value text);'
done
echo 'PASS idempotent database provisioning and independent migration roles'
export PGHOST="${PG_VERIFY_HOST:-postgres}" PGSSLROOTCERT=/fixture/ca.crt PGSSLMODE=verify-full
export PGUSER=fp_first_runtime PGPASSWORD="$(cat /fixture/first-runtime)"
psql -X -v ON_ERROR_STOP=1 -d fp_first -qc "INSERT INTO records (value) VALUES ('fixture')"
test "$(psql -XAt -d fp_first -c 'SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()')" = t
if result="$(psql -X -d fp_second -c 'SELECT 1' 2>&1)"; then
    echo 'Cross-service connection unexpectedly accepted' >&2
    exit 1
fi
printf '%s\n' "$result" | grep -q 'permission denied for database'
if result="$(psql -X -d fp_first -c 'CREATE TABLE forbidden (value integer)' 2>&1)"; then
    echo 'Runtime DDL unexpectedly accepted' >&2
    exit 1
fi
printf '%s\n' "$result" | grep -q 'permission denied for schema'
if result="$(PGSSLMODE=disable psql -X -d fp_first -c 'SELECT 1' 2>&1)"; then
    echo 'Plaintext database login unexpectedly accepted' >&2
    exit 1
fi
printf '%s\n' "$result" | grep -q 'no pg_hba.conf entry'
echo 'PASS runtime DML over verified TLS; cross-service access, runtime DDL and plaintext rejected'
if result="$(PGUSER=fp_first_migration PGPASSWORD="$(cat /fixture/first-migration)" \
    psql -X -d fp_second -c 'SELECT 1' 2>&1)"; then
    echo 'Cross-service migration connection unexpectedly accepted' >&2
    exit 1
fi
printf '%s\n' "$result" | grep -q 'permission denied for database'
echo 'PASS migration role denied access to the other service database'
