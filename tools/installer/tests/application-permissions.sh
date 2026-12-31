#!/usr/bin/env bash
# PRD 0102: who gets which application permission from the installer, without a platform (test-application-permissions.py).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
python_image=$(sed -n 's/^python_image=//p' tools/installer/suite.sh)
docker run --rm --network none --tmpfs /owner -v "$PWD/tools/installer/configure.py:/configure.py:ro" \
    -v "$PWD/tools/installer/test-application-permissions.py:/test.py:ro" "$python_image" python -B /test.py

# The installer's own functions, with stand-ins for the database, configure.py and Authorization.
extract() { sed -n "/^$1() {/,/^}\$/p" tools/installer/suite.sh; }
# shellcheck disable=SC1090
source <(for name in administration_notice grant_administration organization_policy; do extract "$name"; done)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
# shellcheck disable=SC2034
checkout=/checkout installer=tools/installer FP_ORGANIZATION=household source_name=local state=$work home=$work
echo account >"$work/administrator"
fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }
installed_workloads() { printf 'request fence org.fuzzypeanut.%s\n' calendar notes; }
administration() {
    [[ $# == 0 ]] || { echo 7; return; }
    printf '%s\n' 'optional calendar' 'required notes org.fuzzypeanut.notes.tag tags' 'optional contacts'
}
notice=$(administration_notice)
[[ "$notice" == *"suite.sh grant-administration calendar"* ]]
[[ "$notice" == *"Notes needs the permission org.fuzzypeanut.notes.tag for its route tags"* && "$notice" == *INSTALL.md* ]]
[[ "$notice" != *ontacts* ]]
echo notes >"$work/.undecided-access"
notice=$(administration_notice)
[[ "$notice" == *'Notes has a new permission in place of an earlier one'*'under Manage plugins'* && "$notice" != *'Notes needs the permission'* ]]
[[ "$notice" == *"suite.sh grant-administration calendar"* && ! -e "$work/.undecided-access" ]]
administration() { :; }
[[ -z "$(administration_notice)" ]]
echo 'PASS the notice names both kinds of permission, for installed applications only, and once what an administrator has to decide'

administration() { echo 7; }
operator() { echo 'Error: connection refused' >&2; return 1; }
if said=$(grant_administration calendar 2>&1); then echo "FAIL the failure was not reported: $said" >&2; exit 1; fi
[[ "$said" == *'connection refused'*'could not be saved'* && "$said" != *'may now use'* ]]
operator() { printf '%s\n' "$*" >"$work/installed"; }
[[ "$(grant_administration calendar)" == *'may now use the administrative functions of calendar'* ]]
[[ "$(cat "$work/installed")" == *'install-policy installer household 7 /bootstrap/policy.json' ]]
echo 'PASS grant-administration leaves the reason of a failure visible and reports success only when the policy is saved'

configure() { :; }
done_stage() { [[ -f "$state/$1" ]]; }
mark() { : >"$state/$1"; }
rm "$work/installed"
with_policy() { return 0; }
organization_policy
[[ -f "$work/policy" && ! -e "$work/installed" ]]
rm "$work/policy"
with_policy() { return 1; }
organization_policy
[[ -f "$work/policy" && -f "$work/installed" ]]
echo 'PASS an installation that stopped after saving its first policy goes on'
rm "$work/policy"
operator() { echo 'Error: policy revision conflict' >&2; return 1; }
if said=$(organization_policy 2>&1); then echo "FAIL the conflict was not reported: $said" >&2; exit 1; fi
[[ "$said" == *'policy revision conflict'*'from that checkout'* && ! -e "$work/policy" ]]
echo 'PASS a different policy of an interrupted installation is reported and not replaced'
