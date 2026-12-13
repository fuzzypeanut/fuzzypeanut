#!/bin/sh
# Creates fp_SERVICE owned by its migration role, with a runtime role. Platform services use the roles
# fp_SERVICE_migration and fp_SERVICE_runtime. With the fourth argument `application`, the roles are named as the
# deployment controller names a plugin's (PRD 0031): <database>_m and <database>_r. Application migrations find
# their runtime role by that name.
set -eu

if [ "$#" -ne 3 ] && { [ "$#" -ne 4 ] || [ "$4" != application ]; }; then
    echo 'usage: provision-db.sh SERVICE MIGRATOR_PASSWORD_FILE RUNTIME_PASSWORD_FILE [application]' >&2
    exit 2
fi
if [ "$#" -eq 4 ]; then FP_MIGRATOR_SUFFIX=_m FP_RUNTIME_SUFFIX=_r; else FP_MIGRATOR_SUFFIX=_migration FP_RUNTIME_SUFFIX=_runtime; fi
case "$1" in ''|[!a-z]*|*[!a-z0-9_]*) exit 2 ;; esac
[ "${#1}" -le 40 ]
FP_SERVICE="$1"
FP_MIGRATOR_PASSWORD="$(cat "$2")"
FP_RUNTIME_PASSWORD="$(cat "$3")"
[ "${#FP_MIGRATOR_PASSWORD}" -ge 24 ]
[ "${#FP_RUNTIME_PASSWORD}" -ge 24 ]
[ "$FP_MIGRATOR_PASSWORD" != "$FP_RUNTIME_PASSWORD" ]
case "$FP_MIGRATOR_PASSWORD$FP_RUNTIME_PASSWORD" in *[!a-zA-Z0-9_-]*) exit 2 ;; esac
export FP_SERVICE FP_MIGRATOR_PASSWORD FP_RUNTIME_PASSWORD FP_MIGRATOR_SUFFIX FP_RUNTIME_SUFFIX
psql -X -v ON_ERROR_STOP=1 -d postgres <<'SQL'
SET log_statement = 'none';
SET log_min_error_statement = 'panic';
\set VERBOSITY terse
\getenv service FP_SERVICE
\getenv migrator_suffix FP_MIGRATOR_SUFFIX
\getenv runtime_suffix FP_RUNTIME_SUFFIX
\getenv migrator_password FP_MIGRATOR_PASSWORD
\getenv runtime_password FP_RUNTIME_PASSWORD
SELECT 'fp_' || :'service' AS db,
       'fp_' || :'service' || :'migrator_suffix' AS migrator,
       'fp_' || :'service' || :'runtime_suffix' AS runtime \gset
SELECT pg_advisory_lock(hashtextextended(:'db', 0));
SELECT NOT EXISTS (
    SELECT FROM pg_database WHERE datname = :'db'
      AND pg_get_userbyid(datdba) <> :'migrator'
) AS owner_matches \gset
\if :owner_matches
\else
    \echo 'Refusing to adopt a database owned by a different role.'
    SELECT 1 / 0;
\endif
BEGIN;
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'migrator', :'migrator_password')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'migrator') \gexec
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'runtime', :'runtime_password')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'runtime') \gexec
COMMIT;
SELECT format('CREATE DATABASE %I OWNER %I CONNECTION LIMIT 0', :'db', :'migrator')
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = :'db') \gexec
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'db') \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO %I, %I', :'db', :'migrator', :'runtime') \gexec
SQL
psql -X -v ON_ERROR_STOP=1 -d "fp_${FP_SERVICE}" <<'SQL'
\getenv service FP_SERVICE
\getenv migrator_suffix FP_MIGRATOR_SUFFIX
\getenv runtime_suffix FP_RUNTIME_SUFFIX
SELECT 'fp_' || :'service' AS db,
       'fp_' || :'service' || :'migrator_suffix' AS migrator,
       'fp_' || :'service' || :'runtime_suffix' AS runtime \gset
BEGIN;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
SELECT format('GRANT USAGE ON SCHEMA public TO %I', :'runtime') \gexec
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I', :'migrator', :'runtime') \gexec
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO %I', :'migrator', :'runtime') \gexec
SELECT format('ALTER DATABASE %I CONNECTION LIMIT -1', :'db') \gexec
COMMIT;
SQL
