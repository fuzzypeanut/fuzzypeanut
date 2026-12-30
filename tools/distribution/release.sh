#!/usr/bin/env bash
# The release workflow's publish logic (PRD 0040 increment 3). .github/workflows/release.yml runs it for real in the
# `release` environment and, on pull requests, as a dry-run with test-only keys and throwaway local registries.
#
#   stage ARTIFACTS N OFFICIAL OUT
#       From the build matrix's ARTIFACTS (one directory per selected architecture):
#       combine each image into a two-platform OCI index tagged <base>-dev.N, attach its notice bundles and Trivy
#       reports as referrers, sign the seven packages with the publisher key through publish.py, index them and sign
#       the index with the index key, pass every package through Registry admission, build and sign the installer
#       bundle and install.sh, assemble and sign suite.json, verify every signature against the public keys in
#       OFFICIAL, and push images and the source tree to the staging registry. OUT/site is the source tree (Pages).
#   publish OUT DESTINATION
#       Copy the staged images, their referrers and the source artifact to DESTINATION (ghcr.io/fuzzypeanut).
#       Every tag is checked first; a tag that exists with another digest stops the publication before any push.
#   resign DESTINATION N OFFICIAL OUT
#       Re-sign DESTINATION's current source index of OFFICIAL's channel (source:dev or source:stable) with serial N
#       and a new expiry, without rebuilding, and push it as source:dev.N or source:stable.N; OUT/site is the new
#       tree. Needs only the index key, which cannot sign a package or a suite (PRD 0095 R-10). With FP_SERVED_SUITE, the
#       suite.json that the Pages site serves, it refuses any other release: one that has not passed release-smoke.
#   revoke DESTINATION N OFFICIAL OUT VERSION REASON
#       The same, and mark the packages of the published release VERSION as revoked, with REASON, so that no Registry
#       installs them any more (PRD 0095 R-13). A package that the current release still uses is kept, unless VERSION is
#       the current release. A revocation cannot be taken back: a higher version replaces the release.
#   pages DESTINATION DEVELOPMENT STABLE OUT
#       Assemble the whole Pages site from DESTINATION's published trees: OUT/pages/dev from source:dev and
#       OUT/pages/stable from source:stable, each verified against its release description (DEVELOPMENT, STABLE). A
#       deployment replaces the whole site, so every one needs both (PRD 0095 R-6). Without a stable release the site
#       holds dev alone. Needs no key. FP_DEV_TAG=dev.N takes that development tree instead of the newest one.
#   promote DESTINATION RECORD DEVELOPMENT STABLE OUT
#       Make a stable release from a development release of DESTINATION without rebuilding anything (PRD 0095 R-8).
#       RECORD, docs/releases/X.Y.Z.json, names both, and every gate must have passed in it (release-gates.py). Verify the
#       candidate against DEVELOPMENT, refuse one older than 30 days, scan its images again (scanner.sh), then sign
#       the same images, frontends and installer files with the keys of the release description STABLE and stage them as
#       stage does. `publish` then publishes OUT. These checks come before a key is read; with FP_CHECK_ONLY=1 the
#       command ends after them. Only the comparison with the last stable release needs the new packages.
#   last-stable DESTINATION STABLE OUT
#       Write the suite.json of DESTINATION's last stable release to OUT/suite.json, for FP_STABLE_SUITE below, after
#       verifying source:stable as pages does. Before the first stable release it writes none. Needs no key.
#
# Environment: FP_RELEASE_KEYS, a private directory holding publisher/publisher.key and index/index.key (PKCS#8
# PEM, mode 0600), which the caller creates and removes (resign: index/index.key alone); no key is ever copied below OUT. FP_STAGING, the staging
# registry (default localhost:5000/fuzzypeanut, plain HTTP). FP_PLAIN_HTTP=1 when DESTINATION is a plain-HTTP
# registry (dry-run only). FP_PREVIOUS_SOURCE (stage, optional): the previous release's source tree, a directory or
# its published reference (ghcr.io/fuzzypeanut/source:dev), whose revoked versions carry forward (R-11).
# When the signing or index key of a release description changes, that description names the last release made with the
# earlier keys and its index (previousSuite and previousIndex, docs/release-keys.md). Only these are then still read
# with the keys which that release carries.
# FP_STABLE_SERIAL and FP_DEV_SERIAL: the serial of the index that the Pages site serves (check-served.sh serial), or
# empty if it serves none. A registry that offers an older tree is refused: whoever can write to it could otherwise bring
# back a release from before a revocation. FP_STABLE_SERIAL must be set when DESTINATION is ghcr.io/fuzzypeanut.
# FP_STABLE_SUITE (stage, optional): the suite.json of the last stable release, as last-stable wrote it. A release that
# is not newer is refused (PRD 0095 R-2, R-3).
set -euo pipefail
umask 022
cd "$(dirname "$0")/../.."
repo=$PWD
python_image=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
# ORAS 1.5.0 (multi-architecture index).
oras_image=ghcr.io/oras-project/oras@sha256:c5ae490bc6a3a095a6400107134433414bce6bf7f95610eaff1b82d8c935d4d4
staging=${FP_STAGING:-localhost:5000/fuzzypeanut}
official_registry=ghcr.io/fuzzypeanut
# Install order of suite.sh: capability providers before their consumers.
apps=(contacts files documents spreadsheets presentations mail calendar)
notices_type=application/vnd.fuzzypeanut.notices.v1+tar
trivy_type=application/vnd.fuzzypeanut.trivy.v1+json
mounts=(-v "$repo:$repo:ro")
# shellcheck source=tools/installer/components.sh
source tools/installer/components.sh
# shellcheck source=tools/distribution/oci.sh
source tools/distribution/oci.sh
# shellcheck source=tools/distribution/mail-gate.sh
source tools/distribution/mail-gate.sh

say() { printf '==> %s\n' "$*"; }
fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }
# #246. A partial build must never silently change the release's scope.
release_arches=${FP_RELEASE_ARCHITECTURES-amd64,arm64}
scope=()
case "$release_arches" in
    amd64,arm64) architectures=(amd64 arm64) ;;
    amd64) architectures=(amd64); scope=(--amd64-only) ;;
    *) fail 'FP_RELEASE_ARCHITECTURES must be amd64 or amd64,arm64.' ;;
esac

