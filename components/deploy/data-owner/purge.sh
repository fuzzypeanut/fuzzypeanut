#!/bin/sh
# Run as the application data owner's independent maintenance operator.
set -eu
if [ "$#" -ne 4 ]; then
    echo 'usage: purge.sh PLAN_HASH ORGANIZATION PLUGIN SCOPE' >&2
    exit 2
fi
case "$1" in *[!A-Za-z0-9_-]*) exit 2 ;; esac
[ "${#1}" -eq 43 ]
: "${FP_PURGE_RECEIPT_KEY_FILE:?}" "${PGSSLROOTCERT:?}" "${PGHOST:?}" "${PGDATABASE:?}" "${PGUSER:?}"
export PGSSLMODE=verify-full
umask 077
temporary=$(mktemp -d)
trap 'rm -f "$temporary/message" "$temporary/signature"; rmdir "$temporary"' EXIT
# The application database commits and verifies deletion before exposing the
# message. Retrying after a lost response re-verifies the durable owner record.
message=$(psql -X -qAt -v ON_ERROR_STOP=1 -v plan="$1" -v org="$2" -v plugin="$3" -v scope="$4" <<'SQL'
SELECT fp_retained.purge(:'plan', :'org', :'plugin', :'scope');
SQL
)
case "$message" in
    "fp.retained-purge.v1/deleted/$1") ;;
    fp.retained-purge.v1/waiting/*)
        # Rows are gone, content outside the database is not. The application's guide says how to remove it.
        echo "Not signed: ${message##*/} stored contents still wait for their removal. Remove them, then run this again." >&2
        exit 3 ;;
    *) echo 'Not signed: the application did not confirm the deletion.' >&2; exit 1 ;;
esac
printf '%s' "$message" >"$temporary/message"
openssl pkeyutl -sign -rawin -inkey "$FP_PURGE_RECEIPT_KEY_FILE" -in "$temporary/message" -out "$temporary/signature"
signature=$(openssl base64 -A -in "$temporary/signature" | tr '/+' '_-' | tr -d '=')
printf '{"planHash":"%s","signature":"%s"}\n' "$1" "$signature"
