#!/usr/bin/env bash
# Upgrade qualification on a disposable machine (hosted CI runner). Installs the suite from an earlier revision, enrolls
# and seeds synthetic data with that revision's own browser test, then qualifies on that one installation:
#   1. an update that fails after its backup (a new image withdrawn once the backup exists) rolls back automatically,
#      keeping a write acknowledged while the new images were building, before maintenance began;
#   2. an update interrupted during maintenance (after retiring the dependent applications) blocks start,
#      and rerunning update restores the prior installation;
#   3. an update to this checkout keeps the account and every write, and every application opens, after the
#      installation's index key was replaced: the update configures the new index key's fingerprint (PRD 0040 R-11);
#   4. rollback and restore refuse before stopping or deleting anything when an image they need is missing or the
#      backup belongs to another revision, leaving the running installation and its data untouched;
#   5. rollback returns to the earlier revision with its data;
#   6. PRD 0055: an update that declares new application inputs needs them approved, and Contacts reaches import
#      sources only while the operator allows it (contacts-migration-update.sh).
#
#   FP_HOME=... FP_TEST_BROWSER_IMAGE=... upgrade.sh BASE_REVISION|providers
#
# With 'providers' (PRD 0043) the earlier revision is this checkout and the target only bumps the Contacts and Files
# releases, so the update must replace both and restore their four required consumers from unchanged packages.
#
# Decision Q8 (PRD 0031): an installation made before the default applications were installed from the local source is
# not updated in place, so when BASE_REVISION predates that switch the qualification is rebaselined: the earlier
# revision is this checkout and the update target is a disposable commit on top of it that only bumps the Contacts and Files
# releases. The results then say REBASELINED; such a run is not evidence of upgrading from BASE_REVISION.
#
# PRD 0040 R-12: an installation whose applications run under the earlier org.example namespace is not updated in
# place either. When BASE_REVISION installs that namespace, the qualification first installs it, seeds data and checks
# that update from this checkout refuses and changes nothing, then removes it and is rebaselined the same way.
#
# Destroys the installation it creates; never run it against an installation you want to keep.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
source tools/installer/tests/provider-update.sh
base=${1:?Usage: upgrade.sh BASE_REVISION|providers}
export FP_HOME=${FP_HOME:?Set FP_HOME to a disposable directory}
evidence=${FP_EVIDENCE:-$FP_HOME-evidence}
browser_image=${FP_TEST_BROWSER_IMAGE:?Build components/shell/tests/Dockerfile and set FP_TEST_BROWSER_IMAGE}
project=${FP_PROJECT:-fuzzypeanut}
suite=tools/installer/suite.sh
mkdir -p "$evidence"
results="$evidence/upgrade.txt"
work=$(mktemp -d)
chmod 0755 "$work"
mkdir "$work/seeds"
pass() { printf 'PASS %s\n' "$*" | tee -a "$results"; }
measure() { printf 'MEASURE %s\n' "$*" | tee -a "$results"; }
# The browser phases may come from an earlier revision; the browser's network setup is always this checkout's.
# shellcheck source=tools/installer/tests/browser.sh
source tools/installer/tests/browser.sh
browser() {
    local checkout=$1
    shift
    browser_run -e FP_APP_ORIGIN=https://fp-app.localhost:8443 -e FP_ADMIN_ORIGIN=https://fp-admin.localhost:8444 \
        -e FP_ORGANIZATION=household -v "$work:/state" -v "$evidence:/evidence" \
        -v "$checkout/tools/installer/tests/suite-browser.mjs:/fixture-test/test.mjs:ro" -- \
        /fixture-test/test.mjs "$@" | tee -a "$results"
}
# Each seed phase records its records in seed.json; keep every one so that all writes are verified, not only the last.
seed() {
    browser "$1" seed
    last_seed="$work/seeds/$(date +%s%N).json"
    cp "$work/seed.json" "$last_seed"
}
verify_all() {
    local record
    for record in "$work"/seeds/*.json; do cp "$record" "$work/seed.json"; browser "$1" verify; done
}
# Withdraw an image tag from the installer and give it back; the content stays under another name.
hide() { docker tag "fuzzypeanut-$1:$2" "fp-qualification-hidden-$1:$2"; docker rmi "fuzzypeanut-$1:$2" >/dev/null; }
unhide() { docker tag "fp-qualification-hidden-$1:$2" "fuzzypeanut-$1:$2"; docker rmi "fp-qualification-hidden-$1:$2" >/dev/null; }
# Every container and volume of the installation with its identity and start time: equal snapshots mean nothing was
# stopped, recreated or deleted in between.
snapshot() {
    { docker ps -aq --filter "label=com.docker.compose.project=$project"; docker ps -aq --filter label=fuzzypeanut.io/execution; } |
        sort -u | xargs -r docker inspect --format '{{.Name}} {{.Id}} {{.State.StartedAt}} {{.State.Status}}' | sort
    docker volume ls -q --filter "label=com.docker.compose.project=$project" | sort |
        xargs -r docker volume inspect --format '{{.Name}} {{.CreatedAt}}'
}
# Wait until a condition holds while the background update still runs.
await() {
    local deadline=$((SECONDS + $1)) what=$2
    shift 2
    until "$@"; do
        kill -0 "$updating" 2>/dev/null || { cat "$log" >&2; echo "The update ended before $what." >&2; exit 1; }
        ((SECONDS < deadline)) || { echo "Timed out waiting for $what." >&2; exit 1; }
        sleep 0.2
    done
}
expect_tag() { [[ $(cat "$FP_HOME/tag") == "$1" ]] || { echo "The installation runs $(cat "$FP_HOME/tag"), not $1." >&2; exit 1; }; }

current=$PWD
earlier="$work/earlier"
target="$work/target"
trap 'git worktree remove --force "$earlier" >/dev/null 2>&1 || true; git worktree remove --force "$target" >/dev/null 2>&1 || true' EXIT
rebaseline=
if [[ "$base" == providers ]]; then
    rebaseline='PRD 0043: from this checkout to Contacts and Files release bumps, not from an earlier revision'
    printf 'REBASELINED upgrading from this checkout to Contacts and Files release bumps on top of it (PRD 0043)\n' | tee -a "$results"
elif ! git show "$base:$suite" | grep '^source_applications()' >/dev/null; then
    rebaseline='decision Q8: from this checkout, not from the base revision'
    printf 'REBASELINED %s predates installing the applications from the local source (PRD 0031, decision Q8); upgrading from this checkout to Contacts and Files release bumps on top of it instead\n' \
        "$(git rev-parse --short=12 "$base")" | tee -a "$results"
elif git show "$base:$suite" | grep 'plugin="org\.example\.\$1"' >/dev/null; then
    # PRD 0040 R-12: install the base revision's org.example applications and prove that update refuses them.
    old=$(git rev-parse --short=12 "$base")
    git worktree add --detach "$earlier" "$base" >/dev/null
    bash "$earlier/tools/installer/suite.sh" install >"$work/install-namespace.out"
    install -m 0600 "$FP_HOME/runtime/credentials/enrollment-invitation" "$work/enrollment-invitation"
    browser "$earlier" enroll
    seed "$earlier"
    before=$(snapshot)
    if bash "$suite" update >"$evidence/update-refused-namespace.out" 2>&1; then
        cat "$evidence/update-refused-namespace.out" >&2
        echo 'update ran on an installation of the org.example namespace.' >&2
        exit 1
    fi
    cat "$evidence/update-refused-namespace.out"
    grep -q 'earlier org.example namespace' "$evidence/update-refused-namespace.out"
    grep -q 'Nothing was changed' "$evidence/update-refused-namespace.out"
    [[ "$(snapshot)" == "$before" ]] || { echo 'The refused update changed the running installation.' >&2; exit 1; }
    expect_tag "$old"
    bash "$earlier/tools/installer/suite.sh" health
    browser "$earlier" signin
    verify_all "$earlier"
    pass "update refused the org.example installation of $old before changing anything, and it kept running with every write"
    bash "$earlier/tools/installer/suite.sh" remove --delete-data >/dev/null
    git worktree remove --force "$earlier"
    rm -f "$work"/seeds/*.json "$work/seed.json" "$work/enrollment-invitation"
    docker images --format '{{.Repository}}:{{.Tag}}' | { grep -x "fuzzypeanut-.*:$old" || true; } | xargs -r docker rmi >/dev/null || true
    if [[ ${FP_CI_RECLAIM_BUILD_CACHE:-} == 1 ]]; then docker builder prune -af >/dev/null; df -h "$(dirname "$FP_HOME")" | tail -1; fi
    rebaseline='PRD 0040 R-12: from this checkout, not from the org.example base revision'
    printf 'REBASELINED %s installs the applications under org.example (PRD 0040 R-12); upgrading from this checkout to Contacts and Files release bumps on top of it instead\n' \
        "$old" | tee -a "$results"
fi
if [[ -n "$rebaseline" ]]; then
    base=HEAD
    git worktree add -q --detach "$target" HEAD
    # Provider versions are in the pinned suite manifest (PRD 0052 R-6).
    manifest=compat/suite.json
    bump_providers "$manifest" >"$work/suite.json"
    cp "$work/suite.json" "$target/$manifest"
    git -C "$target" -c user.name=qualification -c user.email=qualification@invalid commit -q -a -m 'Qualification: bump the Contacts and Files releases'
    current=$target
    suite="$target/$suite"
fi
old=$(git rev-parse --short=12 "$base")
new=$(git -C "$current" rev-parse --short=12 HEAD)
[[ "$old" != "$new" ]] || { echo 'The base revision is this checkout; there is nothing to upgrade.' >&2; exit 2; }
if [[ -n "$rebaseline" ]]; then
    printf 'UPGRADE PATH rebaselined: from this checkout %s to release bumps on top of it %s\n' "$old" "$new"
else
    printf 'UPGRADE PATH from the base revision %s to this checkout %s\n' "$old" "$new"
fi | tee -a "$results"
git worktree add --detach "$earlier" "$base" >/dev/null

# PRD 0055 R-2: an update never approves a newly declared input by itself, and refuses an approval of anything else.
# When this checkout's Contacts is the first to declare the inputs of direct imports, the updates below approve exactly
# those two, as the operator does. Any other new input still stops them. Step 6 tests the refusal.
contacts_inputs() { # CHECKOUT: the import inputs that the Contacts it installs declares, one on each line
    local source
    [[ -f "$1/tools/installer/components.sh" ]] || return 0 # earlier than direct imports
    source=$(cd "$1" && source tools/installer/components.sh && component_source contacts) || return 1
    [[ -f "$source/package.py" ]] || { echo "$source has no package.py." >&2; return 1; }
    sed -n -e 's/.*"egressProfiles": \["contacts-migration"\].*/egress:contacts-migration/p' "$source/package.py"
    sed -n -e 's/.*"secretRefs": \["contacts-migration-oauth"\].*/secret:contacts-migration-oauth/p' "$source/package.py"
}
contacts_inputs "$earlier" >"$work/inputs-earlier"
contacts_inputs "$current" >"$work/inputs-current"
approve=()
while read -r input; do
    grep -qxF "$input" "$work/inputs-earlier" || approve+=(--approve-input "org.fuzzypeanut.contacts:$input")
