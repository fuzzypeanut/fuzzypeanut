#!/usr/bin/env bash
# Qualifies a published release's installer on a disposable host with no clone (PRD 0040 increments 4, 5 and 7:
# A-8, A-11, A-14 and A-15 for a real release; A-27 to A-30, A-32 to A-35 and A-50 to A-52 for the pull-request
# dry-run release). Only this harness and the browser test come from a checkout; the installer under test is the one
# the release's install.sh downloads, verifies and unpacks. Destroys the installation it creates.
#
#   FP_TARGET            compose (default), or helm: a disposable Restricted K3s node in Docker (k3s-node.sh)
#   FP_RELEASE_URL       the release's source tree, served over HTTPS (ending in /); CURL_CA_BUNDLE for a test server
#   FP_IMAGE_REGISTRY    optional: a stand-in registry holding the release's images (pull requests)
#   FP_TEST_REFUSALS     optional: an HTTPS base URL serving the refusal trees tampered-suite/, other-installer/,
#                        other-index/, other-channel/, other-source/ (A-28, A-33; only the dry-run has the test key that signs other-installer) and
#                        revoked-version/, an index that revokes the pinned versions (A-45, PRD 0040 R-11)
#   FP_TEST_UPDATE       optional: an HTTPS base URL serving update/ (a later release, signed with the other key this one
#                        trusts and no longer committing this one's), update-tampered/, update-other-installer/ and
#                        update-older/ (this release, signed with the later one's key): update, its refusals and rollback (A-50 to A-52; pull requests);
#                        stable/, a stable release promoted from this one, whose key this one also trusts (PRD 0095 R-11);
#                        stable-withdrawn/, that release after it was marked revoked; and stable-next/, the stable release after it
#   FP_TEST_CANDIDATE    optional: the digest of the release's suite.json. Runs candidate.sh after the installation and stops
#                        there: the installation stays, and nothing below it (no network, mirror) runs
#   FP_TEST_SERVERS      containers serving the tree (and the stand-in registry), stopped before the mirror leg
#   FP_TEST_BROWSER_IMAGE, FP_HOME (disposable), FP_EVIDENCE
# Needs passwordless sudo for iptables, except with FP_TEST_CANDIDATE; with helm, kubectl on the PATH.
set -Eeuo pipefail
# Names the check that ended the run: most are bare tests, which fail without a message.
trap 'printf "FAIL release-smoke.sh line %s: %s\n" "$LINENO" "$BASH_COMMAND" >&2' ERR
harness=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
url=${FP_RELEASE_URL:?Set FP_RELEASE_URL to the served release tree}
export FP_HOME=${FP_HOME:?Set FP_HOME to a disposable directory}
browser_image=${FP_TEST_BROWSER_IMAGE:?Build components/shell/tests/Dockerfile and set FP_TEST_BROWSER_IMAGE}
target=${FP_TARGET:-compose}
[[ "$target" =~ ^(compose|helm)$ ]] || { echo 'FP_TARGET must be compose or helm.' >&2; exit 2; }
export FP_TARGET=$target
evidence=${FP_EVIDENCE:-$FP_HOME-evidence}
mkdir -p "$evidence"
work=$(mktemp -d)
chmod 0755 "$work"
results="$evidence/release-smoke.txt"
arch=$(docker version --format '{{.Server.Arch}}')
pass() { printf 'PASS %s\n' "$*" | tee -a "$results"; }
# The acceptance IDs of increment 5, on Helm only.
on_helm() { if [[ "$target" == helm ]]; then printf '%s' "$1"; fi; }
# shellcheck source=tools/installer/tests/browser.sh
source "$harness/browser.sh"
# shellcheck source=tools/installer/tests/withhold.sh
source "$harness/withhold.sh"
state=$work/browser candidate_mail=
app_port=${FP_APP_PORT:-8443} admin_port=${FP_ADMIN_PORT:-8444}
if [[ -n "${FP_TEST_CANDIDATE:-}" ]]; then
    state=$FP_HOME-state # where foundation-applications.sh reads the administrator's account
    source "$harness/mail-server.sh"
    source "$harness/candidate.sh"
    curl -fsS -o "$work/candidate.json" "${url}suite.json"
    candidate_digest "$work/candidate.json"
fi
# shellcheck disable=SC2034 # read by browser.sh
browser_app_port=$app_port browser_admin_port=$admin_port
browser() {
    browser_run -e FP_APP_ORIGIN="https://fp-app.localhost:$app_port" -e FP_ADMIN_ORIGIN="https://fp-admin.localhost:$admin_port" \
        -e FP_ORGANIZATION=household -e FP_TEST_MAIL_PASSWORD -v "$state:/state" -v "$evidence:/evidence" \
        -v "$harness/accessibility.mjs:/fixture-test/accessibility.mjs:ro" \
        -v "$harness/accessibility-known.json:/fixture-test/accessibility-known.json:ro" \
        -v "$harness/suite-browser.mjs:/fixture-test/test.mjs:ro" -- \
        /fixture-test/test.mjs "$@" | tee -a "$results"
}
# On Helm the Shells are ClusterIP Services, reached through suite.sh forward, which follows only the Pods that exist
# when it starts, so it restarts whenever they may have changed. Compose publishes the Shells itself.
forwarder=
forward() {
    [[ "$target" == helm ]] || return 0
    [[ -z "$forwarder" ]] || { kill "$forwarder" 2>/dev/null || true; wait "$forwarder" 2>/dev/null || true; }
    bash "$suite" forward >"$work/forward.log" 2>&1 &
    forwarder=$!
    for _ in $(seq 1 30); do
        curl -sk --max-time 2 -o /dev/null "https://127.0.0.1:$app_port/" && curl -sk --max-time 2 -o /dev/null "https://127.0.0.1:$admin_port/" && return
        sleep 1
    done
    cat "$work/forward.log" >&2
    return 1
}
healthy() { forward; bash "$suite" health; }
enroll() {
    mkdir -p "$state"
    install -m 0600 "$FP_HOME/runtime/credentials/enrollment-invitation" "$state/enrollment-invitation"
    browser enroll
}
# Every container's traffic to public addresses is rejected, as in qualify.sh (PRD 0031 acceptance 7). The K3s node
# is such a container, so its kubelet and Pods are cut off as well.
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
cleanup() {
    [[ -z "$forwarder" ]] || kill "$forwarder" 2>/dev/null || true
    [[ -z "$candidate_mail" ]] || docker rm -f "$candidate_mail" >/dev/null 2>&1 || true
    [[ -z "${FP_TEST_CANDIDATE:-}" ]] || return 0 # never offline
    online
}
trap cleanup EXIT
# On Helm: the kubelet never pulled an image for the installation's Pods.
no_kubelet_pulls() {
    [[ "$target" == helm ]] || return 0
    local pulls
    pulls=$(kubectl get events -A --field-selector reason=Pulling -o json |
        jq -r '.items[] | select(.metadata.namespace == "fuzzypeanut-system" or .metadata.namespace == "fp-workloads") | .message')
    [[ -z "$pulls" ]] || { printf 'the kubelet pulled: %s\n' "$pulls" >&2; exit 1; }
}
# No image pulled by Docker since SINCE, nor by the kubelet.
no_pulls() {
    local pulls
    pulls=$(docker events --since "$1" --until "$(date +%s)" --filter type=image --filter event=pull --format '{{.Actor.ID}}')
    [[ -z "$pulls" ]] || { printf 'pulled: %s\n' "$pulls" >&2; exit 1; }
    no_kubelet_pulls
}
release_images() { docker image ls --format '{{.Repository}}' | grep -c '^fuzzypeanut-' || true; }

