# shellcheck shell=bash
# The components that moved to repositories of their own (PRD 0052 R-6). compat/suite.json is the pinned suite
# manifest, in the D-5 format the application repositories use: each component's plugin id, repository, the version
# this checkout publishes it as, and the exact commit qualified with this platform revision. Missing suite inputs fail the build.
#
# Sourced from the repository root by suite.sh and the release scripts (tools/distribution). Needs git, jq and tar.
#
#   component_pin APP FIELD   APP's FIELD in the manifest; fails for an application it does not list
#   component_source APP      prints the directory to build APP from: the contributor's local checkout in
#                             FP_COMPONENT_DIR_<APP> (such as FP_COMPONENT_DIR_FILES=~/src/files), or else the pinned
#                             commit, fetched alone (depth 1) and checked to be that commit, then kept by commit in
#                             ${XDG_CACHE_HOME:-~/.cache}/fuzzypeanut/components, so a later build needs no network
components_manifest=compat/suite.json

component_pin() {
    jq -er --arg image "$1" --arg field "$2" \
        '.components[] | select((.image // (.id | ltrimstr("org.fuzzypeanut."))) == $image) | .[$field] | select(type == "string")' "$components_manifest" 2>/dev/null
}

# A runner can lose access during a matrix build. Retry only the same pinned
# fetch. Verification, extraction and admission failures remain terminal.
fetch_component_commit() {
    local checkout=$1 repository=$2 commit=$3 delay
    for delay in 1 2 0; do
        if git -C "$checkout" -c transfer.fsckObjects=true fetch -q --depth 1 "$repository" "$commit"; then
            return 0
        fi
        (( delay )) || return 1
        printf '    Retrying pinned fetch in %ss\n' "$delay" >&2
        sleep "$delay" || return 1
    done
}

component_source() {
    local app=$1 override="FP_COMPONENT_DIR_${1^^}" repository commit cache partial
    override=${override//-/_}
    if [[ -n "${!override:-}" ]]; then
        local marker=package.py
        [[ $(component_pin "$app" image) != "$app" ]] || marker=Cargo.toml
        [[ -f "${!override}/Dockerfile" && -f "${!override}/$marker" ]] ||
            { echo "$override=${!override} is not a checkout of the $app repository." >&2; return 1; }
        printf '    %s: the local checkout %s (%s), not the commit compat/suite.json pins\n' "$app" "${!override}" \
            "$override" >&2
        (cd "${!override}" && pwd -P)
        return
    fi
    repository=$(component_pin "$app" repository) && commit=$(component_pin "$app" commit) ||
        { echo "$components_manifest pins no repository and commit for $app." >&2; return 1; }
    [[ "$repository" == https://* && "$commit" =~ ^[0-9a-f]{40}$ ]] ||
        { echo "$components_manifest: $app needs an https repository and a full commit hash." >&2; return 1; }
    cache=${XDG_CACHE_HOME:-$HOME/.cache}/fuzzypeanut/components
    if [[ ! -f "$cache/$app-$commit/Dockerfile" ]]; then
        mkdir -p "$cache" || return 1
        partial=$(mktemp -d "$cache/.$app.XXXXXXXX") || return 1
        # Git checks every fetched object against its hash, so the tree is exactly the pinned commit's.
        if ! git init -q "$partial/git" ||
            ! fetch_component_commit "$partial/git" "$repository" "$commit" ||
            [[ "$(git -C "$partial/git" rev-parse --verify -q 'FETCH_HEAD^{commit}')" != "$commit" ]]; then
            rm -rf -- "$partial"
            echo "Could not fetch $app from $repository at $commit." >&2
            return 1
        fi
        # Command substitution can disable errexit. Never return a partial archive.
        if ! mkdir "$partial/tree" ||
            ! (set -o pipefail; git -C "$partial/git" archive FETCH_HEAD | tar -x -C "$partial/tree") ||
            [[ ! -f "$partial/tree/Dockerfile" ]] ||
            ! rm -rf -- "${cache:?}/$app-$commit" ||
            ! mv "$partial/tree" "$cache/$app-$commit"; then
            rm -rf -- "$partial"
            echo "Could not extract $app at $commit." >&2
            return 1
        fi
        rm -rf -- "$partial"
        printf '    %s: fetched %s at %s and checked the commit\n' "$app" "$repository" "$commit" >&2
    fi
    printf '%s\n' "$cache/$app-$commit"
}

# Only the selected packager, its inputs and its signing key enter the first container.
# The platform alone updates the local source, approvals and index in the second.
publish_component() {
    local app=$1 version=$2 image=$3 arches=$4 owner=$5 key=$6 key_id=$7
    local incoming="$owner/sources/.incoming-$app" directory contacts mounts=()
    directory=$(component_source "$app") || return 1
    if [[ "$app" == calendar ]]; then
        contacts=$(component_source contacts) || return 1
        local contract="$contacts/contact-suggestions.openapi.json"
        [[ -f "$contract" && ! -L "$contract" ]] || { echo 'Expected the public Contacts contract.' >&2; return 1; }
        mounts+=(--mount "type=bind,source=$contract,target=/contacts.json,readonly")
    fi
    docker run --rm --network none --read-only --security-opt no-new-privileges \
        --tmpfs /tmp:rw,nosuid,nodev,noexec,size=16m -e "FP_PUBLISHER_KEY_ID=$key_id" \
        --mount "type=bind,source=$directory,target=/app,readonly" "${mounts[@]}" \
        --mount "type=bind,source=$key,target=/publisher.key,readonly" \
        --mount "type=bind,source=$owner/operator/publisher-trust.json,target=/trust.json,readonly" \
        --mount "type=bind,source=$incoming/main.js,target=/main.js,readonly" \
        --mount "type=bind,source=$incoming/blobs,target=/blobs" \
        -v "$PWD/tools/installer/publish.py:/publish.py:ro" "$python_image" \
        python -B /publish.py stage "$app" "$version" "$image" >"$incoming/manifest.json" || return 1
    docker run --rm --network none -v "$owner:/owner" -v "$PWD/tools/installer/publish.py:/publish.py:ro" \
        "$python_image" python -B /publish.py package "$app" "$version" "$image" "$arches" "$(id -u)"
}

# Validate required versions as a set before submitting a single installation.
# The Registry may choose another valid order among independent plugins, so
# compare only required edges with the order the installer will actually use.
check_suite_dependencies() {
    local registry=$1 app manifest
    shift
    local -a mounts=() paths=() files=("$@")
    (( $# == ${#apps[@]} )) || fail 'Incomplete suite manifest inventory.'
    for app in "${apps[@]}"; do
        manifest=$1
        shift
        [[ -f "$manifest" ]] || fail "Missing $app package manifest."
        mounts+=(-v "$manifest:/manifests/$app.json:ro")
        paths+=("/manifests/$app.json")
    done
    docker run --rm --pull never --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
        --user "$(id -u):$(id -g)" "${mounts[@]}" "$registry" resolve-dependencies "${paths[@]}" >/dev/null ||
        fail 'Registry could not resolve the complete suite dependencies.'
    jq -se --arg apps "${apps[*]}" '
        ($apps | split(" ") | map("org.fuzzypeanut." + .)) as $order |
        map(.id) == $order and
        all(to_entries[]; .key as $position |
            all(.value.dependencies[]? | select(.optional == false);
                .id as $provider | ($order[:$position] | index($provider)) != null))' "${files[@]}" >/dev/null ||
        fail 'A suite manifest is out of order or a required provider would activate after its consumer.'
}