py() {
    docker run --rm --network none --user "$(id -u):$(id -g)" "${mounts[@]}" -w "$PWD" "$python_image" python -B "$@"
}
# ORAS reads registry credentials from the Docker client configuration (docker login), read-only.
oras() {
    local config=${DOCKER_CONFIG:-$HOME/.docker}
    mkdir -p "$config"
    docker run --rm --network host --user "$(id -u):$(id -g)" -e HOME=/oras -v "$config:/oras/.docker:ro" \
        "${mounts[@]}" -w "$PWD" "$oras_image" "$@"
}
registry_tool() {
    docker run --rm --pull never --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
        --user "$(id -u):$(id -g)" "$@"
}
base_version() { awk -v name="$1" '$1 == name { print $5; exit }' tools/distribution/images.tsv; }
digest_of() { printf 'sha256:%s' "$(sha256sum "$1" | cut -d' ' -f1)"; }
verify_file() {
    py -c 'import subprocess, sys; subprocess.run(["openssl", "pkeyutl", "-verify", "-rawin", "-pubin", "-inkey", sys.argv[1],
        "-sigfile", sys.argv[2] + ".sig", "-in", sys.argv[2]], check=True, stdout=subprocess.DEVNULL)' "$1" "$2" ||
        fail "$2: the signature does not verify with the committed publisher key"
}
# check_keys [index|stable]: that this release may be made and that its keys are there. Reads no key.
check_keys() {
    local expected=development
    [[ "${1:-}" != stable ]] || expected=stable
    keys=$(realpath "${FP_RELEASE_KEYS:?Set FP_RELEASE_KEYS to the private key directory}")
    # Only promote signs a stable release, with keys of its own (PRD 0095 R-10); stage makes development releases.
    [[ "${1:-}" == index || "$(jq -er .channel "$official")" == "$expected" ]] ||
        fail "This command makes only $expected releases; the release description names another channel"
    [[ -f "$keys/index/index.key" && ( "${1:-}" == index || -f "$keys/publisher/publisher.key" ) ]] || fail 'FP_RELEASE_KEYS lacks a key'
}
# load_keys [index|stable]: the keys in FP_RELEASE_KEYS, or with `index` only the index key.
load_keys() {
    check_keys "$@"
    mounts+=(-v "$keys:$keys:ro")
    # Refuses the committed placeholders and any key whose public part differs from the committed one (R-4, R-5).
    if [[ "${1:-}" == index ]]; then
        py tools/distribution/release-keys.py check-index "$official" "$keys/index/index.key"
    else
        py tools/distribution/release-keys.py check "$official" "$keys/publisher/publisher.key" "$keys/index/index.key"
    fi
    py tools/distribution/release-keys.py pem "$official" >"$out/publisher.pem"
    py tools/distribution/release-keys.py trust "$official" >"$out/trust.json"
    fingerprint=$(py tools/distribution/release-keys.py fingerprint "$official")
    key_id=$(jq -er .publisher.keyId "$official")
    days=$(jq -er .source.expiresDays "$official")
    [[ "$(jq -er .namespace "$official")" == org.fuzzypeanut && "$(jq -er .registry "$official")" == "$official_registry" ]] ||
        fail 'official-release.json must name the org.fuzzypeanut namespace and ghcr.io/fuzzypeanut'
}
sign_index() {
    registry_tool -v "$1:/index.json:ro" -v "$keys/index/index.key:/index.key:ro" "$registry_image" sign-index /index.json /index.key
}
verify_index() {
    local summary
    summary=$(registry_tool -v "$1:/index.json:ro" "$registry_image" verify-index /index.json "$fingerprint")
    [[ "$(jq -r '.serial, .expired' <<<"$summary" | paste -sd' ')" == "$2 false" ]] ||
        fail "The signed index does not have serial $2: $summary"
    # The Registry knows an index only by its key; its name says which channel it is of (PRD 0095 R-4).
    [[ "$(jq -r .source.name "$1")" == "$(jq -er .source.name "$official")" ]] ||
        fail 'The index is not the one official-release.json names'
}
# Searches every output for the private keys themselves (A-7).
no_key_material() {
    local material
    material=$(find "$keys" -name '*.key' -exec grep -hE '^[A-Za-z0-9+/=]{16,}$' {} +) || fail 'The release keys cannot be read'
    ! grep -rlF -f - "$@" <<<"$material" ||
        fail 'Key material found in the release output'
}
# Every tag of the release, checked before anything is pushed: absent, or already this release's digest (a rerun).
guard() {
    local reference=$1 digest=$2 descriptor error
    if descriptor=$(oras manifest fetch "${destination_http[@]}" --descriptor "$reference" 2>"$out/guard.err"); then
        [[ "$(jq -r .digest <<<"$descriptor")" == "$digest" ]] || fail "$reference already exists with another digest"
        return 1
    fi
    error=$(cat "$out/guard.err")
    # A missing repository or tag. GHCR answers DENIED for a package that does not exist yet.
    [[ "$error" =~ (not\ found|NOT_FOUND|NAME_UNKNOWN|MANIFEST_UNKNOWN|DENIED|denied) ]] || fail "$reference: $error"
}
check_pushed() {
    local plain=("${@:3}") descriptor
    descriptor=$(oras manifest fetch "${plain[@]}" --descriptor "$1")
    [[ "$(jq -r .digest <<<"$descriptor")" == "$2" ]] || fail "$1 does not resolve to $2"
}
check_referrers() {
    oras discover "${@:2}" --format json "$1" >"$out/referrers.json"
    py tools/distribution/release-image.py "${scope[@]}" referrers "$out/referrers.json"
}

# previous_description OFFICIAL SITE TARGET
# After a key change the last published release is still signed with the earlier keys. OFFICIAL then names it by the
# digests of its suite.json and index.json, previousSuite and previousIndex. If SITE is that release, writes the release
# description of its own installer, which that suite.json names, to TARGET: it holds the keys SITE was signed with.
# Otherwise returns 1. Another index stops the command: the old key may have signed it without the revocations.
previous_description() {
    local pinned bundle=$2/fuzzypeanut-installer.tar.gz
    pinned=$(jq -r '.previousSuite // empty' "$1")
    [[ -n "$pinned" && "$(digest_of "$2/suite.json")" == "$pinned" ]] || return 1
    [[ "$(digest_of "$2/index.json")" == "$(jq -er .previousIndex "$1")" ]] ||
        fail 'The previous release has another index.json than the release description names. If it was only signed again since, name the release once more (docs/release-keys.md)'
    [[ "$(digest_of "$bundle")" == "$(jq -er '.installer["fuzzypeanut-installer.tar.gz"]' "$2/suite.json")" ]] ||
        fail 'The previous release: suite.json does not name this fuzzypeanut-installer.tar.gz'
    tar -xzOf "$bundle" tools/installer/official-release.json >"$3" || fail 'The previous release has no release description'
    [[ "$(jq -r '.channel, .source.name' "$3")" == "$(jq -r '.channel, .source.name' "$1")" ]] ||
        fail 'The previous release is of another channel'
}

# not_older NAME INDEX SERVED: stops if the verified INDEX is older than the one that the site serves.
not_older() {
    local serial
    [[ "$3" =~ ^[0-9]*$ ]] || fail "The served serial of $1 is not a number"
    [[ -n "$3" ]] || return 0
    serial=$(jq -er .source.serial "$2")
    (( serial >= $3 )) ||
        fail "$1 has the index serial $serial, older than $3, which the site serves. Its registry tag was moved back, and revocations can be missing. Nothing was changed"
}
# The site's stable serial has to be given for the official registry, so that no caller forgets the comparison.
needs_served_serial() {
    [[ "$destination" != "$official_registry" || -n "${FP_STABLE_SERIAL+set}" ]] ||
        fail 'Set FP_STABLE_SERIAL to the output of check-served.sh serial stable'
}