# The cluster node's images that belong to the release, and the digest NAME refers to there.
release_pattern='^(ghcr\.io/fuzzypeanut/|docker\.io/library/fuzzypeanut-|docker\.io/library/(postgres|python)[@:]|docker\.io/versity/versitygw[@:])'
node_images() {
    [[ "$target" == helm ]] || return 0
    local names
    names=$($FP_CTR -n k8s.io images ls -q)
    grep -E "$release_pattern" <<<"$names" || true
}
node_target() { $FP_CTR -n k8s.io images ls | awk -v name="$1" '$1 == name {print $3}'; }
# On Helm: no namespace, admission policy or node image of the installation exists.
cluster_untouched() {
    [[ "$target" == helm ]] || return 0
    local name
    for name in namespace/fuzzypeanut-system namespace/fp-workloads validatingadmissionpolicy/fp-connected-workloads; do
        if kubectl get "$name" >/dev/null 2>&1; then echo "$name exists" >&2; return 1; fi
    done
    [[ -z "$(node_images)" ]] || { node_images >&2; echo 'the node holds images of the release' >&2; return 1; }
}

if [[ "$target" == helm ]]; then
    node=${FP_TEST_K3S_NODE:-fp-ci-k3s}
    bash "$harness/k3s-node.sh" "$node" "$work/kubeconfig"
    export KUBECONFIG=$work/kubeconfig FP_CTR="docker exec -i $node ctr"
    kubectl version | tee -a "$results"
fi

if [[ -n "${FP_TEST_REFUSALS:-}" ]]; then
    # A-28 / A-33: each refused before anything is installed (on Helm, before the cluster changes); the first two
    # before any image is fetched.
    refused() {
        local variant=$1 expected=$2 status=0
        curl -fsSL "${url}install.sh" | FP_RELEASE_URL="$FP_TEST_REFUSALS$variant/" FP_HOME="$work/refused-$variant" \
            FP_INSTALLER_DIR="$work/refused-installer" bash >"$work/$variant.log" 2>&1 || status=$?
        withhold "$work/$variant.log"
        [[ $status != 0 ]] && grep -q "Refused: $expected" "$work/$variant.log" || { echo "$variant was not refused" >&2; exit 1; }
        [[ ! -e "$work/refused-$variant/runtime" && ! -e "$work/refused-$variant/state/initialized" ]]
        cluster_untouched || { echo "$variant changed the cluster" >&2; exit 1; }
    }
    [[ $(release_images) == 0 ]]
    refused tampered-suite 'suite.json from .* is not a release signed'
    refused other-installer 'suite.json from .* names another installer'
    refused other-channel 'the release at .* cannot be used here. This is a stable release; a development release was expected'
    [[ $(release_images) == 0 ]] || { echo 'an image was loaded before suite.json was accepted' >&2; exit 1; }
    refused other-index 'the source index from .* is not signed by the official index key.* (INDEX_KEY_MISMATCH)'
    refused other-source 'the source index from .* is fuzzypeanut-stable, but this installer belongs to fuzzypeanut-development'
    pass "PRD 0095 A-3 ($target): a stable suite and a stable index, signed with this development release's own keys, were refused by their channel"
    # A-45 (R-11): an index, signed with the official index key, that revokes the versions suite.json pins.
    refused revoked-version 'the source index does not offer .* which suite.json pins (VERSION_REVOKED)'
    refused other-package 'the contacts package candidate differs from suite.json'
    refused other-image 'the contacts package metadata or .* image differs from suite.json'
    pass "I-4 ($target): signed package and platform image mismatches refused before provisioning"
    [[ "$(docker image ls --format '{{.Repository}}' | grep '^fuzzypeanut-' | sort -u)" == fuzzypeanut-registry ]] ||
        { echo 'an image other than the verifying Registry was loaded before the index was accepted' >&2; exit 1; }
    docker image rm -f "$(docker image ls -q fuzzypeanut-registry | head -1)" >/dev/null
    pass "A-28$(on_helm ' / A-33') ($target): a tampered suite.json and one naming another installer were refused before any image was fetched, and an index signed by another key before any image but its verifying Registry; nothing was installed$(on_helm ', and no namespace, admission policy or node image was created')"
    pass "A-45 ($target): the released installer named the refusal: INDEX_KEY_MISMATCH for the index signed by another key, and VERSION_REVOKED for an index that revokes the pinned versions; nothing was installed$(on_helm ' and the cluster was unchanged')"
