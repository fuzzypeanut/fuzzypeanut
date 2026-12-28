# Shared by the disposable qualification drivers. Sourced; needs FP_HOME and pipefail.
# CI logs are public, and install and recover-administrator end with the administrator's one-time invitation: alone on a
# line, or in the sign-in link of an external identity provider.
#
#   withhold                    copies standard input without an invitation
#   run_withheld RAW COMMAND... runs COMMAND, keeps its whole output in the private file RAW, prints the rest, and fails
#                               if COMMAND fails or if the installation's invitation shows in what was printed
withhold() { sed -u -E '/^[[:space:]]*[A-Za-z0-9_-]{43}[[:space:]]*$/d; s/(#invitation=)[A-Za-z0-9_-]+/\1[withheld]/g'; }
run_withheld() {
    local raw=$1 invitation=$FP_HOME/runtime/credentials/enrollment-invitation shown=0
    shift
    "$@" 2>&1 | tee "$raw" | withhold | tee "$raw.printed" || return
    [[ -s "$invitation" ]] || { echo 'There is no invitation to look for in the printed output.' >&2; return 1; }
    grep -qF -f "$invitation" "$raw.printed" || shown=$?
    [[ $shown == 1 ]] || { echo 'The printed output shows the invitation, or could not be checked.' >&2; return 1; }
}