done <"$work/inputs-current"
printf 'New Contacts inputs approved for the update: %s\n' "${approve[*]:-none}" | tee -a "$results"

started=$(date +%s)
bash "$earlier/tools/installer/suite.sh" install >"$work/install.out"
measure "install of $old: $(( $(date +%s) - started )) s"
install -m 0600 "$FP_HOME/runtime/credentials/enrollment-invitation" "$work/enrollment-invitation"
browser "$earlier" enroll
seed "$earlier"
pass "installed $old, enrolled the administrator and seeded synthetic data with that revision's browser test"
# A disposable runner holds two complete builds only if the first build's cache is reclaimed (never on a real host).
if [[ ${FP_CI_RECLAIM_BUILD_CACHE:-} == 1 ]]; then docker builder prune -af >/dev/null; df -h "$FP_HOME" | tail -1; fi

# The certificates of the installation have expired: the update renews them before it stops at anything that needs them,
# and before its backup, so that the rollback of step 1 has them too.
source tools/installer/tests/certificate-renewal.sh
age_certificates all -1

# 1. An update that fails after its backup. The Shell image is withdrawn as soon as the backup is complete, so the
# platform migrations succeed and starting the new platform fails.
log="$evidence/update-failed.out"
started=$(date +%s)
bash "$suite" update "${approve[@]}" >"$log" 2>&1 &
updating=$!
await 600 'the build started' grep -q 'Building images' "$log"
seed "$earlier"
[[ ! -e "$FP_HOME/update-in-progress" ]] || { echo 'Maintenance began before the write was acknowledged.' >&2; exit 1; }
pass 'the earlier installation kept serving and acknowledged a write while update built the new images'
backed_up() { compgen -G "$FP_HOME/backups/before-update-$new-*Z" >/dev/null; }
await 7200 'the pre-update backup' backed_up
hide shell "$new"
if wait "$updating"; then cat "$log" >&2; echo 'The update succeeded without its Shell image.' >&2; exit 1; fi
unhide shell "$new"
cat "$log"
grep -q "failed and was rolled back to $old" "$log"
measure "failed update and automatic rollback: $(( $(date +%s) - started )) s"
expect_tag "$old"
[[ ! -e "$FP_HOME/update-in-progress" ]]
bash "$earlier/tools/installer/suite.sh" health
browser "$earlier" signin
verify_all "$earlier"
certificate_tool /certificates.py check 80 >/dev/null || { echo 'The update did not renew every certificate.' >&2; exit 1; }
pass "an update of an installation with expired certificates renewed them; it failed after its backup and rolled back to $old automatically with every write acknowledged before maintenance"