fi

if [[ "$target" == helm ]]; then
    # A-33: a node image that already carries one of the release's digest references but holds other content (here
    # K3s's own pause image under the release's Identity reference) must be replaced by the verified image.
    curl -fsS -o "$work/suite.json" "${url}suite.json"
    seeded=$(jq -er --arg arch "$arch" '.platforms[$arch].images.identity' "$work/suite.json")
    names=$($FP_CTR -n k8s.io images ls -q)
    impostor=$(grep -m1 pause <<<"$names")
    $FP_CTR -n k8s.io images tag --force "$impostor" "$seeded" >/dev/null
    [[ "$(node_target "$seeded")" != "${seeded#*@}" ]]
fi

# A-8 / A-27 (Compose), A-11 / A-32 (Helm): the curl line, no clone, nothing built.
installer=$work/installer
suite=$installer/tools/installer/suite.sh
started=$(date +%s)
install_line() { curl -fsSL "${url}install.sh" | FP_INSTALLER_DIR="$installer" bash; }
if [[ -n "${FP_TEST_CANDIDATE:-}" ]]; then
    candidate_installer
    candidate_revision "$work/candidate.json"
    install_line() { FP_INSTALLER_DIR="$installer" bash <"$work/install.sh"; }
fi
run_withheld "$work/install.out" install_line
notice='development release, not for production'
[[ "$url" != */stable/ ]] || notice='stable release'
grep -q "^FuzzyPeanut .*: $notice\.$" "$work/install.out"
grep -q 'Linux AMD64 (x86-64) only; ARM64 is not supported yet' "$work/install.out"
grep -q 'installed with all seven applications' "$work/install.out"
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
# A file that belongs to a service's user. Read as the installer writes it, so that a candidate test needs no sudo.
operator_file() { docker run --rm --network none --user 0 --entrypoint cat -v "$FP_HOME/runtime/operator:/operator:ro" "$browser_image" "/operator/$1"; }
# The Registry trust file holds exactly INSTALLER's committed publisher keys (the signing key and any overlap
# key, R-11), each active for org.fuzzypeanut.
trusts_keys_of() {
    local committed trusted
    committed=$(jq -c '[.publisher, (.overlapPublishers // [])[]] | map({(.keyId): .publicKey}) | add' \
        "$1/tools/installer/official-release.json")
    trusted=$(operator_file publisher-trust.json |
        jq -c 'with_entries(select(.value.status == "active" and .value.namespace == "org.fuzzypeanut")) | map_values(.public_key)')
    [[ "$(jq -S . <<<"$committed")" == "$(jq -S . <<<"$trusted")" ]] ||
        { echo "the trusted publisher keys $trusted are not $committed" >&2; exit 1; }
}
# The release can commit several keys (R-11). All that the installation trusts belong to the official publisher.
publishers=$(operator_file publisher-trust.json | jq -r '[.[].publisher] | unique[]')
[[ "$publishers" == org.fuzzypeanut ]] ||
    { echo "the installation trusts keys of other publishers than org.fuzzypeanut: $publishers" >&2; exit 1; }
trusts_keys_of "$installer"

# A tag can move between verification and Compose startup. Check both the requested
# reference and the actual image of each service, including both sign-in endpoints.
check_compose_images() {
    [[ "$target" == compose ]] || return 0
    local service reference digest id expected
    expected=$(jq -er '.services | .fetcher = .registry | del(.postgres) | to_entries[] | "\(.key) \(.value.image)"' \
        "$FP_HOME/verified-plan/compose-images.json")
    while read -r service reference; do
        digest=${reference#*@}
        id=$(docker ps -q --filter "label=com.docker.compose.project=${FP_PROJECT:-fuzzypeanut}" \
            --filter "label=com.docker.compose.service=$service")
        [[ -n "$id" && "$(docker inspect "$id" --format '{{.Config.Image}} {{.Image}}')" == \
            "fuzzypeanut-${reference#ghcr.io/fuzzypeanut/} $digest" ]] ||
            { echo "$service does not run its verified image $reference" >&2; exit 1; }
    done <<<"$expected"
}
check_compose_images

# Every container of the running Pods in NAMESPACE (optionally only those matching SELECTOR) as {image, id}: its Pod
# spec image and the image ID the node reports for it.
containers() {
    kubectl -n "$1" get pods ${2:+-l "$2"} --field-selector=status.phase=Running -o json |
        jq -c '[.items[] | .status.containerStatuses as $status | .spec.containers[] | .name as $name
            | {image, id: ([$status[] | select(.name == $name)][0].imageID)}]'
}
# Fails unless CONTAINERS (JSON from containers) run exactly the references of the JSON array EXPECTED, each under its
# own digest, and the node holds each reference with exactly that digest.
runs_exactly() {
    local reference
    jq -e --argjson expected "$2" '([.[].image] | unique) == ($expected | unique) and
        all(.[]; (.image | split("@")[1]) as $digest | (.id // "") | endswith("@" + $digest))' <<<"$1" >/dev/null ||
        { printf 'running: %s\nexpected: %s\n' "$1" "$2" >&2; return 1; }
    for reference in $(jq -r '.[]' <<<"$2"); do
        [[ "$(node_target "$reference")" == "${reference#*@}" ]] || { echo "the node does not hold $reference" >&2; return 1; }
    done
}
check_helm_images() {
    [[ "$target" == helm ]] || return 0
    # A-32: the platform runs exactly what suite.json pins (the Gateway is part of the Shell image), the applications
    # what the verified index names for this architecture, and the kubelet pulled nothing.
    runs_exactly "$(containers fuzzypeanut-system 'app.kubernetes.io/part-of=fuzzypeanut,app.kubernetes.io/name!=operator')" \
        "$(jq -c '[.images | (."identity", ."fp-auth", ."authorization", ."audit", ."registry", ."shell",
            ."deployment-controller", ."postgres", ."object-storage")]' "$plan")"
    runs_exactly "$(containers fp-workloads)" \
        "$(jq -c --arg arch "$arch" '[.plugins[].versions[] | select(.revoked | not) |
            .images[] | "\(.repository)@\(.platforms[$arch])"]' "$FP_HOME/runtime/sources/official/index.json")"
    [[ $(kubectl -n fp-workloads get deployments -l fuzzypeanut.io/installation -o name | wc -l) == 7 ]]
    for namespace in fuzzypeanut-system fp-workloads; do
        [[ $(kubectl get namespace "$namespace" -o jsonpath='{.metadata.labels.pod-security\.kubernetes\.io/enforce}') == restricted ]]
    done
    no_kubelet_pulls
}
check_helm_images
if [[ "$target" == helm ]]; then
    pass "A-33: the node image seeded under $seeded with other content was replaced by the verified image"
    pass "A-32: every fuzzypeanut-system container runs a suite.json reference under its digest and every pinned reference runs, the seven workloads run their index's $arch digests, both namespaces enforce Restricted, and the kubelet pulled nothing"
