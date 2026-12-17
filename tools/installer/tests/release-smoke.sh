#!/usr/bin/env bash
# Qualifies a published release's installer on a disposable Compose host with no clone (PRD 0040 increment 4:
# A-8, A-14 and A-15 for a real release; A-27 to A-30 for the pull-request dry-run release). Only this harness and the
# browser test come from a checkout; the installer under test is the one the release's install.sh downloads, verifies
# and unpacks. Destroys the installation it creates.
#
#   FP_RELEASE_URL       the release's source tree, served over HTTPS (ending in /); CURL_CA_BUNDLE for a test server
#   FP_IMAGE_REGISTRY    optional: a stand-in registry holding the release's images (pull requests)
#   FP_TEST_REFUSALS     optional: an HTTPS base URL serving the refusal trees tampered-suite/, other-installer/,
#                        other-index/ (A-28; only the dry-run has the test key that signs other-installer) and
#                        revoked-version/, an index that revokes the pinned versions (A-45, PRD 0040 R-11)
#   FP_TEST_UPDATE       optional: an HTTPS base URL serving update/ (a later release), update-tampered/ and
#                        update-other-installer/: update, its refusals and rollback (A-50 to A-52; pull requests)
#   FP_TEST_SERVERS      containers serving the tree (and the stand-in registry), stopped before the mirror leg
#   FP_TEST_BROWSER_IMAGE, FP_HOME (disposable), FP_EVIDENCE
# Needs passwordless sudo for iptables.
set -euo pipefail
harness=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
url=${FP_RELEASE_URL:?Set FP_RELEASE_URL to the served release tree}
export FP_HOME=${FP_HOME:?Set FP_HOME to a disposable directory}
browser_image=${FP_TEST_BROWSER_IMAGE:?Build components/shell/tests/Dockerfile and set FP_TEST_BROWSER_IMAGE}
evidence=${FP_EVIDENCE:-$FP_HOME-evidence}
mkdir -p "$evidence"
work=$(mktemp -d)
chmod 0755 "$work"
results="$evidence/release-smoke.txt"
arch=$(docker version --format '{{.Server.Arch}}')
pass() { printf 'PASS %s\n' "$*" | tee -a "$results"; }
settle() {
    local deadline=$((SECONDS + 120))
    while (( SECONDS < deadline )); do
        [[ -z $(docker events --since 10s --until "$(date +%s)" --filter type=network --format '{{.Action}}') ]] && return
        sleep 2
    done
}
state=$work/browser
browser() {
    settle
    docker run --rm --network host --shm-size 512m --user "$(id -u):$(id -g)" -e HOME=/tmp \
        --add-host fp-app.localhost:127.0.0.1 --add-host fp-admin.localhost:127.0.0.1 \
        -e FP_APP_ORIGIN=https://fp-app.localhost:8443 -e FP_ADMIN_ORIGIN=https://fp-admin.localhost:8444 \
        -e FP_ORGANIZATION=household -v "$state:/state" -v "$evidence:/evidence" \
        -v "$harness/suite-browser.mjs:/fixture-test/test.mjs:ro" --entrypoint node "$browser_image" \
        /fixture-test/test.mjs "$1" | tee -a "$results"
}
enroll() {
    mkdir -p "$state"
    install -m 0600 "$FP_HOME/runtime/credentials/enrollment-invitation" "$state/enrollment-invitation"
    browser enroll
}
# Every container's traffic to public addresses is rejected, as in qualify.sh (PRD 0031 acceptance 7).
rules=('-d 10.0.0.0/8 -j ACCEPT' '-d 172.16.0.0/12 -j ACCEPT' '-d 192.168.0.0/16 -j ACCEPT'
    '-j REJECT --reject-with icmp-port-unreachable')
