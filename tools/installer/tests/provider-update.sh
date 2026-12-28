# Both disposable upgrade drivers bump only the two providers. The four
# required consumers keep the exact signed artifacts used before retirement.
bump_providers() {
    jq -e '
        def provider: .id == "org.fuzzypeanut.contacts" or .id == "org.fuzzypeanut.files";
        if ([.components[] | select(provider) | .id] | unique | length) != 2 then
            error("missing provider")
        else
            (.components[] | select(provider) | .version) |=
              (if test("-dev\\.[0-9]+$") then split(".") | .[-1] |= (tonumber + 1 | tostring) | join(".")
               else error("expected a development version") end)
        end' "$1"
}

consumer_packages() {
    jq -ser 'map([.id, .version.manifest.digest]) | sort | @json' \
        "$FP_HOME/runtime/operator/source-entries/"{calendar,documents,spreadsheets,presentations}.json
}

check_provider_update() {
    local log=$1 previous=$2 app
    [[ "$(consumer_packages)" == "$previous" ]] || { echo 'A signed consumer package changed' >&2; return 1; }
    for app in contacts calendar files documents spreadsheets presentations; do
        grep -q "^    $app -> " "$log" || { echo "Missing replacement of $app" >&2; return 1; }
    done
    [[ $(grep -c '^    [a-z]* -> ' "$log") == 6 ]]
}