# 2. Stop after the providers and required consumers have been retired in the controlled
# Contacts and Files upgrade. An arbitrary earlier revision need not require any replacement.
log="$evidence/update-interrupted.out"
setsid bash "$suite" update "${approve[@]}" >"$log" 2>&1 &
updating=$!
if [[ "$current" == "$target" ]]; then
    await 3600 'the retirement of both providers and their consumers' grep -q 'Retired the affected applications and retained their data' "$log"
else
    await 3600 'the platform migrations' grep -qx "$new" "$FP_HOME/tag"
fi
kill -KILL -- "-$updating"
wait "$updating" || true
cat "$log"
[[ -f "$FP_HOME/update-in-progress" ]]
if bash "$suite" start >"$work/start-refused.out" 2>&1; then echo 'start ran during an unfinished update.' >&2; exit 1; fi
grep -q 'An update did not finish' "$work/start-refused.out"
pass 'start refused to run an installation whose update was interrupted'
log="$evidence/update-recovered.out"
if bash "$suite" update >"$log" 2>&1; then cat "$log" >&2; echo 'update did not report the recovery.' >&2; exit 1; fi
cat "$log"
grep -q 'Rolled back the interrupted update' "$log"
expect_tag "$old"
bash "$earlier/tools/installer/suite.sh" health
browser "$earlier" signin
verify_all "$earlier"
pass "rerunning update after an interrupted update restored $old with every write"

