#!/usr/bin/env bash
# PRD 0031: after the applications are installed from a source, no application's runtime role may UPDATE or DELETE
# its audit or mutation journals. For every database the deployment controller provisioned (fp_a<16 hex>, runtime
# role <database>_r), lists each table whose name contains "audit" or "mutation" and fails if the runtime role holds
# table-level UPDATE or DELETE on it. Column grants for recording Audit delivery stay allowed.
#
#   append-only.sh PROJECT EXPECTED_DATABASES
set -euo pipefail
project=${1:?PROJECT} expected=${2:?EXPECTED_DATABASES}
check() {
    docker exec -i "$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=postgres)" \
        sh -ec 'export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)"; exec psql -X -Atq -v ON_ERROR_STOP=1 "$@"' sh "$@"
}
databases=$(check -d postgres -c "SELECT datname FROM pg_database WHERE datname ~ '^fp_a[0-9a-f]{16}$' ORDER BY 1")
count=$(wc -w <<<"$databases")
[[ "$count" -ge "$expected" ]] || { echo "FAIL found $count provisioned databases, expected at least $expected" >&2; exit 1; }
failed=0 tables=0
for database in $databases; do
    rows=$(check -d "$database" -F ' ' -c "
        SELECT c.relname, has_table_privilege(current_database() || '_r', c.oid, 'UPDATE'),
               has_table_privilege(current_database() || '_r', c.oid, 'DELETE')
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relname ~ '(audit|mutation)'
        ORDER BY 1")
    [[ -n "$rows" ]] || continue
    while read -r table update delete; do
        tables=$((tables + 1))
        if [[ "$update" != f || "$delete" != f ]]; then
            echo "FAIL ${database}_r may UPDATE ($update) or DELETE ($delete) $database.$table" >&2
            failed=1
        fi
    done <<<"$rows"
done
[[ $failed == 0 ]]
echo "PASS in $count provisioned databases, no runtime role may UPDATE or DELETE any of $tables audit or mutation tables"
