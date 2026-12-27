#!/usr/bin/env bash
# Recheck the real package manifests without changing the installed suite.
set -euo pipefail
source tools/installer/components.sh
registry=$1
operator=$2
fail() { echo "$*" >&2; exit 1; }
check_order() {
    local app manifests=()
    for app in "${apps[@]}"; do manifests+=("$operator/$app-manifest.json"); done
    check_suite_dependencies "$registry" "${manifests[@]}"
}
apps=(contacts files documents spreadsheets presentations mail calendar)
check_order
# The same signed package set remains compatible, but Calendar requires Contacts.
apps=(calendar contacts files documents spreadsheets presentations mail)
if error=$(check_order 2>&1); then fail 'Accepted Calendar before Contacts.'; fi
[[ "$error" == *'a required provider would activate after its consumer'* ]] || fail "$error"
echo 'PASS resolved seven signed manifests and refused a required consumer before its provider'
