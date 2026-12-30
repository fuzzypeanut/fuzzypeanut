# shellcheck shell=bash
# Accessibility (gate G-3 of PRD 0095) and shared-calendar CalDAV (gate G-6) on the images of a published release: the
# phases of qualify.sh that need no second installation. Sourced by release-smoke.sh when FP_TEST_CANDIDATE is set,
# after it installed the release with its own install.sh and compared every running image with suite.json.
# FP_TEST_PHASES (default caldav) are the phases of foundation-applications.sh; with office and presenter it also covers
# the automated part of gate G-5, but only at full load (FP_SUSTAIN_EDITORS unset). GitHub's runner is too small for that, so
# the full load runs on another machine, on both targets. Its output is office-TARGET.txt, which goes beside the record in
# docs/releases/ as VERSION-office-TARGET.txt; release-gates.py refuses the record without it.

# The release under test is the one asked for: FP_TEST_CANDIDATE is the digest of its suite.json.
candidate_digest() {
    [[ "$FP_TEST_CANDIDATE" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo 'FP_TEST_CANDIDATE must be sha256: and 64 hexadecimal digits.' >&2; return 2; }
    [[ "sha256:$(sha256sum "$1" | cut -d' ' -f1)" == "$FP_TEST_CANDIDATE" ]] ||
        { echo "$1 does not have the digest $FP_TEST_CANDIDATE" >&2; return 1; }
}
# The tests are those of the revision that the release was built from, unchanged.
candidate_revision() {
    local changed
    revision=$(jq -er '.revision | select(test("^[0-9a-f]{40}$"))' "$1") || { echo 'suite.json names no revision' >&2; return 1; }
    [[ "$(git -C "$harness" rev-parse HEAD)" == "$revision" ]] || { echo "check out $revision, the revision of the candidate, to test it" >&2; return 1; }
    changed=$(git -C "$harness/../../.." status --porcelain -- tools/installer/tests components/shell) || return 1
    [[ -z "$changed" ]] || { printf 'the tests were changed:\n%s\n' "$changed" >&2; return 1; }
}
# install.sh of the release, kept in $work, is the one that the checked suite.json names: it runs before anything can verify it.
candidate_installer() {
    local expected
    expected=$(jq -er '.installer["install.sh"] | select(test("^sha256:[0-9a-f]{64}$"))' "$work/candidate.json") ||
        { echo 'suite.json names no install.sh' >&2; return 1; }
    curl -fsSL -o "$work/install.sh" "${url}install.sh"
    [[ "sha256:$(sha256sum "$work/install.sh" | cut -d' ' -f1)" == "$expected" ]] ||
        { echo "${url}install.sh is not the one that suite.json names" >&2; return 1; }
}
# The seven applications on Compose: the reference that each container was started with, and the image it runs, are the ones the
# verified index names, by the index of the image or by its manifest for this architecture.
check_compose_applications() {
    [[ "$target" == compose ]] || return 0
    local running
    running=$(docker ps -q --filter label=fuzzypeanut.io/execution --filter "network=${FP_PROJECT:-fuzzypeanut}_connected" |
        xargs -r docker inspect --format '{{.Config.Image}} {{.Image}}')
    jq -en --arg running "$running" --arg arch "$arch" --slurpfile index "$FP_HOME/runtime/sources/official/index.json" '
        [$index[0].plugins[].versions[] | select(.revoked | not) | .images[] | [.index.digest, .platforms[$arch]]] as $pinned |
        [$running | split("\n")[] | select(. != "") | split(" ") | map(sub("^.*@"; ""))] as $containers |
        ($pinned | length) == 7 and ($containers | length) == 7 and
        all($pinned[]; . as $image | any($containers[]; all(.[]; . as $digest | $image | index($digest) != null)))' >/dev/null ||
        { printf 'the applications do not run the images of the verified index:\n%s\n' "$running" >&2; exit 1; }
}
candidate() {
    local network=bridge mail_password phases=${FP_TEST_PHASES:-caldav}
    # What install.sh verified and installed, not what the address serves now.
    candidate_digest "$FP_HOME/installers/$version/suite.json"
    browser settings
    [[ "$target" == helm ]] || network=${FP_PROJECT:-fuzzypeanut}_mail
    candidate_mail=fp-candidate-mailserver
    start_mail_server "$candidate_mail" "$network"
    bash "$suite" mail-servers "$work/mail-servers.json"
    FP_TEST_MAIL_PASSWORD=$mail_password browser members
    browser actions
    browser accessibility
    docker rm -f "$candidate_mail" >/dev/null
    pass "G-3, automated part ($target): the accessibility phase passed on release $version"
    # It opens its own forward on Helm, on the same ports.
    [[ -z "$forwarder" ]] || { kill "$forwarder" 2>/dev/null || true; wait "$forwarder" 2>/dev/null || true; }
    forwarder=
    FP_TEST_SUITE=$suite FP_TEST_KUBECONFIG=${KUBECONFIG:-} FP_TEST_KEEP=1 FP_TEST_PHASES=$phases FP_EVIDENCE=$evidence/applications \
        bash "$harness/foundation-applications.sh"
    [[ " $phases " != *' caldav '* ]] || pass "G-6, CalDAV ($target): shared-calendar writes passed on release $version"
    candidate_revision "$FP_HOME/installers/$version/suite.json"
    # Nothing replaced the release or an image during the tests, which run the installer again.
    candidate_digest "$FP_HOME/installers/$version/suite.json"
    check_compose_images
    check_compose_applications
    check_helm_images
    pass "every platform service and application still runs the image that release $version pins"
    printf 'CANDIDATE %s %s on %s: %s\n' "$version" "$FP_TEST_CANDIDATE" "$target" "accessibility $phases" | tee -a "$results"
    if [[ " $phases " == *' office '* && " $phases " == *' presenter '* && -z "${FP_SUSTAIN_EDITORS:-}" ]]; then
        {
            tail -1 "$results"
            printf 'REVISION %s\n' "$revision"
            printf 'MACHINE %s, %s with %s logical processors, %s\n' "$([[ "${GITHUB_ACTIONS:-}" == true ]] && echo 'a GitHub runner' || echo 'not a GitHub runner')" "$(uname -m)" "$(nproc)" "$(date -u +%F)"
            cat "$evidence/applications/qualification.txt"
        } >"$evidence/office-$target.txt"
    fi
}