# PRD 0040 R-11 (A-44): a new index key. The installation's index key is replaced with a test-only key and its source
# index re-signed with it, as when the index key of a source changes. The fingerprint the installation configured
# refuses that index with INDEX_KEY_MISMATCH; the update below records the new fingerprint, re-signs and configures it,
# and installs from the re-keyed source.
python_image=$(sed -n "s/^python_image=//p" "$suite")
installed_key=$(cat "$FP_HOME/state/index-fingerprint")
docker run --rm --network none -v "$FP_HOME/runtime/ca:/ca" "$python_image" sh -ec '
    umask 077
    openssl genpkey -algorithm ED25519 -out /ca/.index.key.new
    chown --reference=/ca/index.key /ca/.index.key.new
    mv /ca/.index.key.new /ca/index.key'
local_index=$FP_HOME/runtime/sources/local/index.json
docker run --rm --network none --user "$(id -u):$(id -g)" -v "$current/tools/distribution:/tools:ro" -v "$local_index:/index.json:ro" \
    "$python_image" python -B /tools/release-image.py reindex /index.json "$(( $(jq -r .source.serial "$local_index") + 1 ))" 3650 \
    >"$work/index-unsigned.json"
docker run --rm --network none --user 0 -v "$work/index-unsigned.json:/index.json:ro" -v "$FP_HOME/runtime/ca/index.key:/index.key:ro" \
    "fuzzypeanut-registry:$old" sign-index /index.json /index.key >"$work/index-new-key.json"
