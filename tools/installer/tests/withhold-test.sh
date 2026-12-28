#!/usr/bin/env bash
# withhold.sh against a stand-in installer with a made-up invitation. Needs only bash and coreutils.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export FP_HOME=$work/home
mkdir -p "$FP_HOME/runtime/credentials"
token=$(printf 'Test-only_%033d' 7)
[[ ${#token} == 43 ]]
printf '%s' "$token" >"$FP_HOME/runtime/credentials/enrollment-invitation"
# shellcheck source=tools/installer/tests/withhold.sh
source withhold.sh
refused() { if ( "$@" ) >"$work/log" 2>&1; then echo "Accepted: $*" >&2; exit 1; fi; }

native() { printf 'installed with all seven applications\n\n  %s\n\nIf it expires\n' "$token"; echo progress >&2; }
link() { printf 'Open\n\n  https://fp-admin.localhost:8444/#invitation=%s\n\nIf it expires\n' "$token"; }
unexpected() { printf 'code: %s\n' "$token"; }
failing() { native; return 3; }
for command in native link; do
    run_withheld "$work/raw" "$command" >"$work/log" 2>&1
    if grep -qF "$token" "$work/log"; then echo "$command shows the invitation" >&2; exit 1; fi
    grep -qF "$token" "$work/raw"
    grep -q 'If it expires' "$work/log"
done
grep -qF '#invitation=[withheld]' "$work/log"
refused run_withheld "$work/raw" unexpected
refused run_withheld "$work/raw" failing
if grep -qF "$token" "$work/log"; then echo 'a failed command shows the invitation' >&2; exit 1; fi
# As the drivers call it: errexit stops them at a failed installation.
if FP_HOME=$FP_HOME bash -c 'set -euo pipefail; source withhold.sh; run_withheld "$1" false; echo continued' _ "$work/raw" >"$work/log" 2>&1; then
    echo 'a failed installation went on' >&2; exit 1
fi
[[ ! -s "$work/log" ]]
rm "$FP_HOME/runtime/credentials/enrollment-invitation"
refused run_withheld "$work/raw" native
echo 'PASS an invitation is kept out of the printed output, and a failed command still fails'
