#!/bin/sh
# Synthetic failure/retry orchestration. The purge implementation is /owner/purge.sh.
set -eu
export PGPASSWORD=$(cat /owner/password)
export PGSSLROOTCERT=/owner/ca.crt PGHOST=postgres PGDATABASE=fp_lifecycle_app PGUSER=fp_fixture_purge
export FP_PURGE_RECEIPT_KEY_FILE=/owner/key
case "$1" in
    deny)
        if PGUSER=fp_lifecycle_app_runtime PGPASSWORD="$(cat /owner/runtime)"             sh /owner/purge.sh "$2" org-live3 org.fuzzypeanut.calendar initial-install; then exit 1; fi
        if sh /owner/purge.sh "$2" other-org org.fuzzypeanut.calendar initial-install; then exit 1; fi
        if sh /owner/purge.sh "$2" org-live3 org.fuzzypeanut.calendar initial-install; then exit 1; fi
        echo 'PASS owner rejected runtime role, foreign scope and active retention hold'
        ;;
    apply)
        # Force an interrupted handoff after the owner database has committed.
        if FP_PURGE_RECEIPT_KEY_FILE=/absent sh /owner/purge.sh "$2" org-live3 org.fuzzypeanut.calendar initial-install >/dev/null 2>&1; then exit 1; fi
        a=$(mktemp)
        b=$(mktemp)
        trap 'rm -f "$a" "$b"' EXIT
        sh /owner/purge.sh "$2" org-live3 org.fuzzypeanut.calendar initial-install >"$a" &
        first=$!
        sh /owner/purge.sh "$2" org-live3 org.fuzzypeanut.calendar initial-install >"$b" &
        second=$!
        wait "$first"
        wait "$second"
        cmp "$a" "$b"
        cat "$a"
        ;;
    *) exit 2 ;;
esac
