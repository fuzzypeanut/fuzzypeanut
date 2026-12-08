#!/bin/sh
set -eu
if awk 'NR>1 && $2=="00000000" {found=1} END {exit !found}' /proc/net/route; then
    echo 'Workload has a default IPv4 route' >&2
    exit 1
fi
for address in "$@"; do
    host="${address%:*}"
    port="${address#*:}"
    if timeout 3 bash -c 'exec 3<>"/dev/tcp/$1/$2"' bash "$host" "$port"; then
        echo "Unexpected network access to $address" >&2
        exit 1
    fi
done
echo 'PASS private Compose network has no default IPv4 route and denies direct peer IP access'