# R-11: the revoked versions of the previous release (FP_PREVIOUS_SOURCE, a directory holding its tree or the
# reference of its published source artifact) carry forward into the new index, and so do the versions it listed that
# a publisher key no longer committed signed, marked revoked. An index that cannot be verified stops the release: going
# on would drop every revocation.
carry_revoked() {
    local previous=${FP_PREVIOUS_SOURCE:-} trusted=$fingerprint
    [[ -n "$previous" ]] || return 0
    if [[ ! -d "$previous" ]]; then
        if ! oras manifest fetch --descriptor "$previous" >/dev/null 2>"$out/previous.err"; then
            [[ "$(cat "$out/previous.err")" =~ (not\ found|NOT_FOUND|NAME_UNKNOWN|MANIFEST_UNKNOWN|DENIED|denied) ]] ||
                fail "$previous: $(cat "$out/previous.err")"
            say "No previous release at $previous; nothing to carry forward"
            return 0
        fi
        mkdir "$out/previous"
        (cd "$out/previous" && oras pull "$previous" >/dev/null)
        previous=$out/previous/site
    fi
    previous=$(realpath "$previous")
    mounts+=(-v "$previous:$previous:ro")
    ! previous_description "$official" "$previous" "$out/previous-release.json" ||
        trusted=$(py tools/distribution/release-keys.py fingerprint "$out/previous-release.json")
    registry_tool -v "$previous/index.json:/index.json:ro" "$registry_image" verify-index /index.json "$trusted" \
        --local >/dev/null 2>"$out/previous.err" ||
        fail "The previous index does not verify with the committed index key ($(cat "$out/previous.err")), so its revoked versions cannot be carried forward. After a key change, name the last release in the release description (docs/release-keys.md)"
    [[ "$(jq -er .channel "$official")" != development ]] || not_older 'The previous development release' "$previous/index.json" "${FP_DEV_SERIAL:-}"
    say 'Carrying forward the revoked versions of the previous release'
    py tools/distribution/release-image.py revoked "$out/index-unsigned.json" "$previous" "$out/trust.json" \
        >"$out/index-revoked.json" || fail 'This release lists a revoked version'
    mv "$out/index-revoked.json" "$out/index-unsigned.json"
}

# admit MANIFESTS: Registry admission of every package, MANIFESTS/APP-manifest.json. Sets receipts, one per architecture.
admit() {
    say "Registry admission of every package for $release_arches (verify-packages.sh)"
    local admission="$out/admission" app arch blob
    mkdir -p "$admission/packages/blobs" "$admission/digests"
    for blob in "$out"/layouts/*/blobs/sha256/* "$out"/site/blobs/sha256/*; do
        [[ -e "$admission/packages/blobs/${blob##*/}" ]] || cp -l "$blob" "$admission/packages/blobs/"
    done
    for app in "${apps[@]}"; do
        cp "$1/$app-manifest.json" "$admission/packages/$app.json"
        awk -v app="$app" '$1 == app { print $3 }' "$out/images.txt" >"$admission/digests/$app.digest"
    done
    chmod -R a+rX "$admission"
    for arch in "${architectures[@]}"; do
        bash tools/distribution/verify-packages.sh "$registry_image" "$arch" "$admission/packages" "$out/trust.json" \
            "$admission/digests" >"$out/packages-$arch.json"
        receipts+=("$out/packages-$arch.json")
    done
    rm -rf "$admission"
}
# bootstrap TEMPLATE: writes install.sh and signs it and the installer bundle.
bootstrap() {
    local file description=official-release.json # the committed file with the key's fingerprint
    [[ "$(jq -er .channel "$official")" == development ]] || description=official-release-stable.json
    py -c 'import sys; from pathlib import Path
template, url, version, pem, notice, architectures, description = sys.argv[1:]
text = Path(template).read_text().replace("@FP_RELEASE_URL@", url).replace("@FP_RELEASE_VERSION@", version)
text = text.replace("@FP_RELEASE_NOTICE@", notice).replace("@FP_RELEASE_ARCHITECTURES@", architectures)
text = text.replace("@FP_RELEASE_DESCRIPTION@", description)
sys.stdout.write(text.replace("@FP_PUBLISHER_PEM@", Path(pem).read_text().strip()))' \
        "$1" "$(jq -er .source.url "$official")" "$suite_version" "$out/publisher.pem" \
        "$(jq -er .notice "$official")" "$release_arches" "$description" \
        >"$out/site/install.sh"
    for file in fuzzypeanut-installer.tar.gz install.sh; do
        bash tools/distribution/sign-suite-candidate.sh "$out/site/$file" "$keys/publisher/publisher.key" >"$out/site/$file.sig"
        verify_file "$out/publisher.pem" "$out/site/$file"
    done
}
# stage_source TAG: pushes the source tree as source:TAG and checks the whole staged release.
stage_source() {
    local name tag digest
    say "Staging the source tree as source:$1"
    chmod -R a+rX "$out/site"
    (cd "$out" && oras push --plain-http --artifact-type application/vnd.fuzzypeanut.source.v1 \
        --annotation "org.opencontainers.image.description=FuzzyPeanut source index: $(jq -er .notice "$official")" \
        "$staging/source:$1" site >/dev/null)
    digest=$(oras manifest fetch --plain-http --descriptor "$staging/source:$1" | jq -er .digest)
    printf 'source %s %s\n' "$1" "$digest" >>"$out/images.txt"

    say 'Verifying the staged release'
    while read -r name tag digest; do
        check_pushed "$staging/$name:$tag" "$digest" --plain-http
        [[ "$name" == source ]] || check_referrers "$staging/$name@$digest" --plain-http
    done <"$out/images.txt"
}