fi
# A-31: the released installer has no source to build.
status=0
FP_SOURCE=local bash "$suite" status >/dev/null 2>"$work/local.err" || status=$?
[[ $status == 2 ]] || exit 1
grep -q 'has no source to build' "$work/local.err"
healthy
pass "installed $version on $target $arch in $(( $(date +%s) - started )) s with no clone: every platform image is the suite.json digest (nothing built), and the seven applications run the pinned versions from the official source"
enroll
browser apps
pass "A-8 / A-27$(on_helm ' / A-11 / A-32') ($target): the seven applications of release $version open in Chromium"
if [[ -n "${FP_TEST_CANDIDATE:-}" ]]; then candidate; exit; fi

# A-14 / A-29 / A-34: no public network after installation.
offline
since=$(date +%s)
bash "$suite" stop
if [[ "$target" == helm ]]; then
    controller_image=$(jq -er '.images["deployment-controller"]' "$plan")
    $FP_CTR -n k8s.io images rm "$controller_image" >/dev/null
    [[ -z $(node_target "$controller_image") ]]
fi
bash "$suite" start
healthy
check_helm_images
browser apps
bash "$suite" backup "$work/backup"
bash "$suite" restore "$work/backup" --replace-data
healthy
check_compose_images
browser signin
browser apps
no_pulls "$since"
online
pass "A-14 / A-29$(on_helm ' / A-34') ($target): with container egress rejected, stop, start, backup and restore succeeded with no image pulled, and the applications open"