online() { local rule; for rule in "${rules[@]}"; do sudo iptables -D DOCKER-USER $rule 2>/dev/null || true; done; }
offline() {
    local index
    for (( index=${#rules[@]} - 1; index >= 0; index-- )); do sudo iptables -I DOCKER-USER 1 ${rules[$index]}; done
    ! docker run --rm --entrypoint node "$browser_image" -e "require('net').connect(443, '1.1.1.1')
        .on('connect', () => process.exit(0)).on('error', () => process.exit(1)); setTimeout(() => process.exit(1), 5000)" ||
        { echo 'a container reached the internet' >&2; exit 1; }
}
trap online EXIT
no_pulls() {
    local pulls
    pulls=$(docker events --since "$1" --until "$(date +%s)" --filter type=image --filter event=pull --format '{{.Actor.ID}}')
    [[ -z "$pulls" ]] || { printf 'pulled: %s\n' "$pulls" >&2; exit 1; }
}
release_images() { docker image ls --format '{{.Repository}}' | grep -c '^fuzzypeanut-' || true; }

if [[ -n "${FP_TEST_REFUSALS:-}" ]]; then
    # A-28: each refused before anything is installed; the first two before any image is fetched.
    refused() {
        local variant=$1 expected=$2 status=0
        curl -fsSL "${url}install.sh" | FP_RELEASE_URL="$FP_TEST_REFUSALS$variant/" FP_HOME="$work/refused-$variant" \
            FP_INSTALLER_DIR="$work/refused-installer" bash >"$work/$variant.log" 2>&1 || status=$?
        cat "$work/$variant.log"
        [[ $status != 0 ]] && grep -q "Refused: $expected" "$work/$variant.log" || { echo "$variant was not refused" >&2; exit 1; }
        [[ ! -e "$work/refused-$variant/runtime" && ! -e "$work/refused-$variant/state/initialized" ]]
    }
    [[ $(release_images) == 0 ]]
    refused tampered-suite 'suite.json from .* is not a release signed'
    refused other-installer 'suite.json from .* names another installer'
    [[ $(release_images) == 0 ]] || { echo 'an image was loaded before suite.json was accepted' >&2; exit 1; }
    refused other-index 'the source index from .* is not signed by the official index key.* (INDEX_KEY_MISMATCH)'
    # A-45 (R-11): an index, signed with the official index key, that revokes the versions suite.json pins.
    refused revoked-version 'the source index does not offer .* which suite.json pins (VERSION_REVOKED)'
    [[ "$(docker image ls --format '{{.Repository}}' | grep '^fuzzypeanut-' | sort -u)" == fuzzypeanut-registry ]] ||
        { echo 'an image other than the verifying Registry was loaded before the index was accepted' >&2; exit 1; }
    docker image rm -f "$(docker image ls -q fuzzypeanut-registry | head -1)" >/dev/null
    pass 'A-28: a tampered suite.json and one naming another installer were refused before any image was fetched, and an index signed by another key before any image but its verifying Registry; nothing was installed'
    pass 'A-45: the released installer named the refusal: INDEX_KEY_MISMATCH for the index signed by another key, and VERSION_REVOKED for an index that revokes the pinned versions; nothing was installed'
fi

# A-8 / A-27: the curl line, no clone, nothing built.
installer=$work/installer
started=$(date +%s)
curl -fsSL "${url}install.sh" | FP_INSTALLER_DIR="$installer" bash 2>&1 | tee "$work/install.out"
grep -q 'development release, not for production' "$work/install.out"
grep -q 'installed with all seven applications' "$work/install.out"
suite=$installer/tools/installer/suite.sh
version=$(cat "$installer/tools/installer/RELEASE")
plan=$FP_HOME/verified-plan/plan.json
[[ "$(jq -r .suite "$plan")" == "$version" ]]
for name in identity fp-auth authorization audit registry shell deployment-controller; do
    digest=$(jq -er --arg name "$name" '.images[$name]' "$plan" | cut -d@ -f2)
    [[ "$(docker image inspect "fuzzypeanut-$name:$version" --format '{{.Id}}')" == "$digest" ]] ||
        { echo "fuzzypeanut-$name:$version is not the release's image $digest" >&2; exit 1; }
done
while read -r app pinned; do
    [[ "$(cat "$FP_HOME/state/active/$app")" == "$pinned" ]] || { echo "$app is not $pinned" >&2; exit 1; }
done < <(jq -r '.activation[] | "\(.application) \(.version)"' "$plan")
[[ "$(sudo cat "$FP_HOME/runtime/operator/publisher-trust.json" | jq -r '.[] | .publisher')" == org.fuzzypeanut ]]
# A-31: the released installer has no source to build.
status=0
FP_SOURCE=local bash "$suite" status >/dev/null 2>"$work/local.err" || status=$?
[[ $status == 2 ]] || exit 1
grep -q 'has no source to build' "$work/local.err"
bash "$suite" health
pass "installed $version on $arch in $(( $(date +%s) - started )) s with no clone: every platform image is the suite.json digest (nothing built), and the seven applications run the pinned versions from the official source"
enroll
browser apps
pass "A-8 / A-27: the seven applications of release $version open in Chromium"

# A-14 / A-29: no public network after installation.
offline
since=$(date +%s)
bash "$suite" stop
bash "$suite" start
bash "$suite" health
browser apps
bash "$suite" backup "$work/backup"
bash "$suite" restore "$work/backup" --replace-data
bash "$suite" health
browser signin
browser apps
no_pulls "$since"
online
pass 'A-14 / A-29: with container egress rejected, stop, start, backup and restore succeeded with no image pulled, and the applications open'

# A-50 to A-53 (pull requests): update to a later release and roll back. FP_TEST_UPDATE serves update/ (the later
# release), update-tampered/ and update-other-installer/.
if [[ -n "${FP_TEST_UPDATE:-}" ]]; then
    project=${FP_PROJECT:-fuzzypeanut}
    # Every container and volume of the installation with its identity and start time, as in upgrade.sh.
    snapshot() {
        { docker ps -aq --filter "label=com.docker.compose.project=$project"; docker ps -aq --filter label=fuzzypeanut.io/execution; } |
            sort -u | xargs -r docker inspect --format '{{.Name}} {{.Id}} {{.State.StartedAt}} {{.State.Status}}' | sort
        docker volume ls -q --filter "label=com.docker.compose.project=$project" | sort |
            xargs -r docker volume inspect --format '{{.Name}} {{.CreatedAt}}'
    }
    # The installation runs release VERSION: its verified plan, every platform image by the plan's digest under
    # VERSION's tag, and each application at the version the plan pins.
    runs_release() {
        local name digest app pinned plan=$FP_HOME/verified-plan/plan.json
        [[ "$(cat "$FP_HOME/tag")" == "$1" && "$(jq -r .suite "$plan")" == "$1" ]] || { echo "the installation does not run $1" >&2; exit 1; }
        for name in identity fp-auth authorization audit registry shell deployment-controller; do
            digest=$(jq -er --arg name "$name" '.images[$name]' "$plan" | cut -d@ -f2)
            [[ "$(docker image inspect "fuzzypeanut-$name:$1" --format '{{.Id}}')" == "$digest" ]] ||
                { echo "fuzzypeanut-$name:$1 is not the release's image $digest" >&2; exit 1; }
        done
        # Every running platform container runs VERSION's image.
        images=$(docker ps --filter "label=com.docker.compose.project=$project" --format '{{.Image}}' | grep '^fuzzypeanut-' | sort -u)
        [[ -n "$images" && -z "$(grep -v ":$1\$" <<<"$images" || true)" ]] || { printf 'running: %s\n' $images >&2; exit 1; }
        while read -r app pinned; do
            [[ "$(cat "$FP_HOME/state/active/$app")" == "$pinned" ]] || { echo "$app is not $pinned" >&2; exit 1; }
        done < <(jq -r '.activation[] | "\(.application) \(.version)"' "$plan")
    }
    # The Registry trust file holds exactly INSTALLER's committed publisher keys (the signing key and any overlap
    # key, R-11), each active for org.fuzzypeanut.
    trusts_keys_of() {
        local committed trusted
        committed=$(jq -c '[.publisher, (.overlapPublishers // [])[]] | map({(.keyId): .publicKey}) | add' \
            "$1/tools/installer/official-release.json")
        trusted=$(sudo cat "$FP_HOME/runtime/operator/publisher-trust.json" |
            jq -c 'with_entries(select(.value.status == "active" and .value.namespace == "org.fuzzypeanut")) | map_values(.public_key)')
        [[ "$(jq -S . <<<"$committed")" == "$(jq -S . <<<"$trusted")" ]] ||
            { echo "the trusted publisher keys $trusted are not $committed" >&2; exit 1; }
    }
    # SUITE's update against TREE is refused with EXPECTED and changes nothing.
    update_refused() {
        local tree=$1 expected=$2 runner=$3 before status=0
        before=$(snapshot)
        FP_RELEASE_URL=$tree bash "$runner" update >"$work/update-refused.log" 2>&1 || status=$?
        cat "$work/update-refused.log"
        [[ $status != 0 ]] && grep -q "Refused: $expected" "$work/update-refused.log" &&
            grep -q 'Nothing was changed' "$work/update-refused.log" || { echo "update from $tree was not refused" >&2; exit 1; }
        [[ "$(snapshot)" == "$before" && ! -e "$FP_HOME/update-in-progress" ]] ||
            { echo "the refused update from $tree changed the installation" >&2; exit 1; }
    }
    later_url=${FP_TEST_UPDATE}update/
    later=$(curl -fsS "${later_url}suite.json" | jq -er .version)
    later_installer=$(dirname "$installer")/$later
    jq -r '.activation[] | "\(.application) \(.version)"' "$FP_HOME/verified-plan/plan.json" >"$work/versions-before"
    browser seed
    update_refused "${FP_TEST_UPDATE}update-tampered/" 'suite.json from .* is not a release signed' "$suite"
    update_refused "${FP_TEST_UPDATE}update-other-installer/" 'suite.json from .* names another installer' "$suite"
    [[ ! -e "$later_installer" ]] || { echo 'a refused update unpacked an installer' >&2; exit 1; }
    runs_release "$version"
    pass "A-52: update refused a tampered suite.json of $later and one naming another installer, unpacking nothing and changing nothing"

    started=$(date +%s)
    FP_RELEASE_URL=$later_url bash "$suite" update 2>&1 | tee "$work/update.out"
    grep -q "Verified the installer of $later; continuing the update with it" "$work/update.out"
    grep -q "Updated to $later" "$work/update.out"
    [[ "$(cat "$later_installer/tools/installer/RELEASE")" == "$later" ]]
    [[ "sha256:$(sha256sum "$later_installer/fuzzypeanut-installer.tar.gz" | cut -d' ' -f1)" == \
        "$(curl -fsS "${later_url}suite.json" | jq -r '.installer["fuzzypeanut-installer.tar.gz"]')" ]]
    runs_release "$later"
    # Every application was replaced by the later release's version, with its data.
    while read -r app pinned; do
        [[ "$pinned" != "$(grep "^$app " "$work/versions-before" | cut -d' ' -f2)" ]] || { echo "$app was not updated" >&2; exit 1; }
    done < <(jq -r '.activation[] | "\(.application) \(.version)"' "$FP_HOME/verified-plan/plan.json")
    later_suite=$later_installer/tools/installer/suite.sh
    # The later release commits an overlap publisher key in the pull-request dry-run (R-11); the update trusts it.
    trusts_keys_of "$later_installer"
    bash "$later_suite" health
    browser signin
    browser verify
    browser apps
    pass "A-50: update from $version to $later in $(( $(date +%s) - started )) s handed over to $later's verified installer, which runs every platform image by $later's suite.json digest and each application at its pinned version, building nothing; the Registry trusts exactly its committed publisher keys, the added overlap key included; the seeded data is intact and the seven applications open"
    FP_RELEASE_URL=$later_url bash "$later_suite" update >"$work/update-again.out"
    grep -q "Already up to date ($later)" "$work/update-again.out"
    update_refused "$url" "$url offers release $version, older than the installed $later" "$later_suite"
    runs_release "$later"
    pass "A-52: update to the earlier $version was refused as a downgrade and changed nothing; rerunning update changed nothing"

    # Rollback needs no network: container egress is rejected, curl is a stand-in that records any call, and no
    # image may be pulled.
    offline
    mkdir "$work/offline-rollback"
    printf '#!/bin/sh\necho "curl $*" >>%q\nexit 7\n' "$work/curl-rollback.log" >"$work/offline-rollback/curl"
    chmod 0755 "$work/offline-rollback/curl"
    since=$(date +%s)
    PATH="$work/offline-rollback:$PATH" bash "$later_suite" rollback 2>&1 | tee "$work/rollback.out"
    grep -q "Rolled back to $version" "$work/rollback.out"
    [[ ! -s "$work/curl-rollback.log" ]] || { cat "$work/curl-rollback.log" >&2; exit 1; }
    no_pulls "$since"
    online
    runs_release "$version"
    [[ "$(cat "$(dirname "$installer")/$version/tools/installer/RELEASE")" == "$version" ]]
    trusts_keys_of "$installer"
    bash "$(dirname "$installer")/$version/tools/installer/suite.sh" health
    browser signin
    browser verify
    browser apps
    pass "A-51: rollback returned to $version with its own kept installer, with no network, no curl and no image pulled: every platform image is $version's suite.json digest again, each application its pinned version, the trusted publisher keys are its own again, the seeded data is intact and the seven applications open"
fi

# A-15 / A-30: a mirror, installed with nothing else reachable.
mirror=$work/mirror
bash "$suite" mirror "$mirror" "$arch"
bash "$suite" remove --delete-data
# The tree server and stand-in registry stop, so nothing but the mirror can serve the release.
[[ -z "${FP_TEST_SERVERS:-}" ]] || docker stop ${FP_TEST_SERVERS} >/dev/null
mapfile -t images < <(docker image ls --format '{{.Repository}} {{.ID}}' |
    awk '$1 ~ /^(fuzzypeanut-|postgres$|versity\/versitygw$|python$|ghcr\.io\/oras-project\/oras$|ghcr\.io\/fuzzypeanut\/)/ { print $2 }' | sort -u)
(( ${#images[@]} > 0 ))
docker image rm -f "${images[@]}" >/dev/null
[[ -z "$(docker image ls --format '{{.Repository}}' | grep -E '^(fuzzypeanut-|python$|postgres$|ghcr\.io/oras-project/oras$)' || true)" ]]
offline
# The installer may not call curl at all; a stand-in records any attempt.
mkdir "$work/no-network"
printf '#!/bin/sh\necho "curl $*" >>%q\nexit 7\n' "$work/curl.log" >"$work/no-network/curl"
chmod 0755 "$work/no-network/curl"
since=$(date +%s)
PATH="$work/no-network:$PATH" FP_MIRROR="$mirror" FP_INSTALLER_DIR="$work/installer-mirror" \
    bash "$mirror/install.sh" 2>&1 | tee "$work/mirror.out"
grep -q 'installed with all seven applications' "$work/mirror.out"
[[ ! -s "$work/curl.log" ]] || { cat "$work/curl.log" >&2; exit 1; }
no_pulls "$since"
suite=$work/installer-mirror/tools/installer/suite.sh
bash "$suite" health
state=$work/browser-mirror
enroll
browser apps
online
pass "A-15 / A-30: from a mirror of $arch, with the tree and registry servers stopped, container egress rejected, no curl and no image pulled, the installer installed $version and the seven applications open"
bash "$suite" remove --delete-data >/dev/null
echo "PASS release installer qualification ($version, $arch)" | tee -a "$results"
