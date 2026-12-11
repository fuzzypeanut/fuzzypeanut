#!/bin/sh
# Creates the fp_provisioner role and its database (PRD 0031, decision D-1). Run once by the installer as the
# PostgreSQL administrator, in the same one-shot container as provision-db.sh; a rerun converges and rotates the
# password to the one in PASSWORD_FILE.
#
# fp_provisioner can create databases and roles but is not the administrator. Since PostgreSQL 16 a CREATEROLE
# role administers only the roles it created, so Identity, Authorization, Audit, Registry and installer-provisioned
# application roles are out of its reach. createrole_self_grant gives it SET, not INHERIT, on the roles it creates:
# it acts as a plugin's migration role only by an explicit SET ROLE.
set -eu

if [ "$#" -ne 1 ]; then
    echo 'usage: provision-provisioner.sh PASSWORD_FILE' >&2
    exit 2
fi
FP_PROVISIONER_PASSWORD="$(cat "$1")"
[ "${#FP_PROVISIONER_PASSWORD}" -ge 24 ]
case "$FP_PROVISIONER_PASSWORD" in *[!a-zA-Z0-9_-]*) exit 2 ;; esac
export FP_PROVISIONER_PASSWORD
psql -X -v ON_ERROR_STOP=1 -d postgres <<'SQL'
SET log_statement = 'none';
SET log_min_error_statement = 'panic';
\set VERBOSITY terse
\getenv password FP_PROVISIONER_PASSWORD
SELECT current_setting('server_version_num')::int >= 160000 AS scoped_createrole \gset
\if :scoped_createrole
\else
    \echo 'PostgreSQL 16 or later is required: earlier CREATEROLE roles can alter every role.'
    SELECT 1 / 0;
\endif
SELECT pg_advisory_lock(hashtextextended('fp_provisioner', 0));
SELECT NOT EXISTS (
    SELECT FROM pg_database WHERE datname = 'fp_provisioner' AND pg_get_userbyid(datdba) <> 'fp_provisioner'
) AS owner_matches \gset
\if :owner_matches
\else
    \echo 'Refusing to adopt a database owned by a different role.'
    SELECT 1 / 0;
\endif
SELECT 'CREATE ROLE fp_provisioner' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'fp_provisioner') \gexec
SELECT format('ALTER ROLE fp_provisioner LOGIN CREATEDB CREATEROLE NOSUPERUSER NOREPLICATION NOBYPASSRLS NOINHERIT CONNECTION LIMIT 4 PASSWORD %L',
    :'password') \gexec
ALTER ROLE fp_provisioner SET createrole_self_grant = 'set';
SELECT 'CREATE DATABASE fp_provisioner OWNER fp_provisioner'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'fp_provisioner') \gexec
REVOKE ALL ON DATABASE fp_provisioner FROM PUBLIC;
GRANT CONNECT ON DATABASE fp_provisioner TO fp_provisioner;
SQL
