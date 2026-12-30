# shellcheck shell=bash
# Sourced by promote.sh and next-stable.sh: test copies of the two files that release-gates.py wants beside a record.
office_outputs() { # DIRECTORY VERSION CANDIDATE DIGEST
    local target
    for target in compose helm; do
        printf '%s\n' "CANDIDATE $3 $4 on $target: accessibility caldav office presenter" \
            "REVISION $(printf '%040d' 0)" 'MACHINE not a GitHub runner, dry-run' \
            "PASS foundation application gates on $target, full load, caldav office presenter" >"$1/$2-office-$target.txt"
    done
}