docker run --rm --network none -v "$work/index-new-key.json:/new.json:ro" -v "$FP_HOME/runtime/sources/local:/local" \
    --entrypoint cp "$python_image" /new.json /local/index.json
if docker run --rm --network none --user "$(id -u):$(id -g)" -v "$local_index:/index.json:ro" "fuzzypeanut-registry:$old" \
    verify-index /index.json "$installed_key" --local >/dev/null 2>"$work/index-refused.err"; then
    echo 'The installed fingerprint accepted an index signed with another key.' >&2
    exit 1
fi
grep -qx INDEX_KEY_MISMATCH "$work/index-refused.err"
pass 'an index signed with a new index key is refused with INDEX_KEY_MISMATCH against the fingerprint the installation configured'

# 3. The update. The provider bumps must preserve all four consumer packages.
if [[ "$current" == "$target" ]]; then
    bash "$earlier/tools/installer/suite.sh" status >/dev/null
    mail_fence=$(sed -n '1p;3p' "$FP_HOME/state/workload-mail")
    [[ -n "$mail_fence" ]]
    consumer_digests=$(consumer_packages)
fi
started=$(date +%s)
bash "$suite" update "${approve[@]}" | tee "$evidence/update.out"
measure "update $old -> $new: $(( $(date +%s) - started )) s"
expect_tag "$new"
grep -q "Updated to $new" "$evidence/update.out"
bash "$suite" health
browser "$current" signin
browser "$current" apps
# Exercise the first replacement, including a consumer restored at its previous version.
replaced=$(sed -n 's/^    \([a-z]*\) -> .*/\1/p' "$evidence/update.out" | sed -n '1p')
if [[ -n "$replaced" ]]; then browser "$current" replaced "$replaced"; fi
verify_all "$current"
pass "update to $new kept the account and every write, and every application opens"
grep -q "The local source has a new index key: trusting $(cat "$FP_HOME/state/index-fingerprint") instead of $installed_key" \
    "$evidence/update.out"
[[ "$(cat "$FP_HOME/state/index-fingerprint")" != "$installed_key" ]]
pass 'A-44: update recorded the new index key, re-signed the source index with it and configured its fingerprint, and the applications installed from the re-keyed source'
bash tools/installer/tests/input-key.sh "$FP_HOME/runtime" "$(sed -n "s/^python_image=//p" "$suite")" | tee -a "$results"
if [[ "$current" == "$target" ]]; then
    bash "$suite" status >/dev/null
    [[ "$(sed -n '1p;3p' "$FP_HOME/state/workload-mail")" == "$mail_fence" ]]
    check_provider_update "$evidence/update.out" "$consumer_digests"
    pass 'provider bumps replaced Contacts and Files and all four required consumers, retained their data and left unrelated apps alone'