stage() {
    [[ $# == 4 && "$2" =~ ^[1-9][0-9]*$ ]] || fail 'Usage: release.sh stage ARTIFACTS N OFFICIAL OUT'
    artifacts=$(realpath "$1") n=$2 official=$(realpath "$3")
    mkdir -p "$4"
    out=$(realpath "$4")
    [[ ! -e "$out/site" ]] || fail "$out already holds a release"
    mounts+=(-v "$artifacts:$artifacts:ro" -v "$official:$official:ro" -v "$out:$out")
    check_keys
    # Before any key is read: no hosting engine for Mail that is not cleared.
    say 'Checking Mail against its hosting engine gate'
    (
        gate=$(mktemp -d) || exit 1
        trap 'rm -rf -- "$gate"' EXIT
        mounts+=(-v "$gate:$gate:ro")
        for arch in "${architectures[@]}"; do mail_engine_gate "$artifacts" "$arch" "$gate"; done
    ) || exit 1
    load_keys
    local revision name arch tag digest app suite_version repository source_revision
    revision=$(git rev-parse HEAD)
    suite_version=0.1.0-dev.$n
    mapfile -t names < <(awk '!/^#/ && NF { print $1 }' tools/distribution/images.tsv)

    say "Checking build outputs for $release_arches ($revision)"
    for arch in "${architectures[@]}"; do
        for name in "${names[@]}"; do
            for file in oci.tar revision notices.tar vulnerabilities.json; do
                [[ -s "$artifacts/$arch/$name.$file" ]] || fail "Missing $arch/$name.$file"
            done
            [[ "$(cat "$artifacts/$arch/$name.revision")" == "$revision" ]] || fail "$arch/$name was built from another revision"
        done
    done
    for app in "${apps[@]}"; do
        [[ -s "$artifacts/amd64/$app.main.js" ]] || fail "$app: missing AMD64 frontend"
        module_notices check "$artifacts/amd64/$app.notices.tar" "$artifacts/amd64/$app.main.js" ||
            fail "$app: the frontend does not carry its license notices"
        if (( ${#architectures[@]} > 1 )); then
            cmp -s "$artifacts/amd64/$app.main.js" "$artifacts/arm64/$app.main.js" ||
                fail "$app: the AMD64 and ARM64 frontend builds differ"
        fi
    done

    local -a archives receipts=()
    say "Staging an OCI index per image for $release_arches"
    mkdir "$out/layouts"
    : >"$out/images.txt"
    for name in "${names[@]}"; do
        tag=$(base_version "$name")-dev.$n
        [[ "$tag" =~ ^[0-9]+\.[0-9]+\.[0-9]+-dev\.[0-9]+$ ]] || fail "$name has no base version in images.tsv"
        # The artifact receipt binds the suite build. The OCI labels bind each component's own source.
        repository=https://github.com/fuzzypeanut/fuzzypeanut
        source_revision=$revision
        if [[ "$name" == fp-auth || " ${apps[*]} " == *" $name "* ]]; then
            repository=$(component_pin "$name" repository) || fail "Missing repository for $name"
            source_revision=$(component_pin "$name" commit) || fail "Missing revision for $name"
        fi
        archives=()
        for arch in "${architectures[@]}"; do archives+=("$artifacts/$arch/$name.oci.tar"); done
        digest=$(py tools/distribution/release-image.py "${scope[@]}" merge "$name" "$tag" "$repository" "$source_revision" \
            "${archives[@]}" "$out/layouts/$name")
        oras cp --from-oci-layout "$out/layouts/$name:$tag" --to-plain-http "$staging/$name:$tag" >/dev/null
        for arch in "${architectures[@]}"; do
            (cd "$artifacts" && oras attach --plain-http --artifact-type "$notices_type" \
                --annotation "org.fuzzypeanut.platform=linux/$arch" "$staging/$name@$digest" \
                "$arch/$name.notices.tar:application/x-tar" >/dev/null)
            (cd "$artifacts" && oras attach --plain-http --artifact-type "$trivy_type" \
                --annotation "org.fuzzypeanut.platform=linux/$arch" "$staging/$name@$digest" \
                "$arch/$name.vulnerabilities.json:application/json" >/dev/null)
        done
        printf '%s %s %s\n' "$name" "$tag" "$digest" >>"$out/images.txt"
        printf '    %s:%s %s\n' "$name" "$tag" "$digest"
    done
    registry_image=$staging/registry@$(awk '$1 == "registry" { print $3 }' "$out/images.txt")
    docker pull -q "$registry_image" >/dev/null

    say 'Signing the seven packages with the publisher key'
    local root="$out/publisher" incoming
    mkdir -p "$root/operator" "$root/sources" "$root/ca"
    cp "$out/trust.json" "$root/operator/publisher-trust.json"
    # Always package the verified suite pins, independent of any local contributor override or cache.
    for app in "${apps[@]}"; do unset "FP_COMPONENT_DIR_${app^^}"; done
    mkdir "$out/pins"
    for app in "${apps[@]}"; do
        digest=$(awk -v app="$app" '$1 == app { print $3 }' "$out/images.txt")
        incoming="$root/sources/.incoming-$app"
        mkdir -p "$incoming/blobs"
        cp "$out/layouts/$app/blobs/sha256/${digest#sha256:}" "$incoming/blobs/"
        cp "$artifacts/amd64/$app.main.js" "$incoming/main.js"
        XDG_CACHE_HOME="$out/pins" publish_component "$app" "$(base_version "$app")-dev.$n" \
            "$official_registry/$app@$digest" "$release_arches" "$root" "$keys/publisher/publisher.key" "$key_id"
        rm -rf "$incoming"
    done
    docker run --rm --network none -v "$root:/owner" -v "$official:/official.json:ro" \
        -v "$repo/tools/installer/publish.py:/publish.py:ro" "$python_image" python -B /publish.py index "$n" "$(id -u)" \
        /official.json

    cp "$root/sources/.index-unsigned.json" "$out/index-unsigned.json"
    carry_revoked

    say 'Signing the source index with the index key'
    mkdir -p "$out/site/blobs/sha256"
    sign_index "$out/index-unsigned.json" >"$out/site/index.json"
    verify_index "$out/site/index.json" "$n"
    for app in "${apps[@]}"; do
        registry_tool -v "$out/site/index.json:/index.json:ro" "$registry_image" verify-index /index.json "$fingerprint" \
            --select "org.fuzzypeanut.$app" "$(base_version "$app")-dev.$n" >/dev/null
    done
    cp "$root/sources/local/blobs/sha256/"* "$out/site/blobs/sha256/"

    admit "$root/operator"

    say 'Building and signing the installer bundle and install.sh (R-14)'
    # The bundle carries the official-release.json this release is signed against (the committed one on main) and
    # tools/installer/RELEASE, its version, which makes its suite.sh install this release (increment 4), and
    # tools/installer/ARCHITECTURES, the platforms it was built for (PRD 0095 R-16).
    # FP_TARGET=helm also applies the deployment controller's admission policy, so the bundle carries it (increment 5).
    git archive --format=tar HEAD -- tools/installer tools/distribution/release-keys.py components/deploy \
        components/deployment-controller/kubernetes/connected-admission.yaml LICENSE NOTICE \
        INSTALL.md ':(exclude)tools/installer/tests' ':(exclude)components/deploy/tests' \
        ':(exclude)tools/installer/official-release.json' ':(exclude)tools/installer/official-release-stable.json' >"$out/installer.tar"
    mkdir -p "$out/installer-release/tools/installer"
    cp "$official" "$out/installer-release/tools/installer/official-release.json"
    printf '%s\n' "$suite_version" >"$out/installer-release/tools/installer/RELEASE"
    printf '%s\n' "$release_arches" >"$out/installer-release/tools/installer/ARCHITECTURES"
    # A chart packaged on its own must retain the installer's attributions.
    # Select the chart directories and both originals from the same Git archive.
    local chart extra=(tools/installer/official-release.json tools/installer/RELEASE tools/installer/ARCHITECTURES)
    tar -xf "$out/installer.tar" -C "$out/installer-release" --wildcards LICENSE NOTICE 'components/deploy/helm/*/Chart.yaml'
    for chart in "$out"/installer-release/components/deploy/helm/*/Chart.yaml; do
        chart=${chart%/Chart.yaml}
        cp "$out"/installer-release/{LICENSE,NOTICE} "$chart/"
        chart=${chart#"$out/installer-release/"}
        extra+=("$chart"/{LICENSE,NOTICE})
    done
    tar -rf "$out/installer.tar" -C "$out/installer-release" --owner=0 --group=0 --numeric-owner --mode=0644 \
        --mtime="@$(git log -1 --format=%ct HEAD)" "${extra[@]}"
    gzip -9n <"$out/installer.tar" >"$out/site/fuzzypeanut-installer.tar.gz"
    rm -rf "$out/installer.tar" "$out/installer-release"
    bootstrap tools/installer/install.sh.in

    say "Assembling and signing suite.json $suite_version"
    jq -s --arg arches "$release_arches" --arg version "$suite_version" \
        --arg bundle "$(digest_of "$out/site/fuzzypeanut-installer.tar.gz")" --arg bootstrap "$(digest_of "$out/site/install.sh")" \
        --arg postgres "docker.io/library/postgres@$(grep -oPm1 'postgres:[^@\s]*@\Ksha256:[a-f0-9]{64}' components/deploy/compose.yaml)" \
        --arg storage "docker.io/versity/versitygw@$(grep -oPm1 'versitygw@\Ksha256:[a-f0-9]{64}' tools/installer/compose.yaml)" \
        '($arches | split(",")) as $names |
         if length != ($names | length) then error("expected one receipt per architecture") else . end |
         {version: $version, installer: {"fuzzypeanut-installer.tar.gz": $bundle, "install.sh": $bootstrap},
          platforms: (to_entries | map({key: $names[.key], value: {
            infrastructure: {postgres: $postgres, "object-storage": $storage}, packages: .value}}) | from_entries)}' \
        "${receipts[@]}" >"$out/suite-inputs.json"
    local -a after=()
    if [[ -n "${FP_STABLE_SUITE:-}" ]]; then
        cp "$FP_STABLE_SUITE" "$out/stable-suite.json"
        after=(--after "$out/stable-suite.json")
    fi
    py tools/distribution/assemble-suite.py "${scope[@]}" "${after[@]}" "$out/suite-inputs.json" "$artifacts" >"$out/site/suite.json"
    bash tools/distribution/sign-suite-candidate.sh "$out/site/suite.json" "$keys/publisher/publisher.key" >"$out/site/suite.sig"
    for arch in "${architectures[@]}"; do
        bash tools/installer/plan.sh "$out/site/suite.json" "$out/site/suite.sig" "$out/publisher.pem" "$arch" --channel development >/dev/null
    done
    [[ "$(jq -r .channel "$out/site/suite.json")" == development ]] || fail 'suite.json is not marked development'
    no_key_material "$out" "$artifacts"

    stage_source "dev.$n"
    say "Staged release $suite_version: $(wc -l <"$out/images.txt") artifacts"
}

# advances TAG: 0 if the staged source may become source:TAG, 1 if it already is. An older release, or an older index of
# the same one, never replaces a newer one: installations would answer INDEX_ROLLBACK, or be offered the older release.
advances() {
    local reference=$destination/source:$1 digest
    digest=$(awk '$1 == "source" { print $3 }' "$out/images.txt")
    if ! oras manifest fetch "${destination_http[@]}" --descriptor "$reference" >"$out/current.json" 2>"$out/current.err"; then
        [[ "$(cat "$out/current.err")" =~ (not\ found|NOT_FOUND|NAME_UNKNOWN|MANIFEST_UNKNOWN|DENIED|denied) ]] ||
            fail "$reference: $(cat "$out/current.err")"
        return 0
    fi
    [[ "$(jq -er .digest "$out/current.json")" != "$digest" ]] || return 1
    rm -rf "$out/current"
    mkdir "$out/current"
    (cd "$out/current" && oras pull "${destination_http[@]}" "$reference" >/dev/null) || fail "$reference cannot be read"
    py tools/distribution/release-image.py newer "$out/site" "$out/current/site" ||
        fail "$reference is not replaced"
    rm -rf "$out/current"
}

publish() {
    [[ $# == 2 ]] || fail 'Usage: release.sh publish OUT DESTINATION'
    out=$(realpath "$1") destination=$2
    mounts+=(-v "$out:$out")
    destination_http=()
    [[ "${FP_PLAIN_HTTP:-0}" != 1 ]] || destination_http=(--plain-http)
    local name tag digest pending=()
    [[ -s "$out/images.txt" ]] || fail "$out holds no staged release"
    # The tag that the channel's installations and the Pages site follow.
    local moving=stable source_tag
    source_tag=$(awk '$1 == "source" { print $2 }' "$out/images.txt")
    [[ "$source_tag" != dev.* ]] || moving=dev
    say "Checking every tag at $destination before pushing"
    advances "$moving" || echo "    source:$moving is already this release"
    while read -r name tag digest; do
        if guard "$destination/$name:$tag" "$digest"; then pending+=("$name $tag $digest"); else
            echo "    $name:$tag is already published with this digest"
        fi
    done <"$out/images.txt"
    say "Pushing ${#pending[@]} artifacts with their referrers"
    local to=()
    [[ "${FP_PLAIN_HTTP:-0}" != 1 ]] || to=(--to-plain-http)
    for entry in "${pending[@]}"; do
        read -r name tag digest <<<"$entry"
        oras cp --include-referrers --from-plain-http "${to[@]}" "$staging/$name:$tag" "$destination/$name:$tag" >/dev/null
        printf '    %s/%s:%s %s\n' "$destination" "$name" "$tag" "$digest"
    done
    # Once more, because the push took a while.
    ! advances "$moving" || oras tag "${destination_http[@]}" "$destination/source:$source_tag" "$moving" >/dev/null
    say 'Verifying the published release'
    while read -r name tag digest; do
        check_pushed "$destination/$name:$tag" "$digest" "${destination_http[@]}"
        [[ "$name" == source ]] || check_referrers "$destination/$name@$digest" "${destination_http[@]}"
    done <"$out/images.txt"
    check_pushed "$destination/source:$moving" "$(awk '$1 == "source" { print $3 }' "$out/images.txt")" "${destination_http[@]}"
}

resign() {
    [[ $# == 4 && "$2" =~ ^[1-9][0-9]*$ ]] || fail 'Usage: release.sh resign DESTINATION N OFFICIAL OUT'
    resign_index "$@"
}
revoke() {
    [[ $# == 6 && "$2" =~ ^[1-9][0-9]*$ && -n "$6" ]] || fail 'Usage: release.sh revoke DESTINATION N OFFICIAL OUT VERSION REASON'
    resign_index "$@"
}
# For resign_index: marks the packages of the published release $version in the unsigned index. A key that is only still
# trusted, after a rotation, may have signed that release.
revoke_version() {
    local target=$version key signed=
    [[ "$channel" == stable ]] || target=dev.${version##*-dev.}
    say "Revoking $version: $reason"
    mkdir "$out/revoked"
    (cd "$out/revoked" && oras pull "${destination_http[@]}" "$destination/source:$target" >/dev/null) || fail "source:$target cannot be read"
    while read -r key; do
        printf -- '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA%s=\n-----END PUBLIC KEY-----\n' "$(tr -- '-_' '+/' <<<"$key")" >"$out/trusted.pem"
        ! bash tools/installer/plan.sh "$out/revoked/site/suite.json" "$out/revoked/site/suite.sig" "$out/trusted.pem" "$arch" --channel "$channel" >/dev/null 2>"$out/revoked.err" ||
            { signed=1; break; }
    done < <(jq -r '.[].public_key' "$out/trust.json")
    [[ -n "$signed" ]] ||
        fail "source:$target is not signed with a publisher key that is still trusted: $(cat "$out/revoked.err"). The first release after a publisher key is withdrawn marks that key's versions revoked"
    registry_tool -v "$out/revoked/site/index.json:/index.json:ro" "$registry_image" verify-index /index.json "$fingerprint" --local >/dev/null ||
        fail "source:$target has an index of an earlier index key, so $version cannot be marked revoked by itself. It is no longer offered, so usually nothing needs to be done. Withdraw the publisher key only if it was stolen: that revokes every release signed with it, also the current one (docs/release-keys.md)"
    py tools/distribution/release-image.py revoke "$out/index-unsigned.json" "$out/pulled/site" "$out/revoked/site" "$version" "$reason" \
        >"$out/index-revoked.json"
    mv "$out/index-revoked.json" "$out/index-unsigned.json"
}
# resign_index DESTINATION N OFFICIAL OUT [VERSION REASON]
resign_index() {
    local version=${5:-} reason=${6:-}
    destination=$1 n=$2 official=$(realpath "$3")
    mkdir -p "$4"
    out=$(realpath "$4")
    [[ ! -e "$out/site" ]] || fail "$out already holds a release"
    mounts+=(-v "$official:$official:ro" -v "$out:$out")
    destination_http=()
    [[ "${FP_PLAIN_HTTP:-0}" != 1 ]] || destination_http=(--plain-http)
    load_keys index
    local digest serial arch channel tag
    channel=$(jq -er .channel "$official")
    [[ "$channel" != stable ]] || needs_served_serial
    tag=stable
    [[ "$channel" == stable ]] || tag=dev
    say "Re-signing $destination/source:$tag with serial $n"
    mkdir "$out/pulled"
    (cd "$out/pulled" && oras pull "${destination_http[@]}" "$destination/source:$tag" >/dev/null)
    [[ -s "$out/pulled/site/index.json" && -s "$out/pulled/site/suite.json" ]] || fail "source:$tag holds no source tree"
    # An installation of a release made with earlier keys would refuse an index signed with the new one.
    ! previous_description "$official" "$out/pulled/site" "$out/previous-release.json" ||
        fail "source:$tag was made before the keys changed. Publish a new release instead. Nothing was signed"
    # The Pages site only ever serves a release that passed release-smoke, but source:dev moves before that test.
    [[ -z "${FP_SERVED_SUITE:-}" ]] || cmp -s "$FP_SERVED_SUITE" "$out/pulled/site/suite.json" ||
        fail "source:$tag is not the release that the Pages site serves, so it has not passed release-smoke. Nothing was signed"
    # The published release's own Registry, from its verified suite.json, signs and verifies the new index.
    arch=$(docker version --format '{{.Server.Arch}}')
    bash tools/installer/plan.sh "$out/pulled/site/suite.json" "$out/pulled/site/suite.sig" "$out/publisher.pem" "$arch" --channel "$channel" >/dev/null
    registry_image=$(jq -er --arg arch "$arch" '.platforms[$arch].images.registry' "$out/pulled/site/suite.json")
    registry_image=$destination/${registry_image#"$official_registry/"}
    docker pull -q "$registry_image" >/dev/null
    serial=$(registry_tool -v "$out/pulled/site/index.json:/index.json:ro" "$registry_image" verify-index /index.json \
        "$fingerprint" --local | jq -er .serial)
    [[ "$channel" != stable ]] || not_older source:stable "$out/pulled/site/index.json" "${FP_STABLE_SERIAL:-}"
    py tools/distribution/release-image.py reindex "$out/pulled/site/index.json" "$n" "$days" >"$out/index-unsigned.json"
    [[ -z "$version" ]] || revoke_version
    mv "$out/pulled/site" "$out/site"
    sign_index "$out/index-unsigned.json" >"$out/site/index.json"
    verify_index "$out/site/index.json" "$n"
    no_key_material "$out"
    printf '    serial %s -> %s\n' "$serial" "$n"
    guard "$destination/source:$tag.$n" none || fail "source:$tag.$n already exists"
    chmod -R a+rX "$out/site"
    (cd "$out" && oras push "${destination_http[@]}" --artifact-type application/vnd.fuzzypeanut.source.v1 \
        --annotation "org.opencontainers.image.description=FuzzyPeanut source index: $(jq -er .notice "$official")" \
        "$destination/source:$tag.$n" site >/dev/null)
    digest=$(oras manifest fetch "${destination_http[@]}" --descriptor "$destination/source:$tag.$n" | jq -er .digest)
    oras tag "${destination_http[@]}" "$destination/source:$tag.$n" "$tag" >/dev/null
    check_pushed "$destination/source:$tag" "$digest" "${destination_http[@]}"
}

# Whether DESTINATION has a source tree of the channel TAG (dev or stable). A registry that answers "denied" may only
# have forgotten this caller, so that counts as absent only while the other channel is unreadable as well: nothing was
# published yet.
tree_exists() {
    local tag=$1 other=dev
    [[ "$tag" == stable ]] || other=stable
    oras manifest fetch "${destination_http[@]}" --descriptor "$destination/source:$tag" >/dev/null 2>"$out/tree.err" && return 0
    [[ "$(cat "$out/tree.err")" =~ (not\ found|MANIFEST_UNKNOWN|NOT_FOUND|NAME_UNKNOWN|DENIED|denied) ]] ||
        fail "$destination/source:$tag: $(cat "$out/tree.err")"
    [[ "$tag" != stable || -z "${FP_STABLE_SERIAL:-}" ]] ||
        fail "$destination/source:stable cannot be read, but the site serves a stable release: $(cat "$out/tree.err")"
    [[ "$(cat "$out/tree.err")" =~ (DENIED|denied) ]] || return 1
    ! oras manifest fetch "${destination_http[@]}" --descriptor "$destination/source:$other" >/dev/null 2>&1 ||
        fail "$destination/source:$tag cannot be read, although source:$other can: $(cat "$out/tree.err")"
    [[ "${FP_FIRST_PUBLICATION:-0}" == 1 ]] ||
        fail "$destination/source cannot be read: $(cat "$out/tree.err"). Only if nothing was ever published there, set FP_FIRST_PUBLICATION=1"
    return 1
}
# fetch_tree OFFICIAL TARGET [TAG]
# Copies the published tree of OFFICIAL's channel (or its release TAG) to TARGET, after checking it against the public
# keys in OFFICIAL, or those of the release that OFFICIAL names as the last one before a key change.
# An expired index passes with a warning: refusing it would keep the other channel from being deployed.
fetch_tree() {
    local official=$1 target=$2 channel tag=stable pulled site arch image file blob
    channel=$(jq -er .channel "$official")
    [[ "$channel" == stable ]] || tag=dev
    tag=${3:-$tag}
    pulled=$out/pulled-$tag site=$out/pulled-$tag/site
    mounts+=(-v "$official:$official:ro")
    mkdir "$pulled"
    (cd "$pulled" && oras pull "${destination_http[@]}" "$destination/source:$tag" >/dev/null)
    [[ -s "$site/index.json" && -s "$site/suite.json" ]] || fail "source:$tag holds no source tree"
    if previous_description "$official" "$site" "$out/$tag-description.json"; then
        say "source:$tag is the last release made before the keys changed; reading it with the keys of that release"
        official=$out/$tag-description.json
    fi
    py tools/distribution/release-keys.py pem "$official" >"$out/$tag.pem"
    fingerprint=$(py tools/distribution/release-keys.py fingerprint "$official")
    arch=$(docker version --format '{{.Server.Arch}}')
    bash tools/installer/plan.sh "$site/suite.json" "$site/suite.sig" "$out/$tag.pem" "$arch" --channel "$channel" >/dev/null ||
        fail "source:$tag: suite.json is not a signed $channel suite. After a key change, name the last release in the release description (docs/release-keys.md)"
    for file in fuzzypeanut-installer.tar.gz install.sh; do
        [[ "$(digest_of "$site/$file")" == "$(jq -er --arg file "$file" '.installer[$file]' "$site/suite.json")" ]] ||
            fail "source:$tag: suite.json does not name this $file"
        verify_file "$out/$tag.pem" "$site/$file"
    done
    image=$(jq -er --arg arch "$arch" '.platforms[$arch].images.registry' "$site/suite.json")
    registry_image=$destination/${image#"$official_registry/"}
    docker pull -q "$registry_image" >/dev/null
    registry_tool -v "$site/index.json:/index.json:ro" "$registry_image" verify-index /index.json "$fingerprint" --local >/dev/null ||
        fail "source:$tag: the index does not verify with the committed index key"
    [[ "$(jq -r .source.name "$site/index.json")" == "$(jq -er .source.name "$official")" ]] ||
        fail "source:$tag holds the index of another source"
    [[ "$tag" != stable ]] || not_older source:stable "$site/index.json" "${FP_STABLE_SERIAL:-}"
    [[ "$(date -u -d "$(jq -er .source.expiresAt "$site/index.json")" +%s)" -gt "$(date +%s)" ]] ||
        say "Warning: the $channel index has expired; re-sign it"
    for file in "$site"/blobs/sha256/*; do
        [[ "$(digest_of "$file")" == "sha256:${file##*/}" ]] || fail "source:$tag: blob ${file##*/} has another digest"
    done
    # A revoked version keeps its entry, but later trees do not hold its files, and the Registry installs none.
    # All of them can be revoked, until a higher version replaces the release.
    jq -r '.plugins[].versions[] | select(.revoked | not) | .manifest.digest, .frontend[].digest' "$site/index.json" >"$out/$tag.blobs"
    while read -r blob; do
        [[ -f "$site/blobs/sha256/${blob#sha256:}" ]] || fail "source:$tag lacks the listed blob $blob"
    done <"$out/$tag.blobs"
    mv "$site" "$target"
}
# published_trees DESTINATION OUT: what pages and last-stable need.
published_trees() {
    destination=$1
    needs_served_serial
    mkdir -p "$2"
    out=$(realpath "$2")
    mounts+=(-v "$out:$out")
    destination_http=()
    [[ "${FP_PLAIN_HTTP:-0}" != 1 ]] || destination_http=(--plain-http)
}
pages() {
    [[ $# == 4 ]] || fail 'Usage: release.sh pages DESTINATION DEVELOPMENT STABLE OUT'
    local development stable dev=${FP_DEV_TAG:-dev}
    development=$(realpath "$2") stable=$(realpath "$3")
    [[ "$dev" =~ ^dev(\.[1-9][0-9]*)?$ ]] || fail 'FP_DEV_TAG must be dev or dev.N'
    [[ "$(jq -er .channel "$development") $(jq -er .channel "$stable")" == 'development stable' ]] ||
        fail 'Name the development release description, then the stable one'
    published_trees "$1" "$4"
    [[ ! -e "$out/pages" ]] || fail "$out already holds a site"
    mkdir "$out/pages"
    tree_exists dev || fail "$destination has no development release"
    fetch_tree "$development" "$out/pages/dev" "$dev"
    if tree_exists stable; then
        fetch_tree "$stable" "$out/pages/stable"
    else
        say "There is no stable release at $destination yet; the site holds /dev/ alone"
    fi
    chmod -R a+rX "$out/pages"
}

last_stable() {
    [[ $# == 3 ]] || fail 'Usage: release.sh last-stable DESTINATION STABLE OUT'
    local stable
    stable=$(realpath "$2")
    [[ "$(jq -er .channel "$stable")" == stable ]] || fail 'Name the stable release description'
    published_trees "$1" "$3"
    [[ ! -e "$out/suite.json" && ! -e "$out/stable" ]] || fail "$out already holds a stable release"
    if ! tree_exists stable; then
        say "There is no stable release at $destination yet; nothing to compare the versions with"
        return 0
    fi
    fetch_tree "$stable" "$out/stable"
    cp "$out/stable/suite.json" "$out/suite.json"
    say "The last stable release is $(jq -er .version "$out/suite.json")"
}

promote() {
    [[ $# == 5 ]] || fail 'Usage: release.sh promote DESTINATION RECORD DEVELOPMENT STABLE OUT'
    local record candidate candidate_digest development name amd64 version index tag revision
    local -a receipts=() last=()
    local -A tags=()
    # shellcheck source=tools/distribution/scanner.sh
    source tools/distribution/scanner.sh
    [[ "$1" == localhost:* || "$scanner" == "$trivy_image" ]] ||
        fail "A promotion in $1 uses only the committed scanner (tools/distribution/scanner.sh), not $scanner"
    [[ -f "$2" ]] || fail "There is no gate record $2 (PRD 0095 R-14)"
    record=$(realpath "$2") development=$(realpath "$3") official=$(realpath "$4")
    # The outputs of the Office test lie beside the record (G-5).
    for name in "$record" "${record%.json}-office-compose.txt" "${record%.json}-office-helm.txt"; do
        [[ ! -f "$name" ]] || mounts+=(-v "$name:$name:ro")
    done
    record=$(py tools/distribution/release-gates.py "$record") || fail 'The gate record does not allow this promotion'
    read -r candidate candidate_digest suite_version <<<"$record"
    [[ "$release_arches" == amd64 ]] || fail 'A stable release supports only AMD64 (#246): set FP_RELEASE_ARCHITECTURES=amd64'
    [[ "$(jq -er .channel "$development") $(jq -er .channel "$official")" == 'development stable' ]] ||
        fail 'Name the development release description, then the stable one'
    published_trees "$1" "$5"
    [[ ! -e "$out/site" && ! -e "$out/candidate" ]] || fail "$out already holds a release"

    # Everything up to load_keys only reads and checks. A refusal there has read no key and pushed nothing to DESTINATION.
    if tree_exists stable; then
        fetch_tree "$official" "$out/stable"
        last=("$out/stable/suite.json")
    else
        mounts+=(-v "$official:$official:ro")
    fi
    say "Checking the candidate $candidate"
    fetch_tree "$development" "$out/candidate" "dev.${candidate##*-dev.}"
    py tools/distribution/promote.py candidate "$out/candidate" "$candidate" "$candidate_digest" >"$out/candidate-images.txt"
    revision=$(jq -er .revision "$out/candidate/suite.json")
    git merge-base --is-ancestor "$revision" HEAD || fail "The candidate's revision $revision is not part of this branch"
    while read -r name tag; do tags[$name]=$tag; done < <(git show "$revision:tools/distribution/images.tsv" |
        awk '!/^#/ && NF { print $1, $5 }')
    [[ "$(cut -d' ' -f1 "$out/candidate-images.txt" | sort)" == "$(printf '%s\n' "${!tags[@]}" | sort)" ]] ||
        fail "The candidate does not hold every image of its revision"

    # A revocation is final (R-13), so a withdrawn release is replaced by a candidate with higher application versions.
    if [[ ${#last[@]} != 0 ]]; then
        for name in "${apps[@]}"; do
            jq -e --arg id "org.fuzzypeanut.$name" --arg version "${tags[$name]}" \
                'any(.plugins[] | select(.id == $id) | .versions[]; .version == $version and .revoked) | not' "$out/stable/index.json" >/dev/null ||
                fail "$name ${tags[$name]} was revoked. Raise the base version of the application, and promote a development release made after that"
        done
    fi

    say 'Copying the candidate'"'"'s images by digest'
    mkdir "$out/layouts" "$out/scans"
    : >"$out/images.txt"
    while read -r name amd64 version index <&3; do
        tag=${tags[$name]}-dev.${candidate##*-dev.}
        # Only an application's image index is named by a signature, in its package.
        [[ -n "$index" ]] ||
            index=$(oras manifest fetch "${destination_http[@]}" --descriptor "$destination/$name:$tag" | jq -er .digest)
        check_referrers "$destination/$name@$index" "${destination_http[@]}"
        version=${version:-$suite_version}
        oras cp "${destination_http[@]/#--/--from-}" --to-oci-layout "$destination/$name@$index" "$out/layouts/$name:$version" >/dev/null
        py tools/distribution/promote.py image "$out/layouts/$name" "$name" "$amd64" "$index"
        printf '%s %s %s\n' "$name" "$version" "$index" >>"$out/images.txt"
        printf '    %s %s-dev.%s -> %s %s\n' "$name" "${tags[$name]}" "${candidate##*-dev.}" "$version" "$index"
    done 3<"$out/candidate-images.txt"
    while read -r name version index <&3; do
        guard "$destination/$name:$version" "$index" || echo "    $name:$version already names this image"
    done 3<"$out/images.txt"
    # A stable source tag never moves, so a finished promotion cannot run again under the same version.
    guard "$destination/source:$suite_version" none

    say 'Scanning the candidate'"'"'s images with current data (R-9)'
    while read -r name _ <&3; do
        tar -cf "$out/scan.tar" -C "$out/layouts/$name" .
        bash tools/distribution/scan-image.sh "$out/scan.tar" "$out/scans/$name.vulnerabilities.json" || {
            jq -r '.Results[]?.Vulnerabilities[]? | "    \(.Severity) \(.VulnerabilityID) \(.PkgName) \(.InstalledVersion)"' \
                "$out/scans/$name.vulnerabilities.json" >&2 || true
            fail "$name: the scan failed or found a high or critical vulnerability"
        }
    done 3<"$out/images.txt"
    rm "$out/scan.tar"
    if [[ "${FP_CHECK_ONLY:-0}" == 1 ]]; then
        say "$candidate can become $suite_version. Nothing was signed."
        # What the owner sees before approving the signature.
        [[ -z "${GITHUB_STEP_SUMMARY:-}" ]] ||
            printf '%s\n' "\`$candidate\` can become \`$suite_version\`. Nothing was signed yet." '' \
                "- Candidate's suite.json: \`$candidate_digest\`" "- Scanner: \`$scanner\`" >>"$GITHUB_STEP_SUMMARY"
        return 0
    fi

    load_keys stable
    say 'Signing the seven packages with the stable publisher key'
    n=$(date -u +%s)
    py tools/distribution/promote.py packages "$out/candidate" "$out/dev.${candidate##*-dev.}.pem" "$official" \
        "$keys/publisher/publisher.key" "$n" "$out/packages"
    mv "$out/packages/index-unsigned.json" "$out/index-unsigned.json"
    # The revoked versions of the last stable release carry forward (R-5).
    [[ ${#last[@]} == 0 ]] || FP_PREVIOUS_SOURCE=$out/stable carry_revoked
    mkdir -p "$out/site"
    mv "$out/packages/blobs" "$out/site/blobs"
    say 'Signing the source index with the stable index key'
    sign_index "$out/index-unsigned.json" >"$out/site/index.json"
    verify_index "$out/site/index.json" "$n"
    admit "$out/packages/manifests"

    say 'Repacking the candidate'"'"'s installer with the stable release description'
    py tools/distribution/promote.py bundle "$out/candidate/fuzzypeanut-installer.tar.gz" "$official" "$suite_version" \
        "$out/site/fuzzypeanut-installer.tar.gz" "$out/install.sh.in"
    bootstrap "$out/install.sh.in"

    say "Assembling and signing suite.json $suite_version"
    py tools/distribution/promote.py suite "$out/candidate" "${receipts[0]}" "$suite_version" \
        "$(digest_of "$out/site/fuzzypeanut-installer.tar.gz")" "$(digest_of "$out/site/install.sh")" "${last[@]}" >"$out/site/suite.json"
    bash tools/distribution/sign-suite-candidate.sh "$out/site/suite.json" "$keys/publisher/publisher.key" >"$out/site/suite.sig"
    bash tools/installer/plan.sh "$out/site/suite.json" "$out/site/suite.sig" "$out/publisher.pem" amd64 --channel stable >/dev/null
    no_key_material "$out"

    say 'Staging the images under their stable versions'
    while read -r name version index <&3; do
        oras cp --include-referrers "${destination_http[@]/#--/--from-}" --to-plain-http "$destination/$name@$index" "$staging/$name:$version" >/dev/null
    done 3<"$out/images.txt"
    stage_source "$suite_version"
    say "Staged stable release $suite_version from $candidate: $(wc -l <"$out/images.txt") artifacts"
}

case "${1:-}" in
    stage | publish | resign | revoke | pages | promote) command=$1; shift; "$command" "$@" ;;
    last-stable) shift; last_stable "$@" ;;
    *) sed -n '2,/^# Environment: /p' "$0" | sed '$d' >&2; exit 2 ;;
esac
