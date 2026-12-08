#!/bin/sh
# Health check for the Redis-protocol cache: Valkey by default, or a Redis-compatible image an operator selects.
set -eu
cli="$(command -v valkey-cli || command -v redis-cli)"
reply="$("$cli" --tls --cacert /run/fp/ca.crt --cert /run/fp/tls.crt --key /run/fp/tls.key ping)"
case "$reply" in NOAUTH*) exit 0 ;; *) exit 1 ;; esac