fi
bash "$suite" update | grep 'Already up to date' >/dev/null
pass 'rerunning update on an updated installation changed nothing'
seed "$current"

# 4. A refused rollback or restore changes nothing.
before=$(snapshot)
hide identity "$old"
if bash "$suite" rollback >"$evidence/rollback-refused.out" 2>&1; then echo 'rollback ran without its images.' >&2; exit 1; fi
unhide identity "$old"
cat "$evidence/rollback-refused.out"
grep -q "fuzzypeanut-identity:$old" "$evidence/rollback-refused.out"
[[ "$(snapshot)" == "$before" ]] || { echo 'The refused rollback changed the running installation.' >&2; exit 1; }
[[ -f "$FP_HOME/last-update" ]]
expect_tag "$new"
pass "rollback with an image of $old missing refused before stopping anything"
earlier_backup=$(cut -d' ' -f3 "$FP_HOME/last-update")
if bash "$suite" restore "$earlier_backup" --replace-data >"$evidence/restore-refused-revision.out" 2>&1; then
    echo "restore replaced $new's data with a backup of $old." >&2
    exit 1
fi
grep -q "belongs to revision $old" "$evidence/restore-refused-revision.out"
bash "$suite" backup "$work/backup-$new" >/dev/null
before=$(snapshot)
hide identity "$new"
if bash "$suite" restore "$work/backup-$new" --replace-data >"$evidence/restore-refused-images.out" 2>&1; then
    echo 'restore ran without its images.' >&2
    exit 1
fi
unhide identity "$new"
cat "$evidence/restore-refused-images.out"
grep -q "fuzzypeanut-identity:$new" "$evidence/restore-refused-images.out"
[[ "$(snapshot)" == "$before" ]] || { echo 'The refused restore changed the running installation.' >&2; exit 1; }
pass 'restore refused a backup of another revision and a backup whose images are missing before stopping anything'
bash "$suite" health
verify_all "$current"
pass "after the refused rollback and restores, $new runs with every write"

# 5. Rollback to the earlier revision. The write made after the update is lost by design.
rm -f "$last_seed"
bash "$suite" outside-access mail-public-hosts on
bash "$suite" outside-access files-external-storage on
bash "$suite" rollback | tee "$evidence/rollback.out"
expect_tag "$old"
bash "$earlier/tools/installer/suite.sh" health
browser "$earlier" signin
verify_all "$earlier"
for network in mail files-external; do
    [[ "$(docker network inspect "${FP_PROJECT:-fuzzypeanut}_$network" --format '{{.Internal}}')" == true ]] ||
        { echo "The rollback left the network $network open." >&2; exit 1; }
done
pass "rollback returned the installation to $old with the account and data from before the update, and without the outside access allowed since"

# 6. Newly declared inputs, from the earlier revision again.
data_intact() {
    local checkout=${1%/tools/installer/suite.sh}
    bash "$1" health
    browser "$checkout" signin
    verify_all "$checkout"
}
# shellcheck source=tools/installer/tests/contacts-migration-update.sh
source tools/installer/tests/contacts-migration-update.sh
trap 'migration_cleanup; git worktree remove --force "$earlier" >/dev/null 2>&1 || true; git worktree remove --force "$target" >/dev/null 2>&1 || true' EXIT
contacts_migration_update "$earlier/tools/installer/suite.sh"
if [[ "$current" == "$target" ]]; then
    echo "REBASELINED complete-suite upgrade, failure, interruption and rollback qualification ($rebaseline)" | tee -a "$results"
else
    echo 'PASS complete-suite upgrade, failure, interruption and rollback qualification' | tee -a "$results"
fi