# A-50 to A-53 (pull requests): update to a later release and roll back. FP_TEST_UPDATE serves update/ (the later
# release), update-tampered/, update-other-installer/ and update-older/.
if [[ -n "${FP_TEST_UPDATE:-}" ]]; then
    project=${FP_PROJECT:-fuzzypeanut}
    # Every container and volume of the installation with its identity and start time, as in upgrade.sh; on Helm also
    # every Pod, claim and Deployment of its namespaces with its identity and generation.
    snapshot() {
        { docker ps -aq --filter "label=com.docker.compose.project=$project"; docker ps -aq --filter label=fuzzypeanut.io/execution; } |
            sort -u | xargs -r docker inspect --format '{{.Name}} {{.Id}} {{.State.StartedAt}} {{.State.Status}}' | sort
        docker volume ls -q --filter "label=com.docker.compose.project=$project" | sort |
            xargs -r docker volume inspect --format '{{.Name}} {{.CreatedAt}}'
        if [[ "$target" == helm ]]; then
            kubectl get pods,pvc,deployments -n fuzzypeanut-system -o json | jq -r '.items[] | "\(.kind) \(.metadata.name) \(.metadata.uid) \(.metadata.generation // "") \(.status.startTime // "")"' | sort
            kubectl get pods,deployments -n fp-workloads -o json | jq -r '.items[] | "\(.kind) \(.metadata.name) \(.metadata.uid) \(.metadata.generation // "") \(.status.startTime // "")"' | sort
        fi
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
        check_compose_images
        check_helm_images
        while read -r app pinned; do
            [[ "$(cat "$FP_HOME/state/active/$app")" == "$pinned" ]] || { echo "$app is not $pinned" >&2; exit 1; }
        done < <(jq -r '.activation[] | "\(.application) \(.version)"' "$plan")
    }
    # SUITE's update against TREE is refused with EXPECTED and changes nothing.
    update_refused() {
        local tree=$1 expected=$2 runner=$3 before status=0
        before=$(snapshot)
        FP_RELEASE_URL=$tree bash "$runner" update >"$work/update-refused.log" 2>&1 || status=$?
        cat "$work/update-refused.log"
        [[ $status != 0 ]] && grep -q "Refused: $expected" "$work/update-refused.log" &&
            grep -qE 'Nothing was (changed|installed)' "$work/update-refused.log" || { echo "update from $tree was not refused" >&2; exit 1; }
        [[ "$(snapshot)" == "$before" && ! -e "$FP_HOME/update-in-progress" ]] ||
            { echo "the refused update from $tree changed the installation" >&2; exit 1; }
    }
    registry_sql() {
        local command='PGPASSWORD="$(cat /run/fp/admin-password)" psql -X -U postgres -d fp_registry -v ON_ERROR_STOP=1 -Atc "$1"'
        if [[ "$target" == helm ]]; then
            kubectl -n fuzzypeanut-system exec statefulset/postgres -- sh -c "$command" sh "$1"
        else
            docker exec "$(docker ps -q --filter "label=com.docker.compose.project=$project" \
                --filter label=com.docker.compose.service=postgres)" sh -c "$command" sh "$1"
        fi
    }
    # The applications open for the administrator, with the seeded data.
    opens_with_data() {
        healthy
        browser signin
        browser verify
        browser apps
    }
    # $suite updates its installation to the release that TREE offers, by handing over to that release's installer, which
    # $suite then is. KEYS says what happens to the publisher keys: adds-and-drops-keys, drops-keys (the installed release
    # trusted the new one's already) or same-keys. Sets $took, in seconds.
    update_to() {
        local tree=$1 keys=$2 from release next started journal order signer app pinned
        local -A expected=([adds-and-drops-keys]="trust$(printf ' uninstall-retained%.0s' {1..7}) trust"
            [drops-keys]="$(printf 'uninstall-retained %.0s' {1..7})trust" [same-keys]="$(printf ' uninstall-retained%.0s' {1..7})")
        from=$(cat "$FP_HOME/tag")
        release=$(curl -fsS "${tree}suite.json" | jq -er .version)
        next=$(dirname "$installer")/$release
        cp "$FP_HOME/runtime/sources/official/index.json" "$work/index-$from.json"
        jq -r '.activation[] | "\(.application) \(.version)"' "$FP_HOME/verified-plan/plan.json" >"$work/versions-before"
        signer=$(jq -r .publisher.keyId "$(dirname "$suite")/official-release.json")
        started=$(date +%s)
        journal=$(registry_sql 'SELECT max(id) FROM registry_journal')
        # The releases of this test reuse the image digests. The old tag keeps the correct digest available even when the
        # next tag happens to point at a different image.
        docker image tag "fuzzypeanut-identity:$from" "fuzzypeanut-fp-auth:$release"
        docker image tag "fuzzypeanut-identity:$from" "fuzzypeanut-registry:$release"
        FP_RELEASE_URL=$tree bash "$suite" update 2>&1 | tee "$work/update.out"
        grep -q "Verified the installer of $release; continuing the update with it" "$work/update.out"
        grep -q "Updated to $release" "$work/update.out"
        [[ "$(cat "$next/tools/installer/RELEASE")" == "$release" ]]
        [[ "sha256:$(sha256sum "$next/fuzzypeanut-installer.tar.gz" | cut -d' ' -f1)" == \
            "$(curl -fsS "${tree}suite.json" | jq -r '.installer["fuzzypeanut-installer.tar.gz"]')" ]]
        runs_release "$release"
        cmp "$FP_HOME/runtime/sources/official/index.json" "$FP_HOME/release/index.json"
        # Every application was replaced by the later release's version, with its data.
        while read -r app pinned; do
            [[ "$pinned" != "$(grep "^$app " "$work/versions-before" | cut -d' ' -f2)" ]] || { echo "$app was not updated" >&2; exit 1; }
        done < <(jq -r '.activation[] | "\(.application) \(.version)"' "$FP_HOME/verified-plan/plan.json")
        trusts_keys_of "$next"
        # PRD 0095 R-17: the Registry trusted a new key before the first application was withdrawn, and revoked the old
        # one only after the last was active again.
        order=$(registry_sql "SELECT string_agg(action, ' ' ORDER BY id) FROM registry_journal
            WHERE id > $journal AND action IN ('trust', 'uninstall-retained')")
        [[ "$order" == "${expected[$keys]# }" ]] || { echo "the publisher keys changed in the wrong order: $order" >&2; exit 1; }
        if [[ "$keys" != same-keys ]]; then
            [[ "$(registry_sql "SELECT (SELECT max(recorded_at) FROM registry_journal WHERE action='trust') > max(activated_at) AND count(*) >= 7
                FROM registry_runtime_activation")" == t ]] || { echo 'a publisher key was revoked before every application was active' >&2; exit 1; }
            [[ "$(registry_sql "SELECT trust->'$signer'->>'status' FROM registry_authority")" == revoked ]] ||
                { echo "the dropped publisher key $signer is not revoked" >&2; exit 1; }
            pass "PRD 0095 A-12 ($target): the update to $release trusted every new publisher key first, replaced all seven applications, and only then revoked $signer, which signed $from"
        fi
        suite=$next/tools/installer/suite.sh
        opens_with_data
        took=$(( $(date +%s) - started ))
        FP_RELEASE_URL=$tree bash "$suite" update >"$work/update-again.out"
        grep -q "Already up to date ($release)" "$work/update-again.out"
    }
    # $suite rolls back to release VERSION, whose keys are those of INSTALLER, and $suite is then VERSION's kept installer.
    # Rollback needs no network: container egress is rejected, curl is a stand-in that records any call, and no image may
    # be pulled.
    roll_back_to() {
        local release=$1 keys=$2 bin=$work/offline-rollback since
        offline
        mkdir -p "$bin"
        printf '#!/bin/sh\necho "curl $*" >>%q\nexit 7\n' "$work/curl-rollback.log" >"$bin/curl"
        chmod 0755 "$bin/curl"
        since=$(date +%s)
        PATH="$bin:$PATH" bash "$suite" rollback 2>&1 | tee "$work/rollback.out"
        grep -q "Rolled back to $release" "$work/rollback.out"
        [[ ! -s "$work/curl-rollback.log" ]] || { cat "$work/curl-rollback.log" >&2; exit 1; }
        no_pulls "$since"
        online
        runs_release "$release"
        cmp "$FP_HOME/runtime/sources/official/index.json" "$work/index-$release.json"
        suite=$(dirname "$installer")/$release/tools/installer/suite.sh
        [[ "$(cat "$(dirname "$suite")/RELEASE")" == "$release" ]]
        trusts_keys_of "$keys"
        opens_with_data
    }
    later_url=${FP_TEST_UPDATE}update/
    later=$(curl -fsS "${later_url}suite.json" | jq -er .version)
    later_installer=$(dirname "$installer")/$later
    later_suite=$later_installer/tools/installer/suite.sh
    stable_url=${FP_TEST_UPDATE}stable/
    stable=$(curl -fsS "${stable_url}suite.json" | jq -er 'select(.channel == "stable") | .version')
    stable_installer=$(dirname "$installer")/$stable
    browser seed
    update_refused "${FP_TEST_UPDATE}update-tampered/" 'suite.json from .* is not a release signed' "$suite"
    update_refused "${FP_TEST_UPDATE}update-other-installer/" 'suite.json from .* names another installer' "$suite"
    [[ ! -e "$later_installer" ]] || { echo 'a refused update unpacked an installer' >&2; exit 1; }
    # A backup's release tag can still exist while pointing at the wrong image.
    # Refuse before teardown, including when the correct digest is also cached.
    before=$(snapshot)
    docker image tag "fuzzypeanut-fp-auth:$version" "fuzzypeanut-fp-auth:restore-check"
    docker image tag "fuzzypeanut-identity:$version" "fuzzypeanut-fp-auth:$version"
    status=0
    bash "$suite" restore "$work/backup" --replace-data >"$work/refused-restore.log" 2>&1 || status=$?
    docker image tag "fuzzypeanut-fp-auth:restore-check" "fuzzypeanut-fp-auth:$version"
    docker image rm "fuzzypeanut-fp-auth:restore-check" >/dev/null
    [[ $status != 0 && "$(snapshot)" == "$before" ]] &&
        grep -q 'verified image of fuzzypeanut-fp-auth' "$work/refused-restore.log" ||
        { cat "$work/refused-restore.log" >&2; exit 1; }
    pass "Restore refused a reassigned provider tag before changing the installation"
    runs_release "$version"
    pass "A-52 ($target): update refused a tampered suite.json of $later and one naming another installer, unpacking nothing and changing nothing"

    dropped=$(jq -r .publisher.keyId "$installer/tools/installer/official-release.json")
    if [[ "$target" == compose ]]; then
        # The later release commits a further publisher key and drops the one that signed the installed release.
        update_to "$later_url" adds-and-drops-keys
        pass "A-50 ($target): update from $version to $later in $took s handed over to $later's verified installer, which runs every platform image by $later's suite.json digest and each application at its pinned version, building nothing; the Registry trusts exactly its committed publisher keys, the added overlap key included; the seeded data is intact and the seven applications open"
        update_refused "${FP_TEST_UPDATE}update-older/" "${FP_TEST_UPDATE}update-older/ offers release $version, older than the installed $later" "$suite"
        # PRD 0095 R-11: the stable release was made from $version, so $later has newer code and data.
        update_refused "$stable_url" "the stable release .* was made from the development release $version, and this installation runs the newer $later" "$suite"
        runs_release "$later"
        pass "A-52 ($target): update to the earlier $version was refused as a downgrade and changed nothing; rerunning update changed nothing"
        roll_back_to "$version" "$installer"
        pass "A-51 ($target): rollback returned to $version with its own kept installer, with no network, no curl and no image pulled: every platform image is $version's suite.json digest again, each application its pinned version, the trusted publisher keys are its own again, the seeded data is intact and the seven applications open"
        suite=$installer/tools/installer/suite.sh
    fi

    # PRD 0095 R-11 (A-8): this development release commits the stable publisher key. Its own update moves the
    # installation to a stable release that was promoted from it, and nothing but a rollback goes back. On Helm, where an
    # update takes a quarter of an hour, this is also the update to a later release signed with another key (A-50, A-51).
    update_refused "${FP_TEST_UPDATE}stable-withdrawn/" 'the source index does not offer .* (VERSION_REVOKED)' "$suite"
    runs_release "$version"
    pass "PRD 0095 A-9 ($target): update to the withdrawn stable release $stable was refused with VERSION_REVOKED and changed nothing"
    update_to "$stable_url" drops-keys
    pass "PRD 0095 R-11$(on_helm ' / A-50') ($target): $version moved to the stable release $stable in $took s by its own update, with the seeded data and all seven applications; the Registry trusts exactly the stable publisher keys and no longer $dropped"
    update_refused "$later_url" 'suite.json from .* is not a release signed' "$suite"
    update_refused "$later_url" "this installation runs the stable release $stable" "$installer/tools/installer/suite.sh"
    runs_release "$stable"
    pass "PRD 0095 R-11, A-9 ($target): neither the stable nor the earlier development installer updates $stable to the development release $later, and nothing changed"
    roll_back_to "$version" "$installer"
    pass "PRD 0095 R-13$(on_helm ' / A-51') ($target): rollback returned from $stable to $version with its own kept installer, with no network, no curl and no image pulled; its publisher keys, the data and all seven applications are back"
    suite=$installer/tools/installer/suite.sh

    # PRD 0095 R-20 (A-17): the administrator disabled Contacts, which Calendar requires. On Compose only, like the next
    # step: the shared steps are the same. The statement is that of the Shell's Disable.
    if [[ "$target" == compose ]]; then
        bash "$suite" backup "$work/before-disabled"
        organization=$(registry_sql 'SELECT organization FROM registry_organization')
        [[ "$(registry_sql "SELECT outcome FROM registry_organization o, registry_withdraw_plugin(
            o.organization, 'org.fuzzypeanut.contacts', o.generation, 'release-smoke', NULL)")" == SAVED ]]
        FP_RELEASE_URL=$later_url bash "$suite" update 2>&1 | tee "$work/disabled.out"
        grep -q "Updated to $later" "$work/disabled.out"
        grep -q 'contacts stays disabled' "$work/disabled.out"
        grep -q 'calendar is now disabled, because an application that it requires is' "$work/disabled.out"
        runs_release "$later"
        trusts_keys_of "$later_installer"
        [[ "$(registry_sql "SELECT string_agg(plugin, ' ' ORDER BY plugin) FROM registry_eligible_activation")" == \
            'org.fuzzypeanut.documents org.fuzzypeanut.files org.fuzzypeanut.mail org.fuzzypeanut.presentations org.fuzzypeanut.spreadsheets' ]] ||
            { echo 'the update did not leave exactly Contacts and Calendar disabled' >&2; exit 1; }
        # What the Shell offers to enable: the new release's packages, signed with the key that is trusted now.
        [[ "$(registry_sql "SELECT string_agg(plugin||' '||digest||' '||(SELECT trust->(manifest->'integrity'->>'keyId')->>'status'
                FROM registry_authority), ' ' ORDER BY plugin) FROM registry_native_release_candidates('$organization', 'enable')")" == \
            "$(jq -r '[.activation[] | select(.application == ("calendar", "contacts"))] | sort_by(.application)[] |
                "org.fuzzypeanut.\(.application) \(.digest) active"' "$FP_HOME/verified-plan/plan.json" | paste -sd' ')" ]] ||
            { echo 'Contacts and Calendar cannot be enabled at the new release' >&2; exit 1; }
        # The administrator enables both, the provider first: the controller starts the new release on the kept data.
        healthy
        browser signin
        browser enable contacts
        browser enable calendar
        for app in contacts calendar; do
            [[ "$(registry_sql "SELECT candidate FROM registry_active WHERE plugin='org.fuzzypeanut.$app'")" == \
                "$(jq -r --arg app "$app" '.activation[] | select(.application == $app) | .digest' "$FP_HOME/verified-plan/plan.json")" ]] ||
                { echo "$app does not run the package of $later" >&2; exit 1; }
        done
        browser verify
        browser apps
        bash "$later_suite" rollback
        runs_release "$version"
        [[ "$(registry_sql "SELECT count(*) FROM registry_approval WHERE plugin='org.fuzzypeanut.calendar'")" == 1 ]] ||
            { echo 'the rollback did not enable Calendar again' >&2; exit 1; }
        [[ "$(registry_sql "SELECT count(*) FROM registry_approval WHERE plugin='org.fuzzypeanut.contacts'")" == 0 ]] ||
            { echo 'the rollback enabled Contacts' >&2; exit 1; }
        bash "$suite" restore "$work/before-disabled" --replace-data
        healthy
        pass "PRD 0095 A-17 ($target): with Contacts disabled, the update to $later succeeded, left Contacts and Calendar, which requires it, disabled, and offers both to be enabled at $later's packages; the administrator enabled both in the Shell, and they run with their data; rollback enabled Calendar again and left Contacts disabled"
    fi

    # PRD 0095 R-18 (A-13): the key that signed the installed release is stolen, and an administrator revokes it. On
    # Compose only: the steps are shared, and A-50 runs the same queries on Helm. The statements are those of
    # registry_browser_change_trust, which the Shell calls (components/registry/tests/source_admin.py).
    if [[ "$target" == compose ]]; then
        registry_sql "BEGIN;
            UPDATE registry_authority SET generation=generation+1, trust=jsonb_set(trust, ARRAY['$dropped','status'], '\"revoked\"');
            SELECT registry_carry_trust_forward(generation-1, generation, trust) FROM registry_authority;
            INSERT INTO registry_journal(operator, action, subject)
                SELECT 'release-smoke', 'publisher-revoke', generation||' $dropped org.fuzzypeanut org.fuzzypeanut -' FROM registry_authority;
            COMMIT" >/dev/null
        [[ "$(registry_sql 'SELECT count(*) FROM registry_eligible_activation')" == 0 ]] ||
            { echo 'an application signed with the revoked key is still active' >&2; exit 1; }
        # The documented way out: the newer release's install.sh, whose key the operator checked, runs its own update.
        curl -fsSL "${later_url}install.sh" | FP_RELEASE_URL=$later_url FP_INSTALLER_DIR="$later_installer" bash -s update 2>&1 |
            tee "$work/emergency.out"
        grep -q "Updated to $later" "$work/emergency.out"
        runs_release "$later"
        trusts_keys_of "$later_installer"
        [[ "$(registry_sql "SELECT trust->'$dropped'->>'status' FROM registry_authority")" == revoked &&
           "$(registry_sql 'SELECT count(*) FROM registry_eligible_activation')" == 7 ]] ||
            { echo 'the emergency update did not restore the seven applications without the revoked key' >&2; exit 1; }
        suite=$later_suite
        healthy
        browser signin
        browser verify
        browser apps
        pass "PRD 0095 A-13 ($target): after $dropped was revoked, which withdrew all seven applications, the install.sh of $later updated the installation; the applications open with their data and $dropped stays revoked"
        before=$(snapshot)
        status=0
        bash "$suite" rollback >"$work/rollback-refused.out" 2>&1 || status=$?
        cat "$work/rollback-refused.out"
        [[ $status != 0 && "$(snapshot)" == "$before" ]] &&
            grep -q "Refused: the publisher key $dropped, which signed $version, was revoked.*Nothing was changed" "$work/rollback-refused.out"
        pass "PRD 0095 A-14 ($target): rollback to $version, signed with the revoked key, was refused and changed nothing"
        installed_suite=$suite
        suite=$installer/tools/installer/suite.sh
    fi
fi

# A-15 / A-30 / A-35: a mirror, installed with nothing else reachable.
mirror=$work/mirror
installed_suite=${installed_suite:-$suite}
if [[ -n "${FP_TEST_UPDATE:-}" ]]; then
    # Of the stable release, which is then a new installation and is updated below (PRD 0095 A-8). The mirror of a
    # development release differs only in its signed files.
    version=$stable
    installer=$stable_installer
    FP_RELEASE_URL=$stable_url bash "$installer/tools/installer/suite.sh" mirror "$mirror" "$arch"
else
    bash "$suite" mirror "$mirror" "$arch"
fi
bash "$installed_suite" remove --delete-data
if [[ -n "${FP_TEST_UPDATE:-}" ]]; then
    # PRD 0095 A-9: the stable release was withdrawn, so nobody can install it from its address any more.
    status=0
    curl -fsSL "${stable_url}install.sh" | FP_RELEASE_URL="${FP_TEST_UPDATE}stable-withdrawn/" FP_HOME="$work/withdrawn" \
        FP_INSTALLER_DIR="$work/withdrawn-installer" bash >"$work/withdrawn.log" 2>&1 || status=$?
    withhold "$work/withdrawn.log"
    [[ $status != 0 ]] && grep -q 'Refused: the source index does not offer .* (VERSION_REVOKED)' "$work/withdrawn.log" ||
        { echo 'the withdrawn stable release was not refused' >&2; exit 1; }
    [[ ! -e "$work/withdrawn/runtime" && ! -e "$work/withdrawn/state/initialized" ]]
    if [[ "$target" == helm ]] && kubectl get namespace fuzzypeanut-system >/dev/null 2>&1; then
        echo 'the refused installation of the withdrawn release changed the cluster' >&2
        exit 1
    fi
    pass "PRD 0095 A-9 ($target): install.sh of the withdrawn stable release $stable was refused with VERSION_REVOKED and installed nothing"
fi
# The tree server and stand-in registry stop, so nothing but the mirror can serve the release.
[[ -z "${FP_TEST_SERVERS:-}" ]] || docker stop ${FP_TEST_SERVERS} >/dev/null
mapfile -t images < <(docker image ls --format '{{.Repository}} {{.ID}}' |
    awk '$1 ~ /^(fuzzypeanut-|postgres$|versity\/versitygw$|python$|ghcr\.io\/oras-project\/oras$|ghcr\.io\/fuzzypeanut\/)/ { print $2 }' | sort -u)
(( ${#images[@]} > 0 ))
docker image rm -f "${images[@]}" >/dev/null
[[ -z "$(docker image ls --format '{{.Repository}}' | grep -E '^(fuzzypeanut-|python$|postgres$|ghcr\.io/oras-project/oras$)' || true)" ]]
if [[ "$target" == helm ]]; then
    mapfile -t images < <(node_images)
    (( ${#images[@]} > 0 ))
    $FP_CTR -n k8s.io images rm "${images[@]}" >/dev/null
    [[ -z "$(node_images)" ]]
fi
offline
# The installer may not call curl at all; a stand-in records any attempt.
mkdir "$work/no-network"
printf '#!/bin/sh\necho "curl $*" >>%q\nexit 7\n' "$work/curl.log" >"$work/no-network/curl"
chmod 0755 "$work/no-network/curl"
since=$(date +%s)
run_withheld "$work/mirror.out" env PATH="$work/no-network:$PATH" FP_MIRROR="$mirror" \
    FP_INSTALLER_DIR="$work/installer-mirror" bash "$mirror/install.sh"
grep -q 'installed with all seven applications' "$work/mirror.out"
[[ ! -s "$work/curl.log" ]] || { cat "$work/curl.log" >&2; exit 1; }
no_pulls "$since"
suite=$work/installer-mirror/tools/installer/suite.sh
healthy
state=$work/browser-mirror
enroll
browser apps
online
pass "A-15 / A-30$(on_helm ' / A-35') ($target): from a mirror of $arch, with the tree and registry servers stopped, container egress rejected, the release's images removed$(on_helm ' from Docker and the node'), no curl and no image pulled, the installer installed $version and the seven applications open"

# PRD 0095 A-8, A-9: stable to stable. The installed release was withdrawn after its installation, and a higher one,
# whose index lists the withdrawn versions as revoked, replaces it.
if [[ -n "${FP_TEST_UPDATE:-}" ]]; then
    [[ -z "${FP_TEST_SERVERS:-}" ]] || docker start ${FP_TEST_SERVERS} >/dev/null
    curl -fsS --retry 30 --retry-delay 1 --retry-all-errors -o /dev/null "${stable_url}suite.json"
    installer=$work/installer-mirror
    next_url=${FP_TEST_UPDATE}stable-next/
    next=$(curl -fsS "${next_url}suite.json" | jq -er 'select(.channel == "stable") | .version')
    browser seed
    before=$(snapshot)
    FP_RELEASE_URL="${FP_TEST_UPDATE}stable-withdrawn/" bash "$suite" update >"$work/withdrawn-installed.out" 2>&1
    grep -q "Already up to date ($stable)" "$work/withdrawn-installed.out"
    [[ "$(snapshot)" == "$before" ]]
    browser apps
    pass "PRD 0095 R-13 ($target): an installation of $stable keeps running after $stable was withdrawn"
    update_to "$next_url" same-keys
    pass "PRD 0095 A-8 ($target): $stable, which was withdrawn, moved to $next in $took s: every platform image is $next's suite.json digest, each application its pinned version, the Registry trusts exactly the stable publisher keys and changed none, the seeded data is intact and the seven applications open"
    update_refused "$stable_url" "$stable_url offers release $stable, older than the installed $next" "$suite"
    pass "PRD 0095 A-9 ($target): update from $next to the older stable release $stable was refused and changed nothing"
    roll_back_to "$stable" "$installer"
    pass "PRD 0095 A-8 ($target): rollback returned from $next to $stable with no network, no curl and no image pulled: its images, application versions and publisher keys, the seeded data and the seven applications are back"
fi
bash "$suite" remove --delete-data >/dev/null

# PRD 0095 A-11, rehearsed: a new installation of the stable release by its own install.sh. On Compose only: on Helm
# the first installation above took the same way, and the mirror installed this release.
if [[ -n "${FP_TEST_UPDATE:-}" && "$target" == compose ]]; then
    installer=$work/installer-stable
    install_stable() { curl -fsSL "${stable_url}install.sh" | FP_RELEASE_URL=$stable_url FP_INSTALLER_DIR="$installer" bash; }
    run_withheld "$work/stable-install.out" install_stable
    grep -q "^FuzzyPeanut $stable: stable release\.$" "$work/stable-install.out"
    if grep -q 'not for production' "$work/stable-install.out"; then echo 'the stable release calls itself a development release' >&2; exit 1; fi
    runs_release "$stable"
    trusts_keys_of "$installer"
    suite=$installer/tools/installer/suite.sh
    healthy
    state=$work/browser-stable
    enroll
    browser apps
    bash "$suite" remove --delete-data >/dev/null
    pass "PRD 0095 A-11 ($target), with test keys: the install.sh of the stable release $stable, piped from curl, installed it with exactly the stable publisher keys, and the seven applications open"
fi
echo "PASS release installer qualification ($version, $target, $arch)" | tee -a "$results"
