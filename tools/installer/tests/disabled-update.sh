#!/usr/bin/env bash
# What an update does with an application that does not run (PRD 0095 R-20, A-17): the installer's own
# replace_applications against a stand-in Registry with the answers that components/registry/tests/source_install.py
# checks on the real one. release-smoke.sh repeats the disabled case with a whole release.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
extract() { sed -n "/^$1() {\$/,/^}\$/p" tools/installer/suite.sh; }
# shellcheck disable=SC1090
source <(for name in mark stage_application inputs_of refuse_inputs refuse_selections carry_access replace_applications; do extract "$name"; done
    grep '^mark() ' tools/installer/suite.sh; grep '^apps=(' tools/installer/suite.sh)
declare -F mark stage_application inputs_of refuse_inputs refuse_selections carry_access replace_applications >/dev/null || { echo 'FAIL functions not found' >&2; exit 1; }
# shellcheck disable=SC2034
FP_ORGANIZATION=org fp_target=compose source_name=official state=$work/state home=$work
approved_inputs=()
declare -A planned_access=()
say() { printf '%s\n' "$*"; [[ "$1" != 'This update switches off'* ]] || echo "announced ${1#*: }" >>"$work/log"; }
fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }
architecture() { echo amd64; }
source_version() { echo 2.0.0; }
operator_inputs() { :; }
prepare_image() { :; }
sources() { printf '{"state":"staged","candidate":"new-%s"}\n' "${3#org.fuzzypeanut.}"; }
controller() { echo HANDOFF_DENIED; return 1; }
source_install() {
    echo "install $1" >>"$work/log"
    printf 'fence\nhost\nrequest-%s\n' "$1" >"$state/workload-$1"
}
# requires[APP] are the providers that APP's new release requires; running holds the approved applications.
declare -A requires
registry() {
    local command=$1 app
    shift 2
    app=${1#org.fuzzypeanut.}
    case "$command" in
      check-replacement-requirements)
        # Once, with every package that has an approval, before anything is retired.
        [[ ! -s "$work/log" && "$1 $2" == 'amd64 1' ]] || { echo 'checked late or with other arguments' >&2; return 1; }
        printf '%s\n' "${*:3}" >>"$work/requirements"
        [[ -z "${unsuitable:-}" ]] || { echo "$unsuitable" >&2; return 1; } ;;
      check-replacement)
        printf '%s\n' ${requires[$app]:-} | jq -Rnc --arg running "$(paste -sd' ' "$work/running")" '
            [inputs | select(. != "") | "org.fuzzypeanut." + .] as $requires |
            {grants: ["g"], requires: $requires, missing: ($requires - ($running | split(" ") | map("org.fuzzypeanut." + .)))}' ;;
      check-replacement-selections)
        # PRD 0054: once, with every package, after the announcement and before anything is retired.
        ! grep -q '^revoke' "$work/log" || { echo 'checked after a retirement' >&2; return 1; }
        [[ "$1 $2" == 'amd64 1' ]] || return 1
        printf '%s\n' "${*:3}" >>"$work/checked"
        [[ -z "${refusal:-}" ]] || { printf 'detail\n%s\n' "$refusal" >&2; return 1; } ;;
      revoke-approval) echo "revoke $app" >>"$work/log"; echo "{\"generation\":$(( $2 + 1 ))}" ;;
      uninstall-retain)
        [[ "${*: -1}" == --replacing ]] || return 1
        echo "uninstall $app" >>"$work/log"; echo '{"state":"uninstalled","data":"retained"}' ;;
      # None of these releases replaces a permission: carried-access.sh.
      carried-permissions) echo '{"review":false,"replacements":[]}' ;;
      replace-disabled) echo "disabled $app gets $2" >>"$work/log" ;;
      inspect-execution) printf '{"candidate":"new-%s"}\n' "${1#request-}" ;;
      *) echo "unexpected: registry $command $*" >&2; return 1 ;;
    esac
}
# run RETIRE DISABLED ABSENT, each a list of applications, the first consumers first as the Registry orders them
run() {
    local app plan
    : >"$work/requirements"
    rm -rf "$state"; mkdir -p "$state/active"
    for app in "${apps[@]}"; do echo 1.0.0 >"$state/active/$app"; done
    : >"$work/log"
    : >"$work/checked"
    [[ -f "$work/running" ]] || return 1
    plan=$(jq -nc --arg retire "$1" --arg disabled "$2" --arg absent "$3" '
        def ids: split(" ") | map(select(. != "") | "org.fuzzypeanut." + .);
        {generation: 1, retire: [$retire | ids[] | {pluginId: ., version: "1.0.0", candidate: "old", requestId: "r", fence: "f", grants: []}],
         disabled: [$disabled | ids[] | {pluginId: ., version: "1.0.0", candidate: "old"}], absent: ($absent | ids)}')
    (set -e; replace_applications "$plan") >"$work/out" 2>&1 || { cat "$work/out" >&2; exit 1; }
}
expect() { # DESCRIPTION LOG VERSIONS
    local app versions
    versions=$(for app in "${apps[@]}"; do [[ "$(cat "$state/active/$app")" == 1.0.0 ]] || printf '%s ' "$app"; done)
    [[ "$(uniq "$work/log" | paste -sd';')" == "$2" && "$versions" == "$3" ]] ||
        { printf 'FAIL %s\ngot      %s (%s)\nexpected %s (%s)\n' "$1" "$(uniq "$work/log" | paste -sd';')" "$versions" "$2" "$3" >&2; cat "$work/out" >&2; exit 1; }
    printf 'PASS %s\n' "$1"
}
requires=([calendar]=contacts)
echo files >"$work/running"
run files contacts ''
expect 'a disabled application gets the new release and is not installed' \
    'revoke files;uninstall files;disabled contacts gets new-contacts;install files' 'contacts '
grep -q 'contacts stays disabled. Enable 2.0.0' "$work/out"

printf 'files\ncalendar\n' >"$work/running"
run 'calendar files' contacts ''
expect 'an application whose required provider is disabled becomes disabled too, and nothing is installed for it' \
    'announced calendar. Each requires an application that does not run;revoke calendar;revoke files;uninstall files;disabled contacts gets new-contacts;disabled calendar gets new-calendar;install files' 'contacts calendar '
grep -q 'calendar is now disabled, because an application that it requires is' "$work/out"

# Calendar has no new release: it stays enabled beside the disabled Contacts, and the others are updated.
requires=()
printf 'files\ncalendar\n' >"$work/running"
run files contacts ''
expect 'an application that this update does not change stays enabled while the one that it requires is disabled' \
    'revoke files;uninstall files;disabled contacts gets new-contacts;install files' 'contacts '
requires=([calendar]=contacts)
run 'calendar files' contacts ''
[[ "$(cat "$work/requirements")" == 'org.fuzzypeanut.files=new-files org.fuzzypeanut.calendar=' ]] ||
    { echo "FAIL requirements check got: $(cat "$work/requirements")" >&2; exit 1; }
if (unsuitable=DEPENDENCY_MISSING; run 'calendar files' contacts '') 2>"$work/err"; then echo 'FAIL an unsuitable package was installed' >&2; exit 1; fi
[[ ! -s "$work/log" ]] && grep -qx DEPENDENCY_MISSING "$work/err" && grep -q 'requires another one that does not run.*No applications have been retired' "$work/err" ||
    { cat "$work/log" "$work/err" >&2; exit 1; }
if (unsuitable=STALE_GENERATION; run 'calendar files' contacts '') 2>"$work/err"; then echo 'FAIL a changed installation did not stop the update' >&2; exit 1; fi
[[ ! -s "$work/log" ]] && grep -q 'changed during the update. Run update again. No applications have been retired' "$work/err" ||
    { cat "$work/log" "$work/err" >&2; exit 1; }
echo 'PASS the packages are checked together in installation order; a missing requirement is refused before anything is retired'

# The Office editors of the earlier release did not require Files; those of the new one do.
requires=([documents]=files [spreadsheets]=files [presentations]=files)
printf '%s\n' documents spreadsheets presentations contacts >"$work/running"
run 'documents spreadsheets presentations contacts' files ''
expect 'a requirement that is new in this release disables its consumers too, because they could not run' \
    'announced documents spreadsheets presentations. Each requires an application that does not run;revoke documents;revoke spreadsheets;revoke presentations;revoke contacts;uninstall contacts;disabled files gets new-files;disabled documents gets new-documents;disabled spreadsheets gets new-spreadsheets;disabled presentations gets new-presentations;install contacts' \
    'files documents spreadsheets presentations '
run 'documents contacts' '' files
expect 'the same holds if the required application is uninstalled' \
    'announced documents. Each requires an application that does not run;revoke documents;revoke contacts;uninstall contacts;disabled documents gets new-documents;install contacts' 'files documents '

echo files >"$work/running"
run files documents ''
expect 'a disabled consumer does not hold its provider' \
    'revoke files;uninstall files;disabled documents gets new-documents;install files' 'documents '

run '' 'contacts calendar' mail
expect 'an update that only changes applications that do not run succeeds' \
    'disabled contacts gets new-contacts;disabled calendar gets new-calendar' 'contacts mail calendar '
grep -q 'mail is not installed and was skipped' "$work/out"

# PRD 0054: the packages are checked together against the selected capability providers.
requires=([calendar]=contacts)
printf 'files\ncalendar\n' >"$work/running"
run 'calendar files' contacts ''
[[ "$(cat "$work/checked")" == 'org.fuzzypeanut.calendar= org.fuzzypeanut.files=new-files' ]] ||
    { echo "FAIL provider check got: $(cat "$work/checked")" >&2; exit 1; }
echo 'PASS the provider check gets each package that will run and each application that is switched off'
requires=()
echo files >"$work/running"
while IFS='|' read -r refusal text; do
    if (run files '' '') 2>"$work/refused"; then echo "FAIL $refusal did not stop the update" >&2; exit 1; fi
    [[ ! -s "$work/log" ]] && grep -qx detail "$work/refused" && grep -q "$text.*No applications have been retired" "$work/refused" ||
        { echo "FAIL $refusal" >&2; cat "$work/log" "$work/refused" >&2; exit 1; }
done <<'CASES'
PROVIDER_RESELECTION_REQUIRED|whose selected provider changes release
CONSUMER_INCOMPATIBLE|requires another version of a capability
STALE_GENERATION|changed during the update
CATALOG_UNAVAILABLE|could not be checked
CASES
echo 'PASS each refusal of the provider check stops the update before anything is retired, with its own reason'
# --approve-input completes the approval of an application that runs. A disabled one has none.
approved_inputs=(org.fuzzypeanut.contacts:egress:contacts-migration)
echo files >"$work/running"
if (run files contacts '') 2>"$work/err"; then echo 'FAIL an input of a disabled application was approved' >&2; exit 1; fi
[[ ! -s "$work/log" ]] && grep -q 'No applications have been retired' "$work/err" || { cat "$work/log" "$work/err" >&2; exit 1; }
echo 'PASS an approved input of a disabled application is refused before anything is retired'
