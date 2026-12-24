#!/usr/bin/env bash
# Run from the platform root in Docker. All successful transfers use local Git.
set -euo pipefail
source tools/installer/components.sh
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
export XDG_CACHE_HOME="$root/cache"
unset FP_COMPONENT_DIR_FIXTURE
git init -q "$root/origin"
echo 'FROM scratch' >"$root/origin/Dockerfile"
git -C "$root/origin" add Dockerfile
git -C "$root/origin" -c user.name=Test -c user.email=test@example.org commit -qm fixture
pin=$(git -C "$root/origin" rev-parse HEAD)
url=https://fixture.invalid/app
component_pin() {
    case "$2" in
        repository) echo "$url" ;;
        commit) echo "$pin" ;;
        *) return 1 ;;
    esac
}

# Record attempts across command substitutions. Fail the first transfers,
# then substitute only the transport so Git still checks the real objects.
git() {
    if [[ ${5:-} != fetch ]]; then command git "$@"; return; fi
    [[ "$*" == "-C $2 -c transfer.fsckObjects=true fetch -q --depth 1 $url $pin" ]] || exit 2
    echo attempt >>"$root/count"
    (( $(wc -l <"$root/count") > failures )) || return 128
    command git "${@:1:8}" "file://$root/origin" "$actual"
}
actual=$pin
failures=2
tree=$(component_source fixture)
cmp "$tree/Dockerfile" "$root/origin/Dockerfile"
[[ $(component_source fixture) == "$tree" && $(wc -l <"$root/count") == 3 ]]

# Permanent failure leaves no entry. A successful fetch of a different
# revision fails verification immediately, without a retry or fallback.
pin=1111111111111111111111111111111111111111
for failures in 3 0; do
    : >"$root/count"
    if component_source fixture; then exit 1; fi
    [[ ! -e "$XDG_CACHE_HOME/fuzzypeanut/components/fixture-$pin" ]]
    [[ $(wc -l <"$root/count") == "$(( failures == 0 ? 1 : 3 ))" ]]
done
echo 'PASS bounded retry, cache reuse, persistent failure and mismatched commit'
