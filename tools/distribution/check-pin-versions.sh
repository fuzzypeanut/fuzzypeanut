#!/usr/bin/env bash
# An application's version stands only in compat/suite.json, so nothing else notices when two pull requests give the
# same version to different commits. Fails, naming each application, when this checkout pins a version that main
# already pins at another commit. fp-auth is not checked: it is built with the platform, not published as a plugin.
#
#   check-pin-versions.sh [MAIN]     MAIN is main's suite manifest; by default it is fetched from origin
set -euo pipefail
main=${1:-}
[[ -z "$main" ]] || main=$(realpath -e "$main")
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
if [[ -z "$main" ]]; then
    main=$(mktemp)
    trap 'rm -f -- "$main"' EXIT
    # Only a shallow checkout, as in CI, may be fetched with a depth: in a full clone that would cut off main's history.
    depth=()
    [[ $(git rev-parse --is-shallow-repository) == false ]] || depth=(--depth=1)
    git fetch -q --no-tags "${depth[@]}" origin main
    git show FETCH_HEAD:compat/suite.json >"$main"
fi
clashes=$(jq -nr --slurpfile main "$main" --slurpfile here "${FP_SUITE_MANIFEST:-compat/suite.json}" '
    def pins: [.[0].components[] | select(.id | startswith("org.fuzzypeanut."))] |
        if length > 0 and all(.[]; (.version | type) == "string" and (.commit | type) == "string") then .
        else error("a suite manifest without application pins") end;
    ($main | pins) as $old | $here | pins[] | . as $new | $old[] |
    select(.id == $new.id and .version == $new.version and .commit != $new.commit) |
    "\(.id) \(.version) is \(.commit) on main and \($new.commit) here"')
if [[ -n "$clashes" ]]; then
    printf '%s\n' "$clashes" 'Give each changed application the next free version in compat/suite.json.' >&2
    exit 1
fi
echo 'PASS no application version stands for two source commits'
